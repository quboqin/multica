# PlantUML semantic model adapter

This is the model layer for `diagram-elements-v1`, using PlantUML **1.2026.10**.
The dedicated private image exposes the compiled model over HTTP. Document commit,
copy, restore, creation, legacy updates and channel materialization validate their
final candidates through it. Self-hosted Compose uses the model image and a private
Mermaid image pinned to the same release tag; backend startup waits for their
health checks. The release gate requires both architectures, and upgrades retain
the previous environment and data backups for operator-directed recovery.
Browser preflight for new save/copy candidates uses the document's read-authorized
analysis endpoint; the private analyzer address is never exposed. Full drafts are
persisted first, stale checks are cancelled, and already-sent operations replay
their original identity without rechecking a successful receipt. Server-side
final-candidate validation remains authoritative. Unsupported models return a null
count, never zero; the remaining semantic adapters are implementation gaps.

The adapters cover sequence events, Cuca UML models and structured activity
control flow, including association-class provenance and loop-local break targets,
plus MindMap/WBS trees, JSON/YAML/HCL data diagrams, Timing tracks, Gantt schedules and declared nwdiag networks.
Network buses and servers are nodes; author network/server attachments are edges,
with repeated address/property updates retaining the same attachment. Author groups
are containers, not extra connection edges. Implicit hidden buses and automatic
connections used to position standalone servers are excluded. Direct-link provenance
retains the actual bus and endpoint identities: a reused bus with the same unordered
server pair updates one relation, while a new bus retains a separate relation.
The hidden bus and its two layout legs are not extra elements. The first direct
link's named network is an author endpoint, counted with its server attachment.
Address changes, repeated labels and a self relation do not invent extra nodes.
Backward goto targets use previously encountered labels in the same sequence,
including a branch or loop body, and known enclosing targets that precede the
entire control-flow structure. Groups decorate that sequence without introducing
a label scope. Repeated names replace their preceding target; labels encountered
inside a nested control-flow body invalidate older enclosing targets with the same
name, rather than incorrectly resolving a later jump to that older target.
Conditionals with zero or one distinct swimlane register then/elseif-body labels in author
order before the else body and retain their final targets for following instructions.
This includes nested conditionals, transparent groups and both horizontal/vertical
elseif layouts; repeated labels use the last registered target. Switch cases with zero or one distinct swimlane likewise publish targets in case order,
including the final target after the switch. Fork, merge and split bodies with zero or one distinct
swimlane publish in the same author-list order. Their existing join and
termination semantics remain unchanged. Bare single-instruction label/goto bodies
in these structures still need an adapter for the output decorator registration bypass.
While/repeat bodies with zero or one distinct swimlane also publish their final targets
before following instructions, including killed loops. While dispatches bare
label/goto bodies; repeat's output decorator bypasses them, so those repeat forms
still require an adapter. Repeated declarations of the same lane reuse its
container identity. Multiple distinct lanes use separate drawing passes; their
goto relationships remain unknown, including local jumps, until adapted.
Other registration orders require explicit adapters.
Killed repeat loops retain their internal break merge and relations but expose no
exit to following instructions. Killed while loops retain each break relation
to the internal loop boundary without inventing a boundary or merge node; later
instructions form a separate sequence. Forward targets and new targets crossing
swimlane bodies,
breaks combined with special while exits, and the other non-UML models still require explicit adapters. These are implementation gaps, not a new product syntax whitelist.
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

Labels and jumps use uncounted ports. A jump binds to the label visible at
that instruction and ends ordinary fallthrough. The adapter processes ports
in dependency order, forwarding the number of incoming paths once per target.
Two jumps that reach the same activity still contribute two edges. A trailing
label without a successor adds no outgoing edge. A cycle consisting only of
ports leaves the entire source unknown, including a disconnected cycle.
A loop through a real activity remains a normal control-flow edge.

MindMap counts its shared author root once across both directions, then each
child and its parent relation. Distinct equal labels and multiple roots retain
their identities. WBS traverses its model by identity because a left root child
also occurs in the right layout list; code aliases do not add nodes. Explicit
WBS links remain separate author relations, including repeated or self links.
Styles and boxes are attributes, not additional elements.

JSON/YAML retain the parser's data before rendering wraps scalars or replaces
empty containers. The author root is one data node, including a scalar or empty
object/array. Each nested object or array is another data node with one parent
relation, matching the model's container-child relation; primitive property/array
rows are attributes, not additional nodes. Equal data and repeated keys retain
separate occurrences. Titles, highlights and key labels add no elements. The
visitor does not instantiate layout objects. A Java-null parse result is invalid;
a JSON null literal is valid and distinct from parse failure. HCL retains the parser's final named author blocks as independent roots, excluding
its generated multi-block wrapper. Function result/argument wrappers are marked by
object identity and skipped; authored object/array arguments keep their relation
to the nearest author data parent. Equal-shaped author values are not helpers.
Repeated declarations of the same complete block identity follow the parser's
last-value resolution. Scalar arguments and function labels are attributes. The
adapter preserves the pinned grammar rather than interpreting arbitrary Terraform
or executing function calls.

