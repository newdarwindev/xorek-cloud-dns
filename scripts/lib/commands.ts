import { parseArgs } from 'node:util'
import { requireSafe, Hold, before, after, review, supported, relative } from './model.ts'
import type { Input, Row, Plan, RecordInput } from './model.ts'
import type { Ledger, Receipt } from './ledger.ts'
import type { Interface } from 'node:readline/promises'
import type { Engine } from './engine.ts'
import type { XorekPanel } from './panel.ts'
import { createFile, privateJson } from './ledger.ts'
import { questions, verifyDns } from './dns.ts'
import { serviceSchema, services } from './service.ts'

export const help = [
  'xorek-dns · Xorek Cloud DNS in Playwright Firefox',
  '',
  '  login [FILE]                     Sign in directly in the isolated window',
  '  session [FILE]                   Keep one signed-in tab open for commands',
  '  list [FILE]                      Read all rows, including other record types',
  '  inspect NAME [FILE] [--editor]   Find an exact relative owner, optionally compare its editor',
  '  plan [FILE]                      Show a fresh preview (also the default for a file)',
  '  apply FILE --decision REF        Review and type a one-use approval at the terminal',
  '  rollback FILE --run ID           Preview undo of confirmed steps only',
  '              [--decision REF]     Review undo with a different decision',
  '  reconcile FILE --run ID          Check a result without resubmitting',
  '  receipt ID                       Verify and print a redacted receipt',
  '  verify [FILE] [--once]           Check authoritative DNS and two public resolvers',
  '                [--service FILE]   Also check TLS, sign-in, denial and existing sites',
  '  service [FILE] --service FILE    Run only the service checks',
  '  validate FILE                    Validate a private request offline',
  '  init --out NEWFILE               Copy the configured profile into a private blank request',
  '  demo [--headless]                Simulate three additions, replay and rollback offline',
  '  doctor                           Check local dependencies without signing in',
  '',
  'FILE is owner-only JSON. With no FILE, use ~/.config/xorek-cloud-dns/default.json.',
  'Use --out NEWFILE on list, inspect or plan for exact private data. No overwrite.',
  'Use --full only at a private terminal. Ordinary output hides names and values.',
  'In a session, type a command per line or exit. Quote paths containing spaces.',
  'Only apply and separately approved rollback can submit live changes.',
].join('\n')

