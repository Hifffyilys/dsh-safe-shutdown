// Independent Recovery Lifecycle Manager.
// Operates its own lifecycle to detect unclean exits and resume interrupted tasks,
// while strictly respecting user stop, uninstall, or authorization revocation.
import fs from 'node:fs'
import path from 'node:path'

function nowIso() {
  return new Date().toISOString()
}

function writeAtomicJson(file, payload) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${Date.now()}.tmp`)
  try {
    const fd = fs.openSync(tmp, 'w', 0o600)
    try {
      fs.writeFileSync(fd, JSON.stringify(payload, null, 2) + '\n')
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    fs.renameSync(tmp, file)
  } finally {
    try { fs.unlinkSync(tmp) } catch {}
  }
}

export function createRecoveryManager(options) {
  const storeDir = options.storeDir
  const dshHomeDir = options.dshHomeDir
  const logger = options.logger ?? null
  const onAudit = typeof options.onAudit === 'function' ? options.onAudit : () => {}

  const recoveryDir = path.join(storeDir, 'recovery')
  const lifecycleFile = path.join(recoveryDir, 'lifecycle.json')
  const revocationFile = path.join(recoveryDir, 'revoked.json')
  const configFile = path.join(storeDir, 'config.json')

  let heartbeatTimer = null
  let active = false

  /**
   * Check whether the user has stopped, disabled, uninstalled, or revoked authorization.
   * Recovery MUST NOT bypass any explicit user revocation or stop state.
   */
  const checkAuthorization = () => {
    // 1. Explicit revocation marker
    if (fs.existsSync(revocationFile)) {
      try {
        const rev = JSON.parse(fs.readFileSync(revocationFile, 'utf8'))
        if (rev && rev.revoked === true) {
          return { authorized: false, reason: rev.reason || 'user-revoked' }
        }
      } catch {
        return { authorized: false, reason: 'revocation-file-present' }
      }
    }

    // 2. Check if skill/plugin directories were uninstalled
    const skillNew = path.join(dshHomeDir, 'skills', 'safe-shutdown')
    const skillLegacy = path.join(dshHomeDir, 'skills', 'samsung-safe-shutdown')
    const pluginDir = path.join(dshHomeDir, 'dsh-go', 'plugins', 'local-self-preserve')
    if (fs.existsSync(path.join(dshHomeDir, 'skills')) && !fs.existsSync(skillNew) && !fs.existsSync(skillLegacy) && !fs.existsSync(pluginDir)) {
      return { authorized: false, reason: 'uninstalled' }
    }

    // 3. Check config.json enabled / recoveryEnabled flags
    if (fs.existsSync(configFile)) {
      try {
        const cfg = JSON.parse(fs.readFileSync(configFile, 'utf8'))
        if (cfg.enabled === false || cfg.recoveryEnabled === false) {
          return { authorized: false, reason: 'user-disabled' }
        }
      } catch {}
    }

    return { authorized: true, reason: null }
  }

  const readLifecycle = () => {
    try {
      return JSON.parse(fs.readFileSync(lifecycleFile, 'utf8'))
    } catch {
      return null
    }
  }

  const scanPendingCheckpoints = () => {
    const ckptRoot = path.join(dshHomeDir, 'checkpoints')
    const pending = []
    if (!fs.existsSync(ckptRoot)) return pending
    try {
      for (const slug of fs.readdirSync(ckptRoot)) {
        const latest = path.join(ckptRoot, slug, 'latest.json')
        if (!fs.existsSync(latest)) continue
        const data = JSON.parse(fs.readFileSync(latest, 'utf8'))
        if (data.status === 'in_progress' || data.status === 'blocked') {
          pending.push({
            slug: data.slug || slug,
            status: data.status,
            title: data.title || slug,
            saved_at: data.saved_at,
            resume: data.resume || '',
            todo: data.todo || [],
          })
        }
      }
    } catch {}
    return pending
  }

  /**
   * Start the independent recovery lifecycle.
   * Detects if the previous run ended uncleanly (e.g., crash, SIGKILL, battery loss)
   * and prepares a recovery plan without bypassing user stop/revocation decisions.
   */
  const start = () => {
    const auth = checkAuthorization()
    if (!auth.authorized) {
      active = false
      logger?.info?.(`[recovery] not starting: ${auth.reason}`)
      return { started: false, authorized: false, reason: auth.reason, needsRecovery: false, pendingTasks: [] }
    }

    const prev = readLifecycle()
    const uncleanShutdown = prev !== null && prev.state === 'running'
    const pendingTasks = scanPendingCheckpoints()
    const needsRecovery = uncleanShutdown || pendingTasks.length > 0

    active = true
    writeAtomicJson(lifecycleFile, {
      state: 'running',
      pid: process.pid,
      startedAt: nowIso(),
      heartbeatAt: nowIso(),
      previousRun: prev ? { state: prev.state, pid: prev.pid, stoppedAt: prev.stoppedAt || null, heartbeatAt: prev.heartbeatAt } : null,
      uncleanShutdownDetected: uncleanShutdown,
    })

    if (needsRecovery) {
      onAudit('recovery-detected', {
        uncleanShutdown,
        pendingSlugs: pendingTasks.map((t) => t.slug),
      })
      logger?.warn?.(`[recovery] recovery needed (unclean=${uncleanShutdown}, pendingTasks=${pendingTasks.length})`)
    }

    heartbeatTimer = setInterval(() => {
      if (!active) return
      const currentAuth = checkAuthorization()
      if (!currentAuth.authorized) {
        stop(`revoked-during-run:${currentAuth.reason}`)
        return
      }
      const cur = readLifecycle() || {}
      writeAtomicJson(lifecycleFile, {
        ...cur,
        state: 'running',
        pid: process.pid,
        heartbeatAt: nowIso(),
      })
    }, 15_000)
    heartbeatTimer.unref?.()

    return {
      started: true,
      authorized: true,
      uncleanShutdown,
      needsRecovery,
      pendingTasks,
    }
  }

  /**
   * Cleanly stop the recovery lifecycle (marks state as 'stopped' so next boot knows exit was intentional).
   */
  const stop = (reason = 'user-stop') => {
    if (heartbeatTimer !== null) {
      clearInterval(heartbeatTimer)
      heartbeatTimer = null
    }
    active = false
    const cur = readLifecycle() || {}
    writeAtomicJson(lifecycleFile, {
      ...cur,
      state: 'stopped',
      stopReason: reason,
      stoppedAt: nowIso(),
    })
    onAudit('recovery-stopped', { reason })
  }

  /**
   * Explicitly revoke recovery authorization (persists across restarts until user re-enables).
   */
  const revoke = (reason = 'user-revoked-authorization') => {
    writeAtomicJson(revocationFile, {
      revoked: true,
      reason,
      revokedAt: nowIso(),
    })
    stop(reason)
    onAudit('recovery-revoked', { reason })
    return { ok: true, revoked: true, reason }
  }

  /**
   * Re-authorize recovery after a previous revocation.
   */
  const authorize = () => {
    try { fs.unlinkSync(revocationFile) } catch {}
    onAudit('recovery-authorized', {})
    return { ok: true, authorized: true }
  }

  const status = () => {
    const auth = checkAuthorization()
    const lifecycle = readLifecycle()
    const pendingTasks = auth.authorized ? scanPendingCheckpoints() : []
    return {
      active,
      authorized: auth.authorized,
      authReason: auth.reason,
      lifecycle,
      pendingTasks,
    }
  }

  return {
    start,
    stop,
    revoke,
    authorize,
    checkAuthorization,
    scanPendingCheckpoints,
    status,
  }
}
