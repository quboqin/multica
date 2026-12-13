// SPDX-License-Identifier: GPL-3.0-or-later
import java.nio.ByteBuffer;
import java.nio.charset.CodingErrorAction;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.*;
import net.atmp.CucaDiagram;
import net.sourceforge.plantuml.packetdiag.PacketDiagram;
import net.sourceforge.plantuml.gitlog.GitDiagram;
import net.sourceforge.plantuml.cheneer.ChenEerDiagram;
import net.sourceforge.plantuml.bpm.*;
import net.sourceforge.plantuml.filesdiagram.*;
import net.sourceforge.plantuml.ebnf.PSystemEbnf;
import net.sourceforge.plantuml.regexdiagram.PSystemRegex;
import net.sourceforge.plantuml.flowdiagram.FlowDiagram;
import net.sourceforge.plantuml.wire.WireDiagram;
import net.sourceforge.plantuml.board.BoardDiagram;
import net.sourceforge.plantuml.board.BNode;
import net.sourceforge.plantuml.nwdiag.NwDiagram;
import net.sourceforge.plantuml.salt.PSystemSalt;
import net.sourceforge.plantuml.salt.element.*;
import net.sourceforge.plantuml.SourceStringReader;
import net.sourceforge.plantuml.abel.Entity;
import net.sourceforge.plantuml.activitydiagram.ActivityDiagram;
import net.sourceforge.plantuml.activitydiagram3.ActivityDiagram3;
import net.sourceforge.plantuml.activitydiagram3.ActivityElements;
import net.sourceforge.plantuml.classdiagram.ClassDiagram;
import net.sourceforge.plantuml.descdiagram.DescriptionDiagram;
import net.sourceforge.plantuml.statediagram.StateDiagram;
import net.sourceforge.plantuml.core.Diagram;
import net.sourceforge.plantuml.mindmap.MindMapDiagram;
import net.sourceforge.plantuml.wbs.WBSDiagram;
import net.sourceforge.plantuml.jsondiagram.JsonDiagram;
import net.sourceforge.plantuml.timingdiagram.TimingDiagram;
import net.sourceforge.plantuml.gantt.GanttDiagram;
import net.sourceforge.plantuml.core.DiagramType;
import net.sourceforge.plantuml.error.PSystemError;
import net.sourceforge.plantuml.sequencediagram.*;
import net.sourceforge.plantuml.utils.Position;
import net.sourceforge.plantuml.version.Version;

/** Semantic inspection only: no rendering, layout, source rewriting or persistent cache. */
public final class PlantUMLElements {
    static final int MAX_SOURCE = 2 * 1024 * 1024;
    static final String PARSER = "plantuml@1.2026.10+semantic-model.34";
    static final List<String> KEYS = List.of("nodes", "edges", "containers", "notes", "activations",
        "destructions", "branches", "events", "dataItems", "series");

    static final class Unsupported extends RuntimeException {}
    static final class Counts {
        final Map<String, Long> values = new LinkedHashMap<>();
        final Set<Object> objects = Collections.newSetFromMap(new IdentityHashMap<>());
        Counts() { for (String key : KEYS) values.put(key, 0L); }
        void add(String key, Object object) {
            if (object != null && objects.add(object)) values.compute(key, (k, v) -> v + 1);
        }
        long total() { return values.values().stream().mapToLong(Long::longValue).sum(); }
    }

    record Result(String hash, String status, String kind, Counts counts) {
        String fields() {
            String categories = counts == null ? "null" : "{" + String.join(",", counts.values.entrySet()
                .stream().map(e -> "\"" + e.getKey() + "\":" + e.getValue()).toList()) + "}";
            return "\"kind\":" + (kind == null ? "null" : "\"" + kind + "\"")
                + ",\"count\":" + (counts == null ? "null" : counts.total())
                + ",\"categories\":" + categories;
        }
        String json() {
            return "{\"contract\":\"diagram-elements-v1\",\"parser\":\"" + PARSER
                + "\",\"sourceHash\":\"" + hash + "\",\"status\":\"" + status + "\"," + fields() + "}";
        }
    }

