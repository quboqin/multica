import assert from "node:assert/strict";
import test from "node:test";
import process from "node:process";
import { createHash } from "node:crypto";
import { Buffer } from "node:buffer";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { readFile } from "node:fs/promises";
import { mermaidFamilyCases } from "../packages/views/scripts/mermaid-element-cases.ts";

const enabled = process.env.MULTICA_MERMAID_BATCH_RUNTIME;
const root = resolve(enabled || ".");
const moduleAt = (path) => import(pathToFileURL(resolve(root, path)).href);
const cases = [
  ...mermaidFamilyCases.filter(([name]) => ["gantt", "packet", "state", "requirement", "c4", "architecture", "block", "mindmap", "treeView", "ishikawa", "kanban", "timeline", "journey", "git", "pie", "quadrant", "xy", "radar", "sankey", "treemap", "venn", "wardley", "info"].includes(name)),
  ["flow", "flowchart LR\nA-->B", 3],
  ["sequence", "sequenceDiagram\nA->>B: hello", 3],
  ["class", "classDiagram\nA-->B", 3],
  ["er", "erDiagram\nA ||--o{ B : owns", 3],
];

// Test-only batch constructor. The Go authority computes the complete candidate
// binding in production; arbitrary source hashes never supply expected counts.
function inputFor(sources, indices = sources.map((_, i) => i + 1)) {
  const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
  const str = (s) => { const b = Buffer.from(s); return Buffer.concat([u32(b.length), b]); };
  const sha = (b) => createHash("sha256").update(b).digest();
  const batchHash = sha(Buffer.from("test candidate binding"));
  const records = sources.map((s, i) => { const b = Buffer.from(s); return [u32(indices[i]), u32(b.length), sha(b)]; });
  const subset = sha(Buffer.concat([str("multica/document-source-batch/v1/subset"), batchHash, Buffer.from([1]), u32(sources.length), ...records.flat()]));
  const values = { protocol: "document-source-batch-v1", contract: "diagram-elements-v1", parser: "mermaid@11.14.0", "candidate-hash": sha(Buffer.from(sources.join("\n"))).toString("hex"), "batch-hash": batchHash.toString("hex"), "subset-hash": subset.toString("hex"), "total-items": String(Math.max(...indices)), "assigned-items": String(sources.length) };
  return { input: Buffer.concat(sources.flatMap((s, i) => [records[i][0], records[i][1], Buffer.from(s)])), headers: ["Content-Type", "application/octet-stream", ...Object.entries(values).flatMap(([key, value]) => ["X-Multica-" + key, value])] };
}

