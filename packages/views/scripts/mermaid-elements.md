The `mermaid-elements` verification adapter parses with the installed, locked
Mermaid 11.14.0 package and passes its semantic database to the pure counter in
`@multica/core/documents/mermaid-elements`. It does not render SVG or count source
lines. Each invocation has a fresh child process, a 2 MiB input limit, a 256 MiB
V8 heap limit, an 8 KiB stdout limit and a parent-enforced 9 second deadline.
Cancellation and deadline completion wait for the child to close. The child
receives no inherited environment credentials or Node injection options.

The counter has explicit adapters for all 27 families in `diagram-elements-v1`.
Each family uses its own semantic model: state notes exclude layout parents and
leaders; Gantt dependencies come from parsed task start expressions; packet fields
come from the original AST, not word fragments. `documents/mermaid-element-analysis`
is shared browser/worker logic. It uses the same MIT-licensed `@mermaid-js/parser`
1.1.0 already locked under Mermaid, declared directly by views, on the safely
preprocessed `Diagram.text` for packets. This does not add an alternative grammar.
Unrecognized families or changed model shapes return `unsupported` with a null
count, never zero. Parser grammar errors return
`invalid`; runtime failures reject the invocation. No parser diagnostics or
source text cross the output boundary. Every result identifies the contract,
parser and exact UTF-8 source hash. A counted result can exceed 1000; callers must
not confuse successful analysis with permission to save.

`Dockerfile.mermaid` exports only the locked parser dependency closure, its original
licenses and `runtime-packages.json`; it does not install from a new manifest or
resolve new versions. `docker-compose.diagram-analysis.yml` provides a private
integration topology, with an internal network, no published ports or host mounts,
read-only filesystem, unprivileged user, dropped capabilities, 512 MiB cgroup
memory/swap ceiling and 32 PID ceiling. Internal peers can reach one another;
this network prevents external egress, not communication with authorized peers.
JSDOM itself is not the OS network boundary.

The image build bundles the DOM entry from the exported dependency tree with
esbuild. The original packages and licenses remain in the image. The bundle
resolves the default stylesheet and XHR worker inside that tree. CSS-tree still
loads its own package data. Both worker entry points use this same module.
Each new process creates its own DOM. No document, model or parse result is
included in the bundle. Run the packaged-runtime checks below after updating
jsdom, including from the final read-only image to verify relative paths.

`POST /analyze` accepts exact UTF-8 source bytes (2 MiB maximum) and returns the
bounded analysis object; it is not a public or authenticated document endpoint.
All API replicas must use the same service instance: its single admission slot
rejects concurrent requests with 503/Retry-After, without a queue or source cache.
Disconnects cancel and reap the worker process group before releasing the slot;
the container init reaps orphaned descendants. On POSIX, pipe close alone does
not establish that the group is gone. The parent checks for ESRCH with signal 0
within the existing worker budget. If the group remains visible or probing
fails, admission stays closed until a subsequent request confirms ESRCH.
Input has a 9 second upload budget,
followed by the worker's 9 second compute deadline (API clients have a 10 second
total budget). Timeout is 504; process/output/version failures are 503. Syntax
errors and unsupported models retain null counts. Nothing logs submitted source.

The Go `internal/diagramanalysis` client verifies the exact hash, parser/contract,
category shape and sum before accepting a result. It sends no credentials, uses
no proxy and follows no redirects. It must run after authorization and outside
write transactions; a final candidate CAS remains mandatory. Content commit,
private copy, version restoration, creation, legacy document updates and channel
materialization use this client. Self-hosted Compose supplies both private
analyzers from the same release tag, waits for health checks, and includes them in
release and upgrade checks. The isolated Stage driver builds both analyzers from
its explicit candidate. These entry points do not establish complete acceptance
or performance compliance; starting this container alone does not protect writes.
Mermaid's own 1000-edge parse limit can reject a source before its exact count is
available; that rejection must not be reported as a measured element count.

Run the real model and process-boundary tests with:

```sh
pnpm --filter @multica/views exec vitest run scripts/mermaid-elements.test.ts scripts/mermaid-elements-families.test.ts scripts/mermaid-elements-process.test.ts --maxWorkers=1
```

