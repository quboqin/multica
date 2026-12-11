import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { TextDecoder } from "node:util";

export const batchProtocol = "document-source-batch-v1";
const contract = "diagram-elements-v1";
const parsers = Object.freeze({ mermaid: "mermaid@11.14.0", plantuml: "plantuml@1.2026.10+semantic-model.32" });
const domain = "multica/document-source-batch/v1/";
const inputLimit = 2097152;
const fields = ["protocol", "contract", "parser", "candidate-hash", "batch-hash", "subset-hash", "total-items", "assigned-items"];
const fail = () => { throw new Error("batch_protocol"); };
const u32 = (value) => { const b = Buffer.alloc(4); b.writeUInt32BE(value); return b; };
const stringField = (value) => { const b = Buffer.from(value, "utf8"); return Buffer.concat([u32(b.length), b]); };

// rawHeaders preserves duplicates that normalized HTTP header maps can hide.
// This only validates input binding; it neither parses models nor proves execution.
export function decodeBatchInput(input, rawHeaders, language) {
  if (!Object.hasOwn(parsers, language) || !Buffer.isBuffer(input) || input.length > inputLimit || !Array.isArray(rawHeaders) || rawHeaders.length % 2) fail();
  const headers = new Map();
  let headerBytes = 0;
  let contentType;
  for (let i = 0; i < rawHeaders.length; i += 2) {
    const [name, value] = rawHeaders.slice(i, i + 2);
    if (typeof name !== "string" || typeof value !== "string") fail();
    const key = name.toLowerCase();
    if (key === "content-type") {
      if (contentType !== undefined || value !== "application/octet-stream") fail();
      contentType = value;
    }
    if (!key.startsWith("x-multica-")) continue;
    headerBytes += Buffer.byteLength(name) + Buffer.byteLength(value) + 4;
    const field = key.slice(10);
    if (headerBytes > 2048 || !fields.includes(field) || headers.has(field)) fail();
    headers.set(field, value);
  }
  if (!contentType || headers.size !== fields.length || headers.get("protocol") !== batchProtocol || headers.get("contract") !== contract || headers.get("parser") !== parsers[language]) fail();
  for (const name of ["candidate-hash", "batch-hash", "subset-hash"]) if (!/^[0-9a-f]{64}$/.test(headers.get(name))) fail();
  const count = (name) => {
    const value = headers.get(name);
    if (!/^[1-9][0-9]{0,5}$/.test(value)) fail();
    const n = Number(value);
    if (n > inputLimit / 8) fail();
    return n;
  };
  const totalItems = count("total-items");
  const assignedItems = count("assigned-items");
  if (assignedItems > totalItems || assignedItems > Math.floor(input.length / 8)) fail();
  const subset = createHash("sha256").update(stringField(domain + "subset"))
    .update(Buffer.from(headers.get("batch-hash"), "hex"))
    .update(Buffer.from([language === "mermaid" ? 1 : 2])).update(u32(assignedItems));
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const items = [];
  let offset = 0;
  let previous = 0;
  for (let i = 0; i < assignedItems; i++) {
    if (input.length - offset < 8) fail();
    const index = input.readUInt32BE(offset);
    const length = input.readUInt32BE(offset + 4);
    offset += 8;
    if (index <= previous || index > totalItems || length > input.length - offset) fail();
    const bytes = input.subarray(offset, offset + length);
    let source;
    try { source = decoder.decode(bytes); } catch { fail(); }
    const digest = createHash("sha256").update(bytes).digest();
    subset.update(u32(index)).update(u32(length)).update(digest);
    items.push(Object.freeze({ index, length, source, sourceHash: digest.toString("hex") }));
    previous = index;
    offset += length;
  }
  if (offset !== input.length || subset.digest("hex") !== headers.get("subset-hash")) fail();
  return Object.freeze({ protocol: batchProtocol, contract, parser: parsers[language], candidateHash: headers.get("candidate-hash"), batchHash: headers.get("batch-hash"), subsetHash: headers.get("subset-hash"), totalItems, assignedItems, items: Object.freeze(items) });
}

// Call analyze serially. Coverage is appended only after actual model evaluation
// and its cleanup have completed; exceptions never become a semantic rejection.
export async function executeBatch(batch, analyze) {
  const processed = [];
  let maxCount = -1;
  let maxIndex;
  let firstError;
  for (const item of batch.items) {
    const result = await analyze(item.source);
    if (result.contract !== batch.contract || result.parser !== batch.parser || result.sourceHash !== item.sourceHash) fail();
    if (!["counted", "invalid", "unsupported"].includes(result.status)) fail();
    if (result.status === "counted") {
      if (!Number.isSafeInteger(result.count) || result.count < 0) fail();
      if (result.count > 1000) firstError = { index: item.index, sourceHash: item.sourceHash, kind: result.kind, status: "exceeded", count: result.count, categories: result.categories };
      else if (result.count > maxCount) { maxCount = result.count; maxIndex = item.index; }
    } else {
      if (result.count !== null || result.categories !== null) fail();
      firstError = { index: item.index, sourceHash: item.sourceHash, kind: result.kind, status: result.status, count: null, categories: null };
    }
    processed.push(item);
    if (firstError) break;
  }
  const coverage = createHash("sha256").update(stringField(domain + "coverage")).update(Buffer.from(batch.subsetHash, "hex")).update(u32(processed.length));
  for (const item of processed) coverage.update(u32(item.index)).update(u32(item.length)).update(Buffer.from(item.sourceHash, "hex"));
  const { items: _items, ...binding } = batch;
  return { ...binding, processedItems: processed.length, coverageHash: coverage.digest("hex"), status: firstError ? "rejected" : "complete", ...(firstError ? { firstError } : { maxCount, maxIndex }) };
}
