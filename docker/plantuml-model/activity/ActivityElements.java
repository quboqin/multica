// SPDX-License-Identifier: GPL-3.0-or-later
package net.sourceforge.plantuml.activitydiagram3;

import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.List;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Map;
import java.util.Set;
import java.util.function.BiConsumer;

/** Reconstructs semantic control flow from the pinned, compiled instruction tree. */
public final class ActivityElements {
    public static final class UnsupportedModel extends RuntimeException {}
    private record Flow(Object entry, List<Object> exits) {}
    private static final class Port {
        final List<Object> targets = new ArrayList<>();
        int pending;
        long paths;
    }
    private final class LoopExit {
        final Port port = newPort();
        int breaks;
    }
    private final List<Port> ports = new ArrayList<>();
    private LoopExit loopExit;
    private Map<String, Port> labels = new HashMap<>();
    private Set<String> changedLabels = new HashSet<>();
    private final BiConsumer<String, Object> count;
    private final boolean sequentialDrawing;

    private ActivityElements(BiConsumer<String, Object> count, boolean sequentialDrawing) {
        this.count = count;
        this.sequentialDrawing = sequentialDrawing;
    }

    public static void analyze(ActivityDiagram3 diagram, BiConsumer<String, Object> count) {
        for (var lane : diagram.semanticSwimlanes()) count.accept("containers", lane);
        // The pinned renderer uses the shared label dispatcher for zero or one
        // lane; multiple distinct lanes use separate lane/cross-lane passes.
        ActivityElements visitor = new ActivityElements(count, diagram.semanticSwimlanes().size() <= 1);
        visitor.visit(diagram.semanticRoot());
        visitor.resolveRoutes();
    }

    private Port newPort() {
        Port port = new Port();
        ports.add(port);
        return port;
    }

    private Object node() {
        Object node = new Object();
        count.accept("nodes", node);
        return node;
    }

    private void connect(Object from, Object to) {
        if (from == null || to == null) throw new UnsupportedModel();
        if (from instanceof Port port) {
            port.targets.add(to);
            if (to instanceof Port next) next.pending++;
        } else {
            arrive(to, 1);
        }
    }

    // Each arrival at a real node ends a distinct semantic edge. Only ports
    // forward paths, so a jump back to an activity is not a port cycle.
    private void arrive(Object target, long paths) {
        if (target instanceof Port port) {
            if (paths > Long.MAX_VALUE - port.paths) throw new UnsupportedModel();
            port.paths += paths;
        } else {
            for (long i = 0; i < paths; i++) count.accept("edges", new Object());
        }
    }

    // Visit a shared suffix once, after all incoming port paths have arrived.
    // Include disconnected components so an unbound cycle cannot count as zero.
    private void resolveRoutes() {
        ArrayDeque<Port> ready = new ArrayDeque<>();
        for (Port port : ports) if (port.pending == 0) ready.addLast(port);
        int resolved = 0;
        while (!ready.isEmpty()) {
            Port port = ready.removeFirst();
            resolved++;
            for (Object target : port.targets) {
                arrive(target, port.paths);
                if (target instanceof Port next && --next.pending == 0) ready.addLast(next);
            }
        }
        if (resolved != ports.size()) throw new UnsupportedModel();
    }

    private Flow nested(Instruction instruction) {
        return nested(instruction, false);
    }

    private Flow nested(Instruction instruction, boolean publishLabels) {
        Map<String, Port> parentLabels = labels;
        Set<String> parentChanges = changedLabels;
        // Enclosing labels precede this entire control-flow body in the pinned
        // sequential assembly. Only bodies with a verified registration order
        // may publish their new targets to subsequent bodies.
        labels = new HashMap<>(parentLabels);
        changedLabels = new HashSet<>();
        try { return visit(instruction); }
        finally {
            for (String name : changedLabels) {
                if (publishLabels && labels.containsKey(name)) parentLabels.put(name, labels.get(name));
                else parentLabels.remove(name);
            }
            parentChanges.addAll(changedLabels);
            labels = parentLabels;
            changedLabels = parentChanges;
        }
    }

