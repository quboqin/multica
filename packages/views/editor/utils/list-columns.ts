import { fromMarkdown } from "mdast-util-from-markdown";

export function columns(prefix: string) {
  let width = 0;
  for (const char of prefix) width += char === "\t" ? 4 - (width % 4) : 1;
  return width;
}

// Both TaskList and the mixed bullet/task parser remove indentation by
// character count. Expand tabs that cross the task boundary before either
// parser sees them, using the child's own block ranges to exclude fences.
export function taskChildColumns(raw: string) {
  if (!/\n[ \t]*\r?\n ?\t/.test(raw) || !/^ {0,3}[-+*][ \t]+\[[ xX]\]/m.test(raw)) return raw;
  const lines = raw.split("\n");
  const tasks = fromMarkdown(raw).children.flatMap(list =>
    list.type === "list" && !list.ordered ? list.children : [],
  );
  const items = tasks.flatMap(task => {
    if (!task.position || !/^ *[-+*][ \t]+\[[ xX]\]/.test(lines[task.position.start.line - 1]!)) return [];
    return task.children.flatMap(child => child.type === "list" && child.ordered ? child.children : []);
  });
  for (const item of items) {
    for (const block of item.children.slice(1)) {
      if (!block.position || (block.type !== "paragraph" && block.type !== "code")) continue;
      const start = block.position.start.line - 1;
      if (lines[start - 1]?.trim() || !/^ ?\t/.test(lines[start]!)) continue;
      if (block.type === "code" && /^\s*(?:```|~~~)/.test(lines[start]!)) continue;
      for (let i = start; i < block.position.end.line; i++) {
        lines[i] = lines[i]!.replace(/^ ?\t[ \t]*/, indent => " ".repeat(columns(indent)));
      }
    }
  }
  return lines.join("\n");
}
