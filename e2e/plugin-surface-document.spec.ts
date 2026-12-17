import { expect, test, type Page } from "@playwright/test";
import { buildSurfaceFrameDocument } from "../packages/views/plugins/surface-document";

const origin = "https://plugin-content.example.test";
const proof = "fixture-one-use-proof";
const connection = "multica:plugin-bridge-connect";

// Exercise the current hosted-content wrapper in Chromium: jsdom does not
// enforce iframe CSP, opaque origins or transferable MessagePorts.
async function mount(page: Page) {
  await page.route(`${origin}/**`, (route) =>
    route.fulfill({
      contentType: "text/html",
      body: `<!doctype html><body>Hosted fixture<script>
      const opaque = (() => { try { parent.document.body; return false; } catch { return true; } })();
      function connect(challenge, version) {
        const channel = new MessageChannel();
        channel.port1.onmessage = () => channel.port1.postMessage({ opaque });
        parent.postMessage({ type: ${JSON.stringify(connection)}, version, challenge }, '*', [channel.port2]);
      }
      window.addEventListener('pagehide', () => parent.postMessage({ type: 'multica:plugin-surface-navigated' }, '*'));
      connect('wrong-proof', 2);
      connect(${JSON.stringify(proof)}, 1);
      connect(${JSON.stringify(proof)}, 2);
      connect(${JSON.stringify(proof)}, 2);
    </script>`,
    }),
  );
  await page.setContent("<!doctype html><body></body>");
  await page.evaluate(
    (srcdoc) => {
      const state = { connected: 0, opaque: false, terminal: [] as string[] };
      Object.assign(window, { surfaceState: state });
      const frame = document.createElement("iframe");
      frame.id = "surface";
      window.addEventListener("message", (event) => {
        if (event.source !== frame.contentWindow) return;
        if (event.data.type === "multica:plugin-bridge-connect") {
          state.connected++;
          const port = event.ports[0];
          port.onmessage = (message) => {
            state.opaque = message.data.opaque;
          };
          port.postMessage("probe");
        } else state.terminal.push(event.data.type);
      });
      frame.srcdoc = srcdoc;
      document.body.append(frame);
    },
    buildSurfaceFrameDocument({ url: `${origin}/launch`, bridgeToken: proof }),
  );
  await expect
    .poll(() => state(page))
    .toEqual({ connected: 1, opaque: true, terminal: [] });
}

function state(page: Page) {
  return page.evaluate(
    () =>
      (
        window as unknown as {
          surfaceState: {
            connected: number;
            opaque: boolean;
            terminal: string[];
          };
        }
      ).surfaceState,
  );
}

function guest(page: Page) {
  const frame = page
    .frames()
    .find((frame) => frame.url() === `${origin}/launch`);
  if (!frame) throw new Error("Hosted plugin frame did not load");
  return frame;
}

test.describe("hosted plugin surface wrapper (Chromium)", () => {
  test("relays one authenticated port from an opaque guest and permits a host reload", async ({
    page,
  }) => {
    await mount(page);
    await page.evaluate(
      (srcdoc) => {
        document.querySelector<HTMLIFrameElement>("#surface")!.srcdoc = srcdoc;
      },
      buildSurfaceFrameDocument({
        url: `${origin}/launch`,
        bridgeToken: proof,
      }),
    );
    await expect
      .poll(() => state(page))
      .toEqual({ connected: 2, opaque: true, terminal: [] });
  });

  test("forwards a guest failure only once and rejects subsequent connections", async ({
    page,
  }) => {
    await mount(page);
    await guest(page).evaluate(() => {
      parent.postMessage({ type: "multica:plugin-surface-error" }, "*");
      parent.postMessage({ type: "multica:plugin-surface-error" }, "*");
      const channel = new MessageChannel();
      parent.postMessage(
        {
          type: "multica:plugin-bridge-connect",
          version: 2,
          challenge: "fixture-one-use-proof",
        },
        "*",
        [channel.port1],
      );
    });
    await expect
      .poll(() => state(page))
      .toEqual({
        connected: 1,
        opaque: true,
        terminal: ["multica:plugin-surface-error"],
      });
  });

  test("blocks navigation outside the dedicated content origin", async ({
    page,
  }) => {
    await mount(page);
    const wrapper = page
      .frames()
      .find((frame) => frame.parentFrame() === page.mainFrame())!;
    await wrapper.evaluate(() => {
      const violations: string[] = [];
      Object.assign(window, { violations });
      document.addEventListener("securitypolicyviolation", (event) =>
        violations.push(event.effectiveDirective),
      );
    });
    let hostileRequests = 0;
    await page.route("https://hostile.example.test/**", (route) => {
      hostileRequests++;
      return route.fulfill({ body: "unexpected navigation" });
    });
    await guest(page).evaluate(() => {
      location.href = "https://hostile.example.test/escape";
    });
    await expect
      .poll(() =>
        wrapper.evaluate(
          () => (window as unknown as { violations: string[] }).violations,
        ),
      )
      .toContain("frame-src");
    // Chromium can deliver the blocked frame's load before its CSP report.
    // Both paths must terminate the surface, with no request to the new origin.
    await expect
      .poll(async () => (await state(page)).terminal)
      .toEqual([
        expect.stringMatching(
          /^multica:plugin-surface-(navigation-blocked|navigated)$/,
        ),
      ]);
    expect(hostileRequests).toBe(0);
  });

  test("reports a second guest document load on the allowed origin", async ({
    page,
  }) => {
    await mount(page);
    await guest(page).evaluate(() => {
      location.href = "/other-document";
    });
    await expect
      .poll(async () => (await state(page)).terminal)
      .toEqual(["multica:plugin-surface-navigated"]);
    expect((await state(page)).connected).toBe(1);
  });
});
