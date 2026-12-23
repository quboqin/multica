import { test, expect } from "@playwright/test";
import { TestApiClient } from "../fixtures";

test("two real API processes share renderer capacity and recover after its hard deadline", async () => {
  const first = process.env.NEXT_PUBLIC_API_URL || `http://localhost:${process.env.PORT || "8080"}`;
  const second = process.env.PLANTUML_SECOND_API_URL;
  if (!second) throw new Error("Start a second isolated API process and set PLANTUML_SECOND_API_URL");
  for (const address of [first, second]) expect(new URL(address).hostname).toMatch(/^(localhost|127\.0\.0\.1)$/);
  const health = await Promise.all([first, second].map(async (base) => {
    const res = await fetch(`${base}/health`);
    expect(res.ok).toBeTruthy();
    return await res.json();
  }));
  expect(health[0].pid).toBeGreaterThan(0);
  expect(health[1].pid).toBeGreaterThan(0);
  expect(health[0].pid).not.toEqual(health[1].pid);
  expect(health[0].commit).toEqual(health[1].commit);
  const api = new TestApiClient();
  const unique = `${Date.now()}-${process.pid}`;
  await api.login(`renderer-${unique}@multica.ai`, "Renderer test");
  const workspace = await api.ensureWorkspace("Renderer test", `renderer-${unique}`);
  const headers = { Authorization: `Bearer ${api.getToken()}`, "X-Workspace-ID": workspace.id, "Content-Type": "application/json" };
  try {
    const doc = await api.createIssue("Private renderer capacity", { kind: "doc", description: "Saved source stays unchanged" });
    const content = async () => {
      const res = await fetch(`${first}/api/documents/${doc.id}/content`, { headers });
      expect(res.ok).toBeTruthy();
      return await res.json();
    };
    const before = await content();
    const render = (base: string, source: string) => fetch(`${base}/api/documents/${doc.id}/render/plantuml`, { method: "POST", headers, body: JSON.stringify({ source }), signal: AbortSignal.timeout(12000) });
    let seed = 77;
    const random = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed % 200; };
    const edges = new Set<string>();
    while (edges.size < 1600) {
      const a = random(), b = (random() + Math.floor(seed / 200)) % 200;
      if (a !== b) edges.add(`C${Math.min(a,b)} --> C${Math.max(a,b)}`);
    }
    const heavy = `@startuml\n${Array.from({length:200},(_,i)=>`class C${i}`).join("\n")}\n${[...edges].join("\n")}\n@enduml`;
    const light = "@startuml\nAlice -> Bob: recovery\n@enduml";
    const pending = render(first, heavy);
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const busy = await render(second, light);
    expect(busy.status).toBe(503);
    expect(busy.headers.get("retry-after")).toBe("2");
    expect((await pending).status).toBe(504);
    const recovered = await render(second, light);
    expect(recovered.status).toBe(200);
    const png = Buffer.from((await recovered.json()).png, "base64");
    expect([...png.subarray(0,8)]).toEqual([137,80,78,71,13,10,26,10]);
    const after = await content();
    expect(after.body).toEqual(before.body);
    expect(after.version).toEqual(before.version);
    console.log(JSON.stringify({ apiPids: health.map((h) => h.pid), busy: busy.status, recovered: recovered.status, sourceUnchanged: true }));
  } finally { await api.cleanup(); }
});
