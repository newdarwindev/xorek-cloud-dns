import { isIP } from 'node:net'
import { z } from 'zod'

export const VERSION = '1.0.0'
export const ORIGIN = 'https://my.xorek.cloud'
export const supported = ['TXT', 'CNAME', 'A', 'AAAA'] as const
export const TTL_LABELS = new Map<number, string>([
  [900, '15 minutes'],
  [3600, '1 hour'],
  [10800, '3 hours'],
  [21600, '6 hours'],
  [43200, '12 hours'],
  [86400, '1 day'],
])
export class Hold extends Error {
  constructor(code: string) {
    super(code)
    this.name = 'Hold'
  }
}
export function requireSafe(check: unknown, code: string): asserts check {
  if (!check) throw new Hold(code)
}
export function reason(e: unknown): string {
  return e instanceof Hold ? e.message : 'UNEXPECTED_ERROR'
}
export type Row = { name: string; type: string; value: string; ttl: number; priority?: string }
const validText = (s: string) => s.isWellFormed() && !/[\u0000-\u001f\u007f-\u009f]/u.test(s)
const ref = z
  .string()
  .min(2)
  .max(160)
  .refine(
    (x) =>
      x.trim() === x &&
      validText(x) &&
      !/^(unknown|none|n\/a|pending|hold|unverified|alias|example|tbd|fictional)\b/i.test(x)
  )
const ownerLabel = /^(?:_[a-z0-9_-]*[a-z0-9_]|_|[a-z0-9](?:[a-z0-9_-]*[a-z0-9])?)$/i
const hostLabel = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i
export function hostname(s: string): boolean {
  return (
    s.length <= 253 &&
    s.includes('.') &&
    !isIP(s) &&
    s.split('.').every((label) => label.length <= 63 && hostLabel.test(label)) &&
    !/^[0-9.]+$/.test(s)
  )
}
export const zoneSchema = z
  .string()
  .refine(hostname)
  .transform((s) => s.toLowerCase())
