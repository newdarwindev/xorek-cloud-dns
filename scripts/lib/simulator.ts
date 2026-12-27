import { firefox } from 'playwright'
import type { BrowserContext, Page, Route } from 'playwright'
import { readFileSync } from 'node:fs'
import { setTimeout as pause } from 'node:timers/promises'
import { parseInput, TTL_LABELS, requireSafe, rowsKey } from './model.ts'
import type { Row, Input } from './model.ts'
import { displayValue, formRow } from './display.ts'
import { XorekPanel } from './panel.ts'
import { simulatorOrigin, listUrl } from './session.ts'
import { Engine } from './engine.ts'
import { Ledger } from './ledger.ts'

const fixture = (name: string) => readFileSync(new URL('../../fixtures/' + name, import.meta.url), 'utf8')
const template = fixture('panel.html')
export const sample = () => parseInput(JSON.parse(fixture('sample.json')))
export const baseline = (): Row[] => JSON.parse(fixture('zone.json'))
type EventKind = 'list' | 'refresh' | 'editor' | 'save'
export type Faults = {
  account?: string
  zone?: string
  zoneId?: string
  expired?: boolean
  wrongEditor?: boolean
  filter?: string
  truncated?: string
  pageSize?: number
  brokenPager?: boolean
  total?: number
  native?: boolean
  nativeDelete?: boolean
  loginDuringForm?: boolean
  duplicateOk?: boolean
  mangle?: boolean
  staleForm?: string
  lagReads?: number
  lostReply?: boolean
  ignoreAttempt?: number
  afterSave?: (s: Simulator) => void
  beforeRead?: (s: Simulator) => void
  delay?: (kind: EventKind) => number
}
export class Simulator {
  input: Input
  rows: Row[]
  context: BrowserContext
  page: Page
  panel: XorekPanel
  faults: Faults = {}
  saves = 0
  reads = 0
  editorOpens = 0
  blocked = 0
  private outdated?: Row[]
  private lag = 0
  private constructor(context: BrowserContext, page: Page, input: Input, rows: Row[]) {
    this.context = context
    this.page = page
    this.input = parseInput(input)
    this.rows = structuredClone(rows)
    this.panel = new XorekPanel(page, 'simulation')
  }
  static async start(opts: { headed?: boolean; input?: Input; rows?: Row[]; faults?: Faults } = {}) {
    const input = opts.input ?? sample()
    requireSafe(input.environment === 'simulation', 'NO_LIVE_FIXTURES')
    const browser = await firefox.launch({ headless: !opts.headed, timeout: 20000 })
    try {
      const context = await browser.newContext({
        acceptDownloads: false,
        serviceWorkers: 'block',
        permissions: [],
        locale: 'en-US',
        viewport: { width: 1340, height: 842 },
      })
      const page = await context.newPage()
      const sim = new Simulator(context, page, input, opts.rows ?? baseline())
      sim.faults = opts.faults ?? {}
      // Intercept the entire isolated browser, including any unexpected destination.
      await context.route('**/*', (route) => sim.route(route).catch(() => route.abort().catch(() => {})))
      await page.goto(listUrl(input), { waitUntil: 'domcontentloaded' })
      return sim
    } catch (e) {
      await browser.close()
      throw e
    }
  }
  async reset(rows = baseline(), faults: Faults = {}, input = sample()) {
    requireSafe(input.environment === 'simulation', 'NO_LIVE_FIXTURES')
    this.input = parseInput(input)
    this.rows = structuredClone(rows)
    this.saves = 0
    this.reads = 0
    this.editorOpens = 0
    this.faults = faults
    this.lag = 0
    this.outdated = undefined
    this.panel = new XorekPanel(this.page, 'simulation')
    await this.page.goto(listUrl(input), { waitUntil: 'domcontentloaded' })
  }
  engine(ledger: Ledger) {
    return new Engine(this.panel, ledger, {
      withdrawn: async (_input, name) =>
        !this.rows.some((r) => r.name === name && ['A', 'AAAA', 'CNAME', 'SVCB', 'HTTPS'].includes(r.type)),
      probe: async (_input, _changes, rows) =>
        rows && rowsKey(rows) === rowsKey(this.rows) ? 'SimulatedMatch' : 'SimulatedPending',
      delays: [0, 40, 80, 160],
    })
  }
  async close() {
    await this.context.browser()?.close()
  }
  private async wait(kind: EventKind) {
    const ms = this.faults.delay?.(kind) ?? 0
    if (ms > 0) await pause(ms)
  }
  private snapshot() {
    this.reads++
    this.faults.beforeRead?.(this)
    const f = this.faults
    const current = this.lag > 0 && this.outdated ? this.outdated : this.rows
    if (this.lag > 0) this.lag--
    return {
      account: f.account ?? this.input.account,
      zone: f.zone ?? this.input.zone,
      zoneId: f.zoneId ?? this.input.zoneId,
      total: f.total ?? current.length,
      pageSize: f.pageSize ?? 50,
      filter: f.filter ?? '',
      expired: f.expired,
      wrongEditor: f.wrongEditor,
      brokenPager: f.brokenPager,
      native: f.native,
      nativeDelete: f.nativeDelete,
      loginDuringForm: f.loginDuringForm,
      mangle: f.mangle,
      duplicateOk: f.duplicateOk,
      lostReply: f.lostReply,
      rows: current.map((r) => ({
        ...r,
        value: displayValue(r),
        label: TTL_LABELS.get(r.ttl),
        short: f.truncated === r.name ? displayValue(r).slice(0, 9) + '…' : undefined,
      })),
    }
  }
  private async route(route: Route) {
    const req = route.request(),
      url = new URL(req.url())
    const deny = () => {
      this.blocked++
      return route.abort()
    }
    if (url.origin !== simulatorOrigin) return deny()
    if (req.method() === 'GET' && url.pathname === '/billmgr') {
      await this.wait('list')
      const payload = JSON.stringify(this.snapshot()).replaceAll('<', '\\u003c')
      return route.fulfill({
        contentType: 'text/html; charset=utf-8',
        body: template.replace('/*STATE*/', () => payload),
      })
    }
    if (req.method() === 'GET' && url.pathname === '/fixture/refresh') {
      await this.wait('refresh')
      return route.fulfill({ json: this.snapshot() })
    }
    if (req.method() === 'GET' && url.pathname === '/fixture/open') {
      this.editorOpens++
      await this.wait('editor')
      return route.fulfill({ json: { value: this.faults.staleForm } })
    }
    if (req.method() === 'POST' && url.pathname === '/fixture/save') {
      this.saves++
      const { index, record } = req.postDataJSON()
      requireSafe(Number.isInteger(index) && index >= -1 && index < this.rows.length, 'BAD_FIXTURE_INDEX')
      this.outdated = structuredClone(this.rows)
      if (this.saves !== this.faults.ignoreAttempt) {
        if (!record) {
          requireSafe(index >= 0, 'BAD_FIXTURE_DELETE')
          this.rows.splice(index, 1)
        } else {
          const row = formRow(record.name, record.type, record.value, record.ttl, this.input.zone)
          if (index < 0) this.rows.push(row)
          else this.rows[index] = row
        }
        this.lag = this.faults.lagReads ?? 0
      }
      this.faults.afterSave?.(this)
      await this.wait('save')
      return route.fulfill({ json: { ok: true } })
    }
    return deny()
  }
}
