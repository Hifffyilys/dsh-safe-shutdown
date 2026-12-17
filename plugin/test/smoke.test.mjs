import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { createGuardian, ensureConfig, readConfig, restoreSnapshot, storePaths } from '../lib/guardian.js'
import { apply } from '../lib/index.js'
import { detectPlatform, runPreflightChecks } from '../lib/platform.js'
import { buildPowerActionPlan, observePowerState } from '../lib/power_manager.js'
import { createRecoveryManager } from '../lib/recovery.js'

function makeHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lsp-v021-'))
  process.env.DSH_HOME = home
  for (const dir of ['sessions/project', 'checkpoints/demo', 'storages', 'dsh-memento', 'skills/safe-shutdown']) {
    fs.mkdirSync(path.join(home, dir), { recursive: true })
  }
  fs.writeFileSync(path.join(home, 'sessions/project/session.jsonl'), 'hello\n')
  fs.writeFileSync(path.join(home, 'checkpoints/demo/latest.json'), '{"ok":true,"status":"done"}\n')
  fs.writeFileSync(path.join(home, 'storages/state.json'), '{"a":1}\n')
  fs.writeFileSync(path.join(home, 'dsh-memento/memory.db'), 'db')
  fs.writeFileSync(path.join(home, 'skills/safe-shutdown/SKILL.md'), '# skill\n')
  ensureConfig()
  return home
}