test("packaged real models: 27 baselines and 27x27 ordered transitions clear input state", { skip: !enabled, timeout: 120000 }, async () => {
  assert.equal(cases.length, 27);
  const patches = JSON.parse(await readFile(resolve(root, "runtime-reset-patches.json"), "utf8"));
  assert.equal(patches.length, 6);
  for (const patch of patches) {
    const modified = await readFile(resolve(root, "node_modules", patch.file), "utf8");
    assert.equal(createHash("sha256").update(modified).digest("hex"), patch.modifiedSha256);
    assert.ok(modified.endsWith(patch.suffix));
    const original = modified.slice(0, -patch.suffix.length).replace(patch.after, patch.before);
    assert.equal(createHash("sha256").update(original).digest("hex"), patch.originalSha256);
  }
  const { createMermaidAnalysisSession } = await moduleAt("packages/views/scripts/mermaid-analysis-session.mjs");
  const session = await createMermaidAnalysisSession();
  const { default: mermaid, analysisModelReferences } = await moduleAt("node_modules/mermaid/dist/mermaid.core.mjs");
  const { analysisParserReferences } = await moduleAt("node_modules/@mermaid-js/parser/dist/mermaid-parser.core.mjs");
  const baselines = new Map();
  try {
    for (const [name, source, count, categories] of cases) {
      const value = await session.analyze(source).catch((error) => { throw new Error(name, { cause: error }); });
      assert.equal(value.status, "counted", name); assert.equal(value.count, count, name);
      for (const [key, n] of Object.entries(categories || {})) assert.equal(value.categories[key], n, name);
      baselines.set(name, value);
    }
    const counters = await Promise.all([
      ["chunk-4TB4RGXK.mjs", "analysisClassCounter"],
      ["timeline-definition-GMOUNBTQ.mjs", "analysisTimelineCounter"],
      ["blockDiagram-DXYQGD6D.mjs", "analysisBlockCounter"],
      ["ganttDiagram-T4ZO3ILL.mjs", "analysisGanttReferences"],
    ].map(async ([file, name]) => (await moduleAt("node_modules/mermaid/dist/chunks/mermaid.core/" + file))[name]));
    for (const counter of counters) assert.equal(counter(), 0);
    for (const a of cases) for (const b of cases) {
      assert.deepEqual(await session.analyze(a[1]), baselines.get(a[0]), a[0]);
      assert.deepEqual(await session.analyze(b[1]), baselines.get(b[0]), `${a[0]} -> ${b[0]}`);
      for (const counter of counters) assert.equal(counter(), 0);
      assert.equal(analysisModelReferences(), 0);
      assert.equal(analysisParserReferences(), 0);
      assert.equal(mermaid.mermaidAPI.getConfig().securityLevel, "strict");
      assert.equal(mermaid.mermaidAPI.getConfig().maxEdges, 1000);
    }
  } finally { session.close(); }
});

test("real model cleanup handles frontmatter, invalid and runtime failure before another diagram", { skip: !enabled, timeout: 30000 }, async () => {
  const { createMermaidAnalysisSession } = await moduleAt("packages/views/scripts/mermaid-analysis-session.mjs");
  const session = await createMermaidAnalysisSession();
  const { default: mermaid, analysisModelReferences } = await moduleAt("node_modules/mermaid/dist/mermaid.core.mjs");
  const { analysisParserReferences } = await moduleAt("node_modules/@mermaid-js/parser/dist/mermaid-parser.core.mjs");
  try {
    const normal = await session.analyze("flowchart LR\nA-->B");
    await session.analyze('---\ntitle: PRIVATE_TITLE\nconfig:\n  theme: dark\n  securityLevel: loose\n  maxEdges: 1\n---\nflowchart LR\nA-->B-->C');
    assert.equal(mermaid.mermaidAPI.getConfig().theme, "default");
    assert.deepEqual(await session.analyze("flowchart LR\nA-->B"), normal);
    for (const invalid of ["flowchart LR\nA[PRIVATE_BAD", "packet\nPRIVATE_BAD", "not a diagram"]) {
      assert.equal((await session.analyze(invalid)).status, "invalid");
      assert.equal(analysisModelReferences(), 0); assert.equal(analysisParserReferences(), 0);
      assert.deepEqual(await session.analyze("flowchart LR\nA-->B"), normal);
    }
    await assert.rejects(session.analyze("flowchart LR\n" + "A-->B\n".repeat(1001)), /parser_limit/);
    assert.deepEqual(await session.analyze("flowchart LR\nA-->B"), normal);
    const block = await mermaid.mermaidAPI.getDiagramFromText("block-beta\nA B");
    const getBlocksFlat = block.db.getBlocksFlat;
    // Inject model drift after real parsing, not a canned count or source result.
    block.db.getBlocksFlat = () => [];
    try {
      const unknown = await session.analyze("block-beta\nA B");
      assert.equal(unknown.status, "unsupported");
      assert.equal(unknown.count, null); assert.equal(unknown.categories, null);
      assert.equal(analysisModelReferences(), 0); assert.equal(analysisParserReferences(), 0);
      assert.equal(getBlocksFlat.call(block.db).length, 1); // Empty structural root.
    } finally { block.db.getBlocksFlat = getBlocksFlat; }
    assert.equal((await session.analyze("block-beta\nA B")).count, 2);
  } finally { session.close(); }
});

