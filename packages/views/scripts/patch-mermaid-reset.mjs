import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

// Applied only to the private runtime copy, never the application's dependencies.
// These hooks expose input lifecycle cleanup without changing a grammar or model.
export async function patchMermaidReset(mermaidRoot, parserRoot) {
  const changes = [
    [join(mermaidRoot, "dist/mermaid.core.mjs"),
      "    const { db, parser, renderer: renderer2, init: init2 } = getDiagram(type);",
      "    const { db, parser, renderer: renderer2, init: init2 } = getDiagram(type);\n    multicaModels.add({ type, db, parser });",
      `
const multicaModels = new Set();
export function resetAnalysisModels() {
  try {
    for (const { type, db, parser } of multicaModels) {
      if (typeof db.clear === "function") db.clear();
      else if (type !== "info") throw new Error("model_reset_missing");
      // Jison creates a call-local lexer/shared yy; the retained parser yy still
      // points at the actual DB (including getter-created DBs on parse failure).
      if (parser.parser) parser.parser.yy = {};
    }
  } finally { multicaModels.clear(); }
}
export function analysisModelReferences() { return multicaModels.size; }
`],
    [join(parserRoot, "dist/mermaid-parser.core.mjs"),
      "var parsers = {};", "var parsers = {};",
      `
export function resetAnalysisParsers() {
  // Drop the complete parser service graph: token input, CST builder, AST and
  // errors. Grammar/module code remains loaded; no input-bearing parser is reused.
  for (const key of Object.keys(parsers)) delete parsers[key];
}
export function analysisParserReferences() { return Object.keys(parsers).length; }
`],
  ];
  changes.push(
    [join(mermaidRoot, "dist/chunks/mermaid.core/chunk-4TB4RGXK.mjs"), "  clear() {\n    this.relations = [];", "  clear() {\n    classCounter = 0;\n    this.relations = [];", "\nexport function analysisClassCounter() { return classCounter; }\n"],
    [join(mermaidRoot, "dist/chunks/mermaid.core/timeline-definition-GMOUNBTQ.mjs"), "  rawTasks.length = 0;", "  rawTasks.length = 0;\n  currentTaskId = 0;", "\nexport function analysisTimelineCounter() { return currentTaskId; }\n"],
    [join(mermaidRoot, "dist/chunks/mermaid.core/blockDiagram-DXYQGD6D.mjs"), "  log.debug(\"Clear called\");", "  log.debug(\"Clear called\");\n  cnt = 0;\n  config = getConfig2();", "\nexport function analysisBlockCounter() { return cnt; }\n"],
    [join(mermaidRoot, "dist/chunks/mermaid.core/ganttDiagram-T4ZO3ILL.mjs"), "  taskCnt = 0;", "  taskCnt = 0;\n  taskDb = {};", "\nexport function analysisGanttReferences() { return Object.keys(taskDb).length; }\n"],
  );
  const pins = {
    "mermaid.core.mjs": "e966aa61a4d9a78700787045d7728691f5a2f04703bad49d5aa4b6423274a0d0",
    "mermaid-parser.core.mjs": "b6e219fe09daeeda4eefb7f31a4769cb4695bf129f0384c83cb8f607fa2d05b6",
    "chunk-4TB4RGXK.mjs": "7e3ef10e4ed5372cc5af209c03fedb6db3bc03a8c56d52fbdb0e486e65cbe949",
    "timeline-definition-GMOUNBTQ.mjs": "062487ae99be89f75ca0f23f4e5c4e176110004f2b9b9c48b2a6e41134f9b4ac",
    "blockDiagram-DXYQGD6D.mjs": "7e24028010a15623f7c43d441f7dfbdd7500ba5a50e2cae6fdea8d0847306ac5",
    "ganttDiagram-T4ZO3ILL.mjs": "bb3631b1fd0f3477152f88bc69f192786c4e07da08570bb0e16a7ae025f7c1bc",
  };
  const inventory = [];
  const writes = [];
  for (const [path, before, after, suffix] of changes) {
    const original = await readFile(path, "utf8");
    const expected = pins[path.split("/").at(-1)];
    if (createHash("sha256").update(original).digest("hex") !== expected) throw new Error("reset_source_drift");
    if (original.split(before).length !== 2 || original.includes("resetAnalysis")) throw new Error("reset_patch_drift");
    const modified = original.replace(before, after) + suffix;
    writes.push([path, modified]);
    inventory.push({ file: path.startsWith(mermaidRoot) ? "mermaid/" + path.slice(mermaidRoot.length + 1) : "@mermaid-js/parser/" + path.slice(parserRoot.length + 1), originalSha256: createHash("sha256").update(original).digest("hex"), modifiedSha256: createHash("sha256").update(modified).digest("hex"), before, after, suffix });
  }
  for (const [path, modified] of writes) await writeFile(path, modified);
  return inventory;
}
