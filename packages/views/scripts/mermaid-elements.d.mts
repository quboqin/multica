import type { MermaidElementAnalysis } from "@multica/core/documents/mermaid-elements";

export function analyzeMermaidSource(source: string, options?: { signal?: AbortSignal }): Promise<
  (MermaidElementAnalysis | {
    contract: "diagram-elements-v1";
    parser: "mermaid@11.14.0";
    kind: null;
    status: "invalid";
    count: null;
    categories: null;
  }) & { sourceHash: string }
>;
