import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mkdtempSync, rmSync } from 'node:fs'
import assert from 'node:assert/strict'
const folder = new URL('../scripts/lib/', import.meta.url)
const { Simulator, baseline, sample } = await import(new URL('simulator.ts', folder))
const { Ledger } = await import(new URL('ledger.ts', folder))
const { rowsKey } = await import(new URL('model.ts', folder))
const root = mkdtempSync(join(tmpdir(), 'xorek-save-evidence-'))
const input = sample()
assert.equal(input.environment, 'simulation')
const sim = await Simulator.start({ input, headed: false })
try {
  const ledger = new Ledger(root),
    engine = sim.engine(ledger)
  assert.equal(engine.panel.environment, 'simulation')
  assert.equal(new URL(sim.page.url()).hostname, 'xorek-simulator.invalid')
  const plan = await engine.plan(input)
  const approval = engine.challenge(plan, 'simulation-batch')
  const add = await engine.execute(plan, engine.approve(approval, approval.text))
  assert.equal(add.status, 'Saved')
  const replay = await engine.execute(await engine.plan(input))
  assert.equal(replay.status, 'Unchanged')
  const recovery = await engine.rollbackPlan(input, add.id)
  const confirmation = engine.challenge(recovery, 'undo-simulation-batch')
  const undo = await engine.execute(recovery, engine.approve(confirmation, confirmation.text))
  assert.equal(undo.status, 'Saved')
  const snapshots = [add, replay, undo].map((receipt) => ledger.read(receipt.id))
  assert.deepEqual(snapshots, [add, replay, undo])
  assert.equal(sim.saves, 6)
  assert.equal(sim.blocked, 0)
  assert.equal(add.from, undo.current)
  assert.equal(add.current, replay.from)
  assert.equal(replay.current, undo.from)
  assert.equal(rowsKey(sim.rows), rowsKey(baseline()))
  const data = JSON.stringify(
    {
      kind: 'Redacted offline export. The temporary signed originals were validated before export.',
      liveSubmits: 0,
      restored: true,
      receipts: snapshots,
    },
    null,
    2
  )
  for (const secret of [
    input.account,
    input.zone,
    'preview.sandbox',
    '192.0.2.',
    ...input.changes.map((x) => x.after.value),
  ])
    assert.equal(data.includes(secret), false)
  console.log(
    snapshots.map((r) => [r.status, r.attempts, r.confirmed.length]),
    'redaction checked'
  )
} finally {
  await sim.close()
  rmSync(root, { recursive: true, force: true })
}
