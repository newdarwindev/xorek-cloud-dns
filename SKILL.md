---
name: xorek-cloud-dns
description: "Manage DNS records in XorekCloud (Xorek Cloud, my.xorek.cloud, BILLmanager domain.opdns) using the installed xorek-dns Playwright Firefox CLI. Use for Xorek zone reads, exact change previews, supervised create, value or TTL update, delete, DNS publication checks, reconciliation and scoped rollback. Other DNS providers and unrelated Xorek billing or server tasks are outside this skill."
---

# Xorek Cloud DNS

Use the local `xorek-dns` command. See [installation](README.md) if it is missing. If PATH omits it, use `~/.local/bin/xorek-dns` or `node scripts/run.ts` from this skill. For a single request use one command. For repeated work run `xorek-dns session` in a private interactive terminal, then enter commands without the prefix. Each command checks the current list in the same signed-in window. Exit with `exit`.

- `xorek-dns list` reads all pages for the configured account and zone. `xorek-dns inspect NAME` selects one relative owner. Add `--editor` for an independent comparison in the editor. Inspection cancels the form.
- `xorek-dns plan FILE` previews the exact requested changes. `xorek-dns init --out FILE` creates a private blank request. See [record format and recovery](references/changes.md) for edits, TTLs and protection rules.
- `xorek-dns verify --once` compares the supported panel records with all discovered authoritative servers and two public resolvers. `verify FILE` checks the requested result without opening the panel. Omit `--once` to wait up to two minutes. Report panel, DNS and service results separately.
- `xorek-dns demo` exercises create, unchanged replay and rollback in an isolated offline simulator. For setup, service checks and failure handling see [operations](references/operations.md).

Use the default private profile only when it matches the intended task. For another zone use its own private request. If prompted, have the operator sign in at `https://my.xorek.cloud` using `xorek-dns login`. Leave credentials, MFA, browser data and raw values out of logs and chat. Default output is redacted. Add `--out NEWFILE` for exact local review. Use `--full` only on a private terminal.

## Changes

Preview by default. Preserve other uses, including unlisted ones. A missing record or an alias does not establish the right to change a name. Keep `protectedNames` and their descendants and bindings read-only. Preserve these entries when creating a request. Never apply the synthetic example to production.

For an authorized exact change use `xorek-dns apply FILE --decision REF`. The operator reviews the fresh before/after values and recovery steps on a private terminal and enters the one-use confirmation personally. Do not enter it for them. A change in scope, expiry, stale row or uncertain save stops the run. Keep the original private request and the run ID.

Use `xorek-dns reconcile FILE --run ID` on an uncertain result. Never resubmit on a timer. Preview undo with `xorek-dns rollback FILE --run ID`. Only confirmed, unchanged work from that run is eligible. Execute with a separate decision and confirmation. Withdraw the route and verify its disappearance before removing its verification bindings.
