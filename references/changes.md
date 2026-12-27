# Private requests and recovery

Start with `xorek-dns init --out ./change.json` in a private working directory. The new file contains the configured account, zone, numeric zone ID and no operations. Keep it at mode 600 and retain the exact file until recovery is no longer needed. `xorek-dns validate ./change.json` checks syntax offline. The current panel is required for conflict detection.

The top-level fields are `version` (1), `environment` (`live` or `simulation`), `account` (the exact displayed account), `zone` (without a trailing dot), `zoneId` (the numeric `elid` from the DNS zone URL as a string), `protectedNames` (relative names) and `changes` (up to 100). Do not use a record ID as the zone ID. The live driver checks the HTTPS origin, account menu, zone heading and parent ID before touching controls.

For live changes, set `protectedNames` explicitly. For example, `["legacy", "preview.sandbox"]` keeps both owners, their descendants and their declared or inferred verification bindings read-only. Use `[]` only after checking that no additional names need protection. A request for the same zone must retain all the entries from the default and active profiles. Additional entries are allowed. Matching existing records can still be compared. These controls supplement the built-in protections and rely on the operator to keep the private configuration accurate.

This example illustrates the operation format with fictional addresses and references. Replace all evidence with actual decisions for the intended use.

```json
{
  "op": "update",
  "before": {"name": "lab", "type": "A", "value": "192.0.2.21", "ttl": 3600},
  "after": {"name": "lab", "type": "A", "value": "192.0.2.21", "ttl": 900},
  "authority": {
    "decision": "change-42",
    "ownerEvidence": "owner-review-42",
    "useEvidence": "occupancy-review-42",
    "continuity": "same-target-42",
    "fallback": "restore-original-ttl-42",
    "disposition": "preserve"
  }
}
```

- A `create` has only `after`. A `delete` has only `before`. An `update` has both, with the same owner and type. Specify the complete old value and TTL. Other values at that owner stay in place. A conflicting sibling TTL stops the operation.
- A, AAAA, CNAME and TXT are writable. Other types are read-only and remain part of drift checks. TTL seconds must be 900, 3600, 10800, 21600, 43200 or 86400. These correspond to the six observed menu choices.
- Names are relative, including underscores where used. Use `@` to inspect the apex. Supply CNAME targets as absolute names ending in a dot. The editor displays them without the dot. TXT input is the actual UTF-8 string, including any meaningful spaces. The driver adds DNS presentation quotes, preserves escapes and checks readback. One writable TXT field accepts 1–255 bytes of printable text. Longer or unsupported forms stop safely.
- Keep each batch free of overlapping changes. The CLI rejects wildcards, CNAME loops or coexistence, doubled suffixes and writes affecting the apex, mail, delegations or protected names. An unchanged comparison needs no mutation evidence.
- Supply `authority` per operation. The panel operator handles the zone and the service owner determines use. Preserve even unlisted assignments. For a transfer, include `disposition` set to `transfer` and a nested `transfer` object with `currentAgreement`, `receivingAgreement`, `continuity`, `fallback`, `acceptance`, `acceptedAt`, `effectiveAt` and `audienceReview`. Use UTC ISO timestamps. Agreements must be distinct and effective. Check source evidence yourself. Placeholder identifiers, aliases and fictional examples supply no authority.
- For a custom verification TXT add `bindingFor` at the operation level with the associated relative owner. For common verification prefixes the runner infers it. Place route creation last. On withdrawal remove the route first. The runner checks A, AAAA, CNAME, HTTPS and SVCB absence independently before removing a binding.

## Review and recovery

1. `xorek-dns plan ./change.json --out ./review.json` saves the exact preview in a new private file. Check all current values, conflicts, unchanged items and reverse operations. Do not paste it into chat.
2. Use `xorek-dns apply ./change.json --decision CHANGE-42` only with explicit authorization. The operator must review a fresh plan. The interactive confirmation expires after five minutes, is tied to the current rows, account, zone and changes, and works once. There is no unattended confirmation flag.
3. A receipt records each attempt before clicking. `Saved` means the full expected rowset was observed. `Unchanged` means zero submissions. `Held` indicates denied or conflicting work. `Partial` means some operations were confirmed. `Pending` requires reconciliation. Publication is checked separately with `verify`.
4. Run `xorek-dns receipt ID` and `xorek-dns reconcile ./change.json --run ID`. The latter rereads the zone and checks public DNS without submitting. An exact post-state can confirm the operation. An unchanged or conflicting result after an ambiguous submission stays on hold. Seek provider confirmation if it cannot be resolved. Never clear a pending receipt to force a retry.
5. `xorek-dns rollback ./change.json --run ID` previews only the original run’s confirmed, unreversed operations, in reverse order. Use a different decision via `--decision UNDO-43` to execute with operator confirmation. For an interrupted undo, reconcile its own ID using the original request. Once safe, preview the remaining work against the original apply ID. Drift, missing proof and active bindings stop recovery.
