// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { parseMarkdownChunked } from "./parse-markdown-chunked";

describe("parseMarkdownChunked", () => {
  it("keeps ordinary paragraph chunks small enough to avoid quadratic scans", () => {
    const markdown = Array.from(
      { length: 240 },
      (_, index) => `${index}: ${"x".repeat(92)}`,
    ).join("\n\n");
    const parsedLengths: number[] = [];
    const manager = {
      parse: vi.fn((chunk: string) => {
        parsedLengths.push(chunk.length);
        return {
          type: "doc",
          content: [{ type: "paragraph", attrs: { sourceLength: chunk.length } }],
        };
      }),
    };

    const result = parseMarkdownChunked(manager, markdown);

    expect(markdown.length).toBeGreaterThan(22_000);
    expect(manager.parse).toHaveBeenCalled();
    expect(parsedLengths.length).toBeGreaterThan(1);
    expect(Math.max(...parsedLengths)).toBeLessThan(6_000);
    expect(result.content).toHaveLength(parsedLengths.length);
  });

  it("still chunks unrelated paragraphs outside a reference dependency", () => {
    const padding = Array.from({ length: 100 }, () => "Text ".repeat(25)).join("\n\n");
    const reference = "Read [guide].\n\n[guide]: https://example.com";
    const chunks: string[] = [];
    parseMarkdownChunked({ parse(chunk) { chunks.push(chunk); return { type: "doc", content: [] }; } }, `${padding}\n\n${reference}\n\n${padding}`);
    expect(chunks.length).toBeGreaterThan(4);
    expect(Math.max(...chunks.map(chunk => chunk.length))).toBeLessThan(6000);
    expect(chunks.filter(chunk => chunk.includes("Read [guide]."))).toHaveLength(1);
    expect(chunks.find(chunk => chunk.includes("Read [guide]."))).toContain("[guide]: https://example.com");
  });
});
