// Normalize each entry before joining so a trailing CR cannot absorb a separator.
export function memberText(members: readonly string[] = []) {
  return members.map(member => member.replace(/\r\n?/g, "\n")).join("\n");
}

export function editedMembers(
  members: readonly string[] = [],
  { value, selectionEnd }: Pick<HTMLTextAreaElement, "value" | "selectionEnd">,
): string[] {
  if (!members.some(member => /[\r\n]/.test(member))) return value.split("\n");

  // A textarea renders entry separators and embedded breaks identically.
  // Align unchanged text on both sides of the caret, even for repeated lines.
  const previous = memberText(members);
  const shift = previous.length - value.length;
  let end = value.length;
  while (end > selectionEnd && value[end - 1] === previous[end - 1 + shift]) end--;
  let start = 0;
  while (start < selectionEnd && start < end + shift && value[start] === previous[start]) start++;

  // Index only embedded breaks, in textarea (UTF-16, LF) coordinates.
  const embedded = new Map<number, string>();
  let offset = 0;
  for (const member of members) {
    for (const match of member.matchAll(/\r\n?|\n/g)) {
      embedded.set(offset + match.index, match[0]);
      if (match[0] === "\r\n") offset--;
    }
    offset += member.length + 1;
  }

  const result: string[] = [];
  let entry = "";
  let from = 0;
  for (const match of value.matchAll(/\n/g)) {
    const at = match.index;
    entry += value.slice(from, at);
    const original = at < start ? at : at >= end ? at + shift : -1;
    const ending = embedded.get(original);
    if (ending) {
      // Deleting intervening text must not collapse two breaks into CRLF.
      entry += ending === "\n" && entry.endsWith("\r") ? "\r\n" : ending;
    } else {
      result.push(entry);
      entry = "";
    }
    from = at + 1;
  }
  result.push(entry + value.slice(from));
  return result;
}