Timing counts final author tracks, state-change events, numeric samples, messages,
time constraints and independent notes/highlight annotations. Untimed author initial
values count once; a numeric track's automatically copied first sample does not
count twice. Events at the same timestamp follow the pinned set/map's final object
identity; separate messages and constraints retain separate identities. State labels,
axis formatting, clock-generated pulses and ruler ticks are not additional objects.
The clock lookup aliases the track map and is not traversed a second time. No panels
or waveform layout objects are instantiated by the visitor.

Gantt counts final task and resource identities, author groups/separators, task
notes, resource assignments and explicit/implicit dependency constraints. Repeated
task declarations update one object; repeated explicit dependency objects remain
separate. A task-resource percentage update retains one assignment, and a later
attached note replaces the earlier note. Relative milestone dates retain their
otherwise discarded dependency; a later absolute date clears that dependency.
Calendar ticks, date/completion/style properties and same-row layout aliases add
no elements. Empty groups count as containers in a valid schedule; the pinned
parser rejects a schedule with no dated tasks during its date validation. Group
membership does not invent dependency arrows. No Gantt layout objects are built.

Salt uses the renderer's actual factory tree without measuring or drawing it.
Explicit grid, border and scroll groups count as containers. Text, buttons,
fields, radio/checkboxes, dropdowns and bitmap placements count as nodes;
labels/options are widget properties, not extra nodes. Merge placeholders,
hidden dot spacers, empty border slots, grid rules and scrollbar decorations
do not add elements. Overwritten border slots use the final retained object.
Dictionary image references each have their own placement identity. Menu and tab
bars are explicit containers; each authored entry retains its object identity.
Popup wrappers are automatic, popup separators are decoration, and repeated
popup items remain distinct. Horizontal and vertical tabs use the same count.
A tree is an explicit container. Each author item counts once even with an empty
or hidden label; text columns are item properties, while extra controls and
nested containers retain their own identities. Parent relations connect to the
last earlier item at a lower author level, including skipped levels; table rules
and the two drawn segments of each relation add nothing.
Malformed factory input is invalid, not a zero count. Model construction and
all analysis still run inside the existing bounded private process.

Board cards are read from the authored activity roots and their BNode children.
Each card counts once, including repeated labels and separate root cards. Stage
ancestry is placement, not a connector; no edges or synthetic containers are
invented. The root card drawn by both header and array paths is still one object.
Stage separators, empty cells and layout coordinates add no elements.

Wire components retain their parsed object identities. A component containing
child components is counted once as a container; leaf components are nodes.
The automatic root and cursor operations add nothing. Standalone `print` objects
are notes, explicit `spot` objects are point nodes, and each horizontal or
vertical link object is one edge regardless of arrowheads, label or coordinates.
Component labels, sizes and colors are properties. The visitor does not call
layout or drawing methods; upstream parsing itself may measure text or positions.

Packet diagrams count the original authored PacketItem objects once each,
including repeated labels or bit ranges. Automatic row fragments, indicators,
frame wrappers and layout gaps add nothing; bit positions, lengths, rotation
and height are field properties. No adjacency edges are invented. The visitor
reads packetItems without invoking build or drawing; upstream checkFinalError
already builds the layout, and that parsing cost remains in the request budget.

Git diagrams preserve the actual name-indexed commit nodes and each parent
relation from GNodeBuilder before linear chains are merged for drawing. Repeated
names share the upstream model identity; repeated parent relations remain
separate. Comments are attributes, not independent note objects. The visitor
does not invoke Smetana or count ASCII characters. Existing parser construction
and compression costs remain within the same deadline.

Chen EER diagrams use a separate adapter for their entity, relationship, attribute
and specialization-constraint identities. Composite attributes are nodes with owner
relations, not containers or plain attribute rows. The d/o/U constraint is a semantic
node with parent/child connections; cardinality, participation and style are
properties. Actual repeated links remain separate, while invalid duplicate attribute
or specialization identities follow the parser's rejection. Public model interfaces
suffice here; no additional upstream patch or layout execution is needed.

Regex and EBNF count the compiled expression. Each occurrence of an atom
contributes one node. A retained operation contributes one container and one
edge for each direct operand, including repeated occurrences. Adjacent choices
or concatenations of the same kind form one n-ary operation. Parentheses used
only for precedence, helper circles and connector segments have no identity.

Regex follows both literal merges in the pinned compiler. A character class
or merged literal is one atom. Named groups, assertions and quantifiers
are unary operations, including a bounded repeat drawn with two wrappers.
Independent expressions left on the same Regex stack have no single confirmed
root and return an unknown count for the entire source.

