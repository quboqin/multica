import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import { decodeBatchInput } from "../packages/views/scripts/diagram-batch-protocol.mjs";

const fixture = JSON.parse(readFileSync(new URL("../server/internal/diagramanalysis/testdata/batch-v1.json", import.meta.url), "utf8"));
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return b; };
const str = (s) => { const b = Buffer.from(s); return Buffer.concat([u32(b.length), b]); };
const sha = (b) => createHash("sha256").update(b).digest();
const domain = "multica/document-source-batch/v1/";
const headersFor = (p) => ["Content-Type", "application/octet-stream", ...["protocol", "contract", "parser", "candidateHash", "batchHash", "subsetHash", "totalItems", "assignedItems"].flatMap((key) => ["X-Multica-" + key.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase()), String(p.response[key])])];
const bytesFor = (p) => Buffer.from(p.framesHex, "hex");

test("B0 fixed Go/Node vector binds exact candidate and ordered occurrences", () => {
  const { response: r } = fixture.parts[0];
  const candidateHash = sha(Buffer.from(fixture.candidate));
  const records = fixture.diagrams.map((d) => {
    const b = Buffer.from(d.Body);
    return Buffer.concat([u32(d.Index), Buffer.from([d.Language === "mermaid" ? 1 : 2]), u32(b.length), sha(b)]);
  });
  const batch = sha(Buffer.concat([str(domain + "batch"), str(r.protocol), str(r.contract), ...fixture.parts.map((p) => str(p.response.parser)), candidateHash, u32(fixture.diagrams.length), ...records]));
  assert.equal(candidateHash.toString("hex"), r.candidateHash);
  assert.equal(batch.toString("hex"), r.batchHash);
  for (const part of fixture.parts) {
    const bytes = bytesFor(part);
    const decoded = decodeBatchInput(bytes, headersFor(part), part.language);
    assert.deepEqual(decoded.items.map(({ index, source }) => [index, source]), fixture.diagrams.filter((d) => d.Language === part.language).map((d) => [d.Index, d.Body]));
    const prefix = decoded.items.flatMap((d) => [u32(d.index), u32(d.length), Buffer.from(d.sourceHash, "hex")]);
    // Test arithmetic only: this golden response is not evidence of model execution.
    assert.equal(sha(Buffer.concat([str(domain + "coverage"), Buffer.from(decoded.subsetHash, "hex"), u32(decoded.items.length), ...prefix])).toString("hex"), part.response.coverageHash);
    bytes.fill(0);
    assert.equal(decoded.items[0].source, fixture.diagrams.find((d) => d.Language === part.language).Body);
    assert.ok(Object.isFrozen(decoded.items[0]));
  }
});

test("B0 request metadata rejects duplicates, drift, oversized and noncanonical values", () => {
  const p = fixture.parts[0];
  const original = headersFor(p);
  const reject = (h, language = p.language) => assert.throws(() => decodeBatchInput(bytesFor(p), h, language), /batch_protocol/);
  reject([...original, "x-multica-parser", p.response.parser]);
  reject([...original, "Content-Type", "application/octet-stream"]);
  reject([...original, "X-Multica-Debug", "x"]);
  reject([...original, "X-Multica-Debug", "x".repeat(2049)]);
  reject(original.slice(0, -2));
  reject([...original, "odd"]);
  reject(original, "unknown");
  reject(original, "plantuml");
  for (const [name, values] of Object.entries({
    "Content-Type": ["text/plain"],
    "X-Multica-protocol": ["old"], "X-Multica-contract": ["old"], "X-Multica-parser": ["old"],
    "X-Multica-candidate-hash": ["G".repeat(64), "0".repeat(63), "A".repeat(64)],
    "X-Multica-batch-hash": ["0".repeat(64)], "X-Multica-subset-hash": ["0".repeat(64)],
    "X-Multica-total-items": ["0", "01", "4.0", " 4", "3", "262145", "4294967296"],
    "X-Multica-assigned-items": ["0", "2", "4", "262145"],
  })) {
    for (const value of values) {
      const h = [...original]; h[h.indexOf(name) + 1] = value;
      reject(h);
    }
  }
});

test("B0 frames reject loss, reordering, truncation, amplification and invalid UTF-8", () => {
  const p = fixture.parts[0];
  const original = bytesFor(p);
  const reject = (b) => assert.throws(() => decodeBatchInput(b, headersFor(p), p.language), /batch_protocol/);
  for (const n of [0, 1, 7, 8, original.length - 1]) reject(original.subarray(0, n));
  reject(Buffer.concat([original, Buffer.from([0])]));
  reject(Buffer.alloc(2097153));
  for (const index of [0, 4, 5, 4294967295]) { const b = Buffer.from(original); b.writeUInt32BE(index, 0); reject(b); }
  const huge = Buffer.from(original); huge.writeUInt32BE(4294967295, 4); reject(huge);
  const invalid = Buffer.from(original); invalid[8] = 0xff; reject(invalid);
  const changed = Buffer.from(original); changed[original.length - 9] ^= 1; reject(changed);
  const firstLength = 8 + original.readUInt32BE(4);
  reject(Buffer.concat([original.subarray(firstLength), original.subarray(0, firstLength)]));
});
