# Private diagram batch wire protocol

`document-source-batch-v1` is the approved B0 protocol for one exact final document candidate. The semantic contract remains `diagram-elements-v1`. The current implementation supplies the Go client/verifier and Node/Java input decoders. Mermaid has a private batch route and disposable worker/reset; the PlantUML batch worker and the six write-path connections are not yet enabled. This is not an alternative runtime or a fallback: existing writes still use their existing single-source path until the complete batch lifecycle is connected.

## Input and binding

The caller supplies the final candidate's exact UTF-8 bytes and its already extracted diagrams in global one-based `Index` order. It must not reuse extraction from a different candidate. Duplicate and empty sources remain separate occurrences. Each language gets its stable subsequence, sent once to its private `/analyze-batch` endpoint. Zero assigned items means no request for that language.

Each frame is `u32be(Index) || u32be(sourceByteLength) || sourceUTF8`. Source bytes, including BOM, CRLF, spaces and empty strings, are preserved. No JSON, compression, URL or base64 wraps sources. The final candidate is at most 2,097,152 bytes; the combined frame bodies of both requests are also at most 2,097,152 bytes. A frame-budget overrun is a protocol error, not permission to enlarge the document budget. Strictly increasing indices must be within the total count. Receivers reject truncation, extra frames, invalid UTF-8 and count/hash mismatch.

Requests use `Content-Type: application/octet-stream` and exactly these custom headers, totaling at most 2,048 bytes including each `name + ': ' + value + CRLF`:

| Header | Value |
| --- | --- |
| `X-Multica-Protocol` | `document-source-batch-v1` |
| `X-Multica-Contract` | `diagram-elements-v1` |
| `X-Multica-Parser` | This endpoint's locked parser identifier |
| `X-Multica-Candidate-Hash` | Entire final candidate SHA-256 |
| `X-Multica-Batch-Hash` | Full ordered batch SHA-256 |
| `X-Multica-Subset-Hash` | Assigned language subsequence SHA-256 |
| `X-Multica-Total-Items` | Global diagram count |
| `X-Multica-Assigned-Items` | This language's count |

Digest text is 64 lowercase hex characters. Header counts are positive canonical decimal integers, at most 262144 (the frame budget divided by eight). Receivers use raw HTTP headers to reject duplicate custom fields and duplicate content type, including case variants. Unknown custom headers are rejected. Credentials and source text do not belong in these headers.

## Hash encoding

All integers are unsigned 32-bit big endian; language tags are single bytes, Mermaid=1 and PlantUML=2. `str(s)` is `u32be(UTF8ByteLength(s)) || UTF8(s)`. Digests inside hash inputs are raw 32-byte values, never hex text. Concatenation below is byte concatenation. SHA-256 has no separators beyond these fixed or length-prefixed fields.

The locked identifiers are `mermaid@11.14.0` and `plantuml@1.2026.10+semantic-model.32`, including when a candidate contains only one language.

- `candidateHash = SHA256(candidateUTF8)`.
- `batchHash = SHA256(str('multica/document-source-batch/v1/batch') || str(protocol) || str(contract) || str(MermaidParser) || str(PlantUMLParser) || candidateHash || u32be(N) || globalRecords)`.
- Each global record is `u32be(Index) || languageTag || u32be(sourceByteLength) || SHA256(sourceUTF8)`.
- `subsetHash = SHA256(str('multica/document-source-batch/v1/subset') || batchHash || languageTag || u32be(assignedItems) || subsetRecords)`.
- Each subset record is `u32be(Index) || u32be(sourceByteLength) || SHA256(sourceUTF8)`, in assigned order.
- `coverageHash(k) = SHA256(str('multica/document-source-batch/v1/coverage') || subsetHash || u32be(k) || firstKSubsetRecords)`.

The Node and Java receivers recompute subset binding from the received bytes. It cannot independently verify the complete candidate or the other language from a subset alone. Coverage records must be appended only after each actual model evaluation and result classification. Input decoding must not masquerade as execution. The fixed test vector in `server/internal/diagramanalysis/testdata/batch-v1.json` tests wire arithmetic with synthetic results; it is not a model-execution fixture.

## Response verification

Each response and worker stdout is at most 4096 bytes, so two responses total at most 8192 bytes. One UTF-8 JSON object is allowed: no duplicate keys (including categories), unknown fields, extra documents, trailing garbage, unsafe/fractional numbers, or null required fields.

Common fields are `protocol`, `contract`, `parser`, `candidateHash`, `batchHash`, `subsetHash`, `totalItems`, `assignedItems`, `processedItems`, `coverageHash`, `status`.

- `complete` adds only `maxCount` and `maxIndex`; all assigned items must have been processed. Maximum count is 0–1000 and its global index must belong to this subsequence. Counts are not summed across diagrams.
- `rejected` adds only `firstError`, containing exactly `index`, `sourceHash`, `kind`, `status`, `count`, `categories`. Its index/hash must identify the last processed occurrence in the verified prefix. `invalid`/`unsupported` require null count/categories. `exceeded` requires a safe integer greater than 1000, a valid model kind and exactly the existing ten nonnegative integer categories summing to count. Null category values are rejected, not converted to zero.

Both language requests are joined. Semantic rejections select the smallest global error index after the other language supplies its own verified first rejection or completion. A runtime failure, cancellation, unavailable endpoint or timeout takes precedence over a partial semantic rejection. There is no retry, redirect or fallback to `/analyze`.

## Integration requirements still pending

Both private services must share their existing single slot across old and new endpoints, with no queue. A candidate gets one fresh process per used language; no warm worker, pool or cross-candidate/tenant cache is authorized. The 9-second worker deadline and existing outer write deadline are not increased. All owned process groups must close/reap before releasing the slot; a normal response cannot precede that cleanup. A canceled client request alone does not prove server-side cleanup.

The Mermaid runtime has per-family reset, execution-prefix and HTTP lifecycle tests. Java worker/reset and response production, mixed-language cancellation, and six-write-path receipt/auth/CAS/atomicity tests remain necessary before enabling the client. Success receipts must still replay without requiring analysis. Full private model and real 1000/1001 save tests must use the coordinated candidate and retain the original 500ms/3s/2s budgets.

## Verification commands

Run `go -C server test -race ./internal/diagramanalysis` for binding/forgery and transport tests, `node --test scripts/diagram-batch-protocol.test.mjs` for Node framing, and `MULTICA_BATCH_JAVA_TEST=1 node --test scripts/diagram-batch-java.test.mjs` for the Java codec in the pinned, networkless Java container. The last command compiles only the codec and its harness; it is not actual PlantUML model execution. `pnpm test:scripts` checks CI selection for all shared Go corpora and the cross-language vector. Private runtime opt-ins must be reported separately from default skips.

Mermaid now has a private `/analyze-batch` service and disposable candidate worker
using this framing. `packages/views/scripts/mermaid-elements.md` describes the
hash-pinned model/parser reset hooks and test boundaries. PlantUML remains codec
only; six authoritative document write paths still use their existing analysis
path. Do not treat codec or Mermaid-only tests as full B0 integration or SLA proof.
