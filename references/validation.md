# Validation and timing

## Reproduce the offline checks

Install the locked dependencies and Playwright Firefox as described in the [quick start](../README.md). No XorekCloud account is needed for this section.

| Command | Coverage |
| --- | --- |
| `npm run typecheck` | Strict TypeScript checks without emitting a build |
| `npm test` | Input checks, record semantics, browser controls, receipt handling, DNS and HTTP fixtures |
| `npm run test:properties` | 1,000 generated batches with seed 314159, exact replay, reversal, TXT display and synthetic DNS checks |
| `npm run test:receipts` | Signed receipt readback, matching state transitions, redaction and restoration |
| `npm run test:terminal` | Interactive decline, simulated approval, replay, preview and separately confirmed undo |
| `node scripts/run.ts demo --headless` | Quick end-to-end browser check with no modeled latency |
| `node tests/benchmark.ts 32` | Timed warm previews, simulated saves and unchanged reruns |

The simulator uses a temporary Firefox context at `xorek-simulator.invalid`. Browser requests are intercepted and unexpected destinations are blocked. All fixture values are synthetic. The tests include pagination, shortened cells, stale editors, competing changes, expired login, lost responses, interrupted writers and partial success. Deliberately injected failures exercise recovery.

The optional terminal exercise is interactive. First press Enter to decline. Check the synthetic names, then enter the two displayed confirmations at their respective prompts. It never opens the live profile. Live approvals must be made by an authorized operator in a private terminal.

## What the benchmark measures

One visible Firefox window stays open. The timer records cold startup separately. Each warm trial starts from the same two-row baseline, refreshes the full list, prepares an exact plan and confirms two synthetic TXT additions followed by a CNAME. A second execution must be unchanged and make no submissions. Each trial checks the complete expected state.

| Modeled response | Added latency |
| --- | ---: |
| List | 740–1,020 ms |
| Refresh | 1,320–1,720 ms |
| Editor | 810–1,040 ms |
| Save | 520–820 ms |

The deterministic delay sequence uses seed 42. Output includes each trial, the median, nearest-rank p95, maximum and counters in JSON on stdout. Progress goes to stderr. The benchmark exits unsuccessfully if a trial fails, preview p95 exceeds 3 seconds or three-change apply p95 exceeds 20 seconds. Machine load and browser versions affect timings. Human review, live provider write latency and DNS propagation are outside the measurement.

For release measurements see the [v1.0.0 release](https://github.com/newdarwindev/xorek-cloud-dns/releases/tag/v1.0.0).

## Optional live comparison

Use only a zone you manage. Sign in with `xorek-dns login`. Use `xorek-dns init --out FILE` to create a private request outside the checkout. List already deployed records as `create` operations with the exact `after` names, values, types and TTLs. No change evidence or confirmation is needed for an unchanged comparison.

```sh
node tests/live-read.ts /private/path/expected.json --service /private/path/service.json
```

Omit `--service` to skip the HTTP and TLS checks. The command requires a nonempty live request containing only expected records. It compares two reads, requires all expected records to be unchanged and runs one public verification pass over the supported panel rows. A missing record or drift stops the comparison. The output contains aggregate counts and timing. The command never submits a DNS form. It sends DNS queries to public resolvers and authoritative servers, and the optional service checks perform unauthenticated public requests.

The release candidate passed a live comparison with three unchanged records, 25 of 25 DNS comparisons and 7 of 7 service checks. Its fresh preview took 2.321 seconds. This is a single observation. Production additions, edits, deletion, save recovery and rollback remain untested.