test("actual disposable batch worker preserves occurrences, stops at first error and applies per-diagram limit", { skip: !enabled, timeout: 60000 }, async () => {
  const { analyzeMermaidBatch } = await moduleAt("packages/views/scripts/mermaid-elements.mjs");
  const nodeSource = (n) => "flowchart LR\n" + Array.from({ length: n }, (_, i) => `n${i}`).join(";");
  for (const n of [1000, 1001]) {
    const { input, headers } = inputFor(["\uFEFFflowchart LR\r\nA[中文]-->B", nodeSource(n), "flowchart LR\nA-->B"], [1, 3, 7]);
    const value = await analyzeMermaidBatch(input, headers);
    assert.equal(value.status, n === 1000 ? "complete" : "rejected");
    assert.equal(value.processedItems, n === 1000 ? 3 : 2);
    if (n === 1000) { assert.equal(value.maxCount, n); assert.equal(value.maxIndex, 3); }
    else { assert.equal(value.firstError.count, n); assert.equal(value.firstError.index, 3); }
  }
  for (const badIndex of [0, 1, 2]) {
    const sources = ["flowchart LR\nA-->B", "flowchart LR\nA-->B", "flowchart LR\nA-->B"];
    sources[badIndex] = "";
    const { input, headers } = inputFor(sources);
    const value = await analyzeMermaidBatch(input, headers);
    assert.equal(value.status, "rejected"); assert.equal(value.firstError.status, "invalid");
    assert.equal(value.processedItems, badIndex + 1); assert.equal(value.firstError.index, badIndex + 1);
  }
  const { input, headers } = inputFor([nodeSource(600), nodeSource(600)]);
  const value = await analyzeMermaidBatch(input, headers);
  assert.equal(value.status, "complete"); assert.equal(value.processedItems, 2); assert.equal(value.maxCount, 600);
});

test("reset failure closes the real session instead of accepting another diagram", { skip: !enabled, timeout: 10000 }, async () => {
  const { createMermaidAnalysisSession } = await moduleAt("packages/views/scripts/mermaid-analysis-session.mjs");
  const session = await createMermaidAnalysisSession();
  const { default: mermaid } = await moduleAt("node_modules/mermaid/dist/mermaid.core.mjs");
  const diagram = await mermaid.mermaidAPI.getDiagramFromText("info");
  // Info's singleton is read-only in normal execution. Inject only a reset
  // failure, not a replacement parser or count, and restore it after the probe.
  diagram.db.clear = () => { throw new Error("PRIVATE_RESET_ERROR"); };
  try {
    await assert.rejects(session.analyze("info"), /^Error: parser_reset_failed$/);
    await assert.rejects(session.analyze("flowchart LR\nA-->B"), /session_unavailable/);
  } finally { delete diagram.db.clear; session.close(); }
});

test("packaged DOM keeps the locked stylesheet, parser and inert document defaults", { skip: !enabled }, async () => {
  const { JSDOM } = await moduleAt("packages/views/scripts/mermaid-dom.mjs");
  const { JSDOM: original } = await moduleAt("node_modules/jsdom/lib/api.js");
  function inspect(DOM) {
    const dom = new DOM('<article><b>flow &amp; chart</b></article><script>window.ran = true</script>');
    try {
      const { document, DOMParser } = dom.window;
      const svg = new DOMParser().parseFromString('<svg xmlns="http://www.w3.org/2000/svg"><title>A</title></svg>', "image/svg+xml");
      return {
        display: dom.window.getComputedStyle(document.querySelector("article")).display,
        label: document.querySelector("b").textContent,
        title: svg.querySelector("title").textContent,
        ran: dom.window.ran,
      };
    } finally {
      dom.window.close();
    }
  }
  const result = inspect(JSDOM);
  assert.deepEqual(result, inspect(original));
  assert.deepEqual(result, { display: "block", label: "flow & chart", title: "A", ran: undefined });
});
