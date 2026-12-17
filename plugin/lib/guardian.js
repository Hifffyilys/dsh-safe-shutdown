// Cross-platform Atomic State Guardian for DSH (v0.2.2).
// Features:
// - Non-swallowing signal forwarding (SIGTERM, SIGINT, SIGHUP)
// - True two-phase atomic snapshot restore (staging -> SHA-256 verification -> atomic swap with rollback)
// - Integrated Recovery lifecycle & Multi-Platform Power Manager hooks
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { detectPlatform } from './platform.js'
import { createPowerManager } from './power_manager.js'
import { createRecoveryManager } from './recovery.js'

export const SCHEMA = 2

export function getDefaultConfig(platformInfo = detectPlatform()) {
  return Object.freeze({
    schema: SCHEMA,
    enabled: true,
    recoveryEnabled: true,
    intervalSeconds: 120,
    keepSnapshots: 8,
    maxFileBytes: 64 * 1024 * 1024,
    maxTotalBytes: 512 * 1024 * 1024,
    include: ['sessions', 'checkpoints', 'storages', 'dsh-memento', 'skills'],
    extraPaths: [],
    mirrorToExternal: false,
    mirrorToSdcard: false,
    mirrorRoot: platformInfo.defaultMirrorRoot,
    desktopAllowDirectPowerAction: false,
    desktopGraceSeconds: 10,
  })
}

export const DEFAULT_CONFIG = getDefaultConfig()

const CLAMP = { interval: [15, 24 * 60 * 60], keep: [1, 200] }

function nowIso() {
  return new Date().toISOString()
}

function clampInt(value, fallback, [min, max]) {
  const n = Number.isFinite(Number(value)) ? Math.round(Number(value)) : fallback
  return Math.min(max, Math.max(min, n))
}

export function dshHome() {
  const raw = process.env.DSH_HOME
  return path.resolve(raw ? raw : path.join(os.homedir(), '.dsh'))
}

export function storePaths() {
  const home = dshHome()
  const store = path.join(home, 'self-preserve')
  return {
    home,
    store,
    snapshots: path.join(store, 'snapshots'),
    state: path.join(store, 'state.json'),
    config: path.join(store, 'config.json'),
    audit: path.join(store, 'audit.jsonl'),
  }
}

