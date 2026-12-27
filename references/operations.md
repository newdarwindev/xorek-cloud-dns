# Operating the installed CLI

## Local setup

The suggested command path is `~/.local/bin/xorek-dns`. It needs Node 24 or newer with native TypeScript support, Playwright Firefox and `/usr/bin/dig`. `xorek-dns doctor` checks local dependencies without opening a browser. From a clean copy of this skill, use `npm ci --ignore-scripts` and `./node_modules/.bin/playwright install firefox` if dependencies are absent. Use `npm test` for offline tests and `npm run benchmark` for 32 delayed trials in one visible simulator tab. The demo is quicker and does not model network latency.

The per-user profile is `~/.config/xorek-cloud-dns/default.json` with mode 600. Use the fields described in [changes](changes.md). The dedicated Playwright profile lives under `~/.local/share/xorek-cloud-dns/firefox`. Sign in directly in that browser. Do not import cookies, copy profiles, use the clipboard for record fields, enable traces or store passwords in requests. Reuse the same process with `xorek-dns session` to avoid browser startup. If the profile is busy, use the existing interactive session or exit it normally.

Private receipts and the local signing key live under `~/.local/state/xorek-cloud-dns`. Keep them together. They contain keyed fingerprints in place of account, zone and record text. A lock excludes other writers for that zone. If a process was interrupted, use `plan` to find any pending run ID. Reconcile with the original request. Only reconciliation can reclaim a valid lock after proving its writer has exited. Never remove recovery history or force an active lock.

## Read and verify

- `list` and `inspect NAME` compare the exact zone and owner across all pages. Shortened cells require full-value confirmation. If the header, parent, login, pagination or controls are ambiguous, stop. The observed interface is in English.
- `verify --once` uses the panel as the expected snapshot, including supported apex and protected records. For a specific approved change use `verify ./change.json`. Without `--once`, waiting for DNS is bounded at two minutes. Each question has an index in request order. Results show resolver, authoritative status, response class, counts and TTLs without record values. A recursive TTL may have counted down. Only authoritative TTLs must equal the configured value.
- `service --service FILE` checks TLS hostname, HTTP upgrade, expected sign-in page and form, anonymous denial, and existing sites. Combine with DNS via `verify --once --service FILE`. Start with a private mode-600 copy of the [service example](../examples/service.example.json). Give the service file a host in the intended zone, `signInPath`, exact `title`, `denialPath`, `denialStatus` (401 or 403) and optional `existing` entries with `host`, `path` and an expected title, body or byte count (`expectedTitle`, `expectedBody`, `expectedBytes`). A separately authorized public GET can use `readOnly` with `path` and `marker`. Checks use no login cookies. Do not add an authenticated endpoint without an approved means of testing it.
- Report publication, TLS, sign-in and access checks independently. A redirect or a generic success page alone cannot demonstrate expected behavior. Do not add a dynamic IP updater for a managed CNAME.

The CLI uses status 0 for success, 2 for held, partial or failed checks, and 3 for pending. In a session, read the JSON status after each command. A normal terminal session ends with `exit`. Logs and correspondence should contain only redacted summaries and receipt IDs.

## Removing the command or skill

Exit every active session and finish any pending reconciliation. If you intend to retire the dedicated browser profile, sign out of XorekCloud in that window. Inspect the targets of `~/.local/bin/xorek-dns` and `~/.codex/skills/xorek-cloud-dns` with `readlink`. Remove only the links you created for this checkout. Start a new Codex session to refresh skill discovery.

Removing the links does not change DNS. Retain the original requests and private state directory, including the local key, while any operation might need verification or reversal.
