import { expect, it, vi } from "vitest";
import mermaid from "mermaid";
import { renderMermaid } from "./mermaid-browser";

it("counts actual locked browser models before layout, accepts 1000 and rejects 1001 without modifying source", async () => {
  const layout = vi.spyOn(mermaid, "render").mockResolvedValue({ svg: "<svg/>", diagramType: "flowchart-v2" });
  try {
    for (const count of [1000, 1001]) {
      const source = "flowchart LR\nA --> B\n" + "A --> B\n".repeat(count - 3);
      if (count === 1000) {
        await renderMermaid("boundary", source, {}, undefined, true);
        expect(layout).toHaveBeenLastCalledWith("boundary", source, undefined);
      } else await expect(renderMermaid("too-large", source, {}, undefined, true)).rejects.toThrow("1001");
    }
    expect(layout).toHaveBeenCalledTimes(1);
    const frontmatter = "---\nconfig:\n  maxEdges: 1\n---\nflowchart LR\nA --> B\nB --> C";
    await renderMermaid("secure", frontmatter, {}, undefined, true);
    expect(layout).toHaveBeenLastCalledWith("secure", frontmatter, undefined);
    await expect(renderMermaid("invalid", "this is not a diagram", {}, undefined, true)).rejects.toThrow();
    expect(layout).toHaveBeenCalledTimes(2);
  } finally { layout.mockRestore(); }
}, 30000);

it("serializes the mutable model with rendering, drops canceled work, and recovers after rejection", async () => {
  let complete!: (value: { svg: string; diagramType: string }) => void;
  const layout = vi.spyOn(mermaid, "render")
    .mockImplementationOnce(() => new Promise(resolve => { complete = resolve; }))
    .mockResolvedValue({ svg: "<svg/>", diagramType: "flowchart-v2" });
  const firstAbort = new AbortController();
  const queuedAbort = new AbortController();
  try {
    const first = renderMermaid("first", "flowchart LR\nA-->B", {}, undefined, true, firstAbort.signal);
    await vi.waitFor(() => expect(complete).toBeDefined());
    const queued = renderMermaid("queued", "flowchart LR\nC-->D", {}, undefined, true, queuedAbort.signal);
    const firstRejected = expect(first).rejects.toMatchObject({ name: "AbortError" });
    const queuedRejected = expect(queued).rejects.toMatchObject({ name: "AbortError" });
    firstAbort.abort(); queuedAbort.abort();
    complete({ svg: "<svg/>", diagramType: "flowchart-v2" });
    await firstRejected; await queuedRejected;
    expect(layout).toHaveBeenCalledTimes(1);
    await renderMermaid("next", "sequenceDiagram\nA->>B: hello", {}, undefined, true);
    expect(layout).toHaveBeenCalledTimes(2);
  } finally { layout.mockRestore(); }
});

it("rejects byte and parser edge limits without inventing a count", async () => {
  const layout = vi.spyOn(mermaid, "render").mockResolvedValue({ svg: "<svg/>", diagramType: "flowchart-v2" });
  try {
    await expect(renderMermaid("bytes", "字".repeat(699051), {}, undefined, true))
      .rejects.toMatchObject({ reason: "source_limit" });
    await expect(renderMermaid("edges", "flowchart LR\n" + "A-->B\n".repeat(1001), {}, undefined, true))
      .rejects.toMatchObject({ reason: "edge_limit" });
    expect(layout).not.toHaveBeenCalled();
  } finally { layout.mockRestore(); }
});
