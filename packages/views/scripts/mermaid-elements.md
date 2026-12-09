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

This module is currently a development and verification entry, not a production
service. Production integration still requires full syntax/boundary acceptance,
an OS/container filesystem and network boundary, an RSS/process budget, global
admission control, shutdown ownership, and packaging of the locked runtime and
licenses. The JSDOM instance does not load resources or execute scripts, but this
alone is not an OS network sandbox. No document write path uses this module yet.
Mermaid's own 1000-edge parse limit can reject a source before its exact count is
available; that rejection must not be reported as a measured element count.

Run the real model and process-boundary tests with:

```sh
pnpm --filter @multica/views exec vitest run scripts/mermaid-elements.test.ts scripts/mermaid-elements-families.test.ts scripts/mermaid-elements-process.test.ts --maxWorkers=1
```
