import { createHash } from "node:crypto";
import { JSDOM } from "./mermaid-dom.mjs";
import { analyzeMermaidDiagram } from "../documents/mermaid-element-analysis.ts";
import { diagramElementsContract, mermaidElementsParser } from "../../core/documents/mermaid-elements.ts";

// One session belongs to one disposable candidate process. No concurrent calls.
export async function createMermaidAnalysisSession() {
  const dom = new JSDOM("");
  const globals = ["window", "document", "DOMParser", "Option"];
  const previous = globals.map((key) => Object.getOwnPropertyDescriptor(globalThis, key));
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, DOMParser: dom.window.DOMParser, Option: dom.window.Option });
  let busy = false;
  let closed = false;
  const close = () => {
    closed = true;
    dom.window.close();
    globals.forEach((key, i) => { if (previous[i]) Object.defineProperty(globalThis, key, previous[i]); else delete globalThis[key]; });
  };
  try {
    const runtime = await import("mermaid");
    const ast = await import("@mermaid-js/parser");
    if (typeof runtime.resetAnalysisModels !== "function" || typeof ast.resetAnalysisParsers !== "function") throw new Error("reset_runtime_missing");
    const mermaid = runtime.default;
    const initialize = () => {
      mermaid.mermaidAPI.globalReset();
      mermaid.initialize({ startOnLoad: false, securityLevel: "strict", logLevel: 5, maxEdges: 1000, maxTextSize: 2097152, secure: ["securityLevel", "maxEdges", "maxTextSize"] });
    };
    const reset = () => {
      try { runtime.resetAnalysisModels(); }
      finally { ast.resetAnalysisParsers(); }
      initialize();
      dom.window.document.body.replaceChildren();
      if (runtime.analysisModelReferences() !== 0 || ast.analysisParserReferences() !== 0) throw new Error("reset_references");
    };
    reset();
    return {
      async analyze(source) {
        if (busy || closed) throw new Error("session_unavailable");
        busy = true;
        const sourceHash = createHash("sha256").update(source, "utf8").digest("hex");
        let result;
        let failure;
        try {
          initialize();
          const diagram = await mermaid.mermaidAPI.getDiagramFromText(source);
          result = { ...await analyzeMermaidDiagram(diagram), sourceHash };
        } catch (error) {
          if (error instanceof Error && error.message.startsWith("Edge limit exceeded.")) failure = "parser_limit";
          else if (!(error instanceof Error) || !(error instanceof ast.MermaidParseError || error.name === "UnknownDiagramError" || ("hash" in error && error.hash && typeof error.hash === "object"))) failure = "parser_failed";
          else result = { contract: diagramElementsContract, parser: mermaidElementsParser, sourceHash, kind: null, status: "invalid", count: null, categories: null };
        } finally {
          try { reset(); }
          catch { close(); failure = "parser_reset_failed"; }
          finally { busy = false; }
        }
        if (failure) throw new Error(failure);
        return result;
      },
      close,
    };
  } catch (error) { close(); throw error; }
}
