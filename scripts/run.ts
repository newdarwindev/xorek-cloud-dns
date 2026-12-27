#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline/promises'
import type { Interface } from 'node:readline/promises'
import { parseInput, checkProtections, requireSafe, reason, Hold, VERSION } from './lib/model.ts'
import type { Input } from './lib/model.ts'
import { Ledger, privateJson, createFile } from './lib/ledger.ts'
import { help, parseCommand, splitLine, pretty, panelCommand, publicCommand } from './lib/commands.ts'
import type { Command } from './lib/commands.ts'
import type { Opened } from './lib/session.ts'
import type { XorekPanel } from './lib/panel.ts'
import type { Engine } from './lib/engine.ts'

process.umask(0o077)
const defaultFile = join(homedir(), '.config', 'xorek-cloud-dns', 'default.json')
let rl: Interface | undefined,
  active: Opened | undefined,
  panel: XorekPanel | undefined,
  engine: Engine | undefined
let profile: Input | undefined,
  consoleMode = false
const print = (x: unknown) => process.stdout.write(typeof x === 'string' ? x + '\n' : pretty(x))
const terminal = () => {
  requireSafe(process.stdin.isTTY && process.stdout.isTTY, 'INTERACTIVE_TERMINAL_REQUIRED')
  rl ??= createInterface({ input: process.stdin, output: process.stdout, historySize: 0, terminal: true })
  return rl
}
function profileFrom(path: string) {
  requireSafe(existsSync(path), path === defaultFile ? 'DEFAULT_PROFILE_MISSING' : 'REQUEST_NOT_FOUND')
  return parseInput(privateJson(path))
}
function profileFor(c: Command) {
  if (c.file) {
    const request = profileFrom(c.file)
    if (request.environment === 'live' && ['apply', 'plan', 'rollback', 'validate'].includes(c.verb)) {
      checkProtections(request, profile, existsSync(defaultFile) ? profileFrom(defaultFile) : undefined)
    }
    return request
  }
  if (profile) return { ...profile, changes: [] }
  return profileFrom(defaultFile)
}
function checkScope(input: Input) {
  if (!profile) return
  requireSafe(
    input.environment === profile.environment &&
      input.zoneId === profile.zoneId &&
      input.zone === profile.zone &&
      input.account === profile.account,
    'SESSION_SCOPE_CHANGED'
  )
}
async function connect(input: Input, interactive: boolean) {
  checkScope(input)
  if (active) return
  requireSafe(input.environment === 'live', 'SIMULATION_ONLY_USE_DEMO')
  // Do not print browser protocol debug output, screenshots or traces.
  requireSafe(
    !process.env.PWDEBUG && !/\b(?:pw|playwright)\b|\*/i.test(process.env.DEBUG ?? ''),
    'TURN_OFF_BROWSER_DEBUG'
  )
  const [{ openLive }, { XorekPanel }, { Engine }] = await Promise.all([
    import('./lib/session.ts'),
    import('./lib/panel.ts'),
    import('./lib/engine.ts'),
  ])
  active = await openLive(input, interactive ? 900000 : 0)
  profile = input
  panel = new XorekPanel(active.page, 'live')
  engine = new Engine(panel, new Ledger())
}
async function doctor() {
  const { firefox } = await import('playwright')
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  const configured = existsSync(defaultFile) && !!profileFrom(defaultFile).zoneId
  const checks = {
    node: Number(process.versions.node.split('.')[0]) >= 24,
    firefox: existsSync(firefox.executablePath()),
    dig: existsSync('/usr/bin/dig'),
    configured,
  }
  return {
    status: Object.values(checks).every(Boolean) ? 'Ready' : 'SetupRequired',
    version: VERSION,
    node: process.version,
    playwright: pkg.dependencies.playwright,
    checks,
    network: false,
  }
}
async function run(c: Command): Promise<any> {
  const { verb, options: o } = c
  if (verb === 'help') return help
  if (verb === 'version') return VERSION
  if (verb === 'doctor') return doctor()
  if (verb === 'receipt') return new Ledger().read(c.id!)
  if (verb === 'demo') {
    requireSafe(!consoleMode, 'EXIT_SESSION_BEFORE_DEMO')
    const { demo } = await import('./lib/demo.ts')
    return demo(!o.headless)
  }
  const input = profileFor(c)
  checkScope(input)
  if (verb === 'init') {
    try {
      createFile(o.out!, pretty({ ...input, changes: [], inspect: undefined }))
    } catch {
      throw new Hold('PRIVATE_OUTPUT_EXISTS_OR_UNWRITABLE')
    }
    return { status: 'Created', changes: 0, submits: 0 }
  }
  if (verb === 'validate')
    return {
      status: 'Valid',
      environment: input.environment,
      changes: input.changes.length,
      zoneIdConfigured: !!input.zoneId,
      network: false,
    }
  if (verb === 'service' || (verb === 'verify' && input.changes.length)) return publicCommand(c, input)
  const refresh = !!active
  if (verb === 'session') {
    requireSafe(!consoleMode, 'SESSION_ALREADY_OPEN')
    terminal()
  }
  await connect(input, verb === 'login' || verb === 'session')
  const start = refresh
    ? {}
    : { startupMs: active!.startupMs, entryMs: active!.entryMs, loginMs: active!.loginMs }
  if (verb === 'verify') {
    const fresh = await engine!.snapshot(input, refresh)
    return { ...start, ...(await publicCommand(c, input, fresh)) }
  }
  const result = await panelCommand(
    verb === 'session' ? { ...c, verb: 'login' } : c,
    input,
    engine!,
    panel!,
    refresh,
    terminal
  )
  if (verb === 'session') consoleMode = true
  return { ...start, ...result }
}
function handleError(e: unknown) {
  const code = reason(e)
  const hint: Record<string, string> = {
    PROTECTED_NAMES_DROPPED:
      'Keep all protectedNames from the default and active profiles in this request.',
    LOGIN_REQUIRED: 'Run xorek-dns login or xorek-dns session and sign in in Firefox.',
    FIREFOX_UNAVAILABLE_OR_PROFILE_BUSY:
      'Close the existing skill session or check the bundled Firefox install.',
    ZONE_ID_REQUIRED: 'Use the numeric elid from the signed-in Xorek DNS zone page.',
    PRIVATE_FILE_REQUIRED: 'Use an owner-only regular JSON file with mode 600.',
    INVALID_PRIVATE_JSON: 'Check JSON syntax, file ownership and permissions. Symlinks are refused.',
    PENDING_RUN_RECONCILE_FIRST: 'Use reconcile with the original request and run ID before retrying.',
    SIMULATION_ONLY_USE_DEMO: 'Use xorek-dns demo for the isolated fixture.',
    UNEXPECTED_ERROR: 'Operation stopped. Check the private receipt before any further change.',
  }
  print({ status: 'Held', issue: code, hint: hint[code] })
  if (!consoleMode) process.exitCode = 2
}
async function main() {
  const result = await run(parseCommand(process.argv.slice(2)))
  print(result)
  if (!consoleMode) {
    if (['Held', 'CheckFailed', 'Partial', 'SetupRequired'].includes(result.status)) process.exitCode = 2
    if (result.status === 'Pending') process.exitCode = 3
    return
  }
  print(
    'One signed-in Firefox tab. Use list, inspect, plan, apply, verify, reconcile, rollback, receipt, help or exit.'
  )
  while (!active!.page.isClosed()) {
    const line = await terminal()
      .question('xorek-dns> ')
      .catch(() => 'exit')
    if (/^\s*(?:quit|exit)\s*$/.test(line)) break
    if (!line.trim()) continue
    try {
      print(await run(parseCommand(splitLine(line))))
    } catch (e) {
      handleError(e)
    }
  }
}
try {
  await main()
} catch (e) {
  handleError(e)
} finally {
  rl?.close()
  await active?.context.close().catch(() => {})
}