    private Flow loopBody(Instruction body, LoopExit exit) {
        LoopExit parent = loopExit;
        loopExit = exit;
        try { return nested(body, sequentialDrawing); }
        finally { loopExit = parent; }
    }

    private Flow atomic(Object node, boolean terminal) {
        count.accept("nodes", node);
        return new Flow(node, terminal ? List.of() : List.of(node));
    }

    private Flow sequence(List<Instruction> instructions) {
        Object entry = null;
        List<Object> exits = List.of();
        for (Instruction instruction : instructions) {
            Flow next = visit(instruction);
            if (next.entry == null) continue;
            if (entry == null) entry = next.entry;
            else for (Object exit : exits) connect(exit, next.entry);
            exits = next.exits;
        }
        return new Flow(entry, exits);
    }

    // An empty branch is a direct path, not a synthetic activity node.
    private void branch(Object decision, Flow body, List<Object> exits) {
        if (body.entry == null) exits.add(decision);
        else {
            connect(decision, body.entry);
            exits.addAll(body.exits);
        }
    }

    private Flow merge(Object entry, List<Object> exits) {
        if (exits.isEmpty()) return new Flow(entry, List.of());
        if (exits.size() == 1) return new Flow(entry, exits);
        Object merge = node();
        for (Object exit : exits) connect(exit, merge);
        return new Flow(entry, List.of(merge));
    }

    private Flow alternatives(List<InstructionList> branches, boolean parallel, boolean retainsJoin,
                              boolean publishLabels) {
        if (branches.isEmpty()) throw new UnsupportedModel();
        Object entry = node();
        List<Object> exits = new ArrayList<>();
        for (var body : branches) {
            var children = body.semanticChildren();
            // Closing parallel/switch bodies decorates their output. A bare
            // label/goto can bypass registration inside that direct drawU call.
            if (children.size() == 1 && (children.get(0) instanceof InstructionLabel
                    || children.get(0) instanceof InstructionGoto)) throw new UnsupportedModel();
            Flow flow = nested(body, publishLabels);
            branch(entry, flow, exits);
        }
        if (parallel) {
            if (exits.isEmpty() && !retainsJoin) return new Flow(entry, List.of());
            Object join = node();
            for (Object exit : exits) connect(exit, join);
            return new Flow(entry, List.of(join));
        }
        return merge(entry, exits);
    }