function writeFileAtomically(file, data, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${Date.now()}.tmp`)
  try {
    const fd = fs.openSync(tmp, 'w', mode)
    try {
      fs.writeFileSync(fd, data)
      fs.fsyncSync(fd)
    } finally {
      fs.closeSync(fd)
    }
    fs.renameSync(tmp, file)
    fsyncDirectory(path.dirname(file))
  } finally {
    try { fs.unlinkSync(tmp) } catch {}
  }
}

function fsyncDirectory(dir) {
  let fd
  try {
    fd = fs.openSync(dir, 'r')
    fs.fsyncSync(fd)
  } catch {
    // Best effort: Windows and some Android mounts reject fsync on directory handles.
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd) } catch {}
    }
  }
}

function fsyncFile(file) {
  try {
    const fd = fs.openSync(file, 'r+')
    try { fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
  } catch {}
}

function hashFileSync(file) {
  const hash = crypto.createHash('sha256')
  const fd = fs.openSync(file, 'r')
  try {
    const buffer = Buffer.allocUnsafe(1024 * 1024)
    let n
    while ((n = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      hash.update(buffer.subarray(0, n))
    }
  } finally {
    fs.closeSync(fd)
  }
  return hash.digest('hex')
}

function sanitizeConfig(raw) {
  const defaults = getDefaultConfig()
  const cfg = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const include = Array.isArray(cfg.include)
    ? cfg.include.filter((item) => typeof item === 'string' && item.trim() !== '').slice(0, 64)
    : [...defaults.include]
  const extraPaths = Array.isArray(cfg.extraPaths)
    ? cfg.extraPaths.filter((item) => typeof item === 'string' && item.trim() !== '').slice(0, 64)
    : []
  const mirrorEnabled = cfg.mirrorToExternal === true || cfg.mirrorToSdcard === true
  return {
    schema: SCHEMA,
    enabled: cfg.enabled !== false,
    recoveryEnabled: cfg.recoveryEnabled !== false,
    intervalSeconds: clampInt(cfg.intervalSeconds, defaults.intervalSeconds, CLAMP.interval),
    keepSnapshots: clampInt(cfg.keepSnapshots, defaults.keepSnapshots, CLAMP.keep),
    maxFileBytes: clampInt(cfg.maxFileBytes, defaults.maxFileBytes, [1024 * 1024, 4 * 1024 * 1024 * 1024]),
    maxTotalBytes: clampInt(cfg.maxTotalBytes, defaults.maxTotalBytes, [1024 * 1024, 8 * 1024 * 1024 * 1024]),
    include,
    extraPaths,
    mirrorToExternal: mirrorEnabled,
    mirrorToSdcard: mirrorEnabled,
    mirrorRoot: typeof cfg.mirrorRoot === 'string' && cfg.mirrorRoot.trim() !== ''
      ? cfg.mirrorRoot
      : defaults.mirrorRoot,
    desktopAllowDirectPowerAction: cfg.desktopAllowDirectPowerAction === true,
    desktopGraceSeconds: clampInt(cfg.desktopGraceSeconds, defaults.desktopGraceSeconds, [0, 300]),
  }
}

export function ensureConfig() {
  const p = storePaths()
  fs.mkdirSync(p.store, { recursive: true, mode: 0o700 })
  if (!fs.existsSync(p.config)) {
    const defaults = getDefaultConfig()
    writeFileAtomically(p.config, JSON.stringify({ ...defaults, include: [...defaults.include] }, null, 2) + '\n')
  }
}

export function readConfig() {
  const p = storePaths()
  try {
    const parsed = JSON.parse(fs.readFileSync(p.config, 'utf8'))
    return sanitizeConfig(parsed)
  } catch {
    return sanitizeConfig({})
  }
}

export function appendAudit(event, detail = {}) {
  try {
    const p = storePaths()
    fs.mkdirSync(p.store, { recursive: true, mode: 0o700 })
    const entry = JSON.stringify({
      ts: nowIso(),
      event,
      ...detail,
    }) + '\n'
    fs.appendFileSync(p.audit, entry, { encoding: 'utf8', mode: 0o600 })
  } catch {}
}

function snapshotId(date = new Date()) {
  return 'snap-' + date.toISOString().replace(/[-:]/g, '').replace('.', '')
}

function listSnapshots(snapshotsDir) {
  try {
    return fs.readdirSync(snapshotsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && entry.name.startsWith('snap-'))
      .map((entry) => entry.name)
      .sort()
      .reverse()
  } catch {
    return []
  }
}

function readManifest(snapshotDir) {
  try {
    return JSON.parse(fs.readFileSync(path.join(snapshotDir, 'manifest.json'), 'utf8'))
  } catch {
    return null
  }
}

function latestManifest() {
  const p = storePaths()
  for (const id of listSnapshots(p.snapshots)) {
    const manifest = readManifest(path.join(p.snapshots, id))
    if (manifest !== null) return manifest
  }
  return null
}

function readState() {
  try {
    return JSON.parse(fs.readFileSync(storePaths().state, 'utf8'))
  } catch {
    return null
  }
}

function snapshotSummary(manifest) {
  if (manifest === null || typeof manifest !== 'object') return null
  return {
    id: manifest.id,
    createdAt: manifest.createdAt,
    trigger: manifest.trigger,
    files: manifest.totals?.files ?? 0,
    bytes: manifest.totals?.bytes ?? 0,
  }
}

function writeState(state) {
  try {
    writeFileAtomically(storePaths().state, JSON.stringify(state, null, 2) + '\n')
  } catch {}
}

function isInside(child, parent) {
  const rel = path.relative(parent, child)
  return rel === '' || (!rel.startsWith('..' + path.sep) && rel !== '..')
}

function collectSources(home, store, cfg, skipped) {
  const sources = []
  const seen = new Set()
  const add = (source, label) => {
    const resolved = path.resolve(source)
    if (seen.has(resolved)) return
    seen.add(resolved)
    if (isInside(resolved, store)) {
      skipped.push({ path: resolved, reason: 'inside the snapshot store' })
      return
    }
    let st
    try { st = fs.lstatSync(resolved) } catch (error) {
      skipped.push({ path: resolved, reason: error.code === 'ENOENT' ? 'not found' : String(error.message) })
      return
    }
    if (st.isSymbolicLink()) {
      skipped.push({ path: resolved, reason: 'symbolic link' })
      return
    }
    sources.push({ label, source: resolved, kind: st.isDirectory() ? 'dir' : st.isFile() ? 'file' : 'other' })
  }

  for (const entry of cfg.include) {
    const source = path.isAbsolute(entry) ? entry : path.join(home, entry)
    add(source, entry.replaceAll('\\', '/'))
  }
  cfg.extraPaths.forEach((entry, index) => {
    const source = entry.startsWith('~') ? path.join(os.homedir(), entry.slice(1)) : entry
    const resolved = path.resolve(source)
    add(resolved, `extra/${index}-${path.basename(resolved) || 'path'}`)
  })
  return sources
}

function copySource(source, destRoot, cfg, counter) {
  const walk = (src, dst, rel) => {
    let st
    try { st = fs.lstatSync(src) } catch (error) {
      if (error.code === 'ENOENT') {
        counter.skipped.push({ path: src, reason: 'disappeared while snapshotting' })
        return
      }
      throw error
    }
    if (st.isSymbolicLink()) {
      counter.skipped.push({ path: src, reason: 'symbolic link' })
      return
    }
    if (st.isDirectory()) {
      fs.mkdirSync(dst, { recursive: true, mode: 0o700 })
      for (const name of fs.readdirSync(src)) walk(path.join(src, name), path.join(dst, name), rel ? `${rel}/${name}` : name)
      return
    }
    if (!st.isFile()) {
      counter.skipped.push({ path: src, reason: 'not a regular file' })
      return
    }
    if (st.size > cfg.maxFileBytes) {
      counter.skipped.push({ path: src, reason: `larger than maxFileBytes (${st.size} bytes)` })
      return
    }
    if (counter.bytes + st.size > cfg.maxTotalBytes) {
      counter.skipped.push({ path: src, reason: `maxTotalBytes budget reached (${st.size} bytes)` })
      return
    }
    fs.mkdirSync(path.dirname(dst), { recursive: true, mode: 0o700 })
    try {
      fs.copyFileSync(src, dst)
    } catch (error) {
      if (error.code === 'ENOENT') {
        counter.skipped.push({ path: src, reason: 'disappeared while snapshotting' })
        return
      }
      throw error
    }
    try { fs.chmodSync(dst, 0o600) } catch {}
    fsyncFile(dst)
    try { fs.utimesSync(dst, st.atime, st.mtime) } catch {}
    const sha256 = hashFileSync(dst)
    counter.bytes += st.size
    counter.files += 1
    counter.inventory.push({
      sourceLabel: source.label,
      path: rel,
      bytes: st.size,
      sha256,
    })
  }
  walk(source.source, destRoot, '')
}

function mirrorLatest(snapshotDir, cfg) {
  if (!cfg.mirrorToExternal && !cfg.mirrorToSdcard) return { ok: true, skipped: true }
  const mirrorRoot = String(cfg.mirrorRoot || getDefaultConfig().mirrorRoot)
  const latest = path.join(mirrorRoot, 'latest')
  const tmp = path.join(mirrorRoot, `.latest.${process.pid}.${Date.now()}.tmp`)
  try {
    fs.mkdirSync(mirrorRoot, { recursive: true, mode: 0o700 })
    fs.rmSync(tmp, { recursive: true, force: true })
    fs.cpSync(snapshotDir, tmp, { recursive: true, dereference: false, preserveTimestamps: true })
    fs.rmSync(latest, { recursive: true, force: true })
    fs.renameSync(tmp, latest)
    return { ok: true, path: latest }
  } catch (error) {
    try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
    return { ok: false, error: String(error?.message ?? error) }
  }
}

function pruneSnapshots(snapshotsDir, keep) {
  const entries = listSnapshots(snapshotsDir)
  for (const id of entries.slice(keep)) {
    try { fs.rmSync(path.join(snapshotsDir, id), { recursive: true, force: true }) } catch {}
  }
}

function writeSnapshot(trigger, cfg, logger, platformInfo) {
  const p = storePaths()
  const startedAt = Date.now()
  const date = new Date()
  const id = snapshotId(date)
  const snapshotsDir = p.snapshots
  fs.mkdirSync(snapshotsDir, { recursive: true, mode: 0o700 })
  const tmp = path.join(snapshotsDir, `.tmp-${id}-${process.pid}-${Date.now()}`)
  const final = path.join(snapshotsDir, id)
  const skipped = []
  const sources = collectSources(p.home, p.store, cfg, skipped)
  const inventory = []
  const sourceReports = []
  let files = 0
  let bytes = 0

  try {
    fs.mkdirSync(path.join(tmp, 'files'), { recursive: true, mode: 0o700 })
    for (const source of sources) {
      const dest = path.join(tmp, 'files', source.label)
      const counter = { files: 0, bytes: 0, inventory: [], skipped: [] }
      copySource(source, dest, cfg, counter)
      files += counter.files
      bytes += counter.bytes
      inventory.push(...counter.inventory)
      sourceReports.push({
        label: source.label,
        source: source.source,
        kind: source.kind,
        files: counter.files,
        bytes: counter.bytes,
        skipped: counter.skipped,
      })
      skipped.push(...counter.skipped)
    }
    const manifest = {
      schema: SCHEMA,
      id,
      createdAt: date.toISOString(),
      trigger,
      platform: {
        kind: platformInfo.kind,
        os: platformInfo.os,
        agentHost: platformInfo.agentHost,
        isSamsung: platformInfo.isSamsung,
        oneUiLabel: platformInfo.oneUiLabel,
      },
      durationMs: Date.now() - startedAt,
      dshHome: p.home,
      totals: { files, bytes, skipped: skipped.length },
      sources: sourceReports,
      files: inventory,
      skipped,
      config: {
        intervalSeconds: cfg.intervalSeconds,
        keepSnapshots: cfg.keepSnapshots,
        maxFileBytes: cfg.maxFileBytes,
        maxTotalBytes: cfg.maxTotalBytes,
        mirrorToExternal: cfg.mirrorToExternal,
      },
    }
    fs.writeFileSync(path.join(tmp, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', { mode: 0o600 })
    fsyncFile(path.join(tmp, 'manifest.json'))
    fsyncDirectory(path.join(tmp, 'files'))
    fs.renameSync(tmp, final)
    fsyncDirectory(snapshotsDir)
    pruneSnapshots(snapshotsDir, cfg.keepSnapshots)
    const mirror = mirrorLatest(final, cfg)
    if (!mirror.ok) {
      logger?.warn?.(`[self-preserve] snapshot ${id} written, but external mirror failed: ${mirror.error}`)
    }
    return { id, dir: final, manifest, mirror }
  } catch (error) {
    try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
    throw error
  }
}

function fsyncTree(rootDir) {
  if (!fs.existsSync(rootDir)) return
  const st = fs.lstatSync(rootDir)
  if (st.isFile()) {
    fsyncFile(rootDir)
    return
  }
  if (st.isDirectory()) {
    for (const name of fs.readdirSync(rootDir)) {
      fsyncTree(path.join(rootDir, name))
    }
    fsyncDirectory(rootDir)
  }
}

/**
 * True Two-Phase Atomic Restore:
 * Phase 1 (Staging & Verification):
 *   - Copies snapshot targets into an isolated staging directory inside $DSH_HOME.
 *   - Re-computes SHA-256 and byte sizes of EVERY staged file against manifest.json.
 *   - Fsyncs the entire staging tree before touching any live directory.
 * Phase 2 (Atomic Swap with Rollback):
 *   - Moves current live directories to a backup slot, then renames staged directories into place.
 *   - If any rename fails, automatically rolls back moved directories from backup.
 *   - Cleans up staging and backup slots once committed.
 */
export function restoreSnapshot(snapshotIdOrLatest = 'latest', options = {}) {
  const p = storePaths()
  const dirs = listSnapshots(p.snapshots)
  if (dirs.length === 0) return { ok: false, error: '找不到任何快照可供還原。' }
  const targetId = snapshotIdOrLatest === 'latest' ? dirs[0] : snapshotIdOrLatest
  if (typeof targetId !== 'string' || targetId.includes('..') || path.isAbsolute(targetId) || /[\\/]/.test(targetId)) {
    return { ok: false, error: '無效的快照識別碼。' }
  }
  const snapDir = path.join(p.snapshots, targetId)
  const manifest = readManifest(snapDir)
  if (!manifest) return { ok: false, error: `快照 ${targetId} 缺少有效 manifest.json。` }

  const filesRoot = path.join(snapDir, 'files')
  const candidateSources = (manifest.sources ?? []).filter((s) => !String(s.label).startsWith('extra/'))
  const nonce = `${process.pid}.${Date.now()}`
  const stageRoot = path.join(p.home, `.restore-stage-${targetId}-${nonce}`)
  const backupRoot = path.join(p.home, `.restore-backup-${targetId}-${nonce}`)
  const transaction = []
  let committed = false
  let rollbackComplete = true

  try {
    fs.mkdirSync(stageRoot, { recursive: true, mode: 0o700 })

    // Phase 1: stage and verify everything before touching live paths.
    const stagedLabels = []
    for (const srcEntry of candidateSources) {
      const label = String(srcEntry.label ?? '')
      if (!label || path.isAbsolute(label) || label.split(/[\\/]/).some((part) => part === '..' || part === '')) {
        throw new Error(`快照來源路徑不安全：${label}`)
      }
      const from = path.join(filesRoot, label)
      if (!fs.existsSync(from)) throw new Error(`快照缺少來源目錄：${label}`)
      const stagedTarget = path.join(stageRoot, label)
      fs.mkdirSync(path.dirname(stagedTarget), { recursive: true, mode: 0o700 })
      fs.cpSync(from, stagedTarget, { recursive: true, dereference: false, preserveTimestamps: true })
      fsyncTree(stagedTarget)
      stagedLabels.push(label)
    }

    let verifiedCount = 0
    for (const fileItem of manifest.files ?? []) {
      const label = fileItem.sourceLabel
      if (label && String(label).startsWith('extra/')) continue
      const relativeFile = String(fileItem.path ?? '')
      if (!relativeFile || path.isAbsolute(relativeFile) || relativeFile.split(/[\\/]/).some((part) => part === '..' || part === '')) {
        throw new Error(`快照檔案路徑不安全：${relativeFile}`)
      }
      const possiblePaths = label
        ? [path.join(stageRoot, label, relativeFile)]
        : stagedLabels.map((lbl) => path.join(stageRoot, lbl, relativeFile))
      const matches = possiblePaths.filter((cand) => fs.existsSync(cand) && fs.statSync(cand).isFile())
      const stagedFile = matches[0]
      if (!stagedFile) {
        if (label) throw new Error(`暫存區缺少預期檔案：${label}/${fileItem.path}`)
        continue
      }
      const stat = fs.statSync(stagedFile)
      if (typeof fileItem.bytes === 'number' && stat.size !== fileItem.bytes) {
        throw new Error(`暫存區檔案大小不符：${fileItem.path} (expected ${fileItem.bytes}, got ${stat.size})`)
      }
      if (fileItem.sha256 && hashFileSync(stagedFile) !== fileItem.sha256) {
        throw new Error(`暫存區 SHA-256 校驗失敗：${fileItem.path}`)
      }
      verifiedCount += 1
    }

    if (options.dryRun) {
      fs.rmSync(stageRoot, { recursive: true, force: true })
      return { ok: true, dryRun: true, id: targetId, verifiedFiles: verifiedCount, sources: stagedLabels }
    }

    // Phase 2: transaction journal entries are recorded BEFORE each destructive rename.
    fs.mkdirSync(backupRoot, { recursive: true, mode: 0o700 })
    try {
      for (const label of stagedLabels) {
        const liveTarget = path.join(p.home, label)
        const stageTarget = path.join(stageRoot, label)
        const backupTarget = path.join(backupRoot, label)
        const entry = { label, hadLive: fs.existsSync(liveTarget), backupMoved: false, stageInstalled: false }
        transaction.push(entry)

        if (entry.hadLive) {
          fs.mkdirSync(path.dirname(backupTarget), { recursive: true, mode: 0o700 })
          fs.renameSync(liveTarget, backupTarget)
          entry.backupMoved = true
        }
        fs.mkdirSync(path.dirname(liveTarget), { recursive: true, mode: 0o700 })
        fs.renameSync(stageTarget, liveTarget)
        entry.stageInstalled = true
      }
      fsyncDirectory(p.home)
      committed = true
    } catch (swapErr) {
      for (const entry of [...transaction].reverse()) {
        const liveTarget = path.join(p.home, entry.label)
        const backupTarget = path.join(backupRoot, entry.label)
        try {
          if (entry.stageInstalled && fs.existsSync(liveTarget)) fs.rmSync(liveTarget, { recursive: true, force: true })
          if (entry.backupMoved && fs.existsSync(backupTarget)) {
            fs.mkdirSync(path.dirname(liveTarget), { recursive: true, mode: 0o700 })
            fs.renameSync(backupTarget, liveTarget)
          }
        } catch {
          rollbackComplete = false
        }
      }
      if (!rollbackComplete) {
        const recoveryInfo = path.join(backupRoot, 'RECOVERY-REQUIRED.txt')
        try { fs.writeFileSync(recoveryInfo, `Rollback incomplete for snapshot ${targetId}. Preserve this directory and recover manually.\n`, { mode: 0o600 }) } catch {}
      }
      throw swapErr
    }

    fs.rmSync(stageRoot, { recursive: true, force: true })
    fs.rmSync(backupRoot, { recursive: true, force: true })
    appendAudit('snapshot-restore-atomic', { id: targetId, restored: stagedLabels, verifiedFiles: verifiedCount })
    return { ok: true, atomic: true, id: targetId, restored: stagedLabels, verifiedFiles: verifiedCount }
  } catch (error) {
    try { fs.rmSync(stageRoot, { recursive: true, force: true }) } catch {}
    // Never delete a backup directory if rollback was incomplete. It may be the only copy of live data.
    if (!committed && rollbackComplete) {
      try { fs.rmSync(backupRoot, { recursive: true, force: true }) } catch {}
    }
    const errMsg = String(error?.message ?? error)
    appendAudit('snapshot-restore-failed', { id: targetId, error: errMsg, rollbackComplete, backupPreserved: !rollbackComplete })
    return { ok: false, error: errMsg, rollbackComplete, ...(rollbackComplete ? {} : { recoveryBackup: backupRoot }) }
  }
}

function networkSignature() {
  try {
    const addresses = []
    for (const entries of Object.values(os.networkInterfaces())) {
      for (const entry of entries ?? []) {
        if (entry && !entry.internal && entry.address) addresses.push(entry.address)
      }
    }
    return addresses.sort().join(',')
  } catch {
    return ''
  }
}

export function createGuardian(options = {}) {
  const logger = options.logger ?? null
  const platformInfo = options.platform ?? detectPlatform()
  const p = storePaths()

  const recovery = createRecoveryManager({
    storeDir: p.store,
    dshHomeDir: p.home,
    logger,
    onAudit: (ev, detail) => appendAudit(ev, detail),
  })

  const powerManager = createPowerManager({
    platform: platformInfo,
    logger,
    onLowBattery: (powerState) => {
      appendAudit('power-critical-battery', powerState)
      if (readConfig().enabled) {
        snapshotNow('critical-battery')
      }
    },
    onPowerSourceChange: (current, prev) => {
      appendAudit('power-source-change', { from: prev.powerSource, to: current.powerSource, percent: current.batteryPercent })
      if (readConfig().enabled) {
        snapshotNow(`power-${current.powerSource}`)
      }
    },
  })

  let started = false
  let stopped = false
  let busy = false
  let lastSnapshot = null
  let lastError = null
  let lastAttemptAt = null
  let lastAutoAt = 0
  let watchdog = null
  let networkTimer = null
  let startupTimer = null
  let previousNetwork = null
  let lastNetworkAt = 0
  let lastRecoveryReport = null
  const listeners = new Set()
  const hooks = []
  const log = (level, message) => {
    try { logger?.[level]?.(message) } catch {}
  }

  const status = () => {
    const paths = storePaths()
    const cfg = readConfig()
    const dirs = listSnapshots(paths.snapshots)
    const diskLatest = lastSnapshot ?? latestManifest()
    return {
      running: started && !stopped && cfg.enabled,
      enabled: cfg.enabled,
      platform: platformInfo,
      power: powerManager.status(),
      recovery: recovery.status(),
      lastRecoveryReport,
      intervalSeconds: cfg.intervalSeconds,
      keepSnapshots: cfg.keepSnapshots,
      snapshotCount: dirs.length,
      lastSnapshot: diskLatest
        ? {
            id: diskLatest.id,
            createdAt: diskLatest.createdAt,
            trigger: diskLatest.trigger,
            files: diskLatest.totals?.files ?? 0,
            bytes: diskLatest.totals?.bytes ?? 0,
          }
        : null,
      lastAttemptAt: lastAttemptAt ?? readState()?.lastAttemptAt ?? null,
      lastError: lastError ?? readState()?.lastError ?? null,
      mirrorToExternal: cfg.mirrorToExternal,
      mirrorToSdcard: cfg.mirrorToSdcard,
      snapshotRoot: paths.snapshots,
    }
  }

  const emitChange = () => {
    const snapshot = status()
    for (const listener of [...listeners]) {
      try { listener(snapshot) } catch {}
    }
  }

  const persistState = (state) => {
    writeState({
      schema: SCHEMA,
      lastAttemptAt: state.lastAttemptAt,
      lastError: state.lastError,
      lastSnapshot: snapshotSummary(state.lastSnapshot),
    })
  }

  const snapshotNow = (trigger = 'manual', opts = {}) => {
    if (busy) return { ok: false, error: 'snapshot already in progress' }
    const paths = storePaths()
    const cfg = readConfig()
    busy = true
    lastAttemptAt = nowIso()
    try {
      ensureConfig()
      const result = writeSnapshot(trigger, cfg, logger, platformInfo)
      lastSnapshot = result.manifest
      lastError = null
      persistState({ lastAttemptAt, lastError: null, lastSnapshot: result.manifest })
      appendAudit('snapshot', {
        id: result.id,
        trigger,
        files: result.manifest.totals.files,
        bytes: result.manifest.totals.bytes,
      })
      if (!opts.quiet) emitChange()
      return {
        ok: true,
        id: result.id,
        createdAt: result.manifest.createdAt,
        trigger,
        files: result.manifest.totals.files,
        bytes: result.manifest.totals.bytes,
        mirror: result.mirror,
        snapshotDir: result.dir,
        root: paths.snapshots,
      }
    } catch (error) {
      lastError = String(error?.message ?? error)
      persistState({ lastAttemptAt, lastError, lastSnapshot })
      appendAudit('snapshot-error', { trigger, error: lastError })
      log('error', `[self-preserve] snapshot failed: ${lastError}`)
      if (!opts.quiet) emitChange()
      return { ok: false, error: lastError }
    } finally {
      busy = false
    }
  }

  const checkNetwork = () => {
    const signature = networkSignature()
    if (previousNetwork === null) {
      previousNetwork = signature
      return
    }
    if (signature === previousNetwork) return
    const lost = previousNetwork !== '' && signature === ''
    previousNetwork = signature
    const now = Date.now()
    if (now - lastNetworkAt < 30_000) return
    lastNetworkAt = now
    const cfg = readConfig()
    if (cfg.enabled) {
      log('warn', `[self-preserve] network changed (${lost ? 'lost' : 'changed'}); saving a snapshot`)
      snapshotNow(lost ? 'network-lost' : 'network-change')
    }
  }

  const triggerInterval = () => {
    const cfg = readConfig()
    if (!cfg.enabled) return
    if (Date.now() - lastAutoAt < cfg.intervalSeconds * 1000) return
    lastAutoAt = Date.now()
    snapshotNow('interval')
  }

  const dispose = () => {
    if (stopped) return
    stopped = true
    if (watchdog !== null) { clearInterval(watchdog); watchdog = null }
    if (networkTimer !== null) { clearInterval(networkTimer); networkTimer = null }
    if (startupTimer !== null) { clearTimeout(startupTimer); startupTimer = null }
    powerManager.stop()
    for (const off of hooks.splice(0)) {
      try { off() } catch {}
    }
    listeners.clear()
  }

  const start = () => {
    if (started) return
    started = true
    stopped = false
    ensureConfig()

    // Start independent recovery supervisor (respects revocation / stop flags)
    lastRecoveryReport = recovery.start()

    // Start multi-platform power & energy observer
    powerManager.start(30_000)

    startupTimer = setTimeout(() => {
      startupTimer = null
      if (!stopped && readConfig().enabled) snapshotNow('startup')
    }, 2000)
    startupTimer.unref?.()

    watchdog = setInterval(triggerInterval, 10_000)
    watchdog.unref?.()

    networkTimer = setInterval(checkNetwork, 10_000)
    networkTimer.unref?.()

    const onExit = () => {
      if (!stopped) {
        snapshotNow('process-exit', { quiet: true })
        recovery.stop('process-exit')
      }
    }
    process.on('exit', onExit)
    hooks.push(() => process.off('exit', onExit))

    // Fixed non-swallowing signal handler:
    // 1. Saves emergency snapshot and marks recovery lifecycle cleanly stopped.
    // 2. Always removes itself so it never fires twice.
    // 3. If no other listeners remain, re-raises the signal with default OS disposition
    //    so normal exit status & signal propagation are preserved.
    // 4. If other listeners DO exist, lets them run normally; if none terminate the process
    //    within a short tick and the signal was SIGTERM/SIGINT, yields cleanly without swallowing.
    for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
      const onSignal = () => {
        process.removeListener(signal, onSignal)
        try { snapshotNow(`signal:${signal}`, { quiet: true }) } catch {}
        try { recovery.stop(`signal:${signal}`) } catch {}

        const remaining = process.listenerCount(signal)
        if (remaining === 0) {
          try { process.kill(process.pid, signal) } catch {}
        }
        // When remaining > 0, Node.js automatically invokes all other registered
        // listeners for this signal emission without swallowing it.
      }
      process.on(signal, onSignal)
      hooks.push(() => process.off(signal, onSignal))
    }

    previousNetwork = networkSignature()
    lastAutoAt = Date.now()
  }

  const stop = (reason = 'plugin-stop') => {
    if (!started) return
    snapshotNow('plugin-stop', { quiet: true })
    recovery.stop(reason)
    dispose()
  }

  return {
    start,
    stop,
    dispose,
    snapshotNow,
    status,
    platform: platformInfo,
    powerManager,
    recovery,
    subscribe(listener) {
      if (typeof listener !== 'function') return () => {}
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    networkSignature,
    _debug: () => ({ started, stopped, busy, lastSnapshot, lastError, lastAttemptAt, lastRecoveryReport }),
  }
}

export const internals = {
  sanitizeConfig,
  snapshotId,
  listSnapshots,
  readManifest,
}
