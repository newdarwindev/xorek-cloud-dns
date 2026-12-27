import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mkdtempSync, rmSync } from 'node:fs'
import { createInterface } from 'node:readline/promises'
import assert from 'node:assert/strict'
const base = new URL('../scripts/lib/', import.meta.url)
const { Simulator, sample, baseline } = await import(new URL('simulator.ts', base))
const { Ledger } = await import(new URL('ledger.ts', base))
const { parseCommand, panelCommand } = await import(new URL('commands.ts', base))
const { rowsKey } = await import(new URL('model.ts', base))
const dir = mkdtempSync(join(tmpdir(), 'xorek-offline-tty-'))
const ui = createInterface({ input: process.stdin, output: process.stdout, historySize: 0, terminal: true })
const input = sample()
assert.equal(input.environment, 'simulation')
const sim = await Simulator.start({ input, headed: false })
const engine = sim.engine(new Ledger(dir))
const summary = { startedAt: new Date().toISOString(), simulation: true, liveSubmits: 0 }
const run = async (tokens) => {
  assert.equal(new URL(sim.page.url()).hostname, 'xorek-simulator.invalid')
  assert.equal(engine.panel.environment, 'simulation')
  const command = parseCommand(tokens)
  return panelCommand(command, input, engine, sim.panel, true, () => ui)
}
try {
  console.log('OFFLINE TEST ONLY. The following prompts use a synthetic browser and synthetic values.')
  const operation = ['apply', 'synthetic.json', '--decision', 'sim-only-add']
  console.log('TEST 1. Decline.')
  await assert.rejects(() => run(operation), /APPROVAL_DECLINED_OR_EXPIRED/)
  assert.equal(sim.saves, 0)
  summary.declinedSubmits = sim.saves
  console.log('TEST 2. Approve one simulated batch.')
  const r = await run(operation)
  assert.equal(r.status, 'Saved')
  assert.equal(sim.saves, 3)
  summary.applyConfirmed = r.confirmed.length
  const replay = await run(operation)
  assert.equal(replay.status, 'Unchanged')
  assert.equal(sim.saves, 3)
  summary.replayAttempts = replay.attempts
  const undo = ['rollback', 'synthetic.json', '--run', r.run]
  const preview = await run(undo)
  assert.equal(preview.status, 'Preview')
  assert.equal(sim.saves, 3)
  summary.undoPreviewAttempts = preview.submits
  console.log('TEST 3. Approve a separate simulated reversal.')
  const back = await run([...undo, '--decision', 'sim-only-undo'])
  assert.equal(back.status, 'Saved')
  assert.equal(sim.saves, 6)
  summary.reversalConfirmed = back.confirmed.length
  assert.equal(rowsKey(sim.rows), rowsKey(baseline()))
  assert.equal(sim.blocked, 0)
  summary.restored = true
  summary.finishedAt = new Date().toISOString()
  console.log('OFFLINE TERMINAL CHECK PASSED', summary)
} finally {
  ui.close()
  await sim.close()
  rmSync(dir, { recursive: true, force: true })
}
