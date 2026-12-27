import type { Page, Locator, Dialog } from 'playwright'
import { errors } from 'playwright'
import { Hold, requireSafe, before, after, TTL_LABELS, rrKey, rowsKey, same, supported } from './model.ts'
import type { Row, Input, Change } from './model.ts'
import type { Panel } from './engine.ts'
import { listUrl, assertAccount, assertPage, hasLogin } from './session.ts'
import { decodeRow, displayValue, formRow } from './display.ts'
import type { RawRow } from './display.ts'

const recordTypes = /^\s*(?:A|AAAA|CNAME|MX|TXT|SRV|CAA|SPF|TLSA|SSHFP)\s*$/
const ttlLabels = /^\s*(?:15 minutes|1 hour|3 hours|6 hours|12 hours|1 day)\s*$/
const isTotal = /^\s*Total:\s*[\d,]+\s*$/i
const selected = /^\s*Selected items:\s*1\s*$/i
const heading = /^DNS zone /i
const editorHeading = /^(?:New DNS record|DNS record .+)$/
const visible = { visible: true }
const listLimit = 200
type Location = { page: number; index: number; signature: string }
type Grid = {
  records: RawRow[]
  total: number
  table: number
  offset: number
  nameColumn: number
  signature: string
}
function oneParam(url: URL, key: string, value: string) {
  const matches = url.searchParams.getAll(key)
  return matches.length === 1 && matches[0] === value
}
function cleanError(e: unknown) {
  if (e instanceof Hold) return e
  return new Hold(e instanceof errors.TimeoutError ? 'READ_TIMEOUT' : 'PANEL_CONTROL_CHANGED')
}
async function unique(locator: Locator, code: string) {
  const found = locator.filter(visible)
  requireSafe((await found.count()) === 1, code)
  return found
}
function tableOf(page: Page) {
  return page.getByRole('table').filter(visible)
}
function button(page: Page, name: RegExp) {
  return page.getByRole('button', { name }).filter(visible)
}
function text(page: Page, name: string | RegExp) {
  return page.getByText(name, { exact: true }).filter(visible)
}
function field(page: Page, name: RegExp) {
  return page
    .getByRole('textbox', { name })
    .or(page.getByLabel(name))
    .or(page.getByPlaceholder(name))
    .filter(visible)
}
function ensureListURL(page: Page, input: Input) {
  const url = assertPage(page, input)
  requireSafe(
    url.pathname === '/billmgr' &&
      oneParam(url, 'startform', 'domain.opdns') &&
      oneParam(url, 'elid', String(input.zoneId)) &&
      !url.searchParams.has('func'),
    'ZONE_URL_MISMATCH'
  )
}
async function emptySearch(page: Page) {
  const search = page
    .getByPlaceholder(/^Search(?:\s|$)/i)
    .or(page.getByRole('textbox', { name: /^Search(?:\s|$)/i }))
    .filter(visible)
  const count = await search.count()
  if (count) requireSafe(count === 1 && !(await search.inputValue()), 'FILTERED_LIST')
}
async function verifyList(page: Page, input: Input) {
  ensureListURL(page, input)
  const title = 'DNS zone ' + input.zone + ' - ' + input.zoneId
  await Promise.all([
    assertAccount(page, input),
    unique(page.getByRole('heading', { name: title, exact: true }), 'ZONE_HEADING_MISMATCH'),
    emptySearch(page),
  ])
}
async function ready(page: Page, input: Input) {
  const login = hasLogin(page)
  await page
    .getByRole('heading', { name: heading })
    .or(login)
    .first()
    .waitFor({ state: 'visible', timeout: 8500 })
  await verifyList(page, input)
  await text(page, isTotal)
    .or(text(page, selected))
    .or(login)
    .first()
    .waitFor({ state: 'visible', timeout: 6000 })
  requireSafe(!(await login.count()), 'LOGIN_REQUIRED')
  requireSafe(!(await text(page, selected).count()), 'PANEL_LOADING')
  const total = await unique(text(page, isTotal), 'NO_TOTAL')
  const n = Number((await total.innerText()).replace(/[^\d]/g, ''))
  requireSafe(Number.isSafeInteger(n) && n >= 0 && n <= 10000, 'INVALID_TOTAL')
  if (n) await tableOf(page).getByRole('row').nth(1).waitFor({ state: 'visible', timeout: 5000 })
  return n
}
async function readGrid(page: Page, total: number): Promise<Grid> {
  // One browser round-trip for all cells, including text hidden by CSS ellipsis.
  const tables = await tableOf(page).evaluateAll((nodes) =>
    nodes.map((node) => {
      const rows = Array.from((node as HTMLTableElement).rows)
      return rows
        .filter((r) => r.getClientRects().length > 0)
        .map((r) =>
          Array.from(r.cells).map((c) => {
            const raw = (c.textContent ?? '').trim()
            const possible = [c, ...Array.from(c.querySelectorAll('[title],[aria-label]'))]
              .flatMap((el) => [el.getAttribute('title'), el.getAttribute('aria-label')])
              .filter((v): v is string => !!v && v.length > raw.length)
            const prefix = raw.replace(/(?:…|\.\.\.)"?$/, '')
            const hint = possible.find((v) => prefix.length > 0 && v.startsWith(prefix))
            return { raw, hint }
          })
        )
    })
  )
  requireSafe(tables.length === 1 || tables.length === 2, 'AMBIGUOUS_TABLES')
  const names = (tables[0]?.[0] || []).map((c) => c.raw.toLowerCase().replace(/\s+/g, ' '))
  const col = (s: string) => {
    const i = names.indexOf(s)
    requireSafe(i >= 0 && i === names.lastIndexOf(s), 'UNKNOWN_TABLE_HEADER')
    return i
  }
  const name = col('name'),
    type = col('type'),
    value = col('value'),
    priority = col('priority'),
    ttl = col('ttl, s')
  const table = tables.length - 1,
    offset = table === 0 ? 1 : 0
  const body = tables[table].slice(offset)
  const records: RawRow[] = []
  for (const cells of body) {
    if (!total && cells.length === 1 && /^(?:no (?:data|records|items)|empty)/i.test(cells[0].raw)) continue
    requireSafe(cells.length === names.length && /^\d+$/.test(cells[ttl].raw), 'INCOMPLETE_TABLE_ROW')
    const label = cells[name].raw
    requireSafe(label && !/(?:…|\.\.\.)$/.test(label) && !cells[name].hint, 'TRUNCATED_NAME')
    const v = cells[value]
    const short =
      /(?:…|\.\.\.)"?$/.test(v.raw) || !!v.hint || (cells[type].raw === 'TXT' && !v.raw.endsWith('"'))
    records.push({
      name: label,
      type: cells[type].raw,
      value: v.raw,
      ttl: Number(cells[ttl].raw),
      priority: cells[priority].raw,
      truncated: short,
    })
  }
  requireSafe(records.length <= total && (total === 0 || records.length > 0), 'INCOMPLETE_PAGE')
  return { records, total, table, offset, nameColumn: name, signature: JSON.stringify(records) }
}
async function nextPage(page: Page, grid: Grid) {
  const next = /^(?:next(?: page)?|›|»|→)$/i
  const link = button(page, next)
    .or(page.getByRole('link', { name: next }))
    .or(page.getByTitle(/^Next(?: page)?$/i))
  const nav = await unique(link, 'MISSING_NEXT_PAGE')
  requireSafe(await nav.isEnabled(), 'INCOMPLETE_PAGINATION')
  const before = await tableOf(page).nth(grid.table).textContent()
  await nav.click()
  await page.waitForFunction(
    ({ index, prior }) => {
      const visible = Array.from(document.querySelectorAll('table')).filter(
        (t) => t.getClientRects().length
      )
      const body = visible[index]
      return body && body.rows.length && body.textContent !== prior
    },
    { index: grid.table, prior: before },
    { timeout: 4500 }
  )
}
async function updateList(page: Page, input: Input) {
  const update = page
    .getByRole('button')
    .and(page.locator('[data-ispui-dropdown-text="Update data"]'))
    .or(button(page, /^Update data$/i))
    .filter(visible)
  if ((await update.count()) !== 1 || !(await text(page, isTotal).count())) return false
  await verifyList(page, input)
  // BILLmanager keeps the row nodes when nothing changed. Its progress bar
  // and newly rendered cells distinguish an actual refresh from a stale list.
  const progress = page.locator('.layout__progress-bar ispui-progress-bar')
  await progress.waitFor({ state: 'detached', timeout: 5000 })
  const witness = await tableOf(page)
    .last()
    .evaluateHandle((table) => {
      let started = false,
        finished = false,
        changed = false
      let resolve!: (value: boolean) => void
      const result = new Promise<boolean>((r) => {
        resolve = r
      })
      const observer = new MutationObserver((events) => {
        for (const ev of events) {
          if (ev.target instanceof Element && ev.target.matches('.layout__progress-bar')) {
            const bar = (n: Node) => n instanceof Element && n.matches('ispui-progress-bar')
            if (Array.from(ev.addedNodes).some(bar)) started = true
            if (started && Array.from(ev.removedNodes).some(bar)) finished = true
          }
          if (started && (table.contains(ev.target) || !table.isConnected)) changed = true
        }
        if (finished && changed) {
          resolve(true)
          observer.disconnect()
        }
      })
      observer.observe(document.body, { childList: true, subtree: true })
      const timer = setTimeout(() => {
        observer.disconnect()
        resolve(false)
      }, 7500)
      return {
        result,
        close() {
          clearTimeout(timer)
          observer.disconnect()
        },
      }
    })
  try {
    await update.click()
    return await witness.evaluate((w) => w.result)
  } finally {
    await witness.evaluate((w) => w.close()).catch(() => {})
    await witness.dispose()
  }
}
async function chooseVisible(page: Page, label: 'Type' | 'TTL') {
  const native = page
    .getByRole('combobox', { name: new RegExp('^' + label + '\\s*\\*?$', 'i') })
    .filter(visible)
  if (await native.count()) return unique(native, 'AMBIGUOUS_DROPDOWN')
  const allowed = label === 'Type' ? recordTypes : ttlLabels
  const labelText = text(page, new RegExp('^\\s*' + label + '\\s*\\*?\\s*$', 'i'))
  const group = page.locator('isp-field-base').filter({ has: labelText }).filter(visible)
  if (await group.count()) return unique(group.getByText(allowed, { exact: true }), 'UNRECOGNIZED_DROPDOWN')
  let box = await unique(labelText, 'MISSING_DROPDOWN_LABEL')
  for (let level = 0; level < 5; level++) {
    box = box.locator('..')
    const option = box.getByText(allowed, { exact: true }).filter(visible)
    if ((await option.count()) === 1) return option
  }
  throw new Hold('UNRECOGNIZED_DROPDOWN')
}
async function currentChoice(control: Locator) {
  return control.evaluate((e) => {
    if (e instanceof HTMLSelectElement) return e.selectedOptions.item(0)?.textContent?.trim() || ''
    if (e instanceof HTMLInputElement) return e.value
    return (e.textContent || '').trim()
  })
}
async function choose(page: Page, label: 'Type' | 'TTL', target: string) {
  const control = await chooseVisible(page, label)
  if ((await currentChoice(control)) === target) return
  if (await control.evaluate((e) => e instanceof HTMLSelectElement))
    await control.selectOption({ label: target })
  else {
    await control.click()
    const option = page
      .getByRole('option', { name: target, exact: true })
      .or(text(page, target).and(page.locator(':not(table *, isp-field-base *)')))
      .filter(visible)
    await option.first().waitFor({ state: 'visible' })
    const item = await unique(option, 'AMBIGUOUS_DROPDOWN_CHOICE')
    await item.click()
  }
  requireSafe(
    (await currentChoice(await chooseVisible(page, label))) === target,
    'DROPDOWN_READBACK_MISMATCH'
  )
}
async function ensureForm(page: Page, input: Input, creating: boolean) {
  const title = page.getByRole('heading', { name: editorHeading }).filter(visible)
  await title.or(hasLogin(page)).first().waitFor({ state: 'visible' })
  await assertAccount(page, input)
  const url = assertPage(page, input)
  requireSafe(
    url.pathname === '/billmgr' &&
      oneParam(url, 'startform', 'domain.opdns.edit') &&
      oneParam(url, 'plid', String(input.zoneId)) &&
      !url.searchParams.has('func') &&
      (creating
        ? !url.searchParams.has('elid')
        : url.searchParams.getAll('elid').length === 1 && !!url.searchParams.get('elid')),
    'EDITOR_ZONE_MISMATCH'
  )
  const label = (await (await unique(title, 'AMBIGUOUS_EDITOR')).innerText()).trim()
  requireSafe(creating ? label === 'New DNS record' : label.startsWith('DNS record '), 'WRONG_EDITOR')
  await field(page, /^Value\s*\*?$/i)
    .first()
    .waitFor({ state: 'visible' })
}
async function editorValue(page: Page, input: Input) {
  const [name, value, type, ttl] = await Promise.all([
    field(page, /^Name\s*\*?$/i).inputValue(),
    field(page, /^Value\s*\*?$/i).inputValue(),
    chooseVisible(page, 'Type').then(currentChoice),
    chooseVisible(page, 'TTL').then(currentChoice),
  ])
  return formRow(name, type, value, ttl, input.zone)
}
async function selectRow(page: Page, grid: Grid, index: number, input: Input) {
  requireSafe(index >= 0 && index < grid.records.length, 'ROW_NOT_FOUND')
  const col = tableOf(page)
    .nth(grid.table)
    .getByRole('row')
    .nth(index + grid.offset)
    .getByRole('cell')
    .nth(grid.nameColumn)
  requireSafe((await col.textContent())?.trim() === grid.records[index].name, 'ROW_MOVED')
  await col.click()
  await text(page, selected).waitFor({ state: 'visible' })
  await verifyList(page, input)
  requireSafe((await readGrid(page, grid.total)).signature === grid.signature, 'SELECTION_DRIFT')
}
async function toolbar(page: Page, action: 'Add' | 'Edit' | 'Delete' | 'Cancel' | 'Ok') {
  return unique(button(page, new RegExp('^' + action + '$', 'i')), 'AMBIGUOUS_' + action.toUpperCase())
}
async function removeSelected(page: Page, input: Input, onAttempt: () => void) {
  const trigger = await toolbar(page, 'Delete')
  await verifyList(page, input)
  requireSafe((await text(page, selected).count()) === 1, 'DELETE_SELECTION_CHANGED')
  let native = false,
    accepted = false
  const ask = /\b(?:delete|remove)\b/i
  const handler = async (dialog: Dialog) => {
    native = true
    if (dialog.type() === 'confirm' && ask.test(dialog.message()) && !/\ball\b/i.test(dialog.message())) {
      accepted = true
      await dialog.accept().catch(() => {})
    } else await dialog.dismiss().catch(() => {})
  }
  page.once('dialog', handler)
  try {
    // Delete may itself be the submit. Journal the attempt before opening a confirmation.
    onAttempt()
    await trigger.click()
    if (native) {
      requireSafe(accepted, 'UNEXPECTED_DELETE_CONFIRMATION')
      await text(page, isTotal).waitFor({ state: 'visible', timeout: 4500 })
      return
    }
    const modal = page.getByRole('dialog').or(page.getByRole('alertdialog')).filter(visible)
    await modal.first().waitFor({ state: 'visible', timeout: 2200 })
    const box = await unique(modal, 'AMBIGUOUS_DELETE_CONFIRMATION')
    const body = await box.innerText()
    requireSafe(
      ask.test(body) && !/\ball\b|\b(?:[2-9]|\d\d+)\s+(?:items?|records?)\b/i.test(body),
      'UNEXPECTED_DELETE_CONFIRMATION'
    )
    await assertAccount(page, input)
    ensureListURL(page, input)
    const yes = await unique(
      box.getByRole('button', { name: /^(?:Ok|Yes|Delete|Remove)$/i }),
      'AMBIGUOUS_DELETE_BUTTON'
    )
    await yes.click()
    await box.waitFor({ state: 'hidden', timeout: 3500 })
    await text(page, isTotal).waitFor({ state: 'visible', timeout: 4500 })
  } finally {
    page.off('dialog', handler)
  }
}

export class XorekPanel implements Panel {
  readonly returnsToList = true
  page: Page
  environment: Input['environment']
  positions = new Map<string, Location>()
  private snapshot = ''
  private currentPage = 0
  private grid?: Grid
  private currentScope = ''
  constructor(page: Page, environment: Input['environment']) {
    this.page = page
    this.environment = environment
    page.setDefaultTimeout(4500)
    page.setDefaultNavigationTimeout(15000)
  }
  private async move(input: Input, index: number, refresh: boolean, knownTotal?: number) {
    const page = this.page
    requireSafe(index >= 0 && index < listLimit, 'PAGE_LIMIT')
    const refreshed =
      refresh &&
      index === 0 &&
      this.currentPage === 0 &&
      page.url() === listUrl(input) &&
      (await updateList(page, input))
    if (refresh && !refreshed) {
      const r = await page.goto(listUrl(input), { waitUntil: 'domcontentloaded' })
      requireSafe(r?.ok(), 'PANEL_UNAVAILABLE')
    }
    const total = await ready(page, input)
    requireSafe(knownTotal === undefined || total === knownTotal, 'TOTAL_CHANGED')
    let grid = await readGrid(page, total)
    for (let n = 0; n < index; n++) {
      await nextPage(page, grid)
      requireSafe((await ready(page, input)) === total, 'TOTAL_CHANGED')
      grid = await readGrid(page, total)
    }
    this.currentPage = index
    this.grid = grid
    return grid
  }
  private async fullRow(input: Input, grid: Grid, index: number) {
    const raw = grid.records[index]
    if (!raw.truncated) return decodeRow(raw, input.zone)
    requireSafe(
      supported.some((t) => t === raw.type),
      'INCOMPLETE_UNSUPPORTED_VALUE'
    )
    const page = this.page,
      n = this.currentPage
    await selectRow(page, grid, index, input)
    await (await toolbar(page, 'Edit')).click()
    await ensureForm(page, input, false)
    const full = await editorValue(page, input)
    const label = decodeRow({ ...raw, truncated: false, value: displayValue(full) }, input.zone)
    requireSafe(
      same(label, full) && displayValue(full).startsWith(raw.value.replace(/(?:…|\.\.\.)"?$/, '')),
      'FULL_VALUE_MISMATCH'
    )
    await (await toolbar(page, 'Cancel')).click()
    await page.getByRole('heading', { name: heading }).waitFor()
    const back = await this.move(input, n, true, grid.total)
    requireSafe(back.signature === grid.signature, 'ROW_CHANGED_DURING_INSPECTION')
    return full
  }
  async read(input: Input, refresh: boolean) {
    requireSafe(input.environment === this.environment, 'ENVIRONMENT_MISMATCH')
    const page = this.page
    this.snapshot = ''
    this.positions.clear()
    try {
      const rows: Row[] = [],
        seen = new Set<string>()
      let grid = await this.move(input, 0, refresh || page.url() === 'about:blank')
      for (;;) {
        requireSafe(!seen.has(grid.signature), 'PAGINATION_LOOP')
        seen.add(grid.signature)
        for (let i = 0; i < grid.records.length; i++) {
          const row = await this.fullRow(input, grid, i)
          const key = rrKey(row)
          requireSafe(!this.positions.has(key), 'DUPLICATE_ROW')
          this.positions.set(key, { page: this.currentPage, index: i, signature: grid.signature })
          rows.push(row)
        }
        requireSafe(rows.length <= grid.total, 'TOTAL_CHANGED')
        if (rows.length === grid.total) break
        requireSafe(++this.currentPage < listLimit, 'PAGE_LIMIT')
        await nextPage(page, grid)
        requireSafe((await ready(page, input)) === grid.total, 'TOTAL_CHANGED')
        grid = await readGrid(page, grid.total)
        this.grid = grid
      }
      this.snapshot = rowsKey(rows)
      this.currentScope = JSON.stringify([input.account, input.zone, listUrl(input)])
      return rows
    } catch (e) {
      throw cleanError(e)
    }
  }
  // Optional independent comparison of complete values in the actual editor.
  // This path never fills a field or invokes a save control.
  async inspect(input: Input, row: Row) {
    requireSafe(
      this.currentScope === JSON.stringify([input.account, input.zone, listUrl(input)]) &&
        input.environment === this.environment &&
        this.snapshot &&
        this.grid,
      'FRESH_READ_REQUIRED'
    )
    const loc = this.positions.get(rrKey(row))
    requireSafe(loc && supported.some((t) => t === row.type), 'EDITOR_INSPECTION_UNAVAILABLE')
    const page = this.page
    const grid =
      loc.page === this.currentPage ? this.grid : await this.move(input, loc.page, true, this.grid.total)
    this.snapshot = ''
    requireSafe(grid.signature === loc.signature, 'ROW_CHANGED')
    await selectRow(page, grid, loc.index, input)
    await (await toolbar(page, 'Edit')).click()
    try {
      await ensureForm(page, input, false)
      const found = await editorValue(page, input)
      requireSafe(same(found, row), 'EDITOR_VALUE_MISMATCH')
      return found
    } finally {
      if (
        !page.isClosed() &&
        new URL(page.url()).origin === new URL(listUrl(input)).origin &&
        (await button(page, /^Cancel$/i).count()) === 1
      ) {
        await (await toolbar(page, 'Cancel')).click()
        await page.waitForURL(listUrl(input), { timeout: 7500 })
      }
    }
  }
  async commit(input: Input, change: Change, current: Row[], onAttempt: () => void) {
    const page = this.page,
      old = before(change),
      dest = after(change)
    requireSafe(
      input.environment === this.environment &&
        this.currentScope === JSON.stringify([input.account, input.zone, listUrl(input)]) &&
        this.grid &&
        this.snapshot === rowsKey(current),
      'FRESH_READ_REQUIRED'
    )
    this.snapshot = ''
    try {
      await verifyList(page, input)
      const location = old ? this.positions.get(rrKey(old)) : undefined
      if (old) requireSafe(location, 'ROW_NOT_FOUND')
      const grid =
        location && location.page !== this.currentPage
          ? await this.move(input, location.page, true, current.length)
          : this.grid
      requireSafe(
        (await readGrid(page, current.length)).signature === grid.signature &&
          (!location || grid.signature === location.signature),
        'ROW_CHANGED'
      )
      if (location) await selectRow(page, grid, location.index, input)
      if (!dest) {
        requireSafe(!!old && !!location, 'DELETE_TARGET_REQUIRED')
        // A selected row with an abbreviated cell or siblings must be
        // identified in the editor before the destructive control is used.
        if (
          grid.records[location.index].truncated ||
          current.some((r) => r.name === old.name && r.type === old.type && !same(r, old))
        ) {
          await (await toolbar(page, 'Edit')).click()
          await ensureForm(page, input, false)
          requireSafe(same(await editorValue(page, input), old), 'STALE_FORM')
          await (await toolbar(page, 'Cancel')).click()
          await page.waitForURL(listUrl(input), { timeout: 7500 })
          await page.getByRole('heading', { name: heading }).waitFor()
          await text(page, selected).waitFor({ state: 'visible' })
          requireSafe(
            (await readGrid(page, current.length)).signature === grid.signature,
            'SELECTION_DRIFT'
          )
        }
        await removeSelected(page, input, onAttempt)
        return
      }
      await (await toolbar(page, old ? 'Edit' : 'Add')).click()
      await ensureForm(page, input, !old)
      if (old) requireSafe(same(await editorValue(page, input), old), 'STALE_FORM')
      else {
        const initial = await field(page, /^Value\s*\*?$/i).inputValue()
        requireSafe(initial === '', 'UNEXPECTED_PREFILL')
        await choose(page, 'Type', dest.type)
      }
      const ttl = TTL_LABELS.get(dest.ttl)
      requireSafe(ttl, 'UNSUPPORTED_XOREK_TTL')
      await choose(page, 'TTL', ttl)
      const name = await unique(field(page, /^Name\s*\*?$/i), 'AMBIGUOUS_NAME_FIELD')
      const val = await unique(field(page, /^Value\s*\*?$/i), 'AMBIGUOUS_VALUE_FIELD')
      if (!old) await name.fill(dest.name)
      if (!old || old.value !== dest.value) await val.fill(displayValue(dest))
      await val.blur()
      await ensureForm(page, input, !old)
      const ok = await toolbar(page, 'Ok')
      requireSafe(
        (await ok.isEnabled()) && same(await editorValue(page, input), dest),
        'EDITOR_READBACK_MISMATCH'
      )
      await assertAccount(page, input)
      onAttempt()
      await ok.click()
      await page.waitForURL(listUrl(input), { timeout: 5500 })
      await page.getByRole('heading', { name: heading }).waitFor({ state: 'visible', timeout: 5500 })
      await verifyList(page, input)
    } catch (e) {
      throw cleanError(e)
    }
  }
}
