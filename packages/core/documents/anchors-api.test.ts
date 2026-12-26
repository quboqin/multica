// @vitest-environment node
import { afterEach, expect, it, vi } from "vitest";
import { ApiClient } from "../api/client";
import type { DocumentAnchor } from "./anchors";

afterEach(() => vi.unstubAllGlobals());
it("sends one root target and preserves both anchor and per-agent results in the parsed response", async () => {
  const anchor: DocumentAnchor = { kind: "diagram", block_id: "11111111-1111-4111-8111-111111111111", base_version: 2, quote: "Node", target: { element_id: "n" } };
  const outcomes = [{ target_type: "agent", target_id: "agent", status: "blocked", reason_code: "invocation_not_allowed" }];
  const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ id: "c", issue_id: "d", author_type: "member", author_id: "u", content: "review", type: "comment", parent_id: null, created_at: "now", updated_at: "now", document_anchor: { ...anchor, revision: 1, location: { valid: true } }, trigger_outcomes: outcomes }), { status: 201 }));
  vi.stubGlobal("fetch", fetch);
  const result = await new ApiClient("https://api.example.test").createComment("d", "review", undefined, undefined, ["upload"], undefined, undefined, [{ agent_id: "agent", permission: "edit" }], anchor);
  expect(JSON.parse(fetch.mock.calls[0]![1].body)).toMatchObject({ document_anchor: anchor, attachment_ids: ["upload"], agent_grants: [{ agent_id: "agent", permission: "edit" }] });
  expect(result.document_anchor).toMatchObject({ ...anchor, location: { valid: true } });
  expect(result.trigger_outcomes).toEqual(outcomes);
});
