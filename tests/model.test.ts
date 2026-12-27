import test from 'node:test'
import assert from 'node:assert/strict'
import {
  parseInput,
  checkProtections,
  panelRow,
  planFor,
  review,
  reverse,
  rowsKey,
  nextRows,
  TTL_LABELS,
  Hold,
} from '../scripts/lib/model.ts'
import type { Input, Change, Row, RecordInput } from '../scripts/lib/model.ts'
import { parseTxt, displayValue, decodeRow, formRow } from '../scripts/lib/display.ts'
import { sample, baseline } from '../scripts/lib/simulator.ts'

const auth = sample().changes[0].authority!
const row: RecordInput = { name: 'lab', type: 'TXT', value: ' separate  value ', ttl: 3600 }
const ip: RecordInput = { name: 'lab', type: 'A', value: '192.0.2.6', ttl: 3600 }
const alias: RecordInput = { name: 'lab', type: 'CNAME', value: 'service.example.net.', ttl: 3600 }
const change = (after: RecordInput): Change => ({ op: 'create', after, authority: auth })
const input = (...changes: Change[]): Input => ({ ...sample(), changes })
const step = (c: Change, rows: Row[] = []) => planFor(input(c), rows).steps[0]
const hold = (code: string) => (e: unknown) => e instanceof Hold && e.message === code

