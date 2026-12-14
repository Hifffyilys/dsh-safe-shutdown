import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'

import { createGuardian, ensureConfig, readConfig, storePaths } from '../lib/guardian.js'
import { apply } from '../lib/index.js'

function makeHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'lsp-test-'))
  process.env.DSH_HOME = home
  for (const dir of ['sessions/project', 'checkpoints/demo', 'storages', 'dsh-memento', 'skills/demo']) {
    fs.mkdirSync(path.join(home, dir), { recursive: true })
  }
  fs.writeFileSync(path.join(home, 'sessions/project/session.jsonl'), 'hello\n')
  fs.writeFileSync(path.join(home, 'checkpoints/demo/latest.json'), '{"ok":true}\n')
  fs.writeFileSync(path.join(home, 'storages/state.json'), '{"a":1}\n')
  fs.writeFileSync(path.join(home, 'dsh-memento/memory.db'), 'db')
  fs.writeFileSync(path.join(home, 'skills/demo/SKILL.md'), '# skill\n')
  ensureConfig()
  return home
}

test('guardian writes atomic, hashed snapshots and keeps old generations', () => {
  const home = makeHome()
  try {
    const cfg = readConfig()
    fs.writeFileSync(storePaths().config, JSON.stringify({ ...cfg, keepSnapshots: 3 }))
    const guardian = createGuardian()
    const first = guardian.snapshotNow('test')
    assert.equal(first.ok, true, first.error)
    const manifest = JSON.parse(fs.readFileSync(path.join(first.snapshotDir, 'manifest.json'), 'utf8'))
    assert.ok(manifest.totals.files >= 5)
    assert.ok(manifest.files.some((entry) => entry.path.endsWith('session.jsonl') && /^[0-9a-f]{64}$/.test(entry.sha256)))
    fs.writeFileSync(path.join(home, 'sessions/project/session.jsonl'), 'changed\n')
    assert.equal(guardian.snapshotNow('test-2').ok, true)
    assert.equal(guardian.snapshotNow('test-3').ok, true)
    assert.equal(fs.readFileSync(path.join(first.snapshotDir, 'files/sessions/project/session.jsonl'), 'utf8'), 'hello\n')
    assert.equal(fs.readdirSync(storePaths().snapshots).filter((name) => name.startsWith('snap-')).length, 3)
    guardian.dispose()
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})

test('commands register and /safe-shutdown creates a scheduled session prompt', async () => {
  const home = makeHome()
  try {
    const commands = []
    const created = []
    const disposers = []
    const schedule = {
      async create(request, actorSessionId) {
        created.push({ request, actorSessionId })
        return { id: 'schedule-test' }
      },
      async list() {
        return { items: [{ title: '安全守護：每日關機 23:30' }, { title: '其他任務' }] }
      },
    }
    const commandCtx = {
      commands: {
        register(definition) {
          commands.push(definition)
          return () => {}
        },
      },
      effect(fn) {
        const dispose = fn()
        if (typeof dispose === 'function') disposers.push(dispose)
      },
    }
    const ctx = {
      logger: { info() {}, warn() {}, error() {}, debug() {} },
      get(name) { return name === 'schedule' ? schedule : undefined },
      effect(fn) {
        const dispose = fn()
        if (typeof dispose === 'function') disposers.push(dispose)
      },
      inject(names, callback) {
        if (names.length === 1 && names[0] === 'commands') callback(commandCtx)
      },
    }
    apply(ctx)
    assert.deepEqual(commands.map((entry) => entry.name), ['safe-save', 'safe-exit', 'safe-shutdown', 'safe-status'])
    const byName = Object.fromEntries(commands.map((entry) => [entry.name, entry]))

    const saved = byName['safe-save'].handler({ agent: { session: { id: 'session-test' } }, rawInput: '' })
    assert.equal(saved.kind, 'success')

    const scheduled = await byName['safe-shutdown'].handler({ agent: { session: { id: 'session-test' } }, rawInput: '10m' })
    assert.equal(scheduled.kind, 'success', scheduled.text)
    assert.equal(created.length, 1)
    assert.equal(created[0].request.timing.after_seconds, 600)
    assert.deepEqual(created[0].request.target, { kind: 'session', sessionId: 'session-test' })
    assert.equal(created[0].actorSessionId, 'session-test')

    const status = await byName['safe-status'].handler({ agent: { session: { id: 'session-test' } }, rawInput: '' })
    assert.equal(status.kind, 'success')
    assert.match(status.text, /已排程的安全收尾：1 個/)
    const before = created.length
    const invalid = await byName['safe-shutdown'].handler({ agent: { session: { id: 'session-test' } }, rawInput: 'bogus' })
    assert.equal(invalid.kind, 'error')
    assert.equal(created.length, before)
    for (const dispose of disposers) dispose()
  } finally {
    fs.rmSync(home, { recursive: true, force: true })
  }
})