    private Flow visit(Instruction instruction) {
        if (instruction instanceof WithNote withNote)
            for (var note : withNote.getPositionedNotes()) count.accept("notes", note);
        if (instruction instanceof InstructionList list) return sequence(list.semanticChildren());
        if (instruction instanceof InstructionLabel label) {
            Port target = newPort();
            labels.put(label.semanticName(), target);
            changedLabels.add(label.semanticName());
            return new Flow(target, List.of(target));
        }
        if (instruction instanceof InstructionGoto jump) {
            if (!sequentialDrawing) throw new UnsupportedModel();
            Port target = labels.get(jump.semanticName());
            if (target == null) throw new UnsupportedModel();
            return new Flow(target, List.of());
        }
        if (instruction instanceof InstructionBreak) {
            if (loopExit == null) throw new UnsupportedModel();
            loopExit.breaks++;
            return new Flow(loopExit.port, List.of());
        }
        if (instruction instanceof InstructionSimple simple) return atomic(simple, simple.isKilled());
        if (instruction instanceof InstructionStart) return atomic(instruction, false);
        if (instruction instanceof InstructionStop || instruction instanceof InstructionEnd)
            return atomic(instruction, true);
        if (instruction instanceof InstructionSpot spot) return atomic(spot, spot.semanticKilled());
        if (instruction instanceof InstructionGroup group) {
            count.accept("containers", group);
            if (group.semanticNote() != null) count.accept("notes", group.semanticNote());
            // Groups decorate a single sequence without changing its order.
            return visit(group.semanticBody());
        }
        if (instruction instanceof InstructionIf conditional) {
            // Both multi-branch factories preserve then-list order before else.
            // Binary compact forms only swap a body without labels. Explicit
            // swimlane passes still need a separate registration-order adapter.
            boolean publishLabels = sequentialDrawing;
            Object first = null;
            Object previous = null;
            List<Object> exits = new ArrayList<>();
            for (Branch branch : conditional.semanticThenBranches()) {
                Object decision = node();
                if (first == null) first = decision;
                if (previous != null) connect(previous, decision);
                branch(decision, nested(branch.semanticBody(), publishLabels), exits);
                previous = decision;
            }
            if (previous == null || conditional.semanticElseBranch() == null) throw new UnsupportedModel();
            branch(previous, nested(conditional.semanticElseBranch().semanticBody(), publishLabels), exits);
            return merge(first, exits);
        }
        if (instruction instanceof InstructionFork fork)
            return alternatives(fork.semanticBranches(), true, true, sequentialDrawing);
        if (instruction instanceof InstructionSplit split)
            return alternatives(split.semanticBranches(), true, false, sequentialDrawing);
        if (instruction instanceof InstructionSwitch selection) {
            var branches = selection.semanticBranches().stream().map(Branch::semanticBody).toList();
            return alternatives(branches, false, false, sequentialDrawing);
        }
        if (instruction instanceof InstructionWhile loop) {
            Object decision = node();
            LoopExit target = new LoopExit();
            Flow body = loopBody(loop.semanticBody(), target);
            if (target.breaks > 0 && loop.semanticSpecialOut() != null)
                throw new UnsupportedModel();
            List<Object> back = new ArrayList<>();
            branch(decision, body, back);
            if (loop.semanticHasBackward()) {
                if (back.isEmpty()) throw new UnsupportedModel();
                Object activity = node();
                for (Object exit : back) connect(exit, activity);
                back = List.of(activity);
            }
            for (Object exit : back) connect(exit, decision);
            if (loop.semanticSpecialOut() != null) {
                Flow out = visit(loop.semanticSpecialOut());
                connect(decision, out.entry);
                return new Flow(decision, out.exits);
            }
            if (loop.semanticKilled()) {
                // The pinned while factory retains break relations to the loop
                // boundary inside FtileKilled. The boundary is not an activity
                // or merge node, and cannot lead to the following instruction.
                if (target.breaks > 0) connect(target.port, new Object());
                return new Flow(decision, List.of());
            }
            connect(decision, target.port);
            return new Flow(decision, List.of(target.port));
        }
        if (instruction instanceof InstructionRepeat loop) {
            // Repeat always decorates its body's output; a bare label/goto
            // bypasses dispatcher registration, unlike the while body.
            var children = loop.semanticBody().semanticChildren();
            if (children.size() == 1 && (children.get(0) instanceof InstructionLabel
                    || children.get(0) instanceof InstructionGoto)) throw new UnsupportedModel();
            Object entry = node();
            LoopExit target = new LoopExit();
            Flow body = loopBody(loop.semanticBody(), target);
            Object decision = node();
            if (body.entry == null) connect(entry, decision);
            else {
                connect(entry, body.entry);
                for (Object exit : body.exits) connect(exit, decision);
            }
            Object back = decision;
            if (loop.hasBackward()) {
                back = node();
                connect(decision, back);
            }
            for (var note : loop.semanticBackwardNotes()) count.accept("notes", note);
            connect(back, entry);
            if (target.breaks > 0) {
                Object merge = node();
                connect(target.port, merge);
                connect(decision, merge);
                // Kill removes the completed loop's outer exit, not its break merge.
                return new Flow(entry, loop.semanticKilled() ? List.of() : List.of(merge));
            }
            return new Flow(entry, loop.semanticKilled() ? List.of() : List.of(decision));
        }
        // Future instruction forms require an explicit control-flow adapter.
        throw new UnsupportedModel();
    }
}
