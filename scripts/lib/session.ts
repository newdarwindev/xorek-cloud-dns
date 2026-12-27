import { firefox } from 'playwright'
import type { Page, BrowserContext } from 'playwright'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { privateDir } from './ledger.ts'
import { ORIGIN, Hold, requireSafe } from './model.ts'
import type { Input } from './model.ts'

export const simulatorOrigin = 'https://xorek-simulator.invalid'
export const home = join(homedir(), '.config', 'xorek-cloud-dns')
export const defaultFile = join(home, 'default.json')
export const profileDir = join(homedir(), '.local', 'share', 'xorek-cloud-dns', 'firefox')
export const originFor = (input: Input) => (input.environment === 'live' ? ORIGIN : simulatorOrigin)
export function listUrl(input: Input) {
  requireSafe(input.zoneId && /^[1-9]\d{0,18}$/.test(input.zoneId), 'ZONE_ID_REQUIRED')
  return originFor(input) + '/billmgr?startform=domain.opdns&elid=' + input.zoneId
}
export function assertPage(page: Page, input: Input) {
  requireSafe(!page.isClosed() && page.context().pages().length === 1, 'ISOLATED_WINDOW_REQUIRED')
  const url = new URL(page.url())
  requireSafe(url.origin === originFor(input) && !url.username && !url.password, 'UNEXPECTED_ORIGIN')
  return url
}
export function hasLogin(page: Page) {
  return page.locator('input[type="password"]:visible')
}
export function accountLocator(page: Page, input: Input) {
  // Match the signed-in user menu only. DNS values can also contain email addresses.
  return page
    .locator('.isp-user-menu-anchor__label')
    .and(page.getByText(input.account, { exact: true }))
    .filter({ visible: true })
}
export async function assertAccount(page: Page, input: Input) {
  assertPage(page, input)
  const [password, identities] = await Promise.all([
    hasLogin(page).count(),
    accountLocator(page, input).count(),
  ])
  requireSafe(!password, 'LOGIN_REQUIRED')
  requireSafe(identities === 1, 'ACCOUNT_MISMATCH')
}
export type Opened = {
  context: BrowserContext
  page: Page
  startupMs: number
  entryMs: number
  loginMs: number
}
export async function openLive(input: Input, loginMs = 0, needZone = true): Promise<Opened> {
  requireSafe(
    input.environment === 'live' && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(input.account),
    'LIVE_ACCOUNT_REQUIRED'
  )
  const address = needZone ? listUrl(input) : ORIGIN + '/'
  const t = performance.now()
  privateDir(join(homedir(), '.local', 'share', 'xorek-cloud-dns'))
  const context = await firefox
    .launchPersistentContext(privateDir(profileDir), {
      headless: false,
      acceptDownloads: false,
      permissions: [],
      serviceWorkers: 'block',
      locale: 'en-US',
      viewport: { width: 1340, height: 842 },
      timeout: 20000,
      firefoxUserPrefs: {
        'signon.rememberSignons': false,
        'browser.formfill.enable': false,
        'browser.sessionstore.resume_from_crash': false,
        'browser.startup.page': 0,
      },
    })
    .catch(() => {
      throw new Hold('FIREFOX_UNAVAILABLE_OR_PROFILE_BUSY')
    })
  try {
    const page = context.pages()[0] ?? (await context.newPage())
    page.setDefaultTimeout(4500)
    page.setDefaultNavigationTimeout(15000)
    const ready = performance.now()
    const enter = async () => {
      const reply = await page.goto(address, { waitUntil: 'domcontentloaded' })
      assertPage(page, input)
      requireSafe(reply?.ok(), 'PANEL_UNAVAILABLE')
      const entry = accountLocator(page, input)
        .or(hasLogin(page))
        .or(page.getByRole('heading', { name: /^DNS zone / }))
        .or(page.getByRole('link', { name: /^Domains\b/i }))
      await entry
        .first()
        .waitFor({ state: 'visible', timeout: 12000 })
        .catch(() => {
          throw new Hold('PANEL_NOT_RECOGNIZED')
        })
      assertPage(page, input)
    }
    await enter()
    const entry = performance.now()
    let login = 0
    if (await hasLogin(page).count()) {
      requireSafe(loginMs > 0, 'LOGIN_REQUIRED')
      process.stderr.write(
        'Sign in directly in Playwright Firefox at https://my.xorek.cloud. Complete any MFA there.\n'
      )
      await accountLocator(page, input)
        .waitFor({ state: 'visible', timeout: loginMs })
        .catch(() => {
          throw new Hold(page.isClosed() ? 'SIGN_IN_CLOSED' : 'SIGN_IN_NOT_CONFIRMED')
        })
      await assertAccount(page, input)
      login = performance.now() - entry
      if (needZone && new URL(page.url()).searchParams.get('startform') !== 'domain.opdns') await enter()
    }
    await assertAccount(page, input)
    return {
      context,
      page,
      startupMs: Math.round(ready - t),
      entryMs: Math.round(entry - ready),
      loginMs: Math.round(login),
    }
  } catch (e) {
    await context.close().catch(() => {})
    if (e instanceof Hold) throw e
    throw new Hold('PANEL_NAVIGATION_FAILED')
  }
}