EBNF compiles each rule to its semantic expression and the corresponding
engine instructions. Only rendering executes the drawing instructions.
A rule contributes one container, with one edge to a nonempty right side.
An explicit empty string is a terminal. References and repetition bounds
are never expanded. The exception operator joins its two operands once.
Independent notes and retained rule or operand annotations count once each.
Missing operands, extra expressions and syntax errors in deferred compilation
invalidate the source, even when an earlier rule was valid.

The adapter identifier is `plantuml@1.2026.10+semantic-model.34`.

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
not source text.

## Private analysis runtime

`Dockerfile.plantuml` builds the recorded model extensions and adapter against the
hash-verified jar from the pinned upstream image. The image includes their complete
modified sources, license, reversible patch and provenance under
`/opt/multica/plantuml-model/source`. It does not download code at runtime.

```sh
docker compose -f docker/plantuml-analysis.compose.yml up --build --wait
MULTICA_PLANTUML_ANALYSIS_TEST=1 node --test scripts/plantuml-analysis.test.mjs
docker compose -f docker/plantuml-analysis.compose.yml down
```

The integration test requires the built image and owns a separate Compose project.
There are no published ports or host mounts. Authorized peers reach port 8080 on
the internal Docker network. This network blocks external egress; it is not an
authorization boundary between its attached peers. Run the image only privately.

`POST /analyze` accepts exact UTF-8 source bytes and returns bounded JSON metadata:
contract, parser, SHA-256 source hash, status, categories and count. Invalid or
unsupported models return a null count. Counts above 1000 remain exact; the
application must map them to its capacity rejection. `/png` retains the existing
renderer, and `/health` reports readiness. All three compute endpoints share one slot,
with no queue or source cache; contention returns 503 with `Retry-After: 2`.

The non-root, read-only container has 512 MiB memory (including swap), one CPU,
128 PIDs and a private 128 MiB tmpfs. The PID bound matches the existing private
renderer and includes the parent JVM and each child JVM's native threads. Each
request starts a SANDBOX JVM with a cleared environment and 256 MiB heap. Input
is limited to 2 MiB. Single-source metadata is limited to 8 KiB. Legacy
single-source requests detect a disconnect at response time. GNU timeout
bounds their computation including startup to nine seconds.

The private batch endpoint uses the framing in `docker/diagram-batch-protocol.md`
and returns at most 4096 bytes. Its nine-second deadline includes upload and
all diagrams. The supervisor observes peer closure on the dedicated connection
after reading the body and kills the process group on disconnect. Only the
supervisor opens the pinned JDK HTTP implementation to access that channel.
A JDK upgrade must verify the channel lookup and disconnect tests. Failure to
obtain the channel stops processing before spawn. Capacity is released after
process reaping.

One fresh JVM processes the candidate in order. Each item creates a new model
loader with only the platform as parent and a fresh thread without inherited
thread locals. PlantUML classes and the adapter load together, isolating static
configuration, skin, theme, sprite and preprocessor caches. Each call creates
its own reader, defines, blocks, visitors and identity counts. Only scalar
metadata crosses back. Thread exit and loader close precede coverage. Failure
to clean up aborts the candidate. Logical isolation does not imply immediate
class unloading or memory reclamation. Repeated model initialization remains
a cost within the single batch deadline.

Timeouts return 504; process failures return 503 and malformed output returns 502.
No source or child stderr is logged. Configure the application's existing
`PLANTUML_URL` with this model-enabled private service; a PNG-only renderer cannot
validate document writes. The Go client verifies the contract, parser, exact source
hash, model family and category sum. Callers authorize before analysis, release
their preparation transactions and recheck current permissions and the final
candidate before committing. Existing successful operation receipts are replayed
after current authorization without another analysis. Invalid or unknown models
return 422, over-capacity diagrams return 413, and unavailable analysis returns 503;
rejected writes preserve the stored version and resources.
Model and private HTTP tests alone do not establish
the document save or page-loading performance targets.

BPM counts the model's semantic start circle and authored event/merge nodes,
including the split and merge generated by an explicit branch. Each Add event
creates one sequential relation; each Goto event creates one relation, retaining
parallel and self relations. Resume changes the current node without adding an
edge. The adapter validates earlier target availability but does not choose among
repeated target IDs: Grid's choice cannot change this count. Duplicate labels and
IDs retain their actual node objects. Missing or forward targets fail before
layout; neither Grid cleaning nor drawing is needed to analyze the graph.

Files models count actual folder containers, file entries and independent notes.
Same-name folders reuse upstream identity; repeated files remain separate. The
automatic root, indentation, icons and note text do not add nodes or relationships.

Flow counts actual ActivityBox instances (including the first tile) and each Path
relation. Repeated labels, repeated links and self-links retain model identity;
positions and endpoint decorations do not add elements. The adapter does not run
layout or drawing; position work already performed by parsing remains in the budget.
