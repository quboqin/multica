# PlantUML semantic model adapter

This is the model layer for `diagram-elements-v1`, using PlantUML **1.2026.10**.
It is not yet connected to the private HTTP renderer or document writes. Existing
preview support is unchanged. Unsupported models return a null count, never zero.

The initial adapters cover sequence events and the directly readable Cuca UML
models. Association-class layout fragments, member tips, new activity diagrams
and non-UML models still require explicit adapters. This is an implementation
gap, not a new product syntax whitelist. Counts aggregate every parsed block;
page boundaries do not reset the total. Sources and source hashes remain exact.

The pinned parser retains attached life events in `events()`. Message boolean
flags must not be counted a second time. Three narrow model extensions preserve
information otherwise unavailable after parsing:

- sequence participant identities before `hide unlinked` filters rendering;
- every declared participant box, including empty boxes;
- a marker on generated note attachment links, distinct from explicit relations
  to named notes. The old activity note command uses the same marker.

No private-field reflection, source-text heuristic or rendering output is used.
The patched sources retain upstream license headers. `upstream.json` records
original and modified file hashes, plus the jar hash extracted from the pinned
server image. Upstream trailing whitespace is removed before applying the
zero-context `semantic-model.patch` (`git apply --unidiff-zero`); both raw and
normalized upstream hashes are recorded. The default script test reverses the
patch and verifies the exact normalized source hashes. No whitespace-check
exceptions or modified jars are checked in.

Upstream: [PlantUML v1.2026.10 source](https://github.com/plantuml/plantuml/tree/v1.2026.10/src/main/java).
The modified sources, adapter and Java tests use GPL-3.0-or-later; the full license
is in `COPYING`. Preserve these sources, patch and provenance with any future
runtime distribution containing the compiled modifications.

Run the actual parser tests from the repository root:

```sh
MULTICA_PLANTUML_MODEL_TEST=1 node --test scripts/plantuml-elements.test.mjs
```

The opt-in test uses the fixed server image, verifies its jar, compiles the
adapter and model extensions, and executes the real Java tests in an owned
non-root container with no network, a read-only filesystem, 512 MiB memory,
32 PIDs and one CPU. Its 100-second test-driver limit includes compilation and
all test cases; it does **not** replace the production 9-second request budget.
The CLI program requires SANDBOX and emits only bounded metadata,
not source text. Private HTTP lifecycle, aggregate request admission, resource
limits and write-path integration remain separate work before product use.
