import type { MermaidConfig } from "mermaid";
import { DiagramCapacityError, maxDiagramElements } from "@multica/core/documents/capacity";
import { maxDocumentSourceBytes } from "@multica/core/documents/source";
import { analyzeMermaidDiagram } from "./mermaid-element-analysis";

type Mermaid = typeof import("mermaid").default;

export class MermaidPreflightError extends Error {
  constructor(readonly reason: "count_unavailable" | "source_limit" | "edge_limit") {
    super(reason);
    this.name = "MermaidPreflightError";
  }
}

let loaded: Promise<Mermaid> | undefined;
let pending: Promise<void> = Promise.resolve();

// Mermaid's configuration and model DBs are mutable singletons. Keep analysis
// and rendering together so another preview/export cannot replace their model.
function withMermaid<T>(
  config: MermaidConfig,
  signal: AbortSignal | undefined,
  operation: (api: Mermaid) => Promise<T>,
): Promise<T> {
  const result = pending.then(async () => {
    signal?.throwIfAborted();
    loaded ??= import("mermaid").then(({ default: api }) => api);
    const api = await loaded;
    signal?.throwIfAborted();
    api.initialize(config);
    return operation(api);
  });
  pending = result.then(() => undefined, () => undefined);
  return result;
}

function documentConfig(config: MermaidConfig): MermaidConfig {
  return {
    ...config,
    startOnLoad: false,
    securityLevel: "strict",
    maxEdges: maxDiagramElements,
    maxTextSize: maxDocumentSourceBytes,
    secure: ["securityLevel", "startOnLoad", "maxEdges", "maxTextSize", "suppressErrorRendering"],
  };
}

async function check(api: Mermaid, source: string, signal?: AbortSignal) {
  if (new TextEncoder().encode(source).length > maxDocumentSourceBytes) {
    throw new MermaidPreflightError("source_limit");
  }
  let diagram;
  try {
    diagram = await api.mermaidAPI.getDiagramFromText(source);
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Edge limit exceeded.")) {
      throw new MermaidPreflightError("edge_limit");
    }
    throw error;
  }
  signal?.throwIfAborted();
  const analysis = await analyzeMermaidDiagram(diagram);
  signal?.throwIfAborted();
  if (analysis.status !== "counted") throw new MermaidPreflightError("count_unavailable");
  if (analysis.count > maxDiagramElements) throw new DiagramCapacityError("Mermaid", analysis.count);
  return analysis;
}

export function renderMermaid(
  id: string,
  source: string,
  config: MermaidConfig,
  container?: Element,
  documentScope = false,
  signal?: AbortSignal,
) {
  return withMermaid(documentScope ? documentConfig(config) : config, signal, async (api) => {
    if (documentScope) await check(api, source, signal);
    signal?.throwIfAborted();
    const result = await api.render(id, source, container);
    signal?.throwIfAborted();
    return result;
  });
}

export function preflightMermaid(source: string, signal: AbortSignal) {
  return withMermaid(documentConfig({}), signal, api => check(api, source, signal));
}