test('two-phase restore stages and verifies integrity before touching live files', () => {
  const home = makeHome()
  try {
    const cfg = readConfig()
    fs.writeFileSync(storePaths().config, JSON.stringify({ ...cfg, keepSnapshots: 3 }))
    const guardian = createGuardian()
    const first = guardian.snapshotNow('test-atomic')
    assert.equal(first.ok, true, first.error)

    // Mutate live state
    fs.writeFileSync(path.join(home, 'sessions/project/session.jsonl'), 'mutated-live\n')

    // Tamper with snapshot file to prove staging verification rejects corrupt data BEFORE touching live files
    const tamperedSnap = guardian.snapshotNow('test-tamper')
    assert.equal(tamperedSnap.ok, true)
    fs.writeFileSync(path.join(tamperedSnap.snapshotDir, 'files/sessions/project/session.jsonl'), 'corrupted-bytes\n')
    const failedRestore = restoreSnapshot(tamperedSnap.id)
    assert.equal(failedRestore.ok, false)
    assert.match(failedRestore.error, /SHA-256|大小不符/)
    // Live file must remain untouched after failed staging check
    assert.equal(fs.readFileSync(path.join(home, 'sessions/project/session.jsonl'), 'utf8'), 'mutated-live\n')

    // Valid snapshot performs full two-phase atomic restore
    const goodRestore = restoreSnapshot(first.id)
    assert.equal(goodRestore.ok, true, goodRestore.error)
    assert.equal(goodRestore.atomic, true)
    assert.equal(fs.readFileSync(path.join(home, 'sessions/project/session.jsonl'), 'utf8'), 'hello\n')

    // Ensure no leftover staging or backup directories exist
    const leftovers = fs.readdirSync(home).filter((n) => n.startsWith('.restore-'))
    assert.equal(leftovers.length, 0)

    guardian.dispose()
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})


test('restore rolls back a directory already moved to backup when stage installation fails', () => {
  const home = makeHome()
  const originalRename = fs.renameSync
  let injected = false
  try {
    const guardian = createGuardian()
    const snap = guardian.snapshotNow('test-rollback')
    assert.equal(snap.ok, true, snap.error)
    fs.writeFileSync(path.join(home, 'sessions/project/session.jsonl'), 'live-before-restore\n')

    fs.renameSync = function (from, to) {
      const source = String(from)
      const target = String(to)
      if (!injected && source.includes('.restore-stage-') && target === path.join(home, 'sessions')) {
        injected = true
        const err = new Error('injected stage-to-live rename failure')
        err.code = 'EIO'
        throw err
      }
      return originalRename.call(fs, from, to)
    }

    const result = restoreSnapshot(snap.id)
    assert.equal(injected, true, 'fault injection should run')
    assert.equal(result.ok, false)
    assert.equal(result.rollbackComplete, true)
    assert.equal(fs.readFileSync(path.join(home, 'sessions/project/session.jsonl'), 'utf8'), 'live-before-restore\n')
    assert.equal(fs.readdirSync(home).some((n) => n.startsWith('.restore-backup-')), false)
    guardian.dispose()
  } finally {
    fs.renameSync = originalRename
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('signal handler does not swallow signals when other listeners exist', () => {
  const home = makeHome()
  try {
    let externalListenerCalled = 0
    const externalHandler = () => {
      externalListenerCalled += 1
    }
    process.on('SIGHUP', externalHandler)

    const guardian = createGuardian()
    guardian.start()

    // Emit SIGHUP: guardian should take snapshot, detach itself, and NOT prevent externalHandler from running
    process.emit('SIGHUP')
    assert.equal(externalListenerCalled, 1)

    // Emit SIGHUP again: guardian listener was detached, externalHandler still receives it cleanly
    process.emit('SIGHUP')
    assert.equal(externalListenerCalled, 2)

    process.removeListener('SIGHUP', externalHandler)
    guardian.dispose()
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('independent recovery lifecycle respects user stop, uninstall, and revocation', () => {
  const home = makeHome()
  try {
    // Write an in_progress checkpoint to simulate an interrupted task
    fs.writeFileSync(
      path.join(home, 'checkpoints/demo/latest.json'),
      JSON.stringify({ slug: 'demo', status: 'in_progress', title: 'Interrupted job', resume: 'Continue step 2' }),
    )

    const recovery = createRecoveryManager({
      storeDir: storePaths().store,
      dshHomeDir: home,
    })

    // 1. Authorized start detects pending task
    const boot1 = recovery.start()
    assert.equal(boot1.started, true)
    assert.equal(boot1.authorized, true)
    assert.equal(boot1.needsRecovery, true)
    assert.equal(boot1.pendingTasks.length, 1)

    // 2. User revokes authorization -> recovery stops and refuses to start on subsequent boot
    recovery.revoke('user-revoked-test')
    const boot2 = recovery.start()
    assert.equal(boot2.started, false)
    assert.equal(boot2.authorized, false)
    assert.equal(boot2.reason, 'user-revoked-test')

    // 3. Re-authorizing allows recovery to start again
    recovery.authorize()
    const boot3 = recovery.start()
    assert.equal(boot3.started, true)
    assert.equal(boot3.authorized, true)
    recovery.stop('test-cleanup')
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('power manager observes power state and builds visible-minimize + authorized power-action plans', () => {
  const pwr = observePowerState(detectPlatform())
  assert.ok(['ac', 'battery', 'ups', 'unknown'].includes(pwr.powerSource))

  const samsungPlan = buildPowerActionPlan('shutdown', { kind: 'android', os: 'android', isSamsung: true, oneUiLabel: 'Samsung One UI 7+' })
  assert.equal(samsungPlan.mode, 'ui-automation')
  assert.match(samsungPlan.minimizeStep, /Home/)
  assert.match(samsungPlan.shutdownStep, /Samsung One UI 7\+/)

  const winPlan = buildPowerActionPlan('shutdown', { kind: 'desktop', os: 'windows', isSamsung: false })
  assert.equal(winPlan.mode, 'exec')
  assert.equal(winPlan.cmd.bin, 'shutdown')
  assert.match(winPlan.minimizeStep, /最小化/)
})

test('all v0.2.2 commands register and execute properly', async () => {
  const home = makeHome()
  try {
    const commands = []
    const disposers = []
    const schedule = {
      async create() { return { id: 'sch-1' } },
      async list() { return { items: [] } },
    }
    const commandCtx = {
      commands: {
        register(def) {
          commands.push(def)
          return () => {}
        },
      },
      effect(fn) {
        const d = fn()
        if (typeof d === 'function') disposers.push(d)
      },
    }
    const ctx = {
      logger: { info() {}, warn() {}, error() {}, debug() {} },
      get(name) { return name === 'schedule' ? schedule : undefined },
      effect(fn) {
        const d = fn()
        if (typeof d === 'function') disposers.push(d)
      },
      inject(names, cb) {
        if (names.length === 1 && names[0] === 'commands') cb(commandCtx)
      },
    }
    apply(ctx)
    const names = commands.map((c) => c.name)
    for (const expected of ['safe-save', 'safe-power', 'safe-recover', 'safe-exit', 'safe-shutdown', 'safe-restart', 'safe-sleep', 'safe-check', 'safe-cancel', 'safe-status']) {
      assert.ok(names.includes(expected), `missing command ${expected}`)
    }
    const byName = Object.fromEntries(commands.map((c) => [c.name, c]))

    const pwrRes = byName['safe-power'].handler()
    assert.equal(pwrRes.kind, 'success')
    assert.match(pwrRes.text, /供電來源/)

    const recRes = byName['safe-recover'].handler({ rawInput: 'status' })
    assert.equal(recRes.kind, 'success')
    assert.match(recRes.text, /Recovery 授權狀態/)

    const preflight = runPreflightChecks(home, detectPlatform())
    assert.equal(typeof preflight.ok, 'boolean')

    for (const d of disposers) d()
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})