The document content commit handler uses `MERMAID_ANALYSIS_URL` from trusted API
configuration. It extracts actual Markdown fences, including format 0 and nested
columns, from the final merged candidate. After checking edit access and a
successful mutation receipt it releases the preparation transaction before HTTP
analysis, then locks and rechecks access, receipt, version and revision before
writing. A racing title/body change returns 409. Invalid/unsupported input returns
422, more than 1000 elements returns 413, and unavailable/deadline results return
503/504. Failed commits preserve the saved source/version and create no receipt.
Successful receipt replay does not require a live analyzer.

Private copy checks current read access and a successful receipt before analysis,
analyzes the final resource-rewritten draft outside the write transaction, then
rechecks access, receipt and source resources before atomic creation. Rejections
clean up unbound cloned resources. A newer source body does not replace the fixed
local draft being copied. Restoration analyzes the selected historical body
outside a transaction, then rechecks edit access, the current revision and the
selected snapshot before writing. Historical reads remain available even when a
new write would be rejected.

Browser preview/export and new save/copy candidates use the shared Mermaid
adapter. PlantUML preflight uses the document's read-authorized API, never a
browser-visible private service address. Drafts are persisted before checking;
changed input cancels stale results. Already-sent operations replay their original
identity without a new preflight that could block an existing successful receipt.
Neither browser result replaces server analysis of the final merged candidate.

Each server source diagram currently starts a fresh interpreter. A document with
multiple diagrams therefore pays startup repeatedly inside its caller's existing
deadline; the private nine-second limit does not extend a shorter caller budget.
Measure full request latency separately from instrumented startup profiles, and
include module loading, DOM initialization, parsing and process teardown. Changes
to batching or interpreter lifetime require the diagram contract's architecture
review; a compilation-cache experiment is not evidence of a passing save SLA.

## Candidate-local Mermaid batches

The private `/analyze-batch` endpoint accepts the fixed frames and binding headers
in `docker/diagram-batch-protocol.md`. It shares the existing single slot with
`/analyze`, with no queue. One fresh process evaluates the language subset in
order, including duplicates and empty sources. A single 9 second budget includes
upload, spawn, all model evaluations and teardown. Output is at most 4096 bytes.
The worker records coverage only after analysis and cleanup, stops on its first
semantic rejection, and exits. The server responds and releases capacity only
after child close; cancellation kills/reaps the process group. No fallback to
single-source requests is used. All six write paths bind the final candidate to
the Go verifier. It joins both language results and selects the lowest global
error index after verifying each executed prefix.

Packaging applies six hash-pinned MIT-source patches only to the private dependency
copy. `runtime-reset-patches.json` records original/modified SHA-256 and reversible
replacements; original licenses remain included. The model hook captures the actual
DB instance before parsing, including getter-created DBs on errors; cleanup calls
that DB's clear and detaches retained parser yy. Info has a read-only version DB.
Four clear-method patches reset retained class/timeline/block counters and the
Gantt task lookup; no renderer is called. The AST hook drops the full Langium parser service graph (tokens, CST builder,
AST and errors), retaining only loaded grammar/module code. Parser reinitialization
cost remains in the candidate budget. A reset failure terminates the candidate.
Fixed strict configuration is reinstated before and after each graph; no SVG is
rendered. The candidate DOM is closed at completion. These hooks are neither a
cross-candidate warm worker nor a source/result cache.

Explicit packaged-runtime verification:

```sh
node packages/views/scripts/package-mermaid-runtime.mjs <new-runtime-directory>
MULTICA_MERMAID_BATCH_RUNTIME=<runtime-directory> node --test scripts/mermaid-batch.test.mjs
```

The direct session matrix tests 27 baselines and 27x27 ordered transitions; its
suite deadline is not a worker deadline or a claim that a 729-pair batch meets 9s.
Separate actual disposable-worker tests keep the production deadline, source
binding and per-diagram 1000 boundary. Private HTTP and document-save acceptance
must be reported separately from direct session/model tests.
