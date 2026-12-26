/* ========================================================================
 * PlantUML : a free UML diagram generator
 * ========================================================================
 *
 * (C) Copyright 2009-2020, Arnaud Roques
 *
 * Project Info:  https://plantuml.com
 *
 * If you like this project or if you find it useful, you can support us at:
 *
 * https://plantuml.com/patreon (only 1$ per month!)
 * https://plantuml.com/paypal
 *
 * This file is part of PlantUML.
 *
 * PlantUML is free software; you can redistribute it and/or modify it
 * under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * PlantUML distributed in the hope that it will be useful, but
 * WITHOUT ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
 * or FITNESS FOR A PARTICULAR PURPOSE. See the GNU General Public
 * License for more details.
 *
 * You should have received a copy of the GNU General Public
 * License along with this library; if not, write to the Free Software
 * Foundation, Inc., 51 Franklin Street, Fifth Floor, Boston, MA  02110-1301,
 * USA.
 *
 *
 * Original Author:  Arnaud Roques
 *
 *
 */
package net.sourceforge.plantuml.ebnf;

import java.util.ArrayList;
import java.util.ArrayDeque;
import java.util.NoSuchElementException;
import java.util.Optional;
import java.util.function.Consumer;
import net.sourceforge.plantuml.ebnf.GrammarExpression.Op;
import java.util.List;

import net.sourceforge.plantuml.activitydiagram3.ftile.vcompact.FloatingNote;
import net.sourceforge.plantuml.klimt.color.HColor;
import net.sourceforge.plantuml.klimt.creole.Display;
import net.sourceforge.plantuml.klimt.font.FontConfiguration;
import net.sourceforge.plantuml.klimt.geom.HorizontalAlignment;
import net.sourceforge.plantuml.klimt.shape.TextBlock;
import net.sourceforge.plantuml.klimt.shape.TextBlockUtils;
import net.sourceforge.plantuml.preproc.PreprocessingArtifact;
import net.sourceforge.plantuml.style.ISkinParam;
import net.sourceforge.plantuml.style.PName;
import net.sourceforge.plantuml.style.SName;
import net.sourceforge.plantuml.style.Style;
import net.sourceforge.plantuml.utils.CharInspector;

public class EbnfExpression implements TextBlockable {

	private final List<Token> tokens = new ArrayList<>();
	private final boolean isCompact;
	private final String commentAbove;
	private final String commentBelow;

	public static EbnfExpression create(CharInspector it, boolean isCompact, String commentAbove, String commentBelow) {
		return new EbnfExpression(it, isCompact, commentAbove, commentBelow);
	}

	private EbnfExpression(CharInspector it, boolean isCompact, String commentAbove, String commentBelow) {
		this.isCompact = isCompact;
		this.commentAbove = commentAbove;
		this.commentBelow = commentBelow;
		while (true) {
			final char ch = it.peek(0);
			if (Character.isWhitespace(ch)) {
			} else if (ch == '-') {
				tokens.add(new Token(Symbol.NOT, null));
			} else if (isLetterOrDigit(ch)) {
				final String literal = readLitteral(it);
				tokens.add(new Token(Symbol.LITERAL, literal));
				continue;
			} else if (ch == '*') {
				tokens.add(new Token(Symbol.REPETITION_SYMBOL, null));
			} else if (ch == '(' && it.peek(1) == '*') {
				final String comment = readComment(it);
				if (comment.trim().length() > 0)
					tokens.add(new Token(Symbol.COMMENT_TOKEN, comment));
				continue;
			} else if (ch == ',') {
				tokens.add(new Token(Symbol.CONCATENATION, null));
			} else if (ch == '|') {
				tokens.add(new Token(Symbol.ALTERNATION, null));
			} else if (ch == '=') {
				tokens.add(new Token(Symbol.DEFINITION, null));
			} else if (ch == '(') {
				tokens.add(new Token(Symbol.GROUPING_OPEN, null));
			} else if (ch == ')') {
				tokens.add(new Token(Symbol.GROUPING_CLOSE, null));
			} else if (ch == '[') {
				tokens.add(new Token(Symbol.OPTIONAL_OPEN, null));
			} else if (ch == ']') {
				tokens.add(new Token(Symbol.OPTIONAL_CLOSE, null));
			} else if (ch == '{') {
				tokens.add(new Token(Symbol.REPETITION_OPEN, null));
			} else if (ch == '}' && it.peek(1) == '-') {
				tokens.add(new Token(Symbol.REPETITION_MINUS_CLOSE, null));
				it.jump();
			} else if (ch == '}') {
				tokens.add(new Token(Symbol.REPETITION_CLOSE, null));
			} else if (ch == ';' || ch == 0) {
				// it.next();
				break;
			} else if (ch == '\"') {
				final String literal = readString(it);
				tokens.add(new Token(Symbol.TERMINAL_STRING1, protect(literal)));
			} else if (ch == '\'') {
				final String literal = readString(it);
				tokens.add(new Token(Symbol.TERMINAL_STRING2, protect(literal)));
			} else if (ch == '?') {
				final String literal = readString(it);
				tokens.add(new Token(Symbol.SPECIAL_SEQUENCE, protect(literal)));
			} else {
				tokens.clear();
				return;
			}
			it.jump();
			continue;
		}
	}

