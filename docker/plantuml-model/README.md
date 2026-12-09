# PlantUML semantic model adapter

This is the model layer for `diagram-elements-v1`, using PlantUML **1.2026.10**.
It is not yet connected to the private HTTP renderer or document writes. Existing
preview support is unchanged. Unsupported models return a null count, never zero.

The adapters cover sequence events, Cuca UML models and structured activity
control flow, including association-class provenance and loop-local break targets.
Activity goto/label targets, breaks combined with killed loops or special while
exits, and non-UML models still require explicit adapters. These are implementation gaps, not a new product syntax whitelist.
Counts aggregate every parsed block;
page boundaries do not reset the total. Sources and source hashes remain exact.

The pinned parser retains attached life events in `events()`. Message boolean
flags must not be counted a second time. Narrow model extensions preserve
information otherwise unavailable after parsing:

- sequence participant identities before `hide unlinked` filters rendering;
- every declared participant box, including empty boxes;
- a marker on generated note attachment links, distinct from explicit relations
  to named notes. Old activity notes and member-tip layout links use the same
  marker; each final member tip is one note, not an extra helper node;
- semantic identity shared by the two fragments of a state transition label;
  author association diamonds remain nodes, and repeated transitions remain
  separate relations. Transition helper names use diagram-local unique identities,
  avoiding the upstream millisecond-name collision on repeated transitions;
- association-class relation fragments and their cloned notes retain the original
  identities; implicit base relations count once, while the second attachment's
  invisible layout connector does not count. Explicit hidden relations still count;
- the complete activity instruction tree, named swimlanes, child lists, branch
  bodies and termination/backward metadata, exposed through read-only getters.

`activity/ActivityElements.java` composes entry/exit control flow. A sequence of
n activities has n nodes and n−1 edges. Conditional branches, merge points,
fork/join, switch, while/repeat and explicit start/stop/end/connectors contribute
their semantic nodes and edges; groups, partitions, swimlanes and notes are
counted separately. Empty branches are direct paths, and killed/terminated
paths do not invent outgoing edges. A terminated fork arm has no outgoing edge;
the explicit fork/merge join remains, whereas a split with all arms terminated
has no exit. A repeat body terminating before its condition has no edge from the
terminal node to that condition. Breaks route to the nearest loop exit through
uncounted ports; repeat breaks share the model's exit merge. Routed connections
are resolved only after their targets exist, retaining distinct parallel paths. No layout tiles are constructed to count
elements. Forms without an implemented target/reachability adapter fail with
an unknown count for the entire diagram, including mixed source blocks.

The adapter identifier is `plantuml@1.2026.10+semantic-model.3`.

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
