import test from 'node:test'
import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import {
  mkdtempSync,
  statSync,
  rmSync,
  readFileSync,
  writeFileSync,
  chmodSync,
  symlinkSync,
  unlinkSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { Engine } from '../scripts/lib/engine.ts'
import type { Panel } from '../scripts/lib/engine.ts'
import { Ledger, privateRead, privateJson, createFile } from '../scripts/lib/ledger.ts'
import { sample, baseline } from '../scripts/lib/simulator.ts'
import { Hold, nextRows, rowsKey, planFor, reverse } from '../scripts/lib/model.ts'
import type { Change, Row, Input, Plan } from '../scripts/lib/model.ts'

class Mock implements Panel {
  environment = 'simulation' as const
  rows = baseline()
  clicks = 0
  failBefore = 0
  lost = 0
  drop = 0
  duplicate = false
  beforeClick?: () => void
  onClick?: (index: number) => void
  onRead?: () => void
  async read() {
    this.onRead?.()
    return structuredClone(this.rows)
  }
  async commit(_: Input, change: Change, _current: Row[], attempt: () => void) {
    if (this.clicks + 1 === this.failBefore) throw new Hold('STALE_FORM')
    this.beforeClick?.()
    attempt()
    this.clicks++
    this.onClick?.(this.clicks)
    if (this.clicks !== this.drop) this.rows = nextRows(this.rows, change)
    if (this.duplicate) attempt()
    if (this.clicks === this.lost) throw new Error('sensitive error that should not be copied')
  }
}
const extra: Row = { name: 'external', type: 'A', value: '192.0.2.57', ttl: 900 }
const approve = (e: Engine, p: Plan, id = 'approve-01') => {
  const c = e.challenge(p, id)
  return e.approve(c, c.text)
}
function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'xorek-engine-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const panel = new Mock(),
    ledger = new Ledger(dir),
    input = sample()
  const state = { now: Date.now(), withdrawn: true, probes: 0 }
  const e = new Engine(panel, ledger, {
    delays: [0, 0],
    now: () => state.now,
    probe: async () => {
      state.probes++
      return 'Verified'
    },
    withdrawn: async () => state.withdrawn,
  })
  return { e, panel, ledger, input, state, dir }
}
test('preview cannot write, even when invalid work appears after a valid change', async (t) => {
  const { e, panel, input } = setup(t)
  const p = await e.plan(input)
  assert.equal((await e.execute(p)).issue, 'APPROVAL_REQUIRED')
  const bad = structuredClone(input)
  delete bad.changes[1].authority
  const conflict = await e.plan(bad)
  assert.throws(() => e.challenge(conflict, 'review'), /CONFLICT/)
  assert.equal((await e.execute(conflict)).issue, 'CONFLICT')
  assert.equal(panel.clicks, 0)
})
test('stale and declined challenges, copied approvals and decision placeholders cannot submit', async (t) => {
  const { e, panel, input, state } = setup(t)
  const p = await e.plan(input)
  assert.throws(() => e.challenge(p, 'pending'), /DECISION_REQUIRED/)
  const c = e.challenge(p, 'ref-1')
  assert.throws(() => e.approve(c, c.text + ' '), /DECLINED/)
  assert.throws(() => e.approve(c, c.text), /DECLINED/)
  const valid = approve(e, p)
  assert.equal((await e.execute(p, { ...valid })).issue, 'APPROVAL_REQUIRED')
  state.now += 300001
  assert.equal((await e.execute(p, valid)).issue, 'STALE_APPROVAL')
  assert.equal(panel.clicks, 0)
})
test('expiry at field readback prevents the very first click', async (t) => {
  const { e, panel, input, state } = setup(t)
  const p = await e.plan(input)
  panel.beforeClick = () => {
    state.now += 300001
  }
  const r = await e.execute(p, approve(e, p))
  assert.equal(r.issue, 'STALE_APPROVAL')
  assert.equal(r.attempts, 0)
  assert.equal(panel.clicks, 0)
})
test('approval binds rows, decision, account, zone, zone ID, operations and purpose', async (t) => {
  const { e, panel, input } = setup(t)
  const p = await e.plan(input)
  for (const patch of [
    { account: 'other@example.invalid' },
    { zone: 'other.example' },
    { zoneId: '999' },
    { changes: input.changes.slice(1) },
  ]) {
    const other = await e.plan({ ...input, ...patch })
    assert.equal((await e.execute(other, approve(e, p))).issue, 'STALE_APPROVAL')
  }
  const other = planFor(input, [...p.initial, extra])
  assert.equal((await e.execute(other, approve(e, p))).issue, 'STALE_APPROVAL')
  const modified = structuredClone(p)
  modified.steps[1].action = 'unchanged'
  assert.equal((await e.execute(modified, approve(e, p))).issue, 'PLAN_CHANGED')
  await assert.rejects(() => e.plan({ ...input, environment: 'live' }), /ENVIRONMENT_MISMATCH/)
  assert.equal(panel.clicks, 0)
})
test('changed zone or competing writer blocks every affected operation', async (t) => {
  const { e, panel, input, ledger } = setup(t)
  const p = await e.plan(input)
  const release = ledger.lock(input)
  assert.equal((await e.execute(p, approve(e, p))).issue, 'ZONE_LOCKED')
  release()
  panel.rows.push(extra)
  const r = await e.execute(p, approve(e, p))
  assert.equal(r.issue, 'CONCURRENT_CHANGE')
  assert.equal(r.attempts, 0)
  assert.equal(panel.clicks, 0)
})
test('every attempt is durably pending before browser submission, and approvals are single-use', async (t) => {
  const { e, panel, input, ledger } = setup(t)
  const p = await e.plan(input),
    a = approve(e, p)
  const witnessed: number[] = []
  panel.onClick = (n) => {
    const saved = ledger.forZone(input).find((r) => r.pending)
    if (saved?.attempts === n && saved.pending?.index === n - 1) witnessed.push(n)
  }
  const r = await e.execute(p, a)
  assert.deepEqual(witnessed, [1, 2, 3])
  assert.equal(r.status, 'Saved')
  assert.equal((await e.execute(p, a)).issue, 'APPROVAL_REQUIRED')
  assert.equal((await e.execute(await e.plan(input))).status, 'Unchanged')
  assert.equal(panel.clicks, 3)
})
test('lost response recovers by exact zone state and probes once, never clicking twice', async (t) => {
  const { e, panel, input, state } = setup(t)
  panel.lost = 2
  const p = await e.plan(input)
  const r = await e.execute(p, approve(e, p))
  assert.equal(r.status, 'Saved')
  assert.equal(r.recoveries, 1)
  assert.equal(state.probes, 1)
  assert.equal(panel.clicks, 3)
  assert.deepEqual(r.confirmed, [0, 1, 2])
  assert.equal(JSON.stringify(r).includes('sensitive error'), false)
})
test('ambiguous save survives restart, blocks fresh submissions, and reconciles on exact evidence only', async (t) => {
  const { e, panel, input, state, dir } = setup(t)
  panel.lost = panel.drop = 1
  const p = await e.plan(input)
  const r = await e.execute(p, approve(e, p))
  assert.equal(r.status, 'Pending')
  const resumed = new Engine(panel, new Ledger(dir), {
    probe: async () => {
      state.probes++
      return 'Verified'
    },
  })
  assert.equal((await resumed.execute(p, approve(resumed, p))).issue, 'PENDING_RUN_RECONCILE_FIRST')
  assert.equal((await resumed.reconcile(input, r.id)).issue, 'NO_CONFIRMED_SAVE')
  await assert.rejects(() => resumed.rollbackPlan(input, r.id), /ROLLBACK_UNCONFIRMED/)
  panel.rows.push(extra)
  assert.equal((await resumed.reconcile(input, r.id)).issue, 'AMBIGUOUS_DRIFT')
  panel.rows = nextRows(baseline(), input.changes[0])
  const reconciled = await resumed.reconcile(input, r.id)
  assert.equal(reconciled.status, 'Partial')
  assert.deepEqual(reconciled.confirmed, [0])
  assert.equal(panel.clicks, 1)
  const plan = await resumed.plan(input)
  assert.deepEqual(
    plan.steps.map((x) => x.action),
    ['unchanged', 'write', 'write']
  )
  assert.equal((await resumed.execute(plan, approve(resumed, plan))).status, 'Saved')
  assert.equal(panel.clicks, 3)
})
test('concurrent unrelated change after submit prevents automatic attribution and replay', async (t) => {
  const { e, panel, input } = setup(t)
  panel.onClick = () => panel.rows.push(extra)
  const plan = await e.plan(input)
  const r = await e.execute(plan, approve(e, plan))
  assert.equal(r.status, 'Pending')
  assert.equal(r.confirmed.length, 0)
  assert.equal((await e.reconcile(input, r.id)).issue, 'AMBIGUOUS_DRIFT')
  assert.equal(panel.clicks, 1)
})
test('partial success rolls back only confirmed additions, preserving a pre-existing sibling', async (t) => {
  const { e, panel, input } = setup(t)
  panel.rows = nextRows(panel.rows, input.changes[0])
  const keep = structuredClone(panel.rows)
  panel.failBefore = 2
  const p = await e.plan(input)
  const r = await e.execute(p, approve(e, p))
  assert.equal(r.status, 'Partial')
  assert.deepEqual(r.confirmed, [1])
  panel.failBefore = 0
  const undo = await e.rollbackPlan(input, r.id)
  assert.equal(undo.steps.length, 1)
  assert.deepEqual(undo.steps[0].change, reverse(input.changes[1]))
  assert.equal((await e.execute(undo, approve(e, undo))).issue, 'SEPARATE_ROLLBACK_DECISION_REQUIRED')
  assert.equal(panel.clicks, 1)
  assert.equal((await e.execute(undo, approve(e, undo, 'undo-02'))).status, 'Saved')
  assert.equal(rowsKey(panel.rows), rowsKey(keep))
  await assert.rejects(() => e.rollbackPlan(input, r.id), /ALREADY_REVERSED/)
})
test('successful rollback requires the original request and no intervening drift', async (t) => {
  const { e, panel, input } = setup(t)
  const p = await e.plan(input),
    r = await e.execute(p, approve(e, p))
  await assert.rejects(
    () => e.rollbackPlan({ ...input, changes: input.changes.slice(1) }, r.id),
    /RUN_REQUEST_MISMATCH/
  )
  panel.rows.push(extra)
  await assert.rejects(() => e.rollbackPlan(input, r.id), /ROLLBACK_DRIFT/)
  await assert.rejects(() => e.reconcile(input, r.id), /DRIFT/)
  const fake = planFor(
    { ...input, changes: input.changes.map(reverse).reverse() },
    panel.rows,
    'rollback',
    r.id
  )
  assert.equal((await e.execute(fake, approve(e, fake, 'undo-03'))).issue, 'UNSCOPED_ROLLBACK')
  assert.equal(panel.clicks, 3)
})
test('rollback stops after withdrawing route until public DNS confirms withdrawal, then resumes only bindings', async (t) => {
  const { e, panel, input, state } = setup(t)
  const p = await e.plan(input),
    r = await e.execute(p, approve(e, p))
  state.withdrawn = false
  const back = await e.rollbackPlan(input, r.id)
  const partial = await e.execute(back, approve(e, back, 'undo-04'))
  assert.equal(partial.status, 'Partial')
  assert.equal(partial.issue, 'ROUTE_WITHDRAWAL_PENDING')
  assert.deepEqual(partial.confirmed, [0])
  assert.equal(panel.clicks, 4)
  assert.equal(panel.rows.filter((r) => r.type === 'TXT').length, 2)
  state.withdrawn = true
  const rest = await e.rollbackPlan(input, r.id)
  assert.equal(rest.steps.length, 2)
  assert.equal((await e.execute(rest, approve(e, rest, 'undo-05'))).status, 'Saved')
  assert.equal(panel.clicks, 6)
  assert.equal(rowsKey(panel.rows), rowsKey(baseline()))
})
test('lost rollback confirmation uses the original private request, not a free-form inverse', async (t) => {
  const { e, panel, input } = setup(t)
  const p = await e.plan(input),
    r = await e.execute(p, approve(e, p))
  panel.drop = panel.lost = 4
  const undo = await e.rollbackPlan(input, r.id)
  const u = await e.execute(undo, approve(e, undo, 'undo-06'))
  assert.equal(u.status, 'Pending')
  panel.rows = nextRows(panel.rows, undo.steps[0].change)
  const recovered = await e.reconcile(input, u.id)
  assert.deepEqual(recovered.confirmed, [0])
  assert.equal((await e.rollbackPlan(input, r.id)).steps.length, 2)
  assert.equal(panel.clicks, 4)
})
test('redacted receipts reject tampering and are never silently rekeyed', async (t) => {
  const { e, input, ledger, dir } = setup(t)
  const p = await e.plan(input),
    r = await e.execute(p, approve(e, p))
  const path = ledger.path(r.id)
  assert.equal(statSync(path).mode & 0o777, 0o600)
  const text = readFileSync(path, 'utf8')
  for (const v of [
    input.account,
    input.zone,
    'synthetic-',
    'preview.sandbox',
    '192.0.2.',
    input.zoneId!,
    'approve-01',
  ])
    assert.ok(!text.includes(v))
  assert.deepEqual(ledger.read(r.id), r)
  writeFileSync(path, text.replace('"Saved"', '"Held"'))
  assert.throws(() => ledger.read(r.id), /RECEIPT_INVALID/)
  assert.throws(() => ledger.path('../other'), /INVALID_RUN_ID/)
  unlinkSync(join(dir, '.receipt-key'))
  assert.throws(() => new Ledger(dir), /RECEIPT_KEY_MISSING/)
})
test('private JSON requires an owner-only regular file and exclusive output', (t) => {
  const { dir } = setup(t)
  const file = join(dir, 'request'),
    link = join(dir, 'symlink')
  createFile(file, '{"scope":"demo"}')
  assert.deepEqual(privateJson(file), { scope: 'demo' })
  assert.throws(() => createFile(file, '{}'))
  symlinkSync(file, link)
  assert.throws(() => privateJson(link), /INVALID_PRIVATE_JSON/)
  chmodSync(file, 0o644)
  assert.throws(() => privateRead(file), /PRIVATE_FILE_REQUIRED/)
})
test('reconciliation respects a live writer and reclaims an orphan lock only with the right request', async (t) => {
  const { dir, input, e, panel, ledger } = setup(t)
  panel.drop = panel.lost = 1
  const p = await e.plan(input),
    r = await e.execute(p, approve(e, p))
  const release = ledger.lock(input)
  await assert.rejects(() => e.reconcile(input, r.id), /ZONE_LOCKED/)
  release()
  const src = new URL('../scripts/lib/ledger.ts', import.meta.url).href
  const child = spawnSync(process.execPath, [
    '--input-type=module',
    '-e',
    'import {Ledger} from ' +
      JSON.stringify(src) +
      '; new Ledger(process.argv[1]).lock(JSON.parse(process.argv[2]))',
    dir,
    JSON.stringify(input),
  ])
  assert.equal(child.status, 0)
  assert.throws(() => ledger.lock(input), /ZONE_LOCKED/)
  await assert.rejects(() => e.reconcile({ ...input, changes: [] }, r.id), /RUN_REQUEST_MISMATCH/)
  assert.throws(() => ledger.lock(input), /ZONE_LOCKED/)
  panel.rows = nextRows(panel.rows, input.changes[0])
  assert.equal((await e.reconcile(input, r.id)).status, 'Partial')
  ledger.lock(input)()
  assert.equal(panel.clicks, 1)
})
