// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { clearLoggedInCookie, restoreLoggedInCookie, setLoggedInCookie } from "./auth-cookie";

afterEach(() => {
  vi.unstubAllGlobals();
  document.cookie = "multica_logged_in=; path=/; max-age=0";
});

it("renews the middleware hint on boot and invalidates peers only on a session change", () => {
  const sent: unknown[] = [];
  const close = vi.fn();
  vi.stubGlobal("BroadcastChannel", class {
    constructor(readonly name: string) {}
    postMessage(value: unknown) { sent.push([this.name, value]); }
    close = close;
  });

  restoreLoggedInCookie();
  expect(document.cookie).toContain("multica_logged_in=1");
  expect(sent).toEqual([]);

  clearLoggedInCookie();
  expect(document.cookie).not.toContain("multica_logged_in=");
  setLoggedInCookie();
  expect(document.cookie).toContain("multica_logged_in=1");
  restoreLoggedInCookie();
  expect(sent).toEqual([
    ["multica-document-invalidation", "invalidate"],
    ["multica-document-invalidation", "invalidate"],
  ]);
  expect(close).toHaveBeenCalledTimes(2);
});
