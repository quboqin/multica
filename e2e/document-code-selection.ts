import { expect, type Locator } from "@playwright/test";

// A preview can resize above the code. Select by text across highlighting
// spans instead of relying on the first pixel or the document's last line.
export async function selectCodeLine(code: Locator, line: string) {
  const page = code.page();
  await code.click();
  await expect(page.locator('[data-document-body] [contenteditable="true"]').first()).toBeFocused();
  await code.evaluate((root, line) => {
    const lines = (root.textContent ?? "").split("\n");
    const wholeBlock = root.textContent === line;
    const index = lines.indexOf(line);
    if (!wholeBlock && (index < 0 || index !== lines.lastIndexOf(line))) throw new Error("Expected a unique code line or the full block");
    const start = wholeBlock ? 0 : lines.slice(0, index).reduce((sum, row) => sum + row.length + 1, 0);
    const end = start + line.length;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const range = document.createRange();
    let offset = 0;
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const next = offset + (node.textContent?.length ?? 0);
      if (offset <= start && start < next) range.setStart(node, start - offset);
      if (offset < end && end <= next) {
        range.setEnd(node, end - offset);
        window.getSelection()!.removeAllRanges();
        window.getSelection()!.addRange(range);
        // addRange queues selectionchange. Notify the editor in this same
        // task before its pending focus check can restore the old caret.
        root.ownerDocument.dispatchEvent(new Event("selectionchange"));
        return;
      }
      offset = next;
    }
    throw new Error("Expected nonempty code line");
  }, line);
  expect(await page.evaluate(() => window.getSelection()?.toString())).toBe(line);
}
