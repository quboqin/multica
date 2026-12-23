import { type Editor, InputRule, type JSONContent } from "@tiptap/core";
import { getListMarker, ListItem, TaskItem } from "@tiptap/extension-list";
import { sinkListItem as pmSinkListItem } from "@tiptap/pm/schema-list";
import { type Command, TextSelection } from "@tiptap/pm/state";
import type { NodeType } from "@tiptap/pm/model";
import type { Blockquote, ListItem as MarkdownItem } from "mdast";
import { fromMarkdown } from "mdast-util-from-markdown";
import { readingLists } from "../../documents/reading-lists";
import { isSourceDiagram } from "./ordered-list";

/**
 * Tab indent that also works for a multi-item selection whose first item is the
 * first child of its (sub)list.
 *
 * Stock `sinkListItem` (prosemirror-schema-list) bails — returns false without
 * dispatching — whenever `range.startIndex === 0`, because the first item has no
 * preceding sibling to nest under. That is correct for a collapsed cursor in the
 * first item, but it also kills the natural "select the whole list from the top
 * and press Tab" gesture: the command sees the first item at index 0 and does
 * nothing (MUL-3697).
 *
 * The structurally-correct behaviour in a nested-list model (matching Notion /
 * GitHub) is: keep the first selected item as an anchor and sink the rest under
 * it. We get that by re-running the *stock* command on a selection narrowed to
 * start inside the SECOND selected item (so its `startIndex` becomes 1) while
 * keeping the original `$to`. The narrowed selection is computed on a derived
 * state and never dispatched on its own, so the whole operation is a single
 * dispatch / single undo step.
 *
 * Shift-Tab / `liftListItem` has no equivalent limitation (it handles ranges and
 * the first-item case correctly), so only Tab needs this wrapper.
 */
function sinkListItemRange(itemType: NodeType): Command {
  return (state, dispatch) => {
    // Normal path — cursor or range not starting at the first item. This also
    // covers the genuine no-op for a collapsed cursor in the first item: stock
    // returns false and the fallback guards below also return false.
    if (pmSinkListItem(itemType)(state, dispatch)) return true;

    const { $from, $to } = state.selection;
    const range = $from.blockRange(
      $to,
      (node) => node.childCount > 0 && node.firstChild?.type === itemType,
    );
    // Clean false (no dispatch) when the fallback does not apply: no list range,
    // the range does not start at the first item, fewer than two items are
    // selected, or the item type does not match (C2).
    if (!range) return false;
    if (range.startIndex !== 0) return false;
    if (range.endIndex - range.startIndex < 2) return false;
    if (range.parent.child(range.startIndex).type !== itemType) return false;

    // Move $from into the second selected item, keep $to in the last selected
    // item (C1 — do not collapse onto the second item). +2 steps over the
    // <listItem> + <paragraph> open tokens into inline content; `between` snaps
    // to a valid text position if the item does not start with a paragraph.
    const secondItemStart =
      range.start + range.parent.child(range.startIndex).nodeSize + 2;
    const narrowed = state.apply(
      state.tr.setSelection(
        TextSelection.between(state.doc.resolve(secondItemStart), $to),
      ),
    );
    return pmSinkListItem(itemType)(narrowed, dispatch);
  };
}

/**
 * Shared list keymap with proper "double-Enter exits list" behaviour.
 *
 * Tiptap's stock `Enter: splitListItem` is incomplete. `splitListItem` itself
 * returns false (without dispatching) when the cursor sits in an empty
 * TOP-LEVEL list item, with a code comment saying "bail out and let next
 * command handle lifting" — but the stock keymap has no next command.
 * The empty Enter then falls through to ProseMirror's baseKeymap (`splitBlock`),
 * which just inserts another empty paragraph inside the list item, trapping
 * the user.
 *
 * Fix: chain `splitListItem` → `liftListItem` via `commands.first`. The lift
 * fallback only runs when `splitListItem` returns false (top-level empty
 * item), matching the universal editor behaviour where a second Enter on an
 * empty bullet exits the list as a plain paragraph. Non-empty and nested
 * empty items are unaffected because `splitListItem` handles them correctly
 * and returns true.
 *
 * Tab indents the item(s) — see `sinkListItemRange` for the multi-item
 * first-item handling. Shift-Tab dedents via the stock command.
 *
 * Whenever the caret is inside a list item, Tab is the list's indent control
 * and must be swallowed even when the structural indent is a no-op (first child
 * with nothing to nest under, or already at max depth). Otherwise the unhandled
 * Tab falls through to the browser and moves focus out of the editor to the
 * next control. Handle only the nearest list range containing the selection:
 * `isActive` also matches ancestor items, so a checkbox keymap would otherwise
 * swallow Tab or lift the parent checkbox while editing a nested bullet.
 */
