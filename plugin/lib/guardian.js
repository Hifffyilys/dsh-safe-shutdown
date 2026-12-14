// Atomic state guardian for DSH. Runs inside the DSH engine; only uses Node
// built-ins so the plugin has no third-party dependencies.
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const SCHEMA = 1

export const DEFAULT_CONFIG = Object.freeze({
  schema: SCHEMA,
  enabled: true,
  intervalSeconds: 120,
  keepSnapshots: 8,
  maxFileBytes: 64 * 1024 * 1024,
  maxTotalBytes: 512 * 1024 * 1024,
  // Relative to $DSH_HOME. Only agent state by default; large work folders
  // must be opted in through extraPaths.
  include: ['sessions', 'checkpoints', 'storages', 'dsh-memento', 'skills'],
  extraPaths: [],
  mirrorToSdcard: false,
  mirrorRoot: '/sdcard/Download/DSH-Go/self-preserve',
})

const DEFAULT_MIRROR_ROOT = '/sdcard/Download/DSH-Go/self-preserve'
const CLAMP = { interval: [30, 24 * 60 * 60], keep: [1, 200] }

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
    // Best effort: some Android mounts reject fsync on directory handles.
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
  } catch {
    // Best effort for read-only or special files.
  }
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
  const cfg = raw !== null && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const include = Array.isArray(cfg.include)
    ? cfg.include.filter((item) => typeof item === 'string' && item.trim() !== '').slice(0, 64)
    : [...DEFAULT_CONFIG.include]
  const extraPaths = Array.isArray(cfg.extraPaths)
    ? cfg.extraPaths.filter((item) => typeof item === 'string' && item.trim() !== '').slice(0, 64)
    : []
  return {
    schema: SCHEMA,
    enabled: cfg.enabled !== false,
    intervalSeconds: clampInt(cfg.intervalSeconds, DEFAULT_CONFIG.intervalSeconds, CLAMP.interval),
    keepSnapshots: clampInt(cfg.keepSnapshots, DEFAULT_CONFIG.keepSnapshots, CLAMP.keep),
    maxFileBytes: clampInt(cfg.maxFileBytes, DEFAULT_CONFIG.maxFileBytes, [1024 * 1024, 4 * 1024 * 1024 * 1024]),
    maxTotalBytes: clampInt(cfg.maxTotalBytes, DEFAULT_CONFIG.maxTotalBytes, [1024 * 1024, 8 * 1024 * 1024 * 1024]),
    include,
    extraPaths,
    mirrorToSdcard: cfg.mirrorToSdcard === true,
    mirrorRoot: typeof cfg.mirrorRoot === 'string' && cfg.mirrorRoot.trim() !== ''
      ? cfg.mirrorRoot
      : DEFAULT_MIRROR_ROOT,
  }
}

export function ensureConfig() {
  const p = storePaths()
  fs.mkdirSync(p.store, { recursive: true, mode: 0o700 })
  if (!fs.existsSync(p.config)) {
    writeFileAtomically(p.config, JSON.stringify({ ...DEFAULT_CONFIG, include: [...DEFAULT_CONFIG.include] }, null, 2) + '\n')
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
  } catch {
    // State is advisory; snapshot integrity does not depend on it.
  }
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
    counter.inventory.push({ path: rel, bytes: st.size, sha256 })
  }
  walk(source.source, destRoot, '')
}

function mirrorLatest(snapshotDir, cfg) {
  if (!cfg.mirrorToSdcard) return { ok: true, skipped: true }
  const mirrorRoot = String(cfg.mirrorRoot || DEFAULT_MIRROR_ROOT)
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

function writeSnapshot(trigger, cfg, logger) {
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
        mirrorToSdcard: cfg.mirrorToSdcard,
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
      logger?.warn?.(`[self-preserve] snapshot ${id} written, but sdcard mirror failed: ${mirror.error}`)
    }
    return { id, dir: final, manifest, mirror }
  } catch (error) {
    try { fs.rmSync(tmp, { recursive: true, force: true }) } catch {}
    throw error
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
  let exitHooksInstalled = false
  const listeners = new Set()
  const hooks = []
  const log = (level, message) => {
    try { logger?.[level]?.(message) } catch {}
  }

  const status = () => {
    const p = storePaths()
    const cfg = readConfig()
    const dirs = listSnapshots(p.snapshots)
    const diskLatest = lastSnapshot ?? latestManifest()
    return {
      running: started && !stopped && cfg.enabled,
      enabled: cfg.enabled,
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
      mirrorToSdcard: cfg.mirrorToSdcard,
      snapshotRoot: p.snapshots,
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

  const snapshotNow = (trigger = 'manual', options = {}) => {
    if (busy) return { ok: false, error: 'snapshot already in progress' }
    const p = storePaths()
    const cfg = readConfig()
    busy = true
    lastAttemptAt = nowIso()
    try {
      ensureConfig()
      const result = writeSnapshot(trigger, cfg, logger)
      lastSnapshot = result.manifest
      lastError = null
      persistState({ lastAttemptAt, lastError: null, lastSnapshot: result.manifest })
      if (!options.quiet) emitChange()
      return {
        ok: true,
        id: result.id,
        createdAt: result.manifest.createdAt,
        trigger,
        files: result.manifest.totals.files,
        bytes: result.manifest.totals.bytes,
        mirror: result.mirror,
        snapshotDir: result.dir,
        root: p.snapshots,
      }
    } catch (error) {
      lastError = String(error?.message ?? error)
      persistState({ lastAttemptAt, lastError, lastSnapshot })
      log('error', `[self-preserve] snapshot failed: ${lastError}`)
      if (!options.quiet) emitChange()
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
    // First snapshot shortly after load; keep this async so plugin load is quick.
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
      if (!stopped) snapshotNow('process-exit', { quiet: true })
    }
    process.on('exit', onExit)
    hooks.push(() => process.off('exit', onExit))
    for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
      const onSignal = () => {
        try { snapshotNow(`signal:${signal}`, { quiet: true }) } catch {}
        if (process.listenerCount(signal) === 1) {
          // No other listener owns this signal: put it back to its default
          // disposition after taking the emergency snapshot.
          process.removeListener(signal, onSignal)
          try { process.kill(process.pid, signal) } catch {}
        }
      }
      process.on(signal, onSignal)
      hooks.push(() => process.off(signal, onSignal))
    }
    previousNetwork = networkSignature()
    lastAutoAt = Date.now()
    exitHooksInstalled = true
  }

  const stop = () => {
    if (!started) return
    // Best-effort final save when the plugin or engine is deliberately unloaded.
    snapshotNow('plugin-stop', { quiet: true })
    dispose()
  }

  return {
    start,
    stop,
    dispose,
    snapshotNow,
    status,
    subscribe(listener) {
      if (typeof listener !== 'function') return () => {}
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    networkSignature,
    _debug: () => ({ started, stopped, busy, lastSnapshot, lastError, lastAttemptAt }),
  }
}

export const internals = {
  sanitizeConfig,
  snapshotId,
  listSnapshots,
  readManifest,
}
