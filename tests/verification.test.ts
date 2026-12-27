import test from 'node:test'
import assert from 'node:assert/strict'
import { parseDig, txtBytes, verifyDns, match, questions, withdrawnQuestions } from '../scripts/lib/dns.ts'
import { services } from '../scripts/lib/service.ts'
import type { Service, WebResult } from '../scripts/lib/service.ts'
import { sample } from '../scripts/lib/simulator.ts'
import { nextRows } from '../scripts/lib/model.ts'
import type { Change, RecordInput } from '../scripts/lib/model.ts'

const fqdn = 'test.example.org.'
const raw = (type: string, answers: string, status = 'NOERROR', flags = 'qr aa') =>
  ';; ->>HEADER<<- opcode: QUERY, status: ' +
  status +
  ', id: 4\n;; flags: ' +
  flags +
  '; QUERY: 1\n;' +
  fqdn +
  ' IN ' +
  type +
  '\n' +
  answers +
  '\n'
const answer = (type: string, value: string) => fqdn + ' 3600 IN ' + type + ' ' + value
const a: RecordInput = { name: 'test', value: '192.0.2.12', type: 'A', ttl: 3600 }
const work = questions([{ op: 'create', after: a }])
const lookup = async (_s: string, _q: string, type: string, auth: boolean) =>
  type === 'NS'
    ? {
        aa: false,
        status: 'ANSWER',
        answers: [
          { ttl: 300, value: 'ns1.example.net.' },
          { ttl: 300, value: 'ns2.example.net.' },
        ],
      }
    : { aa: auth, status: 'ANSWER', answers: [{ ttl: auth ? 3600 : 1770, value: a.value }] }

