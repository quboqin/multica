import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { configStore } from "@multica/core/config";
import type { User } from "@multica/core/types";
import { WHATS_NEW_RELEASES } from "./releases";
import { useWhatsNew } from "./use-whats-new";

const api = vi.hoisted(() => ({ markWhatsNewSeen: vi.fn() }));
const authStore = vi.hoisted(() => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { create } = require("zustand") as typeof import("zustand");
  type ReleaseReader = Pick<User, "id" | "created_at" | "whats_new_seen_version">;
  return create<{ user: ReleaseReader | null; setUser: (user: ReleaseReader) => void }>((set) => ({
    user: null,
    setUser: (user) => set({ user }),
  }));
});

vi.mock("@multica/core/api", () => ({ api }));
vi.mock("@multica/core/auth", () => ({ useAuthStore: authStore }));

afterEach(() => {
  cleanup();
  configStore.getState().setServerVersion("");
  authStore.setState({ user: null });
  vi.clearAllMocks();
});

describe("the shipped What's new catalog", () => {
  it("announces 0.10.2 on a 0.10.2 server and records it as read", async () => {
    configStore.getState().setServerVersion("v0.10.2");
    const user = { id: "reader", created_at: "2026-12-01T00:00:00Z", whats_new_seen_version: "0.9.13" };
    authStore.setState({ user });
    api.markWhatsNewSeen.mockResolvedValue({ ...user, whats_new_seen_version: "0.10.2" });

    const { result } = renderHook(() => useWhatsNew());
    expect(result.current.visible[0]?.version).toBe("0.10.2");
    expect(result.current.visible.some((release) => release.version === "0.9.13")).toBe(true);
    expect(result.current.unread.map((release) => release.version)).toEqual(["0.10.2"]);

    act(() => result.current.markSeen());
    await waitFor(() => expect(api.markWhatsNewSeen).toHaveBeenCalledWith("0.10.2"));
    expect(result.current.unread).toEqual([]);
  });

  it.each(["v0.10.1", "v0.9.13"])("keeps the historical catalog on an older %s server", (version) => {
    configStore.getState().setServerVersion(version);
    const { result } = renderHook(() => useWhatsNew());

    expect(result.current.visible[0]?.version).toBe("0.9.13");
    expect(result.current.visible).toEqual(WHATS_NEW_RELEASES.filter((release) => release.version !== "0.10.2"));
    expect(result.current.visible.some((release) => release.version === "0.10.2")).toBe(false);
  });
});
