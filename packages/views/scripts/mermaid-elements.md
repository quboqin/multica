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

`POST /analyze` accepts exact UTF-8 source bytes (2 MiB maximum) and returns the
bounded analysis object; it is not a public or authenticated document endpoint.
All API replicas must use the same service instance: its single admission slot
rejects concurrent requests with 503/Retry-After, without a queue or source cache.
Disconnects cancel and reap the worker process group before releasing the slot;
the container init reaps orphaned descendants. Input has a 9 second upload budget,
followed by the worker's 9 second compute deadline (API clients have a 10 second
total budget). Timeout is 504; process/output/version failures are 503. Syntax
errors and unsupported models retain null counts. Nothing logs submitted source.

The Go `internal/diagramanalysis` client verifies the exact hash, parser/contract,
category shape and sum before accepting a result. It sends no credentials, uses
no proxy and follows no redirects. It must run after authorization and outside
write transactions; a final candidate CAS remains mandatory. The content commit,
private copy and version restoration paths use this client. This topology is not yet part of self-host upgrades
or release images. Complete write integration, PlantUML models and acceptance
remain outstanding; starting this container alone does not protect writes.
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

Create and channel writes, generic legacy updates, browser prechecks, PlantUML analysis, and self-host
release wiring remain to be integrated; this is not a complete write boundary.
No parser time is excluded from end-to-end measurements.
