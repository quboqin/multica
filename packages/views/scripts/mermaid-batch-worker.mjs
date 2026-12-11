import { Buffer } from "node:buffer";
import process from "node:process";
import { decodeBatchInput, executeBatch } from "./diagram-batch-protocol.mjs";
import { createMermaidAnalysisSession } from "./mermaid-analysis-session.mjs";

let session;
try {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of process.stdin) {
    bytes += chunk.length;
    if (bytes > 2097152) throw new Error("source_size");
    chunks.push(chunk);
  }
  const batch = decodeBatchInput(Buffer.concat(chunks), JSON.parse(process.argv[2]), "mermaid");
  session = await createMermaidAnalysisSession();
  const result = await executeBatch(batch, (source) => session.analyze(source));
  session.close();
  session = undefined;
  const output = JSON.stringify(result);
  if (Buffer.byteLength(output) > 4096) throw new Error("output_size");
  process.stdout.write(output);
} catch (error) {
  process.exitCode = error.message === "parser_limit" ? 4 : 1;
} finally { session?.close(); }
