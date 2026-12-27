import test from 'node:test'
import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, statSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { spawnSync } from 'node:child_process'
import { parseCommand, splitLine, panelCommand, publicCommand } from '../scripts/lib/commands.ts'
import { sample, baseline } from '../scripts/lib/simulator.ts'
import { Ledger, createFile, privateJson } from '../scripts/lib/ledger.ts'
import { Engine } from '../scripts/lib/engine.ts'
import type { XorekPanel } from '../scripts/lib/panel.ts'
import { parseInput, nextRows } from '../scripts/lib/model.ts'
import { serviceSchema } from '../scripts/lib/service.ts'
import { listUrl } from '../scripts/lib/session.ts'

const script = fileURLToPath(new URL('../scripts/run.ts', import.meta.url))
function temp(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'xorek-cli-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}
function invoke(...args: string[]) {
  const res = spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', timeout: 12000 })
  assert.ok(!res.error)
  return { code: res.status, out: res.stdout, err: res.stderr }
}
test('a file defaults to preview, and rollback is only a preview without a second decision', () => {
  assert.equal(parseCommand(['test.json']).verb, 'plan')
  assert.equal(parseCommand(['rollback', 'test.json', '--run', 'id']).options.decision, undefined)
  assert.equal(parseCommand(['inspect', 'lab', '--editor']).name, 'lab')
  assert.deepEqual(splitLine('plan "my file.json" --out \'result file.json\''), [
    'plan',
    'my file.json',
    '--out',
    'result file.json',
  ])
  assert.throws(() => splitLine('apply "unclosed'), /INVALID_QUOTING/)
})
test('unknown options and ambiguous arguments never turn into a live action', () => {
  for (const args of [
    ['--yes'],
    ['apply', 'request.json'],
    ['apply', 'request.json', '--decision', 'ref', '--yes'],
    ['demo', 'live.json'],
    ['plan', 'a.json', '--decision', 'ref'],
    ['login', '--headless'],
    ['apply', '--decision', 'ref'],
    ['verify', 'file.json', '--run', 'unknown'],
    ['rollback', 'x.json'],
    ['receipt'],
    ['inspect'],
    ['service'],
    ['foo'],
    ['plan', 'a.json', 'b.json'],
    ['plan', '--out', 'x', '--full'],
    ['init'],
  ])
    assert.throws(() => parseCommand(args))
})
test('offline validation rejects malformed and world-readable input without echoing the contents', (t) => {
  const dir = temp(t),
    file = join(dir, 'private.json')
  createFile(file, JSON.stringify(sample()))
  const valid = invoke('validate', file)
  assert.equal(valid.code, 0)
  assert.equal(JSON.parse(valid.out).network, false)
  const malformed = 'never-print-this-raw-value'
  writeFileSync(file, malformed)
  const bad = invoke('validate', file)
  assert.equal(bad.code, 2)
  assert.ok(!(bad.out + bad.err).includes(malformed))
  const visible = join(dir, 'public.json')
  writeFileSync(visible, JSON.stringify(sample()))
  const mode = statSync(visible).mode
  if (mode & 0o077) assert.equal(JSON.parse(invoke('validate', visible).out).issue, 'PRIVATE_FILE_REQUIRED')
})
test('the ordinary CLI never runs a fixture against the live browser or network', async (t) => {
  const file = join(temp(t), 'dry.json')
  createFile(file, JSON.stringify(sample()))
  const result = invoke('plan', file)
  assert.equal(result.code, 2)
  assert.equal(JSON.parse(result.out).issue, 'SIMULATION_ONLY_USE_DEMO')
  await assert.rejects(
    () => publicCommand(parseCommand(['verify', '--once']), sample()),
    /NO_SIMULATION_NETWORK/
  )
  assert.equal(new URL(listUrl(sample())).hostname, 'xorek-simulator.invalid')
  assert.equal(new URL(listUrl({ ...sample(), environment: 'live' })).origin, 'https://my.xorek.cloud')
})
test('ordinary preview and list output redact names, addresses and TXT bytes while preserving exact private export', async (t) => {
  const dir = temp(t),
    input = sample(),
    dest = join(dir, 'review.json')
  const ledger = new Ledger(dir)
  const rows = baseline()
  let saves = 0
  const fake = {
    environment: 'simulation' as const,
    read: async () => rows,
    commit: async () => {
      saves++
    },
  }
  const engine = new Engine(fake, ledger)
  const run = (...argv: string[]) =>
    panelCommand(parseCommand(argv), input, engine, fake as unknown as XorekPanel, false, () => {
      throw new Error('must not prompt')
    })
  const output = await run('plan', '--out', join(dir, 'review.out'))
  const list = await run('list')
  const inspect = await run('inspect', 'legacy')
  assert.equal(output.status, 'Preview')
  for (const v of [input.account, input.zone, '192.0.2.', 'synthetic-', 'preview.sandbox']) {
    assert.ok(!JSON.stringify([output, list, inspect]).includes(v))
  }
  const review = privateJson(join(dir, 'review.out'))
  assert.equal(review.operations.length, 3)
  assert.deepEqual(
    review.operations[0].after,
    input.changes[0].op === 'create' ? input.changes[0].after : null
  )
  assert.equal(statSync(join(dir, 'review.out')).mode & 0o777, 0o600)
  await assert.rejects(() => run('plan', '--out', join(dir, 'review.out')), /PRIVATE_OUTPUT_EXISTS/)
  await run('list', '--out', dest)
  assert.deepEqual(JSON.parse(readFileSync(dest, 'utf8')).records, rows)
  assert.equal(saves, 0)
})
test('noninteractive confirmation is refused and no-op requests remain submission-free', async (t) => {
  const dir = temp(t),
    input = sample()
  let rows = baseline(),
    clicks = 0
  const panel = {
    environment: 'simulation' as const,
    read: async () => rows,
    commit: async () => {
      clicks++
    },
  }
  const engine = new Engine(panel, new Ledger(dir))
  const attempt = () =>
    panelCommand(
      parseCommand(['apply', 'a.json', '--decision', 'ref-1']),
      input,
      engine,
      panel as unknown as XorekPanel,
      false,
      () => {
        throw new Error('no terminal')
      }
    )
  if (!process.stdin.isTTY || !process.stdout.isTTY)
    await assert.rejects(attempt, /PRIVATE_TERMINAL_REQUIRED/)
  rows = input.changes.reduce(nextRows, rows)
  const result = await attempt()
  assert.equal(result.status, 'Unchanged')
  assert.equal(clicks, 0)
})
test('live profile URL excludes account and record data and rejects an injected scope', () => {
  const input = { ...sample(), environment: 'live' as const }
  assert.equal(listUrl(input), 'https://my.xorek.cloud/billmgr?startform=domain.opdns&elid=700001')
  assert.throws(() => listUrl({ ...input, zoneId: '12&func=unexpected' }))
  assert.throws(() => parseInput({ ...input, origin: 'https://another.example' }))
})

test('example profile and services parse, init preserves protection, requests cannot drop it', (t) => {
  const home = temp(t)
  const config = join(home, '.config', 'xorek-cloud-dns')
  mkdirSync(config, { recursive: true })
  const example = (kind: string) =>
    JSON.parse(readFileSync(new URL('../examples/' + kind + '.example.json', import.meta.url), 'utf8'))
  const profile = parseInput(example('profile'))
  const service = serviceSchema.parse(example('service'))
  assert.ok(service.host.endsWith('.' + profile.zone))
  assert.ok(profile.protectedNames?.length)
  createFile(join(config, 'default.json'), JSON.stringify(profile))
  const path = join(home, 'request.json')
  function run(...args: string[]) {
    const result = spawnSync(process.execPath, [script, ...args], {
      env: { ...process.env, HOME: home },
      timeout: 12000,
      encoding: 'utf8',
    })
    assert.ifError(result.error)
    assert.equal(result.stderr, '')
    return JSON.parse(result.stdout)
  }
  assert.equal(run('init', '--out', path).status, 'Created')
  assert.deepEqual(privateJson(path), profile)
  assert.equal(run('validate', path).status, 'Valid')
  writeFileSync(path, JSON.stringify({ ...profile, protectedNames: [] }))
  assert.equal(run('validate', path).issue, 'PROTECTED_NAMES_DROPPED')
  assert.equal(run('init', '--out', path).issue, 'PRIVATE_OUTPUT_EXISTS_OR_UNWRITABLE')
})

test('explicit live read check rejects simulations and empty or destructive requests before connecting', (t) => {
  const home = temp(t)
  const check = fileURLToPath(new URL('./live-read.ts', import.meta.url))
  const file = join(home, 'private.json')
  const cases = [
    [sample(), 'LIVE_PROFILE_REQUIRED'],
    [{ ...sample(), environment: 'live', changes: [] }, 'EXPECTED_RECORDS_REQUIRED'],
    [
      {
        ...sample(),
        environment: 'live',
        changes: [{ op: 'delete', before: { name: 'old', type: 'A', ttl: 900, value: '192.0.2.1' } }],
      },
      'EXPECTED_RECORDS_REQUIRED',
    ],
  ] as const
  for (const [input, issue] of cases) {
    writeFileSync(file, JSON.stringify(input), { mode: 0o600 })
    const result = spawnSync(process.execPath, [check, file], {
      env: { ...process.env, HOME: home },
      timeout: 12000,
      encoding: 'utf8',
    })
    assert.ifError(result.error)
    assert.equal(result.status, 2)
    assert.deepEqual(JSON.parse(result.stdout), { status: 'Held', issue, submits: 0 })
    assert.equal(result.stderr, '')
  }
})
