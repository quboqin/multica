type InlineRules = { tag: RegExp; autolink: RegExp };

// marked calls startBlock with the first UTF-16 unit removed. Work on the
// original paragraph and return the offset relative to that sliced input.
export function paragraphMathStart(paragraph: string, rules: InlineRules): number {
  return paragraphBlockStart(paragraph, rules, paragraph.slice(1).matchAll(/^\$\$/gm));
}

export function paragraphBlockStart(
  paragraph: string,
  rules: InlineRules,
  candidates: Iterator<RegExpExecArray>,
): number {
  let current = candidates.next();
  if (current.done) return -1;
  if (!paragraph.slice(0, current.value.index + 1).includes("`")) return current.value.index;

  // Index potential closers once. Backslashes can escape an opener but are
  // literal inside a code span, so even escaped runs can close one.
  const runs = [...paragraph.matchAll(/`+|</g)];
  const following = new Map<number, number>();
  const closes = new Int32Array(runs.length);
  for (let i = runs.length - 1; i >= 0; i--) {
    const run = runs[i]!;
    let slash = run.index;
    while (slash > 0 && paragraph[slash - 1] === "\\") slash--;
    const escaped = (run.index - slash) % 2;
    if (run[0] === "<") {
      closes[i] = escaped ? -1 : -2;
      continue;
    }
    const width = run[0].length;
    closes[i] = following.get(width - escaped) ?? -1;
    following.set(width, i);
  }

  let run = 0;
  let protectedEnd = 0;
  while (!current.done) {
    const index = current.value.index + 1;
    while (run < runs.length && runs[run]!.index < index) {
      const opening = runs[run]!;
      const close = closes[run++]!;
      if (close === -2) {
        // A tick in a tag or autolink cannot open a code span. Inside a
        // span the same text is literal and its ticks can still close it.
        const rest = paragraph.slice(opening.index);
        const token = rules.tag.exec(rest) ?? rules.autolink.exec(rest);
        if (token) {
          const end = opening.index + token[0].length;
          while (run < runs.length && runs[run]!.index < end) run++;
        }
      } else if (close >= 0) {
        const delimiter = runs[close]!;
        protectedEnd = delimiter.index + delimiter[0].length;
        run = close + 1;
      }
    }
    if (index >= protectedEnd) return index - 1;
    current = candidates.next();
  }
  return -1;
}