	private static String protect(final String literal) {
		return literal.length() == 0 ? " " : literal;
	}

	@Override
	public TextBlock getUDrawable(ISkinParam skinParam, PreprocessingArtifact preprocessing) {
		final Style style = skinParam.getCurrentStyleBuilder().getMergedStyle(ETile.getStyleQuery());
		final FontConfiguration fc = style.getFontConfiguration(skinParam.getIHtmlColorSet());

		try {
			final CompiledRule rule = compile().orElse(null);
			if (rule == null)
				return EbnfEngine.syntaxError(fc, skinParam);

			final TextBlock main;
			if (!rule.instructions().isEmpty()) {
				final EbnfEngine engine = new EbnfEngine(skinParam, preprocessing.getOption());
				rule.instructions().forEach(step -> step.accept(engine));
				main = engine.getTextBlock();
			} else {
				final HColor lineColor = style.value(PName.LineColor).asColor(skinParam.getIHtmlColorSet());
				main = new ETileWithCircles(new ETileEmpty(), lineColor);
			}

			TextBlock titleBox = new TitleBox(rule.name(), fc);
			if (commentAbove != null)
				titleBox = TextBlockUtils.mergeTB(getNoteAbove(skinParam), titleBox, HorizontalAlignment.CENTER);
			if (commentBelow != null)
				titleBox = TextBlockUtils.mergeTB(titleBox, getNoteBelow(skinParam), HorizontalAlignment.CENTER);

			return TextBlockUtils.mergeTB(titleBox, TextBlockUtils.withMargin(main, 0, 0, 10, 15),
					HorizontalAlignment.LEFT);
		} catch (Exception e) {
			e.printStackTrace();
			return EbnfEngine.syntaxError(fc, skinParam);
		}
	}

	private TextBlock getNoteAbove(ISkinParam skinParam) {
		if (commentAbove == null)
			return null;
		final FloatingNote note = FloatingNote.create(Display.getWithNewlines(skinParam.getPragma(), commentAbove),
				skinParam, SName.ebnf);
		return note;
	}

	private TextBlock getNoteBelow(ISkinParam skinParam) {
		if (commentBelow == null)
			return null;
		final FloatingNote note = FloatingNote.create(Display.getWithNewlines(skinParam.getPragma(), commentBelow),
				skinParam, SName.ebnf);
		return note;
	}

	private record CompiledRule(String name, GrammarExpression expression, List<Consumer<EbnfEngine>> instructions) {}

	Optional<GrammarExpression> semanticRule() {
		return compile().map(CompiledRule::expression);
	}

