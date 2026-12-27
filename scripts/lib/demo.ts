import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Simulator, sample, baseline } from './simulator.ts'
import { Ledger } from './ledger.ts'
import { requireSafe, rowsKey, review, nextRows } from './model.ts'
import { report } from './commands.ts'

export async function demo(headed: boolean) {
  const started = performance.now()
  const sim = await Simulator.start({ headed })
  const before = baseline(),
    input = sample()
  const temp = mkdtempSync(join(tmpdir(), 'xorek-demo-'))
  try {
    const engine = sim.engine(new Ledger(temp))
    const open = performance.now()
    const plan = await engine.plan(input)
    requireSafe(
      review(plan).operations.every((s) => s.action === 'write'),
      'DEMO_PLAN_FAILED'
    )
    const challenge = engine.challenge(plan, 'simulation-batch')
    const begin = performance.now()
    const applied = await engine.execute(plan, engine.approve(challenge, challenge.text))
    const done = performance.now()
    requireSafe(
      applied.status === 'Saved' &&
        applied.confirmed.length === 3 &&
        rowsKey(sim.rows) === rowsKey(input.changes.reduce(nextRows, before)),
      'DEMO_SAVE_FAILED'
    )
    const replay = await engine.execute(await engine.plan(input))
    requireSafe(replay.status === 'Unchanged' && sim.saves === 3, 'DEMO_REPLAY_FAILED')
    const rollback = await engine.rollbackPlan(input, applied.id)
    const undo = engine.challenge(rollback, 'simulation-undo')
    const reversed = await engine.execute(rollback, engine.approve(undo, undo.text))
    const restored = rowsKey(sim.rows) === rowsKey(before)
    requireSafe(
      reversed.status === 'Saved' && restored && Number(sim.saves) === 6 && !sim.blocked,
      'DEMO_ROLLBACK_FAILED'
    )
    return {
      environment: 'simulation',
      status: 'Verified',
      liveSubmits: 0,
      restored,
      coldMs: Math.round(open - started),
      planMs: Math.round(begin - open),
      applyMs: Math.round(done - begin),
      apply: report(applied),
      replay: report(replay),
      rollback: report(reversed),
      receiptLifetime: 'temporary demo only',
    }
  } finally {
    await sim.close()
    rmSync(temp, { recursive: true, force: true })
  }
}