function listItemKeymap(editor: Editor, name: string) {
  const ownsSelection = () => {
    const { $from, $to } = editor.state.selection;
    const range = $from.blockRange($to, (node) => {
      const itemName = node.firstChild?.type.name;
      return itemName === "listItem" || itemName === "taskItem";
    });
    return range?.parent.firstChild?.type.name === name;
  };

  return {
    Enter: () =>
      ownsSelection() &&
      editor.commands.first(({ commands }) => [
        () => commands.splitListItem(name),
        () => commands.liftListItem(name),
      ]),
    Tab: () => {
      if (!ownsSelection()) return false;
      const itemType = editor.schema.nodes[name];
      if (!itemType) return false;
      sinkListItemRange(itemType)(editor.state, (tr) =>
        editor.view.dispatch(tr),
      );
      return true;
    },
    "Shift-Tab": () => ownsSelection() && editor.commands.liftListItem(name),
  };
}

function canInterruptParagraph(list: JSONContent) {
  return getListMarker(list.attrs?.type, (list.attrs?.start ?? 1) - 1) === "1. ";
}

function resumesParent(block?: JSONContent) {
  return block?.type === "blockquote" || block?.type === "heading" ||
    block?.type === "codeBlock" || block?.type === "blockMath";
}

function needsListBreak(child: JSONContent, next?: JSONContent) {
  if (child.type !== "orderedList") return false;
  // Only "1." can interrupt a paragraph. Keep compact sublists unless
  // the parent resumes after the sublist.
  return !canInterruptParagraph(child) || next?.type === "paragraph" || resumesParent(next);
}

// The task and bullet parsers consume two columns from continuation
// paragraphs. The configured three-column indent otherwise adds one space
// on each save until the paragraph becomes indented code.
const renderListItem: NonNullable<typeof ListItem.config.renderMarkdown> = (node, helpers, context) => {
  const render = node.type === "taskItem"
    ? TaskItem.config.renderMarkdown!
    : ListItem.config.renderMarkdown!;
  if (context.parentType === "orderedList") {
    const firstBlock = node.content?.[1];
    const firstDiagram = firstBlock?.type === "codeBlock" && isSourceDiagram(firstBlock.attrs?.language);
    return render(node, {
      ...helpers,
      renderChildren(children, separator) {
        // Only the first paragraph bypasses Tiptap's block indentation.
        // Use the emitted marker, including renumbering across 9. and 10.
        const value = helpers.renderChildren(children, separator);
        if (!value.includes("\n")) return value;
        const attrs = context.meta?.parentAttrs;
        const prefix = getListMarker(attrs?.type, (attrs?.start || 1) - 1 + context.index);
        return value.replaceAll("\n", "\n" + " ".repeat(prefix.length));
      },
      renderChild(child, index) {
        const value = helpers.renderChild?.(child, index) ?? helpers.renderChildren([child]);
        // Only a numeric 1 can interrupt a paragraph. Alphabetic and Roman
        // lists can also start at index zero, so check the emitted marker.
        if (child.type === "orderedList" && node.content?.[index - 1]?.type === "paragraph" &&
            !canInterruptParagraph(child)) return "\n" + value;
        // Adjacent quote markers without a blank line form a single quote.
        if (child.type === "blockquote" && node.content?.[index - 1]?.type === "blockquote") return "\n" + value;
        if (!firstDiagram || index !== 1) return value;
        // Offset only the shared column of a first diagram, never relative
        // indentation in newly written code.
        const lines = value.split("\n");
        const body = lines.slice(1, -1);
        if (body.some(line => line && !line.startsWith(" "))) return value;
        return [lines[0], ...body.map(line => line.slice(1)), lines.at(-1)].join("\n");
      },
    }, context);
  }
  if (
    context.parentType !== "bulletList" &&
    !node.content?.some((child, index, blocks) =>
      index > 0 && (child.type === "paragraph" || needsListBreak(child, blocks[index + 1])),
    )
  ) {
    return render(node, helpers, context);
  }

  // Tiptap renders each child before indenting its lines. Only change
  // the indentation for blocks that must align with the bullet text.
  let useContentColumn = false;
  return render(node, {
    ...helpers,
    renderChildren(children, separator) {
      // The first paragraph bypasses indent(). Align both soft and hard
      // breaks with the text after "- " before an outer list adds its prefix.
      const value = helpers.renderChildren(children, separator);
      return context.parentType === "bulletList" ? value.replaceAll("\n", "\n  ") : value;
    },
    renderChild(child, index) {
      // The checkbox is not part of the two-column bullet prefix.
      const separate = needsListBreak(child, node.content?.[index + 1]);
      const previous = node.content?.[index - 1];
      const returnBlock = previous?.type === "orderedList" && resumesParent(child);
      useContentColumn = child.type === "paragraph" || separate || returnBlock;
      const value = helpers.renderChild?.(child, index) ?? helpers.renderChildren([child]);
      // An explicit break ends the inner list before the next parent block.
      if ((separate && previous?.type === "paragraph") || returnBlock) return "\n" + value;
      return value;
    },
    indent: (line) => (useContentColumn ? "  " + line : helpers.indent(line)),
  }, context);
};

