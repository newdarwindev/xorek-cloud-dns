import assert from 'node:assert/strict'
const base = new URL('../scripts/lib/', import.meta.url)
const { planFor, parseInput, review, rowsKey, nextRows, TTL_LABELS } = await import(
  new URL('model.ts', base)
)
const { displayValue, parseTxt } = await import(new URL('display.ts', base))
const { questions, match } = await import(new URL('dns.ts', base))
const at = new Date().toISOString()
let seed = 314159
const random = (n) => {
  seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
  return Math.floor((n * seed) / 4294967296)
}
const pick = (arr) => arr[random(arr.length)]
const alphabet = Array.from('  qwerty=+/.:#%?↗🔥⭐é AABBCE\"\\"012345бвёძნ')
const txt = () => Array.from({ length: 1 + random(40) }, () => pick(alphabet)).join('')
const proof = {
  decision: 'generated-case',
  ownerEvidence: 'local-ownership-check',
  useEvidence: 'local-preservation',
  continuity: 'retained-uses',
  fallback: 'reverse-ops',
  disposition: 'preserve',
}
const zone = 'dispatch.example'
const envelope = {
  environment: 'simulation',
  version: 1,
  zone,
  zoneId: '33333',
  account: 'test@example.invalid',
}
const mix = ['TXT', 'A', 'AAAA', 'CNAME']
const types = ['create', 'update', 'delete']
const ttls = Array.from(TTL_LABELS.keys())
const make = (name, type, i) => ({
  name,
  type,
  ttl: pick(ttls),
  value:
    type === 'TXT'
      ? i + '- ' + txt()
      : type === 'A'
        ? '192.0.2.' + (1 + (i % 220))
        : type === 'AAAA'
          ? '2001:db8::' + (i + 1).toString(16)
          : 'service-' + i + '.example.net.',
})
const count = { TXT: 0, A: 0, AAAA: 0, CNAME: 0, create: 0, update: 0, delete: 0, ttlOnly: 0, siblings: 0 }
const batches = 1000
let total = 0
for (let i = 0; i < batches; i++) {
  const original = [
    { name: '@', type: 'A', value: '192.0.2.2', ttl: 3600 },
    { name: 'legacy', type: 'A', value: '192.0.2.7', ttl: 900 },
    { name: '@', type: 'MX', priority: '20', value: 'relay.example.net.', ttl: 3600 },
  ]
  const changes = []
  const n = 1 + random(12)
  for (let j = 0; j < n; j++) {
    const name = 'case-' + j + '.lab',
      op = pick(types),
      type = pick(mix)
    const a = make(name, type, 2 * j + 1),
      b = make(name, type, 2 * j + 2)
    if (op !== 'create') original.push(a)
    if (op === 'update' && random(3) === 0) {
      b.value = a.value
      b.ttl = pick(ttls.filter((t) => t !== a.ttl))
      count.ttlOnly++
    }
    if (type === 'TXT' && a.value !== b.value && random(2) === 1) {
      b.ttl = a.ttl
      original.push({ ...a, value: 'stable ' + j + ' ' + txt() })
      count.siblings++
    }
    if (type === 'TXT') {
      assert.equal(parseTxt(displayValue(a)), a.value)
      assert.equal(parseTxt(displayValue(b)), b.value)
    }
    changes.push({
      op,
      authority: proof,
      ...(op !== 'create' ? { before: a } : {}),
      ...(op !== 'delete' ? { after: b } : {}),
    })
    count[type]++
    count[op]++
    total++
  }
  const input = parseInput({ ...envelope, changes })
  const plan = planFor(input, original)
  assert.ok(plan.steps.every((s) => s.action === 'write'))
  const expected = input.changes.reduce(nextRows, original)
  const replay = planFor(input, [...expected].reverse())
  assert.ok(replay.steps.every((s) => s.action === 'unchanged'))
  const undo = planFor({ ...input, changes: review(plan).recovery }, expected)
  assert.ok(undo.steps.every((s) => s.action === 'write'))
  assert.equal(rowsKey(undo.input.changes.reduce(nextRows, expected)), rowsKey(original))
  for (const q of questions(input.changes, expected)) {
    const answers = q.expected.map((e) => ({
      value: e.type === 'TXT' ? Buffer.from(e.value).toString('hex') : e.value,
      ttl: e.ttl,
    }))
    assert.ok(match(q, { status: answers.length ? 'ANSWER' : 'NODATA', aa: true, answers }, true).ok)
  }
}
const summary = {
  at,
  seed: 314159,
  batches,
  total,
  count,
  check: 'all steps permitted, exact rerun no-ops, inverse restores original zone, matching synthetic DNS',
  failed: 0,
  network: false,
  submits: 0,
}
console.log(summary)
