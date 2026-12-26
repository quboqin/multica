// SPDX-License-Identifier: GPL-3.0-or-later
package net.sourceforge.plantuml.ebnf;

import java.util.ArrayDeque;
import java.util.function.BiConsumer;

/** Countable identities retained by the two grammar compilers, independent of layout. */
public final class GrammarExpression {
    public enum Op { ATOM, CONCAT, ALTERNATIVE, OPTIONAL, REPEAT, GROUP, LOOK, EXCEPT, RULE }

    private final Op op;
    private final GrammarExpression left;
    private final GrammarExpression right;
    private final boolean above;
    private final boolean below;

    private GrammarExpression(Op op, GrammarExpression left, GrammarExpression right, boolean above, boolean below) {
        this.op = op;
        this.left = left;
        this.right = right;
        this.above = above;
        this.below = below;
    }

    public static GrammarExpression atom() {
        return new GrammarExpression(Op.ATOM, null, null, false, false);
    }

    public static GrammarExpression unary(Op op, GrammarExpression child) {
        return new GrammarExpression(op, child, null, false, false);
    }

    public static GrammarExpression binary(Op op, GrammarExpression left, GrammarExpression right) {
        // EBNF lowers A - B to concatenate(A, not(B)). Keep the single exception operation.
        if (op == Op.CONCAT && right.op == Op.EXCEPT && right.right == null)
            return new GrammarExpression(Op.EXCEPT, left, right.left, false, false);
        return new GrammarExpression(op, left, right, false, false);
    }

    static GrammarExpression rule(GrammarExpression rhs, boolean above, boolean below) {
        return new GrammarExpression(Op.RULE, rhs, null, above, below);
    }

    GrammarExpression annotate(boolean top) {
        // Only boxes and optional expressions retain inline annotations, one per side.
        if (op != Op.ATOM && op != Op.OPTIONAL) return this;
        return new GrammarExpression(op, left, right, top || above, !top || below);
    }

    private record Visit(GrammarExpression expression, Op parent) {}

    public void semanticElements(BiConsumer<String, Object> count) {
        var pending = new ArrayDeque<Visit>();
        pending.push(new Visit(this, null));
        while (!pending.isEmpty()) {
            Visit visit = pending.pop();
            GrammarExpression current = visit.expression;
            Op kind = current.op;
            // Flatten associative operations without recursively copying long operand lists.
            if (kind != visit.parent || (kind != Op.CONCAT && kind != Op.ALTERNATIVE)) {
                if (visit.parent != null) count.accept("edges", new Object());
                count.accept(kind == Op.ATOM ? "nodes" : "containers", current);
                if (current.above) count.accept("notes", new Object());
                if (current.below) count.accept("notes", new Object());
            }
            if (current.right != null) pending.push(new Visit(current.right, kind));
            if (current.left != null) pending.push(new Visit(current.left, kind));
        }
    }
}
