# Fixed-candidate Web build diagnostics

Use the existing `ci.yml` manual entry with `target_sha` set to a full
40-character commit from this repository. The `diagnostic` input defaults to
`web`; `go` selects the separate [Go diagnostic](GO-TEST-DIAGNOSTIC.md).
Leave `target_sha` empty for normal full CI.
PR, push and scheduled checkouts, path selection and required gates are unchanged.

```bash
gh workflow run ci.yml --repo quboqin/multica --ref feat/MAGI-77-document-port \
  -f target_sha=24618cfc027209c5d98534be4931fcbeb2637005
```

The dispatch ref must contain this diagnostic implementation. It identifies the
workflow source, not the candidate. The isolated `web-build-diagnostic` job
checks out both separately, records both SHAs, and does not run or satisfy the
normal required gates. Never combine its result with checks for another SHA.
GitHub must accept the dispatch before any runner evidence exists; an Actions
rejection is not a build result and this entry does not bypass account settings.

The standard Ubuntu runner uses Node 22 and the candidate's pinned pnpm version,
then installs with `--frozen-lockfile` and runs `pnpm --filter @multica/web build`
directly, without Turbo task caches or restored build artifacts. Type checking
remains part of `next build`. This matches the local serial command, 2 GiB Node
heap, Rayon 2 and 600-second build deadline; unlike local `make env-exec`, it has
no `.env.worktree`, API, database or daemon. Fresh checkout is required; local
build output or environment files cause an explicit refusal instead of deletion.

Download the `web-build-diagnostic-<SHA>-<run-id>` artifact even on failure. It
contains install/build logs, exit codes and elapsed times, resolved Node/pnpm/
Next/TypeScript versions, lockfile hash, workflow provenance, GNU time records,
and before/during/after RAM, cgroup memory/CPU and disk observations. Missing
metrics are marked unavailable. The artifact contains neither built application
files nor environment dumps, and expires after 14 days. Setup failures before
the diagnostic script starts have only the Actions step logs, not a resource
report. Hosted runner capacity must be read from that run, not inferred from its
advertised size. This diagnostic does not publish, deploy, tag, run agents, or
replace final full-head validation.

For local tool verification, use `node --test scripts/web-build-diagnostic.test.mjs`.
These tests use fake build commands; their success is not a production build.
The script itself requires Linux, GNU `time`/`timeout`, a clean candidate checkout,
and Node 22 with that candidate's pnpm already on PATH. Its interface is
`DIAGNOSTIC_TARGET_SHA=<full-sha> node <workflow-checkout>/scripts/web-build-diagnostic.mjs <candidate-checkout> <report-dir>`.
Keep the report directory outside the candidate checkout. No secret is needed.
