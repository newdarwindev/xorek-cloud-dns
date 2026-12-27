import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Simulator, baseline, sample } from '../scripts/lib/simulator.ts'
import type { Faults } from '../scripts/lib/simulator.ts'
import { Ledger } from '../scripts/lib/ledger.ts'
import { requireSafe, reason, rowsKey, nextRows, review } from '../scripts/lib/model.ts'

process.umask(0o077)
const trials = Number(process.argv[2] ?? 32)
requireSafe(Number.isSafeInteger(trials) && trials >= 1 && trials <= 200, 'BAD_TRIAL_COUNT')
const dir = mkdtempSync(join(tmpdir(), 'xorek-benchmark-'))
const now = () => performance.now()
const intervals = { list: [740, 1020], refresh: [1320, 1720], editor: [810, 1040], save: [520, 820] }
let seed = 42
const delay: Faults['delay'] = (kind) => {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
  const [minimum, maximum] = intervals[kind]
  return minimum + Math.floor((seed / 4294967296) * (maximum - minimum + 1))
}
const profile = { delay }
const at = new Date().toISOString()
const started = now()
let sim: Simulator | undefined
type Trial = {
  trial: number
  planMs?: number
  applyMs?: number
  replayMs?: number
  submits?: number
  replayed?: number
  issue?: string
}
const results: Trial[] = []
try {
  sim = await Simulator.start({ headed: true })
  const coldFirefoxMs = Math.round(now() - started)
  const before = now()
  await sim.reset(baseline(), profile)
  const ledger = new Ledger(dir)
  const input = sample()
  const expected = rowsKey(input.changes.reduce(nextRows, baseline()))
  let engine = sim.engine(ledger)
  const warmUp = await engine.plan(input, false)
  requireSafe(
    warmUp.steps.every((s) => s.action === 'write'),
    'BENCHMARK_WARMUP'
  )
  const firstListMs = Math.round(now() - before)
  const coldStartMs = coldFirefoxMs + firstListMs
  console.error(JSON.stringify({ at, coldFirefoxMs, firstListMs, coldStartMs, trials, intervals }))
  for (let iteration = 1; iteration <= trials; iteration++) {
    if (iteration > 1) await sim.reset(baseline(), profile)
    const r: Trial = { trial: iteration }
    engine = sim.engine(ledger)
    try {
      const t = now()
      const plan = await engine.plan(input)
      const display = review(plan)
      const challenge = engine.challenge(plan, 'benchmark-change')
      requireSafe(
        display.operations.length === 3 && display.operations.every((s) => s.action === 'write'),
        'BENCHMARK_PLAN'
      )
      r.planMs = Math.round(now() - t)
      const a = now()
      const receipt = await engine.execute(plan, engine.approve(challenge, challenge.text))
      r.applyMs = Math.round(now() - a)
      r.submits = sim.saves
      requireSafe(
        receipt.status === 'Saved' &&
          receipt.confirmed.length === 3 &&
          sim.saves === 3 &&
          rowsKey(sim.rows) === expected &&
          sim.blocked === 0,
        receipt.issue ?? 'BENCHMARK_SAVE'
      )
      const t2 = now()
      const replay = await engine.execute(await engine.plan(input, false))
      r.replayMs = Math.round(now() - t2)
      r.replayed = sim.saves - r.submits
      requireSafe(
        replay.status === 'Unchanged' && r.replayed === 0 && rowsKey(sim.rows) === expected,
        'BENCHMARK_REPLAY'
      )
    } catch (e) {
      r.issue = reason(e)
    }
    results.push(r)
    console.error(JSON.stringify(r))
    if (r.issue && results.filter((r) => r.issue).length >= 2) break
  }
  const stats = (key: 'planMs' | 'applyMs' | 'replayMs') => {
    const times = results
      .filter((r) => !r.issue)
      .map((r) => r[key]!)
      .sort((a, b) => a - b)
    const at = (q: number) => times[Math.ceil(times.length * q) - 1]
    const mid = Math.floor(times.length / 2)
    return {
      median: times.length % 2 === 0 ? (times[mid - 1] + times[mid]) / 2 : times[mid],
      p95: at(0.95),
      max: at(1),
    }
  }
  const report = {
    at,
    completedAt: new Date().toISOString(),
    mode: 'offline simulation',
    firefox: sim.context.browser()?.version(),
    headed: true,
    windows: sim.context.pages().length,
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    trials: results.length,
    failures: results.filter((r) => r.issue).length,
    coldFirefoxMs,
    firstListMs,
    coldStartMs,
    planMs: stats('planMs'),
    applyMs: stats('applyMs'),
    replayMs: stats('replayMs'),
    simulatedSubmits: results.reduce((sum, r) => sum + (r.submits ?? 0), 0),
    replaySubmits: results.reduce((sum, r) => sum + (r.replayed ?? 0), 0),
    liveSubmits: 0,
    delayRangeMs: intervals,
    seed: 42,
    quantile: 'nearest rank p95, median of middle pair',
    results,
  }
  console.log(JSON.stringify(report, null, 2))
  if (report.failures || report.trials !== trials || report.planMs.p95 > 3000 || report.applyMs.p95 > 20000)
    process.exitCode = 1
} finally {
  if (sim) await sim.close()
  rmSync(dir, { recursive: true, force: true })
}
