import { createHash } from "node:crypto";
import { Buffer } from "node:buffer";
import process from "node:process";
import { TextDecoder } from "node:util";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { JSDOM } from "./mermaid-dom.mjs";
import { diagramElementsContract, mermaidElementsParser } from "../../core/documents/mermaid-elements.ts";
import { analyzeMermaidDiagram } from "../documents/mermaid-element-analysis.ts";

const chunks = [];
let bytes = 0;
for await (const chunk of process.stdin) {
  bytes += chunk.length;
  if (bytes > 2097152) process.exit(2);
  chunks.push(chunk);
}
const sourceBytes = Buffer.concat(chunks);
const source = new TextDecoder("utf-8", { fatal: true }).decode(sourceBytes);
const sourceHash = createHash("sha256").update(sourceBytes).digest("hex");
let result = { contract: diagramElementsContract, parser: mermaidElementsParser, sourceHash, kind: null, status: "invalid", count: null, categories: null };
const require = createRequire(import.meta.url);
const manifest = JSON.parse(await readFile(resolve(dirname(require.resolve("mermaid")), "../package.json"), "utf8"));
if (`mermaid@${manifest.version}` !== mermaidElementsParser) process.exit(3);
const astManifest = JSON.parse(await readFile(resolve(dirname(fileURLToPath(import.meta.resolve("@mermaid-js/parser"))), "../package.json"), "utf8"));
if (astManifest.version !== "1.1.0") process.exit(3);

// No resource loader or script execution: parsing gets DOMPurify's DOM, not a browser.
const dom = new JSDOM("");
Object.assign(globalThis, { window: dom.window, document: dom.window.document, DOMParser: dom.window.DOMParser, Option: dom.window.Option });
try {
  const { default: mermaid } = await import("mermaid");
  mermaid.initialize({ startOnLoad: false, securityLevel: "strict", logLevel: 5, maxEdges: 1000, maxTextSize: 2097152, secure: ["securityLevel", "maxEdges", "maxTextSize"] });
  const diagram = await mermaid.mermaidAPI.getDiagramFromText(source);
  result = { ...await analyzeMermaidDiagram(diagram), sourceHash };
} catch (error) {
  // Most diagram families do not use Langium. Load its error identity only on
  // failure instead of initializing all its grammars on every successful parse.
  const { MermaidParseError } = await import("@mermaid-js/parser");
  // Parser diagnostics contain source text; only the status crosses the process boundary.
  if (error instanceof Error && error.message.startsWith("Edge limit exceeded.")) process.exitCode = 4;
  else if (!(error instanceof Error) || !(error instanceof MermaidParseError || error.name === "UnknownDiagramError" || ("hash" in error && error.hash && typeof error.hash === "object"))) process.exitCode = 1;
} finally {
  dom.window.close();
}
process.stdout.write(JSON.stringify(result));