export type Command = ReturnType<typeof parseCommand>
const verbs = [
  'login',
  'session',
  'list',
  'inspect',
  'plan',
  'apply',
  'rollback',
  'reconcile',
  'receipt',
  'verify',
  'service',
  'validate',
  'init',
  'demo',
  'doctor',
  'help',
  'version',
]
export function parseCommand(argv: string[]) {
  let parsed
  try {
    parsed = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: true,
      options: {
        help: { type: 'boolean', short: 'h' },
        version: { type: 'boolean', short: 'v' },
        run: { type: 'string' },
        decision: { type: 'string' },
        out: { type: 'string' },
        full: { type: 'boolean' },
        editor: { type: 'boolean' },
        once: { type: 'boolean' },
        service: { type: 'string' },
        headless: { type: 'boolean' },
      },
    })
  } catch {
    throw new Hold('INVALID_OPTIONS')
  }
  const { values: o, positionals: words } = parsed
  const verb = o.help
    ? 'help'
    : o.version
      ? 'version'
      : !words.length
        ? 'help'
        : verbs.includes(words[0])
          ? words.shift()!
          : words.length === 1 && words[0].endsWith('.json')
            ? 'plan'
            : 'invalid'
  if (verb === 'help' || verb === 'version')
    return { verb, options: o, file: undefined, name: undefined, id: undefined }
  requireSafe(verbs.includes(verb), 'UNKNOWN_COMMAND')
  const allowed: Record<string, string[]> = {
    out: ['init', 'list', 'inspect', 'plan', 'rollback'],
    full: ['list', 'inspect', 'plan', 'rollback'],
    editor: ['inspect'],
    run: ['rollback', 'reconcile'],
    decision: ['apply', 'rollback'],
    service: ['verify', 'service'],
    once: ['verify'],
    headless: ['demo'],
  }
  for (const [key, v] of Object.entries(o))
    requireSafe(v && allowed[key]?.includes(verb), 'UNEXPECTED_OPTION')
  const name = verb === 'inspect' ? words.shift() : undefined
  const id = verb === 'receipt' ? words.shift() : o.run
  const file = ['demo', 'doctor', 'receipt', 'init'].includes(verb) ? undefined : words.shift()
  requireSafe(!words.length, 'TOO_MANY_ARGUMENTS')
  if (verb === 'inspect') requireSafe(name, 'NAME_REQUIRED')
  if (['apply', 'rollback', 'reconcile', 'validate'].includes(verb))
    requireSafe(file, 'REQUEST_FILE_REQUIRED')
  if (['receipt', 'rollback', 'reconcile'].includes(verb)) requireSafe(id, 'RUN_ID_REQUIRED')
  if (verb === 'apply') requireSafe(o.decision, 'DECISION_REQUIRED')
  if (verb === 'init') requireSafe(o.out, 'PRIVATE_OUTPUT_REQUIRED')
  if (verb === 'service') requireSafe(o.service, 'SERVICE_SETTINGS_REQUIRED')
  requireSafe(!(o.out && o.full), 'CHOOSE_ONE_OUTPUT')
  requireSafe(!(o.decision && (o.full || o.out)), 'APPROVAL_USES_TERMINAL')
  return { verb, options: o, file, name, id }
}
export function splitLine(line: string) {
  const result: string[] = []
  const pattern = /(?:"([^"]+)"|'([^']+)'|([^\s'"]+))(?=\s|$)/gy
  let at = 0
  while (at < line.length) {
    if (/\s/.test(line[at])) {
      at++
      continue
    }
    pattern.lastIndex = at
    const match = pattern.exec(line)
    requireSafe(match, 'INVALID_QUOTING')
    result.push(match[1] ?? match[2] ?? match[3])
    at = pattern.lastIndex
  }
  return result
}
export const pretty = (x: unknown) => JSON.stringify(x, null, 2) + '\n'
function exportExact(c: Command, exact: unknown) {
  if (c.options.out) {
    try {
      createFile(c.options.out, pretty(exact))
    } catch {
      throw new Hold('PRIVATE_OUTPUT_EXISTS_OR_UNWRITABLE')
    }
  }
  if (c.options.full) requireSafe(process.stdout.isTTY, 'PRIVATE_TERMINAL_REQUIRED')
}
function maskRow(ledger: Ledger, row?: Row) {
  if (!row) return null
  return {
    type: row.type,
    ttl: row.ttl,
    owner: ledger.tag(row.name).slice(0, 12),
    row: ledger.tag(row).slice(0, 16),
  }
}
function summary(ledger: Ledger, plan: Plan) {
  return {
    purpose: plan.purpose,
    sourceRun: plan.parent,
    rows: plan.initial.length,
    state: ledger.state(plan.initial).slice(0, 16),
    steps: plan.steps.map((s) => ({
      index: s.index,
      op: s.change.op,
      action: s.action,
      issue: s.issue,
      before: maskRow(ledger, before(s.change)),
      after: maskRow(ledger, after(s.change)),
    })),
    recovery: plan.steps
      .filter((s) => s.action === 'write')
      .reverse()
      .map((s) => s.index),
  }
}
export function report(r: Receipt) {
  return {
    status: r.status,
    run: r.id,
    purpose: r.purpose,
    issue: r.issue,
    attempts: r.attempts,
    confirmed: r.confirmed,
    pending: r.pending?.index,
    recoveries: r.recoveries,
    publication: r.publication,
    updatedAt: r.updatedAt,
  }
}
function pendingNotice(ledger: Ledger, input: Input) {
  return ledger
    .forZone(input)
    .filter((x) => !!x.pending)
    .map((x) => x.id)
}
async function authorize(e: Engine, plan: Plan, decision: string, terminal: () => Interface) {
  requireSafe(process.stdin.isTTY && process.stdout.isTTY, 'PRIVATE_TERMINAL_REQUIRED')
  e.ledger.assertClear(plan.input)
  const challenge = e.challenge(plan, decision)
  process.stdout.write(
    '\nExact ' + plan.input.environment + ' review and reverse operations\n' + pretty(review(plan))
  )
  const rl = terminal()
  const typed = await rl
    .question('Type ' + challenge.text + ' within 5 minutes to confirm, or press Enter to cancel.\n> ', {
      signal: AbortSignal.timeout(300000),
    })
    .catch(() => '')
  return e.approve(challenge, typed)
}
export async function panelCommand(
  c: Command,
  input: Input,
  e: Engine,
  panel: XorekPanel,
  refresh: boolean,
  terminal: () => Interface
) {
  const t = performance.now()
  const { verb, id } = c
  const elapsed = () => Math.round(performance.now() - t)
  const ledger = e.ledger
  if (verb === 'reconcile')
    return { ...report(await e.reconcile(input, id!)), submittedNow: 0, elapsedMs: elapsed() }
  if (verb === 'login' || verb === 'list' || verb === 'inspect') {
    const target = verb === 'inspect' ? relative(c.name!, input.zone, true) : undefined
    const rows = await e.snapshot(input, refresh)
    const matched = target ? rows.filter((r) => r.name === target) : rows
    if (c.options.editor) {
      for (const [i, r] of matched.entries()) {
        if (i) requireSafe(ledger.state(await e.snapshot(input)) === ledger.state(rows), 'INSPECTION_DRIFT')
        await panel.inspect(input, r)
      }
      if (matched.length)
        requireSafe(ledger.state(await e.snapshot(input)) === ledger.state(rows), 'INSPECTION_DRIFT')
    }
    const info = {
      status: verb === 'login' ? 'SignedIn' : 'Read',
      accountMatch: true,
      zoneMatch: true,
      total: rows.length,
      matched: matched.length,
      editorChecks: c.options.editor ? matched.length : 0,
      state: ledger.state(rows).slice(0, 16),
      readMs: elapsed(),
      submits: 0,
    }
    if (verb === 'login') return info
    const exact = { ...info, zone: input.zone, records: matched }
    exportExact(c, exact)
    return c.options.full
      ? exact
      : { ...info, records: matched.map((r) => maskRow(ledger, r)), privateOutput: !!c.options.out }
  }
  requireSafe(['plan', 'apply', 'rollback'].includes(verb), 'PANEL_COMMAND_REQUIRED')
  const plan = verb === 'rollback' ? await e.rollbackPlan(input, id!) : await e.plan(input, refresh)
  const exact = review(plan),
    planMs = elapsed()
  const conflict = plan.steps.some((s) => s.action === 'conflict')
  const write = plan.steps.some((s) => s.action === 'write')
  const pending = pendingNotice(ledger, input)
  const preview = {
    status:
      conflict || pending.length ? 'Held' : write ? 'Preview' : plan.steps.length ? 'Unchanged' : 'Empty',
    planMs,
    submits: 0,
    ...(pending.length ? { pendingRuns: pending, issue: 'PENDING_RUN_RECONCILE_FIRST' } : {}),
  }
  if (!c.options.decision || conflict || pending.length) {
    exportExact(c, { ...preview, ...exact })
    return c.options.full
      ? { ...preview, ...exact }
      : { ...preview, ...summary(ledger, plan), privateOutput: !!c.options.out }
  }
  const approval = write ? await authorize(e, plan, c.options.decision, terminal) : undefined
  const start = performance.now()
  const receipt = await e.execute(plan, approval)
  return { ...report(receipt), planMs, applyMs: Math.round(performance.now() - start) }
}
export async function publicCommand(c: Command, input: Input, rows?: Row[]) {
  requireSafe(input.environment === 'live', 'NO_SIMULATION_NETWORK')
  const web = c.options.service ? serviceSchema.safeParse(privateJson(c.options.service)) : undefined
  requireSafe(!web || web.success, 'INVALID_SERVICE_SETTINGS')
  const set = rows?.filter(
    (r): r is RecordInput =>
      supported.some((t) => t === r.type) && r.name !== '*' && !r.name.startsWith('*.')
  )
  const work = set
    ? questions(
        set.map((r) => ({ op: 'create' as const, after: r })),
        set
      )
    : questions(input.changes)
  if (c.verb === 'verify') requireSafe(work.length > 0, 'RECORDS_REQUIRED')
  const [dns, checks] = await Promise.all([
    c.verb === 'verify' ? verifyDns(input.zone, work, { once: c.options.once }) : undefined,
    web?.success ? services(input.zone, web.data) : undefined,
  ])
  return {
    status: checks?.some((w) => !w.ok) ? 'CheckFailed' : (dns?.status ?? 'Verified'),
    source: rows ? 'panel' : c.verb === 'verify' ? 'request' : 'settings',
    excludedRows: set ? rows!.length - set.length : undefined,
    dns,
    services: checks,
    submits: 0,
  }
}
