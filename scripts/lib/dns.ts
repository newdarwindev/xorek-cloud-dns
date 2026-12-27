import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { setTimeout as pause } from 'node:timers/promises'
import { hostname, panelRow, relative, requireSafe, supported, zoneSchema } from './model.ts'
import type { Row, Change } from './model.ts'
import { after, before, focus } from './model.ts'
const exec = promisify(execFile)
const RESOLVERS = ['1.1.1.1', '8.8.8.8']
type Answer = { value: string; ttl: number }
type Response = { status: string; aa: boolean; answers: Answer[] }
type Question = { name: string; type: string; expected: Row[]; absent: Row[]; exactSet?: boolean }
type Lookup = (
  server: string,
  fqdn: string,
  type: string,
  auth: boolean,
  timeout: number
) => Promise<Response>
// macOS dig 9.10 treats unknown mnemonic names as a second host and sends
// an A question. Numeric types work on both old and current clients.
const dnsType = (type: string) => (type === 'HTTPS' ? 'TYPE65' : type === 'SVCB' ? 'TYPE64' : type)
export type Observation = {
  server: string
  authoritative: boolean
  index: number
  type: string
  status: string
  count: number
  ttl: number[]
  valuesMatch: boolean
  ttlMatch: boolean
  ok: boolean
  ms: number
}
export type DnsResult = {
  status: 'Verified' | 'Pending'
  rounds: number
  ms: number
  nsAgreement: boolean
  nsDiscovery: { resolver: string; status: string; count: number }[]
  checks: Observation[]
}
export function txtBytes(s: string): string {
  // dig emits quoted chunks with decimal escapes for octets. Never strip bytes inside quotes.
  const bytes: number[] = []
  let i = 0,
    chunks = 0
  while (i < s.length) {
    if (/\s/.test(s[i])) {
      i++
      continue
    }
    requireSafe(s[i++] === '"', 'BAD_TXT_WIRE_VALUE')
    chunks++
    let closed = false
    while (i < s.length) {
      let ch = s[i++]
      if (ch === '"') {
        closed = true
        break
      }
      if (ch === '\\') {
        if (/^[0-9]{3}/.test(s.slice(i, i + 3))) {
          const n = Number(s.slice(i, i + 3))
          requireSafe(n < 256, 'BAD_TXT_ESCAPE')
          bytes.push(n)
          i += 3
          continue
        }
        requireSafe(i < s.length, 'BAD_TXT_ESCAPE')
        ch = s[i++]
      }
      requireSafe(ch.charCodeAt(0) < 128, 'UNESCAPED_NON_ASCII')
      bytes.push(ch.charCodeAt(0))
    }
    requireSafe(closed, 'UNCLOSED_TXT')
  }
  requireSafe(chunks, 'BAD_TXT_WIRE_VALUE')
  return Buffer.from(bytes).toString('hex')
}
export function parseDig(out: string, fqdn: string, type: string): Response {
  const questions = [...out.matchAll(/^;([^\s;]+)\s+IN\s+(\S+)\s*$/gm)]
  if (
    questions.length !== 1 ||
    questions[0][1].toLowerCase() !== fqdn.toLowerCase() ||
    ![type, dnsType(type)].includes(questions[0][2])
  ) {
    return {
      status: /timed out|no servers could be reached/i.test(out) ? 'TIMEOUT' : 'BAD_QUESTION',
      aa: false,
      answers: [],
    }
  }
  const rc =
    /status: ([A-Z0-9]+)/.exec(out)?.[1] ??
    (/timed out|no servers could be reached/i.test(out) ? 'TIMEOUT' : 'BAD_RESPONSE')
  const flags = /;; flags: ([^;]*);/.exec(out)?.[1].split(/\s+/) || []
  const aa = flags.includes('aa')
  const answers: Answer[] = []
  let cname = false
  for (const line of out.split(/\r?\n/)) {
    const record = /^(\S+)\s+(\d+)\s+IN\s+(\S+)\s+(.+)$/.exec(line)
    if (!record || record[1].toLowerCase() !== fqdn.toLowerCase()) continue
    if (record[3] === 'CNAME' && type !== 'CNAME') cname = true
    if (record[3] === type || record[3] === dnsType(type)) {
      const v = record[4]
      const value =
        type === 'TXT'
          ? txtBytes(v)
          : type === 'AAAA'
            ? new URL('http://[' + v.trim() + ']/').hostname.slice(1, -1)
            : v.toLowerCase().trim()
      answers.push({ value, ttl: Number(record[2]) })
    }
  }
  const status = flags.includes('tc')
    ? 'TRUNCATED'
    : rc !== 'NOERROR'
      ? rc
      : cname
        ? 'ALIAS'
        : answers.length
          ? 'ANSWER'
          : 'NODATA'
  return { status, aa, answers }
}
export const dig: Lookup = async (server, fqdn, type, auth, timeout) => {
  requireSafe(RESOLVERS.includes(server) || hostname(server), 'INVALID_NAMESERVER')
  requireSafe(
    /^[a-z0-9_-][a-z0-9_.-]*\.$/i.test(fqdn) && [...supported, 'NS', 'MX', 'HTTPS', 'SVCB'].includes(type),
    'INVALID_QUESTION'
  )
  try {
    const { stdout } = await exec(
      '/usr/bin/dig',
      [
        '@' + server,
        fqdn,
        dnsType(type),
        '+tries=1',
        '+time=3',
        auth ? '+norecurse' : '+recurse',
        '+noall',
        '+answer',
        '+comments',
        '+question',
      ],
      {
        env: { HOME: '/var/empty', LC_ALL: 'C' },
        timeout: Math.max(1, Math.min(timeout, 4500)),
        maxBuffer: 524288,
      }
    )
    return parseDig(stdout, fqdn, type)
  } catch (e) {
    const raw = e as { stdout?: string; killed?: boolean; code?: number }
    const status =
      raw.killed || raw.code === 9 || /timed out|no servers could be reached/i.test(raw.stdout ?? '')
        ? 'TIMEOUT'
        : 'ERROR'
    return { status, aa: false, answers: [] }
  }
}
function comparable(r: Row) {
  return r.type === 'TXT' ? Buffer.from(r.value).toString('hex') : r.value
}
export function match(q: Question, res: Response, auth: boolean) {
  const values = res.answers.map((a) => a.value)
  const acceptable =
    res.status === 'ANSWER' || (['NODATA', 'NXDOMAIN'].includes(res.status) && !q.expected.length)
  const valuesMatch =
    acceptable &&
    q.expected.every((r) => values.includes(comparable(r))) &&
    q.absent.every((r) => !values.includes(comparable(r))) &&
    (!q.exactSet || q.expected.length === values.length)
  const ttlMatch = q.expected.every((r) =>
    res.answers.some(
      (a) => a.value === comparable(r) && (auth ? a.ttl === r.ttl : a.ttl >= 0 && a.ttl <= r.ttl)
    )
  )
  return { valuesMatch, ttlMatch, ok: valuesMatch && ttlMatch && (!auth || res.aa) }
}
export function questions(changes: Change[], finalRows?: Row[]): Question[] {
  const map = new Map<string, Question>()
  for (const c of changes) {
    const { name, type } = focus(c)
    const k = name + ':' + type
    let q = map.get(k)
    if (!q) {
      q = {
        name,
        type,
        expected: finalRows?.filter((r) => r.name === name && r.type === type) || [],
        absent: [],
        exactSet: !!finalRows || type === 'CNAME',
      }
      map.set(k, q)
    }
    const old = before(c),
      dest = after(c)
    if (dest && !finalRows) q.expected.push(dest)
    if (old && old.value !== dest?.value) q.absent.push(old)
  }
  return Array.from(map.values())
}
export function withdrawnQuestions(route: string): Question[] {
  return ['CNAME', 'A', 'AAAA', 'HTTPS', 'SVCB'].map((type) => ({
    name: route,
    type,
    expected: [],
    absent: [],
    exactSet: true,
  }))
}
type DNSOptions = {
  lookup?: Lookup
  budgetMs?: number
  now?: () => number
  wait?: (n: number) => Promise<void>
  onRound?: (r: DnsResult) => void
  once?: boolean
}
export async function verifyDns(
  zone: string,
  work: Question[],
  options: DNSOptions = {}
): Promise<DnsResult> {
  zone = zoneSchema.parse(zone)
  requireSafe(work.length && work.length <= 100, 'DNS_SCOPE')
  for (const q of work) {
    relative(q.name, zone, true)
    requireSafe([...supported, 'HTTPS', 'SVCB', 'MX'].includes(q.type), 'UNKNOWN_DNS_TYPE')
    for (const r of [...q.expected, ...q.absent]) {
      requireSafe(r.name === q.name && r.type === q.type, 'QUESTION_SCOPE')
      panelRow(r, zone)
    }
  }
  const lookup = options.lookup || dig,
    now = options.now || Date.now
  const wait =
    options.wait ||
    (async (n: number) => {
      await pause(n)
    })
  const start = now(),
    budget = Math.max(1, Math.min(120000, options.budgetMs ?? 120000)),
    end = start + budget
  const remaining = () => Math.max(0, end - now())
  const call: Lookup = async (server, fqdn, type, auth, ms) => {
    const timeout = { status: 'TIMEOUT', aa: false, answers: [] }
    if (!ms) return timeout
    let timer: NodeJS.Timeout | undefined
    try {
      return await Promise.race([
        lookup(server, fqdn, type, auth, ms),
        new Promise<Response>((resolve) => {
          timer = setTimeout(() => resolve(timeout), ms)
        }),
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }
  let rounds = 0
  for (;;) {
    rounds++
    const ns = await Promise.all(RESOLVERS.map((s) => call(s, zone + '.', 'NS', false, remaining())))
    const sets = ns.map((r) =>
      [...new Set(r.answers.map((a) => a.value.replace(/\.$/, '')).filter(hostname))].sort()
    )
    const nsAgreement =
      sets[0].length > 0 &&
      JSON.stringify(sets[0]) === JSON.stringify(sets[1]) &&
      ns.every((r, i) => r.status === 'ANSWER' && r.answers.length === sets[i].length)
    const servers = [...new Set(sets.flat())]
    requireSafe(servers.length <= 20, 'NS_SCOPE')
    const todo = [
      ...servers.map((server) => ({ server, auth: true })),
      ...RESOLVERS.map((server) => ({ server, auth: false })),
    ].flatMap((s) => work.map((q, index) => ({ ...s, q, index })))
    const checks: Observation[] = []
    let at = 0
    const worker = async () => {
      while (at < todo.length) {
        const i = at++,
          { server, auth, q, index } = todo[i],
          from = now()
        const fqdn = (q.name === '@' ? '' : q.name + '.') + zone + '.'
        const response = await call(server, fqdn, q.type, auth, remaining())
        checks[i] = {
          server,
          authoritative: auth,
          index,
          type: q.type,
          status:
            auth && !response.aa && ['ANSWER', 'NXDOMAIN', 'NODATA'].includes(response.status)
              ? 'NOT_AUTHORITATIVE'
              : response.status,
          count: response.answers.length,
          ttl: response.answers.map((x) => x.ttl),
          ...match(q, response, auth),
          ms: now() - from,
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(16, todo.length) }, worker))
    const ok = nsAgreement && checks.length && checks.every((c) => c.ok)
    const result: DnsResult = {
      status: ok ? 'Verified' : 'Pending',
      rounds,
      ms: now() - start,
      nsAgreement,
      nsDiscovery: ns.map((r, i) => ({
        resolver: RESOLVERS[i],
        status: r.status,
        count: r.answers.length,
      })),
      checks,
    }
    options.onRound?.(result)
    if (ok || options.once || !remaining() || rounds > 20) return result
    const delay = Math.min([2000, 5000, 10000, 15000, 20000][Math.min(rounds - 1, 4)], remaining())
    await wait(delay)
    if (!remaining()) return { ...result, ms: now() - start }
  }
}
