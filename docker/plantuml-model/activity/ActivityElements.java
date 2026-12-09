// SPDX-License-Identifier: GPL-3.0-or-later
package net.sourceforge.plantuml.activitydiagram3;

import java.util.ArrayList;
import java.util.List;
import java.util.function.BiConsumer;

/** Reconstructs semantic control flow from the pinned, compiled instruction tree. */
public final class ActivityElements {
    public static final class UnsupportedModel extends RuntimeException {}
    private record Flow(Object entry, List<Object> exits) {}
    private final BiConsumer<String, Object> count;

    private ActivityElements(BiConsumer<String, Object> count) { this.count = count; }

    public static void analyze(ActivityDiagram3 diagram, BiConsumer<String, Object> count) {
        for (var lane : diagram.semanticSwimlanes()) count.accept("containers", lane);
        new ActivityElements(count).visit(diagram.semanticRoot());
    }

    private Object node() {
        Object node = new Object();
        count.accept("nodes", node);
        return node;
    }

    private void connect(Object from, Object to) {
        if (from == null || to == null) throw new UnsupportedModel();
        count.accept("edges", new Object());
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

    private Flow alternatives(List<InstructionList> branches, boolean parallel) {
        if (branches.isEmpty()) throw new UnsupportedModel();
        Object entry = node();
        List<Object> exits = new ArrayList<>();
        for (var body : branches) {
            Flow flow = visit(body);
            // A terminated parallel arm needs join-specific reachability handling.
            if (parallel && flow.entry != null && flow.exits.isEmpty()) throw new UnsupportedModel();
            branch(entry, flow, exits);
        }
        if (parallel) {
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
        if (instruction instanceof InstructionSimple simple) return atomic(simple, simple.isKilled());
        if (instruction instanceof InstructionStart) return atomic(instruction, false);
        if (instruction instanceof InstructionStop || instruction instanceof InstructionEnd)
            return atomic(instruction, true);
        if (instruction instanceof InstructionSpot spot) return atomic(spot, spot.semanticKilled());
        if (instruction instanceof InstructionGroup group) {
            count.accept("containers", group);
            if (group.semanticNote() != null) count.accept("notes", group.semanticNote());
            return visit(group.semanticBody());
        }
        if (instruction instanceof InstructionIf conditional) {
            Object first = null;
            Object previous = null;
            List<Object> exits = new ArrayList<>();
            for (Branch branch : conditional.semanticThenBranches()) {
                Object decision = node();
                if (first == null) first = decision;
                if (previous != null) connect(previous, decision);
                branch(decision, visit(branch.semanticBody()), exits);
                previous = decision;
            }
            if (previous == null || conditional.semanticElseBranch() == null) throw new UnsupportedModel();
            branch(previous, visit(conditional.semanticElseBranch().semanticBody()), exits);
            return merge(first, exits);
        }
        if (instruction instanceof InstructionFork fork) return alternatives(fork.semanticBranches(), true);
        if (instruction instanceof InstructionSplit split) return alternatives(split.semanticBranches(), true);
        if (instruction instanceof InstructionSwitch selection)
            return alternatives(selection.semanticBranches().stream().map(Branch::semanticBody).toList(), false);
        if (instruction instanceof InstructionWhile loop) {
            Object decision = node();
            Flow body = visit(loop.semanticBody());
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
            return new Flow(decision, loop.semanticKilled() ? List.of() : List.of(decision));
        }
        if (instruction instanceof InstructionRepeat loop) {
            Object entry = node();
            Flow body = visit(loop.semanticBody());
            if (body.entry != null && body.exits.isEmpty()) throw new UnsupportedModel();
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
            return new Flow(entry, loop.semanticKilled() ? List.of() : List.of(decision));
        }
        // Break/goto/label and future instruction forms require explicit targets.
        throw new UnsupportedModel();
    }
}
