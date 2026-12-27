# Xorek Cloud DNS

An unofficial command-line client and Codex skill for the XorekCloud BILLmanager DNS panel. It drives the English-language interface in Playwright Firefox. Keep one window open with `xorek-dns session` to avoid launching and signing in for every command.

**Start with the offline demo.** It creates two TXT bindings and a CNAME in an isolated browser, repeats the request and reverses the three changes. It uses synthetic data and needs no account. The live workflow requires an operator to review the exact plan and type a one-use confirmation.

## Try it locally

Use Node.js 24 or newer, npm and a Unix-like system. The CLI runs TypeScript directly. Live work needs a graphical desktop and `/usr/bin/dig` for DNS checks. The release was tested on macOS with Apple silicon.

```sh
git clone https://github.com/newdarwindev/xorek-cloud-dns.git
cd xorek-cloud-dns
npm ci --ignore-scripts
./node_modules/.bin/playwright install firefox
node scripts/run.ts demo --headless
```

A successful demo reports `Verified`, `restored: true` and `liveSubmits: 0`. Replay makes zero attempts. Omit `--headless` to watch the simulator.

To expose the command and optional Codex skill, link the checkout from a stable location. These commands leave existing installations alone.

```sh
mkdir -p "$HOME/.local/bin" "$HOME/.codex/skills"
cli="$HOME/.local/bin/xorek-dns"
skill="$HOME/.codex/skills/xorek-cloud-dns"
if [ ! -e "$cli" ] && [ ! -L "$cli" ]; then
  ln -s "$PWD/scripts/run.ts" "$cli"
fi
if [ ! -e "$skill" ] && [ ! -L "$skill" ]; then
  ln -s "$PWD" "$skill"
fi
export PATH="$HOME/.local/bin:$PATH"
xorek-dns --version
```

You can always use `node scripts/run.ts` from the checkout. Open a fresh Codex session to use [the skill](SKILL.md).

## Connect a zone

Create a private profile from the [example](examples/profile.example.json). The copy command refuses to overwrite an existing file.

```sh
config="$HOME/.config/xorek-cloud-dns"
mkdir -p "$config"
(umask 077 && set -C && cat examples/profile.example.json > "$config/default.json")
```

Edit the private copy before connecting. Use the account email displayed by the panel, the exact zone without a final dot and the numeric `elid` from that zone’s `domain.opdns` URL. Keep `changes` empty in the default profile. In `protectedNames` list the relative names that must stay read-only, including any production routes and existing assignments. Descendants and associated verification bindings inherit protection. Read [the change rules](references/changes.md) before preparing a request.

```sh
xorek-dns doctor
xorek-dns login
xorek-dns session
```

Complete sign-in and MFA in the dedicated Firefox window. The CLI never needs a password in the profile. In a session, try `list`, `inspect @`, `verify --once` and `exit`. DNS verification sends public record names to the authoritative servers, Cloudflare and Google. Use it only for records you intend to query publicly.

## Commands

| Goal | Command | Result |
| --- | --- | --- |
| Read all pages | `xorek-dns list` | Redacted record summaries |
| Compare an editor with the grid | `xorek-dns inspect NAME --editor` | Readback followed by cancel |
| Prepare a blank private request | `xorek-dns init --out FILE` | Owner-only JSON, no overwrite |
| Check syntax without connecting | `xorek-dns validate FILE` | Schema and profile checks |
| Preview a change | `xorek-dns plan FILE` | Unchanged, proposed or held operations |
| Submit an authorized change | `xorek-dns apply FILE --decision REF` | Fresh review and a terminal prompt |
| Check DNS and optional web behavior | `xorek-dns verify --once --service FILE` | Separate DNS, TLS and HTTP results |
| Inspect a receipt | `xorek-dns receipt ID` | Attempts and confirmed operations |
| Resolve an uncertain save | `xorek-dns reconcile FILE --run ID` | Read-only comparison without retry |
| Preview a reversal | `xorek-dns rollback FILE --run ID` | Only confirmed, unreversed changes |

A, AAAA, CNAME and TXT records support create, exact value or TTL update and delete. Other record types remain in the snapshot for drift checks. An apex, mail or delegation conflict holds the batch. An uncertain submission stops the run. Keep the original request and receipt ID for recovery. Reversal requires a separate decision and confirmation.

Default output hides names and values. Exact previews, Firefox data, private JSON, receipts and the local signing key belong outside this repository. See [operations](references/operations.md) for storage, failure handling and removal.

## Test and measure

```sh
npm run typecheck
npm test
npm run test:properties
npm run test:receipts
npm run benchmark -- 1
```

The standard suite and benchmark use local fixtures. The last command opens a visible simulator for one delayed trial. Omit `-- 1` for 32 trials. See [validation and timing](references/validation.md) for the test design, optional interactive checks and explicit live comparison procedure.

**Live test scope** — The signed-in panel, unchanged preview, DNS answers and public service checks were tested read-only. Creation, edits, deletion, interrupted saves and rollback were tested in simulation. No production write latency was measured.