    static Result analyze(byte[] bytes) throws Exception {
        String hash = HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(bytes));
        if (!Version.versionString().equals("1.2026.10")) throw new IllegalStateException("parser version mismatch");
        if (bytes.length == 0 || bytes.length > MAX_SOURCE) return new Result(hash, "invalid", null, null);
        String source;
        try {
            source = StandardCharsets.UTF_8.newDecoder().onMalformedInput(CodingErrorAction.REPORT)
                .onUnmappableCharacter(CodingErrorAction.REPORT).decode(ByteBuffer.wrap(bytes)).toString();
        } catch (java.nio.charset.CharacterCodingException invalid) {
            return new Result(hash, "invalid", null, null);
        }
        if (source.startsWith("\uFEFF")) source = source.substring(1);
        var blocks = new SourceStringReader(source, StandardCharsets.UTF_8).getBlocks();
        if (blocks.isEmpty()) return new Result(hash, "invalid", null, null);
        Counts counts = new Counts();
        Set<String> kinds = new LinkedHashSet<>();
        boolean unsupported = false;
        for (var block : blocks) {
            Diagram diagram = block.getDiagram();
            if (diagram instanceof PSystemError) return new Result(hash, "invalid", null, null);
            try {
                if (diagram instanceof SequenceDiagram sequence) {
                    sequence(sequence, counts); kinds.add("sequence");
                } else if (diagram instanceof PSystemRegex regex) {
                    regex.semanticRoot().orElseThrow(Unsupported::new).semanticElements(counts::add);
                    kinds.add("regex");
                } else if (diagram instanceof PSystemEbnf grammar) {
                    if (!grammar.semanticElements(counts::add)) return new Result(hash, "invalid", null, null);
                    kinds.add("ebnf");
                } else if (diagram instanceof FlowDiagram flow) {
                    flow.semanticElements(counts::add); kinds.add("flow");
                } else if (diagram instanceof FilesDiagram files) {
                    Deque<FEntry> pending = new ArrayDeque<>();
                    files.semanticEntries().forEach(pending::addLast);
                    while (!pending.isEmpty()) {
                        FEntry entry = pending.removeFirst();
                        counts.add(switch (entry.semanticType()) {
                            case FOLDER -> "containers";
                            case DATA -> "nodes";
                            case NOTE -> "notes";
                        }, entry);
                        // Indentation and folder icons do not introduce connector objects.
                        entry.forEach(pending::addLast);
                    }
                    kinds.add("files");
                } else if (diagram instanceof BpmDiagram bpm) {
                    if (!bpm(bpm, counts)) return new Result(hash, "invalid", null, null);
                    kinds.add("bpm");
                } else if (diagram instanceof ChenEerDiagram chen) {
                    chen(chen, counts); kinds.add("chen");
                } else if (diagram instanceof CucaDiagram cuca) {
                    cuca(cuca, counts); kinds.add("cuca");
                } else if (diagram instanceof ActivityDiagram3 activity) {
                    ActivityElements.analyze(activity, counts::add); kinds.add("activity");
                } else if (diagram instanceof MindMapDiagram mindmap) {
                    mindmap.semanticElements(counts::add); kinds.add("mindmap");
                } else if (diagram instanceof WBSDiagram wbs) {
                    wbs.semanticElements(counts::add); kinds.add("wbs");
                } else if (diagram instanceof GitDiagram git) {
                    git.semanticElements(counts::add); kinds.add("git");
                } else if (diagram instanceof PacketDiagram packet) {
                    packet.semanticElements(counts::add); kinds.add("packet");
                } else if (diagram instanceof WireDiagram wire) {
                    wire.semanticElements(counts::add); kinds.add("wire");
                } else if (diagram instanceof BoardDiagram board) {
                    Deque<BNode> pending = new ArrayDeque<>();
                    for (var activity : board.semanticActivities()) pending.add(activity.semanticRoot());
                    while (!pending.isEmpty()) {
                        BNode card = pending.removeFirst();
                        counts.add("nodes", card);
                        // Stage ancestry places cards; the board has no authored connector objects.
                        pending.addAll(card.semanticChildren());
                    }
                    kinds.add("board");
                } else if (diagram instanceof PSystemSalt wireframe) {
                    Element root;
                    try { root = wireframe.semanticElement(); }
                    catch (IllegalArgumentException | IllegalStateException | NoSuchElementException | NullPointerException | IndexOutOfBoundsException malformed) {
                        return new Result(hash, "invalid", null, null);
                    }
                    salt(root, counts); kinds.add("salt");
                } else if (diagram instanceof NwDiagram network) {
                    if (!network.semanticElements(counts::add)) throw new Unsupported();
                    kinds.add("nwdiag");
                } else if (diagram instanceof GanttDiagram gantt) {
                    if (!gantt.semanticElements(counts::add)) throw new Unsupported();
                    kinds.add("gantt");
                } else if (diagram instanceof TimingDiagram timing) {
                    if (!timing.semanticElements(counts::add)) throw new Unsupported();
                    kinds.add("timing");
                } else if (diagram instanceof JsonDiagram data &&
                    (data.getDiagramType() == DiagramType.JSON || data.getDiagramType() == DiagramType.YAML || data.getDiagramType() == DiagramType.HCL)) {
                    if (!data.semanticElements(counts::add)) return new Result(hash, "invalid", null, null);
                    kinds.add(switch (data.getDiagramType()) { case JSON -> "json"; case YAML -> "yaml"; case HCL -> "hcl"; default -> throw new Unsupported(); });
                } else unsupported = true;
            } catch (Unsupported | ActivityElements.UnsupportedModel gap) { unsupported = true; }
        }
        if (unsupported) return new Result(hash, "unsupported", null, null);
        return new Result(hash, "counted", kinds.size() == 1 ? kinds.iterator().next() : "mixed", counts);
    }

    record SaltTreeRelation(ElementTreeEntry parent, ElementTreeEntry child) {}

    static void salt(Element element, Counts counts) {
        if (element instanceof ElementPyramid grid) {
            counts.add("containers", grid);
            for (Element child : grid.semanticChildren()) salt(child, counts);
        } else if (element instanceof ElementBorder border) {
            counts.add("containers", border);
            for (Element child : border.semanticChildren()) salt(child, counts);
        } else if (element instanceof ElementMenuBar menu) {
            counts.add("containers", menu);
            for (ElementMenuEntry entry : menu.semanticEntries()) counts.add("nodes", entry);
            // Popups are created for an existing entry; only their authored items add elements.
            for (ElementMenuPopup popup : menu.semanticPopups())
                for (ElementMenuEntry entry : popup.semanticEntries())
                    if (!"-".equals(entry.getText())) counts.add("nodes", entry);
        } else if (element instanceof ElementTabBar tabs) {
            counts.add("containers", tabs);
            for (Element tab : tabs.semanticTabs()) salt(tab, counts);
        } else if (element instanceof ElementTree tree) {
            counts.add("containers", tree);
            Deque<ElementTreeEntry> ancestors = new ArrayDeque<>();
            for (ElementTreeEntry entry : tree.semanticEntries()) {
                counts.add("nodes", entry);
                // Skeleton connects to the last earlier item at a lower author level.
                while (!ancestors.isEmpty() && ancestors.peek().semanticLevel() >= entry.semanticLevel())
                    ancestors.pop();
                if (!ancestors.isEmpty()) counts.add("edges", new SaltTreeRelation(ancestors.peek(), entry));
                ancestors.push(entry);
                // Plain text columns describe this item; nested controls have their own identity.
                for (Element cell : entry.semanticOtherCells())
                    if (!(cell instanceof ElementText)) salt(cell, counts);
            }
        } else if (element instanceof WrappedElement placement) {
            // The dictionary currently stores images. Each wrapper is a separate placement.
            if (!(placement.semanticTarget() instanceof ElementImage)) throw new Unsupported();
            counts.add("nodes", placement);
        } else if (element instanceof ElementText text) {
            if (!".".equals(text.getText())) counts.add("nodes", element);
        } else if (element instanceof ElementButton || element instanceof ElementTextField
            || element instanceof ElementRadioCheckbox || element instanceof ElementDroplist
            || element instanceof ElementImage) {
            counts.add("nodes", element);
        } else if (!(element instanceof ElementEmpty || element instanceof ElementLine)) {
            // Unknown compound models must not produce a partial count.
            throw new Unsupported();
        }
    }

    static void sequence(SequenceDiagram diagram, Counts counts) {
        for (var participant : diagram.semanticParticipants()) counts.add("nodes", participant);
        for (var box : diagram.semanticBoxes()) counts.add("containers", box);
        for (var anchor : diagram.getLinkAnchors()) counts.add("edges", anchor);
        for (var event : diagram.events()) {
            if (event instanceof AbstractMessage message) {
                counts.add("edges", message);
                for (var note : message.getNoteOnMessages()) counts.add("notes", note);
            } else if (event instanceof Note note) counts.add("notes", note);
            else if (event instanceof Notes notes) {
                for (var note : notes) counts.add("notes", note);
            } else if (event instanceof LifeEvent life) {
                // The pinned parser keeps every life event in events(), including
                // those also attached to a message. Never count boolean message flags.
                switch (life.getType()) {
                    case ACTIVATE -> counts.add("activations", life);
                    case DESTROY -> counts.add("destructions", life);
                    case CREATE, DEACTIVATE -> { }
                    default -> throw new Unsupported();
                }
            } else if (event instanceof Grouping group) {
                switch (group.getType()) {
                    case START, START_PARTITION -> counts.add("containers", group);
                    case ELSE -> counts.add("branches", group);
                    case END -> { }
                    default -> throw new Unsupported();
                }
                if (group instanceof GroupingLeaf leaf)
                    for (var note : leaf.getNoteOnMessages()) counts.add("notes", note);
            } else if (event instanceof Delay || event instanceof Divider) counts.add("events", event);
            else if (event instanceof Reference reference) {
                counts.add("containers", reference);
                for (var note : reference.getNoteOnMessages()) counts.add("notes", note);
            } else if (!(event instanceof HSpace || event instanceof Newpage)) throw new Unsupported();
        }
    }

    static boolean bpm(BpmDiagram diagram, Counts counts) {
        // This is the actual semantic start circle, not Grid's virtual coordinate root.
        counts.add("nodes", diagram.semanticStart());
        Set<String> available = new HashSet<>();
        for (BpmEvent event : diagram.semanticEvents()) {
            if (event instanceof BpmEventAdd add) {
                var element = add.getElement();
                switch (element.getType()) {
                    case START, END, MERGE, DOCKED_EVENT -> counts.add("nodes", element);
                    default -> throw new Unsupported();
                }
                // addInGrid always connects the current semantic node to this element.
                counts.add("edges", event);
                if (element.getId() != null) available.add(element.getId());
            } else if (event instanceof BpmEventGoto go) {
                if (!available.contains(go.getId())) return false;
                // Grid can choose among equal IDs; every choice creates exactly one
                // relation. Preserve event identity without guessing its endpoint.
                counts.add("edges", event);
            } else if (event instanceof BpmEventResume resume) {
                if (!available.contains(resume.getId())) return false;
            } else throw new Unsupported();
        }
        return true;
    }

    static void chen(ChenEerDiagram diagram, Counts counts) {
        for (Entity group : diagram.groups())
            if (!group.isRoot()) throw new Unsupported();
        for (Entity entity : diagram.leafs()) {
            switch (entity.getLeafType()) {
                // Composite attributes and d/o/U constraints are semantic nodes,
                // not attribute rows or layout-only group wrappers.
                case CHEN_ENTITY, CHEN_RELATIONSHIP, CHEN_ATTRIBUTE, CHEN_CIRCLE -> counts.add("nodes", entity);
                default -> throw new Unsupported();
            }
        }
        // The Chen commands create owner, association and specialization links.
        for (var link : diagram.getLinks()) counts.add("edges", link);
    }

    static void cuca(CucaDiagram diagram, Counts counts) {
        if (!(diagram instanceof ClassDiagram
            || diagram instanceof DescriptionDiagram || diagram instanceof StateDiagram
            || diagram instanceof ActivityDiagram)) throw new Unsupported();
        for (Entity group : diagram.groups()) {
            if (!group.isRoot()) counts.add("containers", group);
            entityNotes(group, counts);
        }
        for (Entity entity : diagram.leafs()) {
            switch (entity.getLeafType()) {
                case NOTE -> counts.add("notes", entity);
                case EMPTY_PACKAGE -> counts.add("containers", entity);
                case TIPS -> {
                    for (var tip : entity.getTips().values()) counts.add("notes", tip);
                }
                // The state command emits one label object and two fragments for
                // one transition. Link provenance preserves its semantic identity.
                case STATE_TRANSITION_LABEL -> { }
                // Association-class points split an author relation. The patched
                // class/object model preserves its identity on every fragment.
                case POINT_FOR_ASSOCIATION -> {
                    if (!(diagram instanceof net.sourceforge.plantuml.objectdiagram.AbstractClassOrObjectDiagram))
                        throw new Unsupported();
                }
                case STILL_UNKNOWN -> throw new Unsupported();
                default -> counts.add("nodes", entity);
            }
            entityNotes(entity, counts);
        }
        for (var link : diagram.getLinks()) {
            if (!link.isSemanticDecoration()) counts.add("edges", link.semanticIdentity());
            counts.add("notes", link.semanticNoteIdentity());
        }
    }

    static void entityNotes(Entity entity, Counts counts) {
        for (Position position : List.of(Position.TOP, Position.BOTTOM))
            for (var note : entity.getNotes(position)) counts.add("notes", note);
    }

    // Cross the per-diagram class loader boundary with scalar results only.
    public static String[] batchItem(byte[] source) throws Exception {
        Result result = analyze(source);
        return new String[] { PARSER, result.hash(), result.status(),
            result.counts() == null ? null : Long.toString(result.counts().total()), result.fields() };
    }

    public static void main(String[] args) {
        try {
            if (!"SANDBOX".equals(System.getProperty("PLANTUML_SECURITY_PROFILE")))
                throw new IllegalStateException();
            byte[] source = System.in.readNBytes(MAX_SOURCE + 1);
            if (source.length > MAX_SOURCE) throw new IllegalArgumentException();
            System.out.println(analyze(source).json());
        } catch (Exception failure) {
            // Parser exceptions may contain source; only the process exit is public.
            System.err.println("analyzer failed");
            System.exit(1);
        }
    }
}
