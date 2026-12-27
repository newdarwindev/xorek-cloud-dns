// Explicit, read-only acceptance check. Never included in the offline test suite.
import { parseCommand, publicCommand, pretty } from '../scripts/lib/commands.ts'
import { parseInput, planFor, rowsKey, reason, requireSafe } from '../scripts/lib/model.ts'
import { privateJson } from '../scripts/lib/ledger.ts'
import { openLive } from '../scripts/lib/session.ts'
import { XorekPanel } from '../scripts/lib/panel.ts'

process.umask(0o077)

async function check() {
  const command = parseCommand(['verify', '--once', ...process.argv.slice(2)])
  requireSafe(command.verb === 'verify' && command.file, 'EXPECTED_RECORDS_FILE_REQUIRED')
  const request = parseInput(privateJson(command.file))
  requireSafe(request.environment === 'live', 'LIVE_PROFILE_REQUIRED')
  requireSafe(
    request.changes.length > 0 && request.changes.every((change) => change.op === 'create'),
    'EXPECTED_RECORDS_REQUIRED'
  )
  requireSafe(
    !process.env.PWDEBUG && !/\b(?:pw|playwright)\b|\*/i.test(process.env.DEBUG ?? ''),
    'TURN_OFF_BROWSER_DEBUG'
  )
  const session = await openLive(request)
  try {
    const panel = new XorekPanel(session.page, 'live')
    const start = performance.now()
    const initial = await panel.read(request, false)
    const ready = performance.now()
    const rows = await panel.read(request, true)
    const preview = planFor(request, rows)
    const warmPlanMs = Math.round(performance.now() - ready)
    requireSafe(rowsKey(initial) === rowsKey(rows), 'PANEL_DRIFT')
    requireSafe(
      preview.steps.every((step) => step.action === 'unchanged'),
      'EXPECTED_RECORD_MISMATCH'
    )
    const result = await publicCommand(command, request, rows)
    const dns = result.dns!.checks
    const web = result.services ?? []
    return {
      status: result.status,
      accountMatch: true,
      zoneMatch: true,
      rows: rows.length,
      unchanged: preview.steps.length,
      firstReadMs: Math.round(ready - start),
      warmPlanMs,
      dns: { passed: dns.filter((item) => item.ok).length, total: dns.length },
      service: { passed: web.filter((item) => item.ok).length, total: web.length },
      submits: 0,
    }
  } finally {
    await session.context.close()
  }
}

try {
  const result = await check()
  process.stdout.write(pretty(result))
  if (result.status !== 'Verified') process.exitCode = result.status === 'Pending' ? 3 : 2
} catch (e) {
  process.stdout.write(pretty({ status: 'Held', issue: reason(e), submits: 0 }))
  process.exitCode = 2
}
