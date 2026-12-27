import { test, before, after } from 'node:test'
import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Simulator, baseline, sample as sampleRequest } from '../scripts/lib/simulator.ts'
import type { Faults } from '../scripts/lib/simulator.ts'
import { Ledger } from '../scripts/lib/ledger.ts'
import { rowsKey, nextRows, parseInput } from '../scripts/lib/model.ts'
import type { Input, Change, RecordInput, Row } from '../scripts/lib/model.ts'
import type { Engine } from '../scripts/lib/engine.ts'
import { listUrl } from '../scripts/lib/session.ts'

let sim: Simulator
before(async () => {
  sim = await Simulator.start()
})
after(async () => {
  if (sim) await sim.close()
})
const auth = sampleRequest().changes[0].authority
const sample: RecordInput = {
  type: 'TXT',
  name: '_token.lab',
  value: '  alpha  "quoted" \\text ☂  ',
  ttl: 900,
}
const sibling = { ...sample, value: 'existing sibling' }
const create = (after: RecordInput): Change => ({ op: 'create', after, authority: auth })
const request = (...changes: Change[]) => parseInput({ ...sampleRequest(), changes })
const single = () => request(create(sample))
async function setup(t: TestContext, rows = baseline(), faults: Faults = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'xorek-ui-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  await sim.reset(rows, faults)
  return sim.engine(new Ledger(dir))
}
async function apply(e: Engine, input: Input, initial = false) {
  const p = await e.plan(input, !initial)
  const c = e.challenge(p, 'authorized-simulation')
  return e.execute(p, e.approve(c, c.text))
}
test('Playwright Firefox runs the whole three-row case, verifies replay and rolls back only confirmed changes', async (t) => {
  const e = await setup(t)
  const request = sampleRequest()
  const r = await apply(e, request)
  assert.equal(r.status, 'Saved', r.issue)
  assert.deepEqual(r.confirmed, [0, 1, 2])
  assert.equal(sim.saves, 3)
  assert.equal(rowsKey(sim.rows), rowsKey(request.changes.reduce(nextRows, baseline())))
  const replay = await e.execute(await e.plan(request))
  assert.equal(replay.status, 'Unchanged')
  assert.equal(sim.saves, 3)
  const undo = await e.rollbackPlan(request, r.id)
  const c = e.challenge(undo, 'undo-simulation')
  const result = await e.execute(undo, e.approve(c, c.text))
  assert.equal(result.status, 'Saved', result.issue)
  assert.equal(sim.saves, 6)
  assert.equal(rowsKey(sim.rows), rowsKey(baseline()))
  assert.equal(sim.context.pages().length, 1)
  assert.equal(sim.blocked, 0)
})
test('exact TXT bytes survive creation, inspection, update and deletion without touching siblings', async (t) => {
  const base = [...baseline(), sibling]
  const e = await setup(t, base)
  assert.equal((await apply(e, single())).status, 'Saved')
  const current = await e.snapshot(single())
  const row = current.find((r) => r.name === sample.name && r.value === sample.value)!
  assert.deepEqual(await sim.panel.inspect(single(), row), sample)
  const second = { ...sample, value: ' a=b  \\  c "right" ' }
  const edit = request({ op: 'update', before: sample, after: second, authority: auth })
  const result = await apply(e, edit)
  assert.equal(result.status, 'Saved', result.issue)
  assert.equal((await e.execute(await e.plan(edit))).status, 'Unchanged')
  const remove = request({ op: 'delete', before: second, authority: auth })
  assert.equal((await apply(e, remove)).status, 'Saved')
  assert.equal((await e.execute(await e.plan(remove))).status, 'Unchanged')
  assert.equal(sim.saves, 3)
  assert.equal(rowsKey(sim.rows), rowsKey(base))
})
test('A and AAAA values and TTL-only edits use actual dropdown controls', async (t) => {
  const e = await setup(t)
  const ipv4: RecordInput = { name: 'lab', value: '192.0.2.73', type: 'A', ttl: 10800 }
  const ipv6: RecordInput = { name: 'lab', value: '2001:db8::2', type: 'AAAA', ttl: 21600 }
  assert.equal((await apply(e, request(create(ipv4), create(ipv6)))).status, 'Saved')
  const new4 = { ...ipv4, ttl: 43200 },
    new6 = { ...ipv6, value: '2001:db8::3', ttl: 86400 }
  const edits = request(
    { op: 'update', before: ipv4, after: new4, authority: auth },
    { op: 'update', before: ipv6, after: new6, authority: auth }
  )
  assert.equal((await apply(e, edits)).status, 'Saved')
  assert.equal(rowsKey(sim.rows), rowsKey([...baseline(), new4, new6]))
  assert.equal(sim.saves, 4)
})
test('native dropdown variants and browser confirmation also use one submission', async (t) => {
  const e = await setup(t, baseline(), { native: true, nativeDelete: true })
  assert.equal((await apply(e, single())).status, 'Saved')
  const remove = request({ op: 'delete', before: sample, authority: auth })
  const receipt = await apply(e, remove)
  assert.equal(receipt.status, 'Saved', receipt.issue)
  assert.equal(sim.saves, 2)
  assert.equal(rowsKey(sim.rows), rowsKey(baseline()))
})
test('all pages including MX priority and a truncated TXT value are reconciled before editing an earlier page', async (t) => {
  const mx: Row = { name: '@', type: 'MX', value: 'relay.example.net.', priority: '30', ttl: 3600 }
  const original = [sample, ...baseline(), mx, { ...sample, name: 'tail', value: 'final' }]
  const e = await setup(t, original, { pageSize: 2, truncated: sample.name })
  const found = await e.snapshot(sampleRequest(), false)
  assert.equal(rowsKey(found), rowsKey(original))
  assert.equal(sim.editorOpens, 1)
  assert.equal(sim.saves, 0)
  const replacement = { ...sample, value: 'replacement  value at first page' }
  const r = await apply(e, request({ op: 'update', before: sample, after: replacement, authority: auth }))
  assert.equal(r.status, 'Saved', r.issue)
  assert.equal(sim.saves, 1)
  assert.equal(rowsKey(sim.rows), rowsKey([replacement, ...original.slice(1)]))
})
test('duplicate, filtered, incomplete, wrong account, wrong zone and signed-out reads hold without submits', async (t) => {
  const cases: [Row[], Faults][] = [
    [baseline(), { account: 'different@example.invalid' }],
    [baseline(), { zone: 'another.example' }],
    [baseline(), { zoneId: '991' }],
    [baseline(), { expired: true }],
    [baseline(), { filter: 'lab' }],
    [baseline(), { brokenPager: true, pageSize: 1 }],
    [baseline(), { total: 3 }],
    [[sample, sample], {}],
  ]
  for (const [rows, f] of cases) {
    const e = await setup(t, rows, f)
    await assert.rejects(() => e.plan(single(), false))
    assert.equal(sim.saves, 0)
  }
})
test('mistyped fields, ambiguous buttons, wrong editor parent and an expired login abort before a save', async (t) => {
  for (const fault of [
    { mangle: true },
    { duplicateOk: true },
    { wrongEditor: true },
    { loginDuringForm: true },
  ]) {
    const e = await setup(t, baseline(), fault)
    const r = await apply(e, single())
    assert.equal(r.status, 'Held', JSON.stringify(fault))
    assert.equal(r.attempts, 0)
    assert.equal(sim.saves, 0)
  }
})
test('pre-existing form data is compared before filling an edit', async (t) => {
  const e = await setup(t, [...baseline(), sample], { staleForm: '"different"' }),
    after = { ...sample, ttl: 3600 }
  const r = await apply(e, request({ op: 'update', before: sample, after, authority: auth }))
  assert.equal(r.issue, 'STALE_FORM')
  assert.equal(sim.saves, 0)
})
test('changed account, expired login and intervening record changes after preview cause zero submits', async (t) => {
  for (const kind of ['account', 'login', 'concurrent']) {
    const e = await setup(t)
    const p = await e.plan(single()),
      c = e.challenge(p, 'reviewed-1')
    if (kind === 'account') sim.faults.account = 'other@example.invalid'
    if (kind === 'login') sim.faults.expired = true
    if (kind === 'concurrent') sim.rows.push(sibling)
    const r = await e.execute(p, e.approve(c, c.text))
    assert.equal(r.status, 'Held', kind)
    assert.equal(sim.saves, 0)
  }
})
test('stale lists after a save are reread without duplicating the submission', async (t) => {
  const e = await setup(t, baseline(), { lagReads: 2 })
  const r = await apply(e, single())
  assert.equal(r.status, 'Saved', r.issue)
  assert.equal(r.recoveries, 1)
  assert.equal(sim.saves, 1)
  assert.equal(r.publication, 'SimulatedMatch')
})
test('lost response following a real simulated click is recovered from the exact rowset', async (t) => {
  const e = await setup(t, baseline(), { lostReply: true })
  const r = await apply(e, single())
  assert.equal(r.status, 'Saved', r.issue)
  assert.equal(r.recoveries, 1)
  assert.equal(r.attempts, 1)
  assert.equal(sim.saves, 1)
})
test('partial success and uncertain results cannot cause replay and can only reconcile on exact recovery', async (t) => {
  const e = await setup(t, baseline(), { ignoreAttempt: 2 })
  const input = sampleRequest()
  const r = await apply(e, input)
  assert.equal(r.status, 'Pending')
  assert.deepEqual(r.confirmed, [0])
  assert.equal(r.pending?.index, 1)
  assert.equal((await apply(e, input)).issue, 'PENDING_RUN_RECONCILE_FIRST')
  assert.equal((await e.reconcile(input, r.id)).issue, 'NO_CONFIRMED_SAVE')
  assert.equal(sim.saves, 2)
  sim.rows = nextRows(sim.rows, input.changes[1])
  const recovered = await e.reconcile(input, r.id)
  assert.equal(recovered.status, 'Partial')
  assert.deepEqual(recovered.confirmed, [0, 1])
  assert.equal(sim.saves, 2)
})
test('simulator rejects a live profile and all destinations outside the test origin', async (t) => {
  await setup(t)
  await assert.rejects(
    () => Simulator.start({ input: { ...sampleRequest(), environment: 'live' } }),
    /NO_LIVE_FIXTURES/
  )
  assert.ok(new URL(listUrl(sampleRequest())).hostname.endsWith('.invalid'))
  await assert.rejects(() => sim.page.goto('https://another.invalid/unexpected', { timeout: 3000 }))
  assert.equal(sim.blocked, 1)
  assert.equal(sim.saves, 0)
})