test('dig parser separates empty, missing, truncated, alias, timeout and positive responses', () => {
  assert.equal(parseDig(raw('A', ''), fqdn, 'A').status, 'NODATA')
  assert.equal(parseDig(raw('A', '', 'NXDOMAIN'), fqdn, 'A').status, 'NXDOMAIN')
  assert.equal(parseDig(raw('A', '', undefined, 'qr tc'), fqdn, 'A').status, 'TRUNCATED')
  assert.equal(parseDig(raw('A', answer('CNAME', 'other.example.org.')), fqdn, 'A').status, 'ALIAS')
  assert.equal(
    parseDig(';; connection timed out; no servers could be reached', fqdn, 'A').status,
    'TIMEOUT'
  )
  const value = parseDig(raw('A', answer('A', a.value)), fqdn, 'A')
  assert.equal(value.status, 'ANSWER')
  assert.ok(value.aa)
  assert.deepEqual(value.answers, [{ ttl: 3600, value: a.value }])
})
test('wrong questions and numeric unknown types can never produce a false route withdrawal', () => {
  for (const [q, t] of [
    ['TYPE64', 'SVCB'],
    ['TYPE65', 'HTTPS'],
  ]) {
    const r = parseDig(raw(q, answer(q, '\\# 4 0000')), fqdn, t)
    assert.equal(r.status, 'ANSWER')
    const question = withdrawnQuestions('test').find((w) => w.type === t)!
    assert.equal(match(question, r, true).ok, false)
    assert.equal(match(question, parseDig(raw('A', ''), fqdn, t), true).ok, false)
    assert.equal(match(question, parseDig(raw(q, ''), fqdn, t), true).ok, true)
    assert.equal(parseDig(raw(q, ''), 'other.example.org.', t).status, 'BAD_QUESTION')
  }
})
test('wire TXT chunks and octal-looking decimal escapes preserve byte identity', () => {
  const txt = '" a " "b\\032c\\195\\169"'
  const expected = Buffer.from(' a b cé').toString('hex')
  assert.equal(txtBytes(txt), expected)
  assert.equal(parseDig(raw('TXT', answer('TXT', txt)), fqdn, 'TXT').answers[0].value, expected)
  assert.throws(() => txtBytes('"unclosed'), /UNCLOSED_TXT/)
  assert.throws(() => txtBytes('"\\999"'), /BAD_TXT_ESCAPE/)
})
test('authority must answer directly at exact TTL, recursive cache lifetimes may count down', () => {
  for (const [aa, ttl, auth, ok] of [
    [true, 3600, true, true],
    [false, 3600, true, false],
    [true, 900, true, false],
    [false, 900, false, true],
    [false, 3601, false, false],
  ] as const)
    assert.equal(match(work[0], { aa, status: 'ANSWER', answers: [{ ttl, value: a.value }] }, auth).ok, ok)
})
test('expected remaining siblings are verified, including deletes and TTL-only edits', () => {
  const peer = { ...a, value: '192.0.2.13' }
  const remove: Change = { op: 'delete', before: a }
  const q = questions([remove], nextRows([a, peer], remove))[0]
  const result = (values: string[]) =>
    match(q, { aa: true, status: 'ANSWER', answers: values.map((value) => ({ value, ttl: 3600 })) }, true)
  assert.ok(result([peer.value]).ok)
  assert.ok(!result([a.value, peer.value]).ok)
  assert.ok(!result([]).ok)
  const ttl = questions([{ op: 'update', before: a, after: { ...a, ttl: 900 } }])[0]
  assert.equal(ttl.absent.length, 0)
  assert.equal(ttl.expected[0].ttl, 900)
  const p = sample()
  assert.equal(questions(p.changes).length, 3)
})
test('consensus checks reach each authority plus both public resolvers and redact record contents', async () => {
  const res = await verifyDns('example.org', work, { lookup, once: true })
  assert.equal(res.status, 'Verified')
  assert.equal(res.checks.length, 4)
  assert.equal(res.checks.filter((c) => c.authoritative).length, 2)
  assert.equal(res.nsAgreement, true)
  assert.ok(!JSON.stringify(res).includes(a.value))
})
test('disagreeing nameservers, no authoritative bit or one failing resolver prevent success', async () => {
  for (const kind of ['mismatch', 'aa', 'timeout']) {
    const r = await verifyDns('example.org', work, {
      once: true,
      lookup: async (s, q, t, auth) => {
        const answer = await lookup(s, q, t, auth)
        if (kind === 'mismatch' && t === 'NS' && s === '1.1.1.1') answer.answers.pop()
        if (kind === 'aa' && auth) answer.aa = false
        if (kind === 'timeout' && t !== 'NS' && s === '8.8.8.8')
          return { aa: false, status: 'TIMEOUT', answers: [] }
        return answer
      },
    })
    assert.equal(r.status, 'Pending', kind)
    if (kind === 'aa') assert.ok(r.checks.some((c) => c.status === 'NOT_AUTHORITATIVE'))
  }
})
test('backoff runs to exactly two minutes before reporting Pending, with no DNS busy loop', async () => {
  let elapsed = 0
  const gaps: number[] = []
  const data = await verifyDns('example.org', work, {
    now: () => elapsed,
    wait: async (ms) => {
      elapsed += ms
      gaps.push(ms)
    },
    lookup: async (s, q, t, auth) =>
      t === 'NS' ? lookup(s, q, t, auth) : { aa: auth, status: 'NXDOMAIN', answers: [] },
  })
  assert.equal(data.ms, 120000)
  assert.equal(data.status, 'Pending')
  assert.deepEqual(gaps.slice(0, 3), [2000, 5000, 10000])
  assert.ok(data.rounds <= 10)
})
test('service checks require actual sign-in form, correct redirects, anonymous denial and intact independent sites', async () => {
  const s: Service = {
    host: 'preview.example.org',
    signInPath: '/sign-in',
    title: 'Expected sign-in',
    denialPath: '/status',
    denialStatus: 401,
    existing: [
      { host: 'example.org', path: '/', expectedTitle: 'Stable' },
      { host: 'legacy.example.org', path: '/', expectedBody: 'OK' },
    ],
    readOnly: { path: '/public', marker: 'Approved marker' },
  }
  const html = (body: string, code = 200, location?: string): WebResult => ({
    code,
    location,
    body,
    type: 'text/html',
  })
  const reference: Record<string, WebResult> = {
    'http://preview.example.org/': html('', 301, 'https://preview.example.org/'),
    'https://preview.example.org/': html('', 303, '/sign-in'),
    'https://preview.example.org/sign-in': html(
      '<title>Expected sign-in</title><form><button type="submit"></button></form>'
    ),
    'https://preview.example.org/status': html('', 401),
    'https://example.org/': html('<title>Stable</title>'),
    'https://legacy.example.org/': html('OK'),
    'https://preview.example.org/public': html('Approved marker'),
  }
  const good = await services(
    'example.org',
    s,
    async (url) => reference[url],
    async () => true
  )
  assert.ok(good.length === 8 && good.every((c) => c.ok))
  const altered: Record<string, WebResult> = {
    ...reference,
    'https://preview.example.org/': html('', 302, 'https://unrelated.example/'),
    'https://preview.example.org/sign-in': html('<title>Expected sign-in</title>'),
    'https://preview.example.org/status': html('pass', 200),
  }
  const bad = await services(
    'example.org',
    s,
    async (url) => altered[url],
    async () => false
  )
  assert.deepEqual(
    bad.filter((c) => !c.ok).map((c) => c.check),
    ['tls-hostname', 'https-sign-in-route', 'expected-sign-in', 'anonymous-denial']
  )
  await assert.rejects(() => services('example.org', { ...s, host: 'another.org' }), /SERVICE_OUTSIDE_ZONE/)
})