// Marked expands every tab in a bullet's child lines, even inside code.
// The enclosing item still has the original bytes. Require the same list,
// item and block positions and an exact expansion match before restoring.
function restoreChildCodeTabs(raw: string, children: JSONContent[]) {
  if (!children.some(child => child.type === "orderedList")) return;
  const outer = fromMarkdown(readingLists(raw).body).children[0];
  if (outer?.type !== "list" || outer.ordered || outer.children.length !== 1) return;
  const blocks = outer.children[0]!.children;
  if (blocks.length !== children.length) return;
  blocks.forEach((list, i) => {
    const nested = children[i]!;
    if (list.type !== "list" || !list.ordered || nested.type !== "orderedList" ||
        list.children.length !== nested.content?.length) return;
    list.children.forEach((item, j) => {
      const parsed = nested.content![j]!.content;
      if (parsed) restoreCodeTabs(item, parsed);
    });
  });
}

function restoreCodeTabs(source: MarkdownItem | Blockquote, parsed: JSONContent[]) {
  if (source.children.length !== parsed.length) return;
  source.children.forEach((code, index) => {
    const block = parsed[index]!;
    if (code.type === "blockquote" && block.type === "blockquote" && block.content) {
      restoreCodeTabs(code, block.content);
      return;
    }
    if (code.type !== "code" || !code.value.includes("\t") || isSourceDiagram(code.lang ?? null)) return;
    if (block.type !== "codeBlock" || (block.attrs?.language ?? null) !== (code.lang ?? null) ||
        block.content?.length !== 1) return;
    const text = block.content[0]!;
    if (text.text === code.value.replaceAll("\t", "    ")) text.text = code.value;
  });
}

export const PatchedListItem = ListItem.extend({
  parseMarkdown(token, helpers) {
    // A tight first line can be tokenized as inline text even when a later
    // paragraph sends the entire item through Tiptap's block parser.
    const first = token.tokens?.[0];
    if (first?.type === "text" && first.tokens?.length && token.tokens?.some((t) => t.type === "paragraph")) {
      token = {
        ...token,
        tokens: [{ ...first, type: "paragraph" }, ...token.tokens.slice(1)],
      };
    }
    const parsed = ListItem.config.parseMarkdown!(token, helpers);
    if (token.raw?.includes("\t") && /^ {0,3}[-+*][ \t]/.test(token.raw) && !Array.isArray(parsed) && parsed.content) {
      restoreChildCodeTabs(token.raw, parsed.content);
    }
    return parsed;
  },

  renderMarkdown: renderListItem,

  addKeyboardShortcuts() {
    return listItemKeymap(this.editor, this.name);
  },
});

/**
 * Patched TaskItem — same "double-Enter exits list" fix as PatchedListItem,
 * applied to checkbox task items so they behave identically to bullet/ordered
 * lists. `nested: true` lets a task item hold nested lists (so Tab indents into
 * a sub-task and nested markdown round-trips), matching GitHub / Notion.
 *
 * It also adds the GitHub-style `- [ ] ` typing flow. TaskItem's built-in input
 * rule only converts `[ ] ` / `[x] ` typed at the start of a PLAIN paragraph;
 * once a leading `- ` (or `1. `) has turned the line into a bullet/ordered
 * item, that rule no longer fires and `[ ]` stays as literal text. The extra
 * rule below catches the checkbox token when it is the entire content of a
 * freshly-typed list item and converts just that item into a task item —
 * sibling items in the same list are left untouched (lift then re-wrap).
 */
export const PatchedTaskItem = TaskItem.extend({
  renderMarkdown: renderListItem,

  addKeyboardShortcuts() {
    return listItemKeymap(this.editor, this.name);
  },
  addInputRules() {
    return [
      ...(this.parent?.() ?? []),
      new InputRule({
        find: /^\[([ xX])?\]\s$/,
        handler: ({ state, range, match, chain }) => {
          // Only when the checkbox token is the whole content of a list item.
          // Plain-paragraph typing is handled by the inherited rule above; the
          // anchored regex guarantees there is no other text before it. When
          // the guard fails the handler leaves the transaction untouched, so
          // the rule is a no-op and ProseMirror falls through.
          if (state.selection.$from.node(-1)?.type.name === "listItem") {
            const checked = (match[1] ?? "").toLowerCase() === "x";
            chain()
              .deleteRange(range)
              .liftListItem("listItem")
              .toggleList("taskList", "taskItem")
              .updateAttributes("taskItem", { checked })
              .run();
          }
        },
      }),
    ];
  },
}).configure({ nested: true });