test('sample simulation previews three additions, exact inverse, replay and protected rows', () => {
  const plan = planFor(sample(), baseline())
  assert.deepEqual(
    plan.steps.map((s) => s.action),
    ['write', 'write', 'write']
  )
  const initial = baseline(),
    saved = sample().changes.reduce(nextRows, initial)
  assert.equal(saved.length, 5)
  assert.equal(rowsKey(saved.slice(0, 2)), rowsKey(initial))
  assert.ok(planFor(sample(), saved).steps.every((s) => s.action === 'unchanged'))
  const result = review(plan)
  assert.equal(result.recovery[0].op, 'delete')
  assert.equal(rowsKey(result.recovery.reduce(nextRows, saved)), rowsKey(initial))
})
test('live sample and its bindings cannot be rehearsed, including renamed test values', () => {
  const input = { ...sample(), environment: 'live' as const, protectedNames: ['PREVIEW.sandbox'] }
  const saved = input.changes.reduce(nextRows, baseline())
  assert.ok(planFor(input, baseline()).steps.every((s) => s.issue === 'PROTECTED_SUBTREE'))
  assert.ok(planFor(input, saved).steps.every((s) => s.action === 'unchanged'))
  assert.ok(
    planFor({ ...input, changes: input.changes.map(reverse) }, saved).steps.every(
      (s) => s.issue === 'PROTECTED_SUBTREE'
    )
  )
  const wrongZone = { ...input, protectedNames: [], zone: 'other.example' }
  assert.equal(planFor(wrongZone, []).steps[0].issue, 'SYNTHETIC_LIVE_VALUE')
})
test('protected names cover descendants and custom bindings while preserving unrelated siblings', () => {
  const base = { ...sample(), environment: 'live' as const }
  const proof = { ...auth, ownerEvidence: 'owner-review', useEvidence: 'use-review' }
  const create = { op: 'create' as const, authority: proof, after: row }
  const request = parseInput({
    ...base,
    protectedNames: ['Lab', 'lab'],
    changes: [
      create,
      { ...create, after: { ...row, name: 'child.lab' } },
      { ...create, bindingFor: 'lab', after: { ...row, name: '_custom' } },
      { ...create, after: { ...row, name: 'mylab' } },
    ],
  })
  assert.deepEqual(request.protectedNames, ['lab'])
  assert.deepEqual(
    planFor(request, []).steps.map((s) => s.issue ?? s.action),
    ['PROTECTED_SUBTREE', 'PROTECTED_SUBTREE', 'PROTECTED_SUBTREE', 'write']
  )
  assert.equal(planFor({ ...base, changes: [create] }, []).steps[0].issue, 'PROTECTED_NAMES_MISSING')
  assert.throws(() => parseInput({ ...base, protectedNames: ['*.lab'] }), hold('RELATIVE_NAME_REQUIRED'))
  assert.throws(
    () => parseInput({ ...base, protectedNames: ['lab.example.test'] }),
    hold('ZONE_SUFFIX_IN_RELATIVE_NAME')
  )
})
test('separate live requests cannot drop protections from an active or default profile for this zone', () => {
  const request = { ...sample(), environment: 'live' as const, protectedNames: ['legacy'] }
  const active = { ...request, protectedNames: ['other'] }
  assert.throws(() => checkProtections(request, active), hold('PROTECTED_NAMES_DROPPED'))
  assert.throws(() => checkProtections(request, undefined, active), hold('PROTECTED_NAMES_DROPPED'))
  checkProtections(request, { ...active, zone: 'other.example' })
  checkProtections({ ...request, protectedNames: ['legacy', 'other'] }, request, active)
})
test('strict input rejects additional live toggles, unsupported records and ambiguous edits', () => {
  for (const fields of [
    { apply: true },
    { extra: {} },
    { zoneId: '1&elid=2' },
    { version: 2 },
    { zone: 'one' },
    { zone: '127.0.0.1' },
    { account: 'unknown' },
    { environment: 'prod' },
    { changes: [{ op: 'delete', before: { ...row, type: 'CAA' } }] },
    { changes: [{ op: 'update', before: row, after: { ...row, name: 'different' } }] },
  ])
    assert.throws(() => parseInput({ ...sample(), ...fields }), Hold)
})
test('owner labels are relative, bounded and cannot include wildcard or doubled zone', () => {
  for (const name of [
    '',
    'a..b',
    'a.',
    'a.example.test',
    'x.example.test.example.test',
    '*.wild',
    'c'.repeat(64),
    '_a. a',
    '-a',
    'example.?',
    'http://abc',
    '@.lab',
    'a；b',
  ])
    assert.throws(() => parseInput(input(change({ ...row, name }))), Hold)
  assert.equal(step(change({ ...row, name: '_Test.SITE' })).action, 'write')
  assert.throws(() => panelRow({ ...row, name: 'x.outside.org.' }, 'example.test'), hold('OUTSIDE_ZONE'))
  assert.equal(panelRow({ ...row, name: 'x.example.test.' }, 'example.test').name, 'x')
})
test('CNAMEs require absolute targets, normalize the panel, prevent direct and indirect loops', () => {
  for (const value of [
    'bare',
    'example.org',
    'lab.example.test.',
    'foo.example.test.example.test.',
    'example.org..',
    '1.2.3.4.',
    'https://example.org.',
    '_service.example.org.',
  ])
    assert.throws(() => parseInput(input(change({ ...alias, value }))), Hold)
  assert.equal(step(change(alias), [{ ...alias, value: 'Service.Example.Net' }]).action, 'unchanged')
  assert.equal(
    step(change({ ...alias, value: 'second.example.test.' }), [
      { ...alias, name: 'second', value: 'lab.example.test.' },
    ]).issue,
    'CNAME_LOOP'
  )
  assert.equal(displayValue(alias), 'service.example.net')
})
test('CNAME coexistence, duplicate copies and unexpected TTL drift are held', () => {
  assert.equal(step(change(alias), [row]).issue, 'CNAME_CONFLICT')
  assert.equal(step(change(row), [alias]).issue, 'CNAME_CONFLICT')
  assert.equal(step(change(alias), [{ ...alias, value: 'elsewhere.org.' }]).issue, 'CNAME_CONFLICT')
  assert.equal(step(change(row), [row, row]).issue, 'DUPLICATE_ROW')
  assert.equal(step(change(row), [{ ...row, ttl: 900 }]).issue, 'VALUE_EXISTS_OR_TTL_DRIFT')
  assert.equal(step(change(row), [{ ...row, value: 'peer', ttl: 900 }]).issue, 'SIBLING_TTL_CONFLICT')
})
test('all observed TTL labels round-trip, unsupported TTLs fail before opening an editor', () => {
  for (const [ttl, label] of TTL_LABELS) {
    assert.deepEqual(formRow(row.name, 'TXT', displayValue(row), label, sample().zone), { ...row, ttl })
    assert.equal(step(change({ ...row, ttl })).action, 'write')
  }
  for (const ttl of [0, 1, 60, 300, 3601, 3600.5, 604800, -1, 2 ** 32])
    assert.throws(() => parseInput(input(change({ ...row, ttl }))), Hold)
})
test('IPv4 and IPv6 are validated and IPv6 replay compares canonical notation', () => {
  for (const value of ['127.1', '01.002.1.1', '999.0.0.1', '::1', '192.0.2.4 '])
    assert.throws(() => parseInput(input(change({ ...ip, value }))), hold('INVALID_IPV4'))
  assert.throws(
    () => parseInput(input(change({ ...ip, type: 'AAAA', value: 'fe80::1%lo0' }))),
    hold('INVALID_IPV6')
  )
  assert.equal(
    step(change({ ...ip, type: 'AAAA', value: '2001:db8::1' }), [
      { ...ip, type: 'AAAA', value: '2001:0db8:0:0::1' },
    ]).action,
    'unchanged'
  )
})
test('TXT display is byte-preserving including spaces, escapes, Unicode and quoted chunks', () => {
  for (const value of [
    '  many   spaces  ',
    'a"b\\c',
    '\\123.',
    'a=b;c/v2',
    'Ελλάδα · თბილისი 🌎',
    'e\u0301',
    'é',
    '</script>',
  ]) {
    const input = { ...row, value }
    assert.equal(parseTxt(displayValue(input)), value)
    assert.deepEqual(decodeRow({ ...row, value: displayValue(input) }, sample().zone), input)
  }
  assert.equal(parseTxt('"a " "b\\032c"'), 'a b c')
  assert.equal(parseTxt('"\\195\\169"'), 'é')
  for (const v of ['raw', '"unclosed', '"\\999"', '"\\255"', '"a" missing', '"\\'])
    assert.throws(() => parseTxt(v), Hold)
  assert.throws(
    () => parseInput(input(change({ ...row, value: 'é'.repeat(128) }))),
    hold('TXT_TOO_LONG_FOR_SINGLE_FIELD')
  )
  assert.throws(() => parseInput(input(change({ ...row, value: 'value\n' }))), Hold)
  assert.equal(step(change(row), [{ ...row, value: row.value.trim() }]).action, 'write')
})
test('updates and deletes preserve siblings, rollback inverts only specific rows', () => {
  const peer = { ...row, value: 'peer' }
  const editing: Change = {
    op: 'update',
    before: row,
    after: { ...row, value: 'replacement' },
    authority: auth,
  }
  const removing: Change = { op: 'delete', before: row, authority: auth }
  for (const c of [editing, removing]) {
    const start = [row, peer]
    assert.equal(step(c, start).action, 'write')
    const end = nextRows(start, c)
    assert.ok(end.includes(peer))
    assert.equal(step(c, end).action, 'unchanged')
    assert.equal(rowsKey(nextRows(end, reverse(c))), rowsKey(start))
    assert.equal(step(c, [{ ...row, ttl: 900 }]).issue, 'STALE_BEFORE')
  }
  assert.equal(step(editing, [row, editing.after]).issue, 'VALUE_EXISTS_OR_TTL_DRIFT')
  assert.equal(planFor(input(editing, removing), [row]).steps[1].issue, 'OVERLAPPING_OPERATIONS')
})
test('owner and adjacent routing uses are protected even if a proposed row is absent', () => {
  for (const name of ['@', 'mail', 'smtp', 'webmail.legacy', 'x._domainkey', '_dmarc', 'ns2', '_mta-sts'])
    assert.equal(step(change({ ...row, name })).issue, 'PROTECTED_OWNER')
  for (const value of ['v=spf1 -all', 'v=DKIM1; k=rsa', 'v=DMARC1; p=none'])
    assert.equal(step(change({ ...row, value })).issue, 'MAIL_PROTECTED')
  for (const type of ['NS', 'MX'])
    assert.equal(
      step(change(ip), [{ name: '@', type, ttl: 900, value: 'lab.example.test.' }]).issue,
      'PROTECTED_USE'
    )
  assert.equal(
    step(change({ ...ip, name: 'sub.lab' }), [{ name: 'lab', type: 'NS', value: 'ns.example.', ttl: 900 }])
      .issue,
    'PROTECTED_USE'
  )
  assert.notEqual(
    rowsKey([{ ...ip, type: 'MX', priority: '1' }]),
    rowsKey([{ ...ip, type: 'MX', priority: '2' }])
  )
})
test('ownership evidence is required, transfers require both owners and effective dated acceptance', () => {
  assert.equal(step({ op: 'create', after: row }).issue, 'OWNERSHIP_EVIDENCE_REQUIRED')
  assert.equal(
    step({ ...change(row), authority: { ...auth, ownerEvidence: 'handoff fictional' } }).issue,
    'FICTIONAL_HANDOFF'
  )
  const authority = { ...auth, disposition: 'transfer' as const }
  const transfer = {
    currentAgreement: 'from-1',
    receivingAgreement: 'to-2',
    continuity: 'continuous-3',
    fallback: 'restore-4',
    acceptance: 'accept-5',
    acceptedAt: '2025-01-01T00:00:00Z',
    effectiveAt: '2025-01-02T00:00:00Z',
    audienceReview: 'new-review-6',
  }
  assert.equal(step({ ...change(row), authority }).issue, 'TRANSFER_EVIDENCE_REQUIRED')
  const c = { ...change(row), authority: { ...authority, transfer } }
  assert.equal(step(c).action, 'write')
  for (const fields of [
    { receivingAgreement: 'from-1' },
    { effectiveAt: '2099-01-01T00:00:00Z' },
    { acceptedAt: '2025-01-03T00:00:00Z' },
  ])
    assert.equal(
      step({ ...c, authority: { ...authority, transfer: { ...transfer, ...fields } } }).issue,
      'TRANSFER_EVIDENCE_REQUIRED'
    )
})
test('bindings can only be removed after associated routes, including custom names', () => {
  const binding = { ...row, name: '_openai-site-verification.lab' }
  const c: Change = { op: 'delete', before: binding, authority: auth }
  assert.equal(step(c, [ip, binding]).issue, 'ROUTE_STILL_BOUND')
  assert.equal(
    step({ ...c, before: { ...row, name: '_other' }, bindingFor: 'lab' }, [ip, { ...row, name: '_other' }])
      .issue,
    'ROUTE_STILL_BOUND'
  )
  assert.throws(() => parseInput(input({ ...c, bindingFor: 'other' })), hold('WRONG_BINDING_ROUTE'))
  assert.equal(
    step({ op: 'update', before: binding, after: { ...binding, ttl: 900 }, authority: auth }, [ip, binding])
      .action,
    'write'
  )
  assert.deepEqual(
    planFor(input({ op: 'delete', before: ip, authority: auth }, c), [ip, binding]).steps.map(
      (s) => s.action
    ),
    ['write', 'write']
  )
})