export function relative(s: string, zone: string, apex = false): string {
  const name = s.toLowerCase()
  if (name === '@' && apex) return '@'
  requireSafe(
    name.length + 1 + zone.length <= 253 &&
      name.split('.').every((x) => x.length <= 63 && ownerLabel.test(x)),
    'RELATIVE_NAME_REQUIRED'
  )
  requireSafe(!('.' + name + '.').includes('.' + zone + '.'), 'ZONE_SUFFIX_IN_RELATIVE_NAME')
  return name
}
export const rowSchema = z.strictObject({
  name: z.string().min(1).max(253),
  type: z.enum(supported),
  value: z.string().min(1).max(4096).refine(validText),
  ttl: z.number().int().min(1).max(2147483647),
})
export type RecordInput = z.infer<typeof rowSchema>
const transfer = z.strictObject({
  currentAgreement: ref,
  receivingAgreement: ref,
  continuity: ref,
  fallback: ref,
  acceptance: ref,
  acceptedAt: z.iso.datetime(),
  effectiveAt: z.iso.datetime(),
  audienceReview: ref,
})
const ownership = z.strictObject({
  decision: ref,
  ownerEvidence: ref,
  useEvidence: ref,
  continuity: ref,
  fallback: ref,
  disposition: z.enum(['preserve', 'transfer']),
  transfer: transfer.optional(),
})
const extras = { authority: ownership.optional(), bindingFor: z.string().optional() }
const create = z.strictObject({ op: z.literal('create'), after: rowSchema, ...extras })
const update = z.strictObject({ op: z.literal('update'), before: rowSchema, after: rowSchema, ...extras })
const remove = z.strictObject({ op: z.literal('delete'), before: rowSchema, ...extras })
export const changeSchema = z.discriminatedUnion('op', [create, update, remove])
export type Change = z.infer<typeof changeSchema>
export const inputSchema = z.strictObject({
  version: z.literal(1),
  environment: z.enum(['live', 'simulation']),
  account: ref,
  zone: zoneSchema,
  zoneId: z
    .string()
    .regex(/^[1-9][0-9]{0,18}$/)
    .optional(),
  changes: z.array(changeSchema).max(100).default([]),
  inspect: z.string().optional(),
  protectedNames: z.array(z.string()).max(500).optional(),
})
export type Input = z.infer<typeof inputSchema>
export type Purpose = 'apply' | 'rollback'
export type Step = {
  index: number
  change: Change
  action: 'unchanged' | 'write' | 'conflict'
  issue?: string
}
export type Plan = {
  input: Input
  initial: Row[]
  steps: Step[]
  purpose: Purpose
  parent?: string
}
export function before(c: Change) {
  return c.op === 'create' ? undefined : c.before
}
export function after(c: Change) {
  return c.op === 'delete' ? undefined : c.after
}
export function focus(c: Change) {
  return c.op === 'delete' ? c.before : c.after
}
export function rrKey(r: Row) {
  return JSON.stringify([r.name, r.type, r.value, r.ttl, r.priority ?? ''])
}
export function rowsKey(rows: Row[]) {
  return JSON.stringify(rows.map(rrKey).sort())
}
export function same(a: Row, b: Row) {
  return rrKey(a) === rrKey(b)
}
function canonicalIp(s: string) {
  return new URL('http://[' + s + ']/').hostname.slice(1, -1)
}
function canonicalTarget(s: string, zone: string) {
  const host = s.toLowerCase().slice(0, -1)
  requireSafe(s.endsWith('.') && hostname(host), 'ABSOLUTE_CNAME_REQUIRED')
  requireSafe(!('.' + host).includes('.' + zone + '.' + zone), 'DOUBLE_TARGET_SUFFIX')
  return host + '.'
}
function cleanRequested(r: RecordInput, zone: string): RecordInput {
  const name = relative(r.name, zone, true)
  let value = r.value
  requireSafe(TTL_LABELS.has(r.ttl), 'UNSUPPORTED_XOREK_TTL')
  if (r.type === 'TXT') requireSafe(Buffer.byteLength(value) <= 255, 'TXT_TOO_LONG_FOR_SINGLE_FIELD')
  if (r.type === 'CNAME') {
    value = canonicalTarget(value, zone)
    requireSafe(value !== (name === '@' ? zone : name + '.' + zone) + '.', 'CNAME_LOOP')
  }
  if (r.type === 'A') requireSafe(isIP(value) === 4, 'INVALID_IPV4')
  if (r.type === 'AAAA') {
    requireSafe(!value.includes('%') && isIP(value) === 6, 'INVALID_IPV6')
    value = canonicalIp(value)
  }
  return { name, type: r.type, value, ttl: r.ttl }
}
export function parseInput(raw: unknown): Input {
  const checked = inputSchema.safeParse(raw)
  requireSafe(checked.success, 'INVALID_REQUEST')
  const input = checked.data
  if (input.inspect !== undefined) input.inspect = relative(input.inspect, input.zone, true)
  if (input.protectedNames) {
    input.protectedNames = [...new Set(input.protectedNames.map((n) => relative(n, input.zone)))].sort()
  }
  for (const c of input.changes) {
    if (c.op !== 'create') c.before = cleanRequested(c.before, input.zone)
    if (c.op !== 'delete') c.after = cleanRequested(c.after, input.zone)
    if (c.op === 'update')
      requireSafe(
        c.before.name === c.after.name && c.before.type === c.after.type,
        'NO_IMPLICIT_RENAME_OR_TYPE_CHANGE'
      )
    if (c.bindingFor !== undefined) {
      requireSafe(focus(c).type === 'TXT', 'INVALID_BINDING')
      c.bindingFor = relative(c.bindingFor, input.zone, true)
      const inferred = inferredRoute(focus(c))
      requireSafe(!inferred || c.bindingFor === inferred, 'WRONG_BINDING_ROUTE')
    }
  }
  return input
}
// Original requests must remain usable for read-only reconciliation, even if policy changes.
export function checkProtections(input: Input, ...profiles: (Input | undefined)[]) {
  if (input.environment !== 'live') return
  for (const profile of profiles) {
    if (profile?.environment === 'live' && profile.zone === input.zone) {
      requireSafe(
        profile.protectedNames?.every((root) => input.protectedNames?.includes(root)) ?? true,
        'PROTECTED_NAMES_DROPPED'
      )
    }
  }
}
// Read-only unknown types and wildcard rows remain part of the snapshot. TXT is never trimmed.
export function panelRow(raw: Row, zone: string): Row {
  let name = raw.name.trim().toLowerCase()
  requireSafe(name.length > 0 && !name.endsWith('..'), 'BAD_PANEL_NAME')
  const absolute = name.endsWith('.')
  if (absolute) name = name.slice(0, -1)
  if (name === zone) name = '@'
  else if (name.endsWith('.' + zone)) name = name.slice(0, -zone.length - 1)
  else requireSafe(!absolute, 'OUTSIDE_ZONE')
  if (name.startsWith('*.')) relative(name.slice(2), zone)
  else if (name !== '*') relative(name, zone, true)
  const type = raw.type.trim().toUpperCase()
  requireSafe(
    /^[A-Z][A-Z0-9-]{0,15}$/.test(type) &&
      Number.isInteger(raw.ttl) &&
      raw.ttl >= 0 &&
      raw.ttl <= 2147483647 &&
      raw.value.length &&
      validText(raw.value),
    'INCOMPLETE_ROW'
  )
  let value = type === 'TXT' ? raw.value : raw.value.trim()
  if (type === 'CNAME') value = canonicalTarget(value.endsWith('.') ? value : value + '.', zone)
  if (type === 'A') requireSafe(isIP(value) === 4, 'INVALID_PANEL_A')
  if (type === 'AAAA') {
    requireSafe(isIP(value) === 6 && !value.includes('%'), 'INVALID_PANEL_AAAA')
    value = canonicalIp(value)
  }
  const priority = raw.priority?.trim()
  requireSafe(
    !priority || (!supported.some((t) => t === type) && validText(priority)),
    'UNEXPECTED_PRIORITY'
  )
  return { name, type, value, ttl: raw.ttl, ...(priority ? { priority } : {}) }
}
export function reverse(c: Change): Change {
  const extra = {
    ...(c.authority ? { authority: c.authority } : {}),
    ...(c.bindingFor ? { bindingFor: c.bindingFor } : {}),
  }
  if (c.op === 'update') return { op: 'update', before: c.after, after: c.before, ...extra }
  if (c.op === 'delete') return { op: 'create', after: c.before, ...extra }
  return { op: 'delete', before: c.after, ...extra }
}
function inferredRoute(r: Row): string | undefined {
  if (r.type !== 'TXT') return
  const m = /^_(openai-site-verification|cf-custom-hostname|acme-challenge|domainconnect)(?:\.(.*))?$/.exec(
    r.name
  )
  return m ? m[2] || '@' : undefined
}
export function routeToWithdraw(c: Change): string | undefined {
  if (c.op === 'create' || (c.op === 'update' && c.before.value === c.after.value)) return
  return inferredRoute(c.before) ?? c.bindingFor
}
export function authorityCheck(c: Change, now: number) {
  const a = c.authority
  requireSafe(a, 'OWNERSHIP_EVIDENCE_REQUIRED')
  requireSafe(
    ![a.ownerEvidence, a.useEvidence, a.decision, a.continuity, a.fallback].some((v) =>
      /\bfictional\b/i.test(v)
    ),
    'FICTIONAL_HANDOFF'
  )
  if (a.disposition === 'transfer') {
    const t = a.transfer
    requireSafe(
      t &&
        t.currentAgreement !== t.receivingAgreement &&
        Date.parse(t.acceptedAt) <= Date.parse(t.effectiveAt) &&
        Date.parse(t.effectiveAt) <= now &&
        !Object.values(t).some((v) => /\bfictional\b/i.test(v)),
      'TRANSFER_EVIDENCE_REQUIRED'
    )
  } else requireSafe(!a.transfer, 'AMBIGUOUS_TRANSFER')
}
function protect(input: Input, c: Change, rows: Row[]) {
  const { name, type } = focus(c)
  requireSafe(
    name !== '@' &&
      !/(^|\.)(mail|imap|pop|pop3|smtp|webmail|autodiscover|autoconfig|_dmarc|_domainkey|_mta-sts|_smtp|_submission|_imaps|_pop3s|ns[0-9]*)(\.|$)/.test(
        name
      ),
    'PROTECTED_OWNER'
  )
  if (input.environment === 'live') {
    requireSafe(input.protectedNames, 'PROTECTED_NAMES_MISSING')
    const owners = [name, c.bindingFor, inferredRoute(focus(c))]
    requireSafe(
      !input.protectedNames.some((root) =>
        owners.some((owner) => owner === root || owner?.endsWith('.' + root))
      ),
      'PROTECTED_SUBTREE'
    )
    requireSafe(
      ![before(c), after(c)].some((r) => r && /^(synthetic-|fixture-)/i.test(r.value)) &&
        !Object.values(c.authority ?? {}).some(
          (v) => typeof v === 'string' && /^(synthetic-|fixture-)/i.test(v)
        ),
      'SYNTHETIC_LIVE_VALUE'
    )
  }
  const fqdn = name + '.' + input.zone
  requireSafe(
    !rows.some(
      (r) =>
        (r.type === 'NS' && r.name !== '@' && (r.name === name || name.endsWith('.' + r.name))) ||
        (['NS', 'MX'].includes(r.type) &&
          [name, fqdn].includes(r.value.trim().split(/\s+/).at(-1)!.toLowerCase().replace(/\.$/, ''))) ||
        (r.name === name && ['MX', 'SOA', 'DS', 'DNSKEY', 'DNAME', 'SPF', 'SRV'].includes(r.type))
    ),
    'PROTECTED_USE'
  )
  requireSafe(
    type !== 'TXT' ||
      ![before(c), after(c)].some(
        (r) => r && /^\s*"?v=(spf1|dkim1|dmarc1|tlsrptv1|stsv1)\b/i.test(r.value)
      ),
    'MAIL_PROTECTED'
  )
  const route = routeToWithdraw(c)
  if (route)
    requireSafe(
      !rows.some((r) => r.name === route && ['CNAME', 'A', 'AAAA', 'HTTPS', 'SVCB'].includes(r.type)),
      'ROUTE_STILL_BOUND'
    )
}
export function nextRows(rows: Row[], change: Change): Row[] {
  const result = [...rows]
  const old = before(change),
    target = after(change)
  if (old) {
    const matches = rows.filter((r) => same(r, old))
    requireSafe(matches.length === 1, 'BEFORE_NOT_UNIQUE')
    result.splice(result.indexOf(matches[0]), 1)
  }
  if (target) result.push(target)
  return result
}
function preventLoop(rows: Row[], r: Row, zone: string) {
  const seen = new Set<string>()
  let current: Row | undefined = r
  while (current?.type === 'CNAME') {
    requireSafe(!seen.has(current.name), 'CNAME_LOOP')
    seen.add(current.name)
    const target: string = current.value
    if (!target.endsWith('.' + zone + '.')) return
    const name: string = target.slice(0, -zone.length - 2)
    current = rows.find((x) => x.type === 'CNAME' && x.name === name)
  }
}
function stepAction(input: Input, c: Change, rows: Row[], now: number): Step['action'] {
  const old = before(c),
    dest = after(c),
    { name, type } = focus(c)
  const here = rows.filter((r) => r.name === name)
  const set = here.filter((r) => r.type === type)
  requireSafe(new Set(here.map(rrKey)).size === here.length, 'DUPLICATE_ROW')
  const from = old && set.find((r) => same(r, old)),
    to = dest && set.find((r) => same(r, dest))
  if (type === 'CNAME') requireSafe(here.length <= 1 && here.length === set.length, 'CNAME_CONFLICT')
  else requireSafe(!here.some((r) => r.type === 'CNAME'), 'CNAME_CONFLICT')
  if (c.op === 'create' && to) return 'unchanged'
  if (c.op === 'update' && to && (!from || same(c.before, c.after))) return 'unchanged'
  if (c.op === 'delete' && !from && !set.length) return 'unchanged'
  if (c.op === 'delete' && !from && !set.some((r) => r.value === c.before.value)) return 'unchanged'
  if (old) requireSafe(from, 'STALE_BEFORE')
  authorityCheck(c, now)
  protect(input, c, rows)
  const peers = set.filter((r) => r !== from)
  if (dest) {
    requireSafe(!peers.some((r) => r.value === dest.value), 'VALUE_EXISTS_OR_TTL_DRIFT')
    requireSafe(type !== 'CNAME' || !peers.length, 'CNAME_CONFLICT')
    requireSafe(!peers.some((r) => r.ttl !== dest.ttl), 'SIBLING_TTL_CONFLICT')
    if (type === 'CNAME') preventLoop(nextRows(rows, c), dest, input.zone)
  }
  return 'write'
}
export function planFor(
  raw: Input,
  rows: Row[],
  purpose: Purpose = 'apply',
  parent?: string,
  now = Date.now()
): Plan {
  const input = parseInput(raw)
  const initial = rows.map((r) => panelRow(r, input.zone))
  let simulated = initial.slice()
  const touched = new Set<string>()
  const steps: Step[] = input.changes.map((change, index) => {
    try {
      const keys = [before(change), after(change)]
        .filter((r): r is RecordInput => !!r)
        .map((r) => JSON.stringify([r.name, r.type, r.type === 'CNAME' ? '' : r.value]))
      requireSafe(!keys.some((key) => touched.has(key)), 'OVERLAPPING_OPERATIONS')
      keys.forEach((key) => touched.add(key))
      const action = stepAction(input, change, simulated, now)
      if (action === 'write') simulated = nextRows(simulated, change)
      return { index, change, action }
    } catch (e) {
      if (!(e instanceof Hold)) throw e
      return { index, change, action: 'conflict', issue: e.message }
    }
  })
  return { input, initial, steps, purpose, ...(parent ? { parent } : {}) }
}
export function review(plan: Plan) {
  return {
    zone: plan.input.zone,
    zoneId: plan.input.zoneId,
    account: plan.input.account,
    purpose: plan.purpose,
    sourceRun: plan.parent,
    protectedNames: plan.input.protectedNames,
    operations: plan.steps.map((s) => ({
      index: s.index,
      action: s.action,
      hold: s.issue,
      op: s.change.op,
      before: before(s.change) ?? null,
      after: after(s.change) ?? null,
      evidence: s.change.authority,
      bindingFor: routeToWithdraw(s.change),
      current: plan.initial.filter((x) => x.name === focus(s.change).name),
    })),
    recovery: plan.steps
      .filter((s) => s.action === 'write')
      .reverse()
      .map((s) => reverse(s.change)),
    instructions:
      'Stop on uncertainty. Reconcile first. Undo confirmed operations only, in reverse order, after drift checks and separate approval. Withdraw routes before removing bindings.',
  }
}
