// @vitest-environment node
import { isValidElement, type ReactElement } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import DocumentsPage from "../app/(app)/[workspace]/more/documents";

const state = vi.hoisted(() => ({
  slots: [] as unknown[],
  cursor: 0,
  platform: { OS: "android" },
  prompt: vi.fn(),
  alert: vi.fn(),
  create: vi.fn(),
  invalidate: vi.fn(),
  push: vi.fn(),
}));

vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useState: (initial: unknown) => {
    const index = state.cursor++;
    if (!(index in state.slots)) state.slots[index] = initial;
    return [state.slots[index], (value: unknown) => { state.slots[index] = value; }];
  },
}));
vi.mock("react-native", () => ({
  Platform: state.platform,
  Alert: { prompt: state.prompt, alert: state.alert },
  FlatList: "FlatList", Pressable: "Pressable", RefreshControl: "RefreshControl",
  Modal: "Modal", View: "View", KeyboardAvoidingView: "KeyboardAvoidingView",
}));
vi.mock("react-native-safe-area-context", () => ({ SafeAreaView: "SafeAreaView" }));
vi.mock("expo-router", () => ({ Stack: { Screen: "Screen" }, router: { push: state.push } }));
vi.mock("@/components/ui/text", () => ({ Text: "Text" }));
vi.mock("@/components/ui/text-field", () => ({ TextField: "TextField" }));
vi.mock("@/components/ui/button", () => ({ Button: "Button" }));
vi.mock("@/components/ui/icon-button", () => ({ IconButton: "IconButton" }));
vi.mock("@/components/resource/resource-state", () => ({ ResourceState: "ResourceState" }));
vi.mock("@/data/api", () => ({ api: { createDocument: state.create } }));
vi.mock("@/data/workspace-store", () => ({
  useWorkspaceStore: (select: (s: object) => unknown) =>
    select({ currentWorkspaceId: "ws", currentWorkspaceSlug: "team" }),
}));
vi.mock("@/lib/i18n", () => ({ useT: () => ({ t: (key: string) => key }) }));
vi.mock("@tanstack/react-query", async (original) => ({
  ...await original<typeof import("@tanstack/react-query")>(),
  useQuery: () => ({ data: [] }),
  useQueryClient: () => ({ invalidateQueries: state.invalidate }),
}));

// Probe the screen's own callbacks. Alert.prompt has no Android implementation.
type Element = ReactElement<Record<string, any>>;
function nodes(tree: unknown): Element[] {
  if (Array.isArray(tree)) return tree.flatMap(nodes);
  if (!isValidElement(tree)) return [];
  const node = tree as Element;
  return [node, ...nodes(node.props.children)];
}

function render() {
  state.cursor = 0;
  const tree = nodes(DocumentsPage());
  return {
    add: tree.find((node) => node.type === "Screen")!.props.options.headerRight().props,
    modal: tree.find((node) => node.type === "Modal")?.props,
    input: tree.find((node) => node.type === "TextField")?.props,
    button: (label: string) => tree.find((node) =>
      node.type === "Button" && node.props.children.props.children === label,
    )!.props,
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  state.slots = [];
  state.platform.OS = "android";
});

it("opens a title field on Android and drops cancelled or blank input", () => {
  render().add.onPress();
  expect(render().input).toBeDefined();
  expect(state.prompt).not.toHaveBeenCalled();
  render().input!.onChangeText("  ");
  expect(render().button("create").disabled).toBe(true);
  render().input!.onSubmitEditing();
  render().input!.onChangeText("Cancelled");
  render().button("cancel").onPress();
  expect(render().input).toBeUndefined();
  render().add.onPress();
  expect(render().input!.value).toBe("");
  render().modal!.onRequestClose();
  expect(render().input).toBeUndefined();
  expect(state.create).not.toHaveBeenCalled();
});

it("keeps the Android title on failure and waits for creation and list refresh before navigating", async () => {
  state.create.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({ kind: "doc", id: "one" });
  render().add.onPress();
  render().input!.onChangeText("  计划  ");
  await render().button("create").onPress();
  expect(state.alert).toHaveBeenCalledWith("save_failed");
  expect(render().input!.value).toBe("  计划  ");
  expect(state.invalidate).not.toHaveBeenCalled();
  expect(state.push).not.toHaveBeenCalled();

  const refresh = Promise.withResolvers<void>();
  state.invalidate.mockReturnValueOnce(refresh.promise);
  const pending = render().input!.onSubmitEditing();
  expect(render().button("create").disabled).toBe(true);
  expect(render().input!.editable).toBe(false);
  await vi.waitFor(() => expect(state.invalidate).toHaveBeenCalledWith({
    queryKey: ["documents", "ws", "list"],
  }));
  expect(state.push).not.toHaveBeenCalled();
  refresh.resolve();
  await pending;
  expect(state.create.mock.calls).toEqual([["计划"], ["计划"]]);
  expect(state.push).toHaveBeenCalledExactlyOnceWith("/team/document/one");
  expect(render().input).toBeUndefined();
});

it("keeps the iOS system prompt and rejects malformed creation results", async () => {
  state.platform.OS = "ios";
  render().add.onPress();
  const submit = state.prompt.mock.calls[0]![2];
  await submit(" ");
  expect(state.create).not.toHaveBeenCalled();
  state.create.mockResolvedValueOnce({ kind: "issue", id: "wrong" });
  await submit("Bad");
  expect(state.push).not.toHaveBeenCalled();
  expect(state.invalidate).not.toHaveBeenCalled();
  state.create.mockResolvedValueOnce({ kind: "doc", id: "two" });
  await submit(" Good ");
  expect(state.create).toHaveBeenLastCalledWith("Good");
  expect(state.push).toHaveBeenCalledExactlyOnceWith("/team/document/two");
});