	// Compile once per consumer. Capture the existing engine calls without constructing
	// drawing objects during semantic inspection. A malformed rule has no partial result.
	private Optional<CompiledRule> compile() {
		if (tokens.size() < 2 || tokens.get(1).getSymbol() != Symbol.DEFINITION)
			return Optional.empty();
		final ArrayDeque<GrammarExpression> stack = new ArrayDeque<>();
		final List<Consumer<EbnfEngine>> steps = new ArrayList<>();
		try {
			if (tokens.size() > 2) {
				final List<Token> program;
				try {
					program = new ShuntingYard(tokens.listIterator(2)).getOuputQueue();
				} catch (IllegalStateException | UnsupportedOperationException | NullPointerException malformed) {
					// The pinned shunting yard dereferences an empty operator stack for unmatched ')'.
					return Optional.empty();
				}
				for (Token element : program) {
					switch (element.getSymbol()) {
					case TERMINAL_STRING1, TERMINAL_STRING2, LITERAL, SPECIAL_SEQUENCE -> {
						stack.push(GrammarExpression.atom());
						steps.add(engine -> engine.push(element));
					}
					case COMMENT_ABOVE -> {
						stack.push(stack.pop().annotate(true));
						steps.add(engine -> engine.commentAbove(element.getData()));
					}
					case COMMENT_BELOW -> {
						stack.push(stack.pop().annotate(false));
						steps.add(engine -> engine.commentBelow(element.getData()));
					}
					case ALTERNATION, CONCATENATION -> {
						final boolean choice = element.getSymbol() == Symbol.ALTERNATION;
						final GrammarExpression right = stack.pop();
						stack.push(GrammarExpression.binary(choice ? Op.ALTERNATIVE : Op.CONCAT, stack.pop(), right));
						steps.add(choice ? EbnfEngine::alternation : EbnfEngine::concatenation);
					}
					case OPTIONAL -> {
						stack.push(GrammarExpression.unary(Op.OPTIONAL, stack.pop()));
						steps.add(EbnfEngine::optional);
					}
					case NOT -> {
						stack.push(GrammarExpression.unary(Op.EXCEPT, stack.pop()));
						steps.add(EbnfEngine::not);
					}
					case REPETITION_ZERO_OR_MORE, REPETITION_ONE_OR_MORE -> {
						stack.push(GrammarExpression.unary(Op.REPEAT, stack.pop()));
						steps.add(element.getSymbol() == Symbol.REPETITION_ZERO_OR_MORE
								? EbnfEngine::repetitionZeroOrMore : EbnfEngine::repetitionOneOrMore);
					}
					case REPETITION_SYMBOL -> {
						final GrammarExpression operand = stack.pop();
						stack.pop(); // Repetition label is an attribute, not a second operand.
						stack.push(GrammarExpression.unary(Op.REPEAT, operand));
						steps.add(EbnfEngine::repetitionSymbol);
					}
					default -> { return Optional.empty(); }
					}
				}
				if (stack.size() != 1)
					return Optional.empty();
			}
		} catch (NoSuchElementException malformed) {
			// Missing operands and unmatched delimiters in the upstream shunting yard.
			return Optional.empty();
		}
		final GrammarExpression rule = GrammarExpression.rule(stack.peek(), commentAbove != null, commentBelow != null);
		return Optional.of(new CompiledRule(tokens.get(0).getData(), rule, List.copyOf(steps)));
	}

	private String readString(CharInspector it) {
		final char separator = it.peek(0);
		it.jump();
		final StringBuilder sb = new StringBuilder();
		while (true) {
			final char ch = it.peek(0);
			if (ch == separator)
				return sb.toString();
			sb.append(ch);
			it.jump();
		}
	}

	private String readLitteral(CharInspector it) {
		final StringBuilder sb = new StringBuilder();
		while (true) {
			final char ch = it.peek(0);
			if (isLetterOrDigit(ch) == false)
				return sb.toString();
			sb.append(ch);
			it.jump();
		}
	}

	private String readComment(CharInspector it) {
		final StringBuilder sb = new StringBuilder();
		it.jump();
		it.jump();
		while (true) {
			final char ch = it.peek(0);
			if (ch == '\0')
				return sb.toString();
			if (ch == '*' && it.peek(1) == ')') {
				it.jump();
				it.jump();
				return sb.toString();
			}
			sb.append(ch);
			it.jump();
		}
	}

	private boolean isLetterOrDigit(char ch) {
		return ch == '-' || ch == '_' || Character.isLetterOrDigit(ch);
	}

	public boolean isEmpty() {
		return tokens.size() == 0;
	}

}
