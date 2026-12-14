// @vitest-environment node
import { isValidElement, type ReactElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { onlineManager } from "@tanstack/react-query";
import { useIssueRealtime } from "@/data/realtime/use-issue-realtime";
import EditDocument from "../app/(app)/[workspace]/document/[id]/edit";
import DocumentDetail from "../app/(app)/[workspace]/document/[id]";
import EditIssue from "../app/(app)/[workspace]/issue/[id]/edit";

const state = vi.hoisted(() => ({
  slots: [] as unknown[],
  cursor: 0,
  document: {
    id: "doc",
    kind: "doc",
    title: "Before",
    description: "Old",
    document_revision: 4,
    document_format: 0,
  },
  canEdit: true,
  docError: null as Error | null,
  accessError: null as Error | null,
  refetch: vi.fn(),
  permission: vi.fn(),
  update: vi.fn(),
  invalidate: vi.fn(),
  mutate: vi.fn(),
  back: vi.fn(),
  focused: true,
  alert: vi.fn(),
}));
vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useState: (initial: unknown) => {
    const index = state.cursor++;
    if (!(index in state.slots)) state.slots[index] = initial;
    return [
      state.slots[index],
      (value: unknown) => {
        state.slots[index] = value;
      },
    ];
  },
  useMemo: (fn: () => unknown) => fn(),
  useCallback: (fn: unknown) => fn,
}));
vi.mock("react-native", () => ({
  Alert: { alert: state.alert },
  Platform: { OS: "ios" },
  KeyboardAvoidingView: "KeyboardAvoidingView",
  ScrollView: "ScrollView",
  TextInput: "TextInput",
  View: "View",
  Pressable: "Pressable",
  RefreshControl: "RefreshControl",
}));
vi.mock("expo-router", () => ({
  Stack: { Screen: "Screen" },
  router: { back: state.back, push: vi.fn() },
  useNavigation: () => ({ isFocused: () => state.focused }),
  useLocalSearchParams: () => ({ id: "doc" }),
}));
vi.mock("react-native-safe-area-context", () => ({
  SafeAreaView: "SafeAreaView",
}));
vi.mock("@/components/ui/button", () => ({ Button: "Button" }));
vi.mock("@/components/ui/text", () => ({ Text: "Text" }));
vi.mock("@/components/ui/autosize-textarea", () => ({
  AutosizeTextArea: "AutosizeTextArea",
}));
vi.mock("@/components/resource/resource-state", () => ({
  ResourceState: "ResourceState",
}));
vi.mock("@/components/issue/description-field", () => ({
  DescriptionField: "DescriptionField",
}));
vi.mock("@/components/issue/mention-suggestion-bar", () => ({
  MentionSuggestionBar: "MentionSuggestionBar",
}));
vi.mock("@/lib/markdown/markdown", () => ({ Markdown: "Markdown" }));
vi.mock("@/lib/i18n", () => ({ useT: () => ({ t: (key: string) => key }) }));
vi.mock("@/lib/use-mention-input", () => ({
  useMentionInput: () => ({
    setText: vi.fn(),
    serialize: () => "Local",
    suggestionBar: {},
  }),
}));
vi.mock("@/data/realtime/use-issue-realtime", () => ({
  useIssueRealtime: vi.fn(),
}));
vi.mock("@/data/workspace-store", () => ({
  useWorkspaceStore: (selector: (s: object) => unknown) =>
    selector({ currentWorkspaceId: "ws", currentWorkspaceSlug: "workspace" }),
}));
vi.mock("@/data/queries/issues", () => ({
  issueDetailOptions: () => "doc",
  issueAttachmentsOptions: () => "attachments",
}));
vi.mock("@/data/queries/resources", () => ({
  documentAccessOptions: () => "access",
  documentKeys: { list: (wsId: string) => ["documents", wsId, "list"] },
}));
vi.mock("@/data/mutations/issues", () => ({
  useUpdateIssue: () => ({ isPending: false, mutate: state.mutate }),
}));
vi.mock("@/data/api", () => ({
  api: { updateIssue: state.update },
  ApiError: class extends Error {
    constructor(
      message: string,
      readonly status: number,
    ) {
      super(message);
    }
  },
}));
vi.mock("@tanstack/react-query", async (importOriginal) => ({
  onlineManager: (await importOriginal<typeof import("@tanstack/react-query")>())
    .onlineManager,
  useQuery: (key: string) =>
    key === "doc"
      ? {
          data: state.document,
          refetch: state.refetch,
          error: state.docError,
          isError: !!state.docError,
        }
      : key === "access"
        ? {
            data: { can_edit: state.canEdit },
            refetch: state.permission,
            error: state.accessError,
            isError: !!state.accessError,
          }
        : { data: [] },
  useQueryClient: () => ({ invalidateQueries: state.invalidate }),
}));

// Native modules are replaced with prop probes; this verifies callbacks, not device rendering.
type Element = ReactElement<Record<string, any>>;
function elements(tree: unknown): Element[] {
  if (Array.isArray(tree)) return tree.flatMap(elements);
  if (!isValidElement(tree)) return [];
  const node = tree as Element;
  return [node, ...elements(node.props.children)];
}
function render(page = EditDocument) {
  state.cursor = 0;
  return elements(page());
}
function find(nodes: Element[], name: string) {
  return nodes.find((node) => node.type === name)!;
}
function saveButton(nodes: Element[]) {
  return find(nodes, "Screen").props.options.headerRight();
}
function seed() {
  render();
  return render();
}

beforeEach(() => {
  vi.clearAllMocks();
  state.slots = [];
  state.cursor = 0;
  state.canEdit = true;
  state.focused = true;
  state.docError = null;
  state.accessError = null;
  state.document = {
    id: "doc",
    kind: "doc",
    title: "Before",
    description: "Old",
    document_revision: 4,
    document_format: 0,
  };
  state.refetch.mockImplementation(async () => ({ data: state.document }));
  state.permission.mockImplementation(async () => ({
    data: { can_edit: state.canEdit },
  }));
  state.update.mockResolvedValue({});
});

describe("mobile document protection wiring", () => {
  it.each([true, false])(
    "only dismisses the deleted document when its detail is focused (%s)",
    (focused) => {
      render(DocumentDetail);
      const [id, onDeleted] = vi.mocked(useIssueRealtime).mock.calls[0];
      expect(id).toBe("doc");
      expect(onDeleted).toBeDefined();

      state.focused = focused;
      onDeleted!();
      expect(state.back).toHaveBeenCalledTimes(focused ? 1 : 0);
    },
  );

  it("keeps ordinary editing and revision baselines", async () => {
    const nodes = seed();
    find(nodes, "AutosizeTextArea").props.onChangeText("Local");
    const button = saveButton(render());
    expect(button.props.disabled).toBe(false);
    await button.props.onPress();
    await vi.waitFor(() =>
      expect(state.update).toHaveBeenCalledExactlyOnceWith("doc", {
        title: "Before",
        title_base: "Before",
        description: "Local",
        description_base: "Old",
        expected_document_revision: 4,
      }),
    );
    expect(state.back).toHaveBeenCalledOnce();
  });

  it("does not navigate back if the editor loses focus during cache refresh", async () => {
    const refresh = Promise.withResolvers<void>();
    state.invalidate.mockReturnValueOnce(refresh.promise);
    find(seed(), "AutosizeTextArea").props.onChangeText("Local");
    saveButton(render()).props.onPress();
    await vi.waitFor(() => expect(state.invalidate).toHaveBeenCalledTimes(2));
    expect(state.update).toHaveBeenCalledOnce();
    expect(state.invalidate).toHaveBeenCalledWith({
      queryKey: ["issues", "ws", "detail", "doc"],
    });
    expect(state.invalidate).toHaveBeenCalledWith({
      queryKey: ["documents", "ws", "list"],
    });

    state.focused = false;
    refresh.resolve();
    await vi.waitFor(() =>
      expect(saveButton(render()).props.disabled).toBe(false),
    );
    expect(state.back).not.toHaveBeenCalled();
  });

  it.each(["before", "during"])(
    "keeps editing available when disconnected %s the save checks",
    async (when) => {
      const nodes = seed();
      find(nodes, "TextInput").props.onChangeText("Local title");
      find(nodes, "AutosizeTextArea").props.onChangeText("Local body");
      const permission = Promise.withResolvers<{ data: { can_edit: boolean } }>();
      if (when === "during") {
        state.permission.mockReturnValueOnce(permission.promise);
      }
      try {
        if (when === "before") onlineManager.setOnline(false);
        saveButton(render()).props.onPress();
        if (when === "during") {
          expect(state.permission).toHaveBeenCalledOnce();
          onlineManager.setOnline(false);
        }
        await vi.waitFor(() =>
          expect(state.alert).toHaveBeenCalledWith("document_save_offline"),
        );
        if (when === "before") {
          expect(state.refetch).not.toHaveBeenCalled();
          expect(state.permission).not.toHaveBeenCalled();
        }
        const editor = render();
        expect(find(editor, "TextInput").props).toMatchObject({
          editable: true,
          value: "Local title",
        });
        const body = find(editor, "AutosizeTextArea").props;
        expect(body).toMatchObject({ editable: true, value: "Local body" });
        body.onChangeText("Edited offline");
      } finally {
        onlineManager.setOnline(true);
        permission.resolve({ data: { can_edit: true } });
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(state.update).not.toHaveBeenCalled();
      expect(state.back).not.toHaveBeenCalled();
      const save = saveButton(render());
      expect(save.props.disabled).toBe(false);
      save.props.onPress();
      await vi.waitFor(() => expect(state.back).toHaveBeenCalledOnce());
      expect(state.permission).toHaveBeenCalledTimes(when === "before" ? 1 : 2);
      expect(state.update).toHaveBeenCalledExactlyOnceWith("doc", {
        title: "Local title",
        title_base: "Before",
        description: "Edited offline",
        description_base: "Old",
        expected_document_revision: 4,
      });
    },
  );

  it.each(["disconnect", "timeout"])(
    "refreshes an unconfirmed write without adopting it or resubmitting (%s)",
    async (failure) => {
      const { ApiError } = await import("@/data/api");
      const nodes = seed();
      find(nodes, "TextInput").props.onChangeText("New title");
      find(nodes, "AutosizeTextArea").props.onChangeText("New body");
      state.update.mockRejectedValueOnce(
        failure === "timeout"
          ? new ApiError("timeout", 0)
          : new TypeError("connection lost"),
      );
      saveButton(render()).props.onPress();
      await vi.waitFor(() => expect(state.alert).toHaveBeenCalledOnce());
      expect(state.alert).toHaveBeenCalledWith("document_save_unconfirmed");
      expect(state.invalidate).toHaveBeenCalledWith({
        queryKey: ["issues", "ws", "detail", "doc"],
      });
      expect(state.invalidate).toHaveBeenCalledWith({
        queryKey: ["documents", "ws", "list"],
      });
      expect(state.back).not.toHaveBeenCalled();
      const local = render();
      expect(find(local, "TextInput").props.value).toBe("New title");
      expect(find(local, "AutosizeTextArea").props.value).toBe("New body");
      find(local, "AutosizeTextArea").props.onChangeText("Further edits");
      state.document = {
        ...state.document,
        title: "New title",
        description: "New body",
        document_revision: 5,
      };
      const retry = render();
      expect(find(retry, "AutosizeTextArea").props.value).toBe("Further edits");
      expect(state.update).toHaveBeenCalledOnce();
      state.update.mockRejectedValueOnce(new ApiError("conflict", 409));
      saveButton(retry).props.onPress();
      await vi.waitFor(() => expect(state.alert).toHaveBeenCalledTimes(2));
      expect(state.update).toHaveBeenLastCalledWith("doc", {
        title: "New title",
        title_base: "Before",
        description: "Further edits",
        description_base: "Old",
        expected_document_revision: 4,
      });
      expect(state.alert.mock.lastCall?.[0]).toBe("document_conflict");
      expect(find(render(), "AutosizeTextArea").props.value).toBe("Further edits");
      expect(state.back).not.toHaveBeenCalled();
    },
  );

  it("rejects a format upgrade discovered by the final read and retains local input", async () => {
    const nodes = seed();
    find(nodes, "AutosizeTextArea").props.onChangeText("Local unsaved");
    const button = saveButton(render());
    state.document = {
      ...state.document,
      description: "<!-- multica-document:1 -->\nremote source",
      document_format: 1,
    };
    await button.props.onPress();
    await vi.waitFor(() =>
      expect(state.alert).toHaveBeenCalledWith("unsupported_document"),
    );
    const next = render();
    expect(find(next, "AutosizeTextArea").props).toMatchObject({
      value: "Local unsaved",
      editable: false,
    });
    expect(saveButton(next).props.disabled).toBe(true);
    expect(state.update).not.toHaveBeenCalled();
    expect(state.back).not.toHaveBeenCalled();
  });

  it("rejects a fresh permission downgrade without deleting input", async () => {
    const nodes = seed();
    find(nodes, "AutosizeTextArea").props.onChangeText("Local");
    const button = saveButton(render());
    state.canEdit = false;
    button.props.onPress();
    await vi.waitFor(() =>
      expect(state.alert).toHaveBeenCalledWith("read_only"),
    );
    expect(state.update).not.toHaveBeenCalled();
    expect(find(render(), "AutosizeTextArea").props).toMatchObject({
      value: "Local",
      editable: false,
    });
  });

  it.each(["unchanged", "renamed"])(
    "keeps both inputs after a post-refetch 403 and retries against the original base (%s)",
    async (remote) => {
      const { ApiError } = await import("@/data/api");
      const nodes = seed();
      find(nodes, "TextInput").props.onChangeText("本机标题");
      find(nodes, "AutosizeTextArea").props.onChangeText("本机正文");
      const update = {
        title: "本机标题",
        title_base: "Before",
        description: "本机正文",
        description_base: "Old",
        expected_document_revision: 4,
      };
      state.update.mockRejectedValueOnce(new ApiError("forbidden", 403));
      saveButton(render()).props.onPress();
      await vi.waitFor(() =>
        expect(state.alert).toHaveBeenCalledWith("save_failed"),
      );
      expect(state.permission).toHaveBeenCalledBefore(state.update);
      expect(state.refetch).toHaveBeenCalledBefore(state.update);
      expect(state.update).toHaveBeenCalledExactlyOnceWith("doc", update);
      expect(state.invalidate).not.toHaveBeenCalled();
      expect(state.back).not.toHaveBeenCalled();

      // Simulate the access query refreshing while the editor stays mounted.
      state.canEdit = false;
      const locked = render();
      expect(find(locked, "TextInput").props).toMatchObject({
        value: update.title,
        editable: false,
      });
      expect(find(locked, "AutosizeTextArea").props).toMatchObject({
        value: update.description,
        editable: false,
      });
      expect(saveButton(locked).props.disabled).toBe(true);
      if (remote === "renamed") {
        state.document = { ...state.document, title: "Remote" };
        state.update.mockRejectedValueOnce(new ApiError("conflict", 409));
      }
      state.canEdit = true;
      const retry = saveButton(render());
      expect(retry.props.disabled).toBe(false);
      expect(state.update).toHaveBeenCalledOnce();
      retry.props.onPress();
      await vi.waitFor(() => {
        if (remote === "unchanged") expect(state.back).toHaveBeenCalledOnce();
        else expect(state.alert).toHaveBeenCalledTimes(2);
      });
      expect(state.update).toHaveBeenCalledTimes(2);
      expect(state.update).toHaveBeenLastCalledWith("doc", update);
      expect(state.permission).toHaveBeenCalledTimes(2);
      if (remote === "unchanged") return;

      expect(state.back).not.toHaveBeenCalled();
      const [message, , actions] = state.alert.mock.lastCall!;
      expect(message).toBe("document_conflict");
      expect(find(render(), "TextInput").props.value).toBe(update.title);
      expect(find(render(), "AutosizeTextArea").props.value).toBe(
        update.description,
      );
      // The owner edits again while the conflict prompt is open.
      state.document = {
        ...state.document,
        description: "New body",
        document_revision: 5,
      };
      actions[1].onPress();
      await vi.waitFor(() =>
        expect(find(render(), "AutosizeTextArea").props.value).toBe("New body"),
      );
      expect(find(render(), "TextInput").props.value).toBe("Remote");
      expect(state.update).toHaveBeenCalledTimes(2);
      find(render(), "AutosizeTextArea").props.onChangeText("再次编辑");
      saveButton(render()).props.onPress();
      await vi.waitFor(() => expect(state.back).toHaveBeenCalledOnce());
      expect(state.update).toHaveBeenCalledTimes(3);
      expect(state.update).toHaveBeenLastCalledWith("doc", {
        title: "Remote",
        title_base: "Remote",
        description: "再次编辑",
        description_base: "New body",
        expected_document_revision: 5,
      });
    },
  );

  it.each(["docError", "accessError"] as const)(
    "ignores cached document and edit rights after %s denies access",
    async (key) => {
      const { ApiError } = await import("@/data/api");
      const nodes = seed();
      find(nodes, "TextInput").props.onChangeText("Unsaved title");
      find(nodes, "AutosizeTextArea").props.onChangeText("Unsaved body");
      // A failed refetch leaves the previous successful data on both queries.
      state[key] = new ApiError("denied", key === "docError" ? 404 : 403);
      const detail = render(DocumentDetail);
      const header = find(detail, "Screen").props.options;
      expect(header.title).toBe("untitled");
      expect(header.headerRight).toBeUndefined();
      expect(find(detail, "ResourceState").props.error).toBe(true);
      const editor = render();
      expect(saveButton(editor).props.disabled).toBe(true);
      saveButton(editor).props.onPress();
      expect(state.refetch).not.toHaveBeenCalled();
      expect(find(editor, "TextInput").props).toMatchObject({
        value: "Unsaved title",
        editable: false,
      });
      expect(find(editor, "AutosizeTextArea").props).toMatchObject({
        value: "Unsaved body",
        editable: false,
      });

      state[key] = null;
      expect(saveButton(render()).props.disabled).toBe(false);
      expect(find(render(), "AutosizeTextArea").props.value).toBe(
        "Unsaved body",
      );
      expect(state.update).not.toHaveBeenCalled();
    },
  );

  it("never seeds a new editor from stale data after revocation", async () => {
    const { ApiError } = await import("@/data/api");
    state.accessError = new ApiError("not found", 404);
    const nodes = seed();
    expect(nodes.some((node) => node.type === "TextInput")).toBe(false);
    expect(find(nodes, "ResourceState").props.error).toBe(true);
    state.document = { ...state.document, description: "Authorized content" };
    state.accessError = null;
    expect(find(seed(), "AutosizeTextArea").props.value).toBe(
      "Authorized content",
    );
  });

  it("allows a manual permission recheck after a transient refresh failure", async () => {
    const nodes = seed();
    find(nodes, "AutosizeTextArea").props.onChangeText("Local");
    state.accessError = new Error("offline");
    const button = saveButton(render());
    expect(button.props.disabled).toBe(false);
    state.permission.mockResolvedValueOnce({ isError: true });
    button.props.onPress();
    await vi.waitFor(() =>
      expect(state.alert).toHaveBeenCalledWith("read_only"),
    );
    expect(state.update).not.toHaveBeenCalled();
    expect(state.invalidate).not.toHaveBeenCalled();
    expect(find(render(), "AutosizeTextArea").props.value).toBe("Local");
  });

  it("disables an unsupported direct edit link even with edit permission", () => {
    state.document.description = "<!-- multica-document:99 -->\nunknown bytes";
    const nodes = seed();
    expect(saveButton(nodes).props.disabled).toBe(true);
    expect(find(nodes, "AutosizeTextArea").props).toMatchObject({
      value: state.document.description,
      editable: false,
    });
    saveButton(nodes).props.onPress();
    expect(state.refetch).not.toHaveBeenCalled();
  });

  it("allows correcting a pasted unsupported draft but never saves it", () => {
    const nodes = seed();
    find(nodes, "AutosizeTextArea").props.onChangeText(
      "<!-- multica-document:1 -->",
    );
    const next = render();
    expect(saveButton(next).props.disabled).toBe(true);
    expect(find(next, "AutosizeTextArea").props.editable).toBe(true);
    saveButton(next).props.onPress();
    expect(state.update).not.toHaveBeenCalled();
  });

  it("shows unknown source verbatim and hides the detail edit action", () => {
    state.document.description =
      "<!-- multica-document:42 -->\n90071992547409931234";
    const nodes = render(DocumentDetail);
    expect(find(nodes, "Screen").props.options.headerRight).toBeUndefined();
    expect(nodes.find((node) => node.props.selectable)?.props.children).toBe(
      state.document.description,
    );
    expect(nodes.some((node) => node.type === "Markdown")).toBe(false);
  });

  it("blocks document writes through generic issue edit deep links", () => {
    render(EditIssue);
    const nodes = render(EditIssue);
    expect(saveButton(nodes).props.disabled).toBe(true);
    expect(find(nodes, "TextInput").props.editable).toBe(false);
    expect(find(nodes, "DescriptionField").props.disabled).toBe(true);
    saveButton(nodes).props.onPress();
    expect(state.mutate).not.toHaveBeenCalled();
  });

  it("keeps ordinary issue editing available", () => {
    state.document.kind = "task";
    render(EditIssue);
    const nodes = render(EditIssue);
    expect(saveButton(nodes).props.disabled).toBe(false);
    saveButton(nodes).props.onPress();
    expect(state.mutate).toHaveBeenCalledWith(
      { title: "Before", description: "Local" },
      expect.any(Object),
    );
  });

  it("keeps the local draft after a server-side format guard rejects a racing write", async () => {
    const { ApiError } = await import("@/data/api");
    state.update.mockRejectedValueOnce(new ApiError("format required", 412));
    const nodes = seed();
    find(nodes, "AutosizeTextArea").props.onChangeText("Local");
    saveButton(render()).props.onPress();
    await vi.waitFor(() =>
      expect(state.alert).toHaveBeenCalledWith("unsupported_document"),
    );
    expect(find(render(), "AutosizeTextArea").props.value).toBe("Local");
    expect(state.back).not.toHaveBeenCalled();
  });

  it.each(["before", "during"])(
    "keeps local input if offline %s loading a conflict resolution",
    async (when) => {
      const { ApiError } = await import("@/data/api");
      state.update.mockRejectedValueOnce(new ApiError("conflict", 409));
      const nodes = seed();
      find(nodes, "TextInput").props.onChangeText("Local title");
      find(nodes, "AutosizeTextArea").props.onChangeText("Local body");
      saveButton(render()).props.onPress();
      await vi.waitFor(() =>
        expect(state.alert.mock.lastCall?.[0]).toBe("document_conflict"),
      );
      const replace = state.alert.mock.lastCall?.[2][1];
      const pending = Promise.withResolvers<{ data: typeof state.document }>();
      state.refetch.mockImplementation(() => pending.promise);
      try {
        if (when === "before") onlineManager.setOnline(false);
        replace.onPress();
        if (when === "during") onlineManager.setOnline(false);
        await vi.waitFor(() =>
          expect(state.alert).toHaveBeenCalledWith("document_replace_offline"),
        );
        expect(state.refetch).toHaveBeenCalledTimes(when === "before" ? 1 : 2);
        const editor = render();
        expect(find(editor, "TextInput").props).toMatchObject({
          editable: true,
          value: "Local title",
        });
        const body = find(editor, "AutosizeTextArea").props;
        expect(body).toMatchObject({ editable: true, value: "Local body" });
        body.onChangeText("More local edits");
      } finally {
        onlineManager.setOnline(true);
        pending.resolve({ data: { ...state.document, title: "Newer remote" } });
      }
      await new Promise((resolve) => setTimeout(resolve, 0));
      const editor = render();
      expect(find(editor, "TextInput").props.value).toBe("Local title");
      expect(find(editor, "AutosizeTextArea").props.value).toBe(
        "More local edits",
      );
      expect(saveButton(editor).props.disabled).toBe(false);
      expect(state.update).toHaveBeenCalledOnce();
      expect(state.back).not.toHaveBeenCalled();
    },
  );

  it("keeps local input when conflict retry fetches a structured remote version", async () => {
    const { ApiError } = await import("@/data/api");
    state.update.mockRejectedValueOnce(new ApiError("conflict", 409));
    const nodes = seed();
    find(nodes, "AutosizeTextArea").props.onChangeText("Local");
    saveButton(render()).props.onPress();
    await vi.waitFor(() => expect(state.alert).toHaveBeenCalled());
    state.document = {
      ...state.document,
      description: "<!-- multica-document:1 -->",
      document_format: 1,
    };
    state.alert.mock.lastCall?.[2][1].onPress();
    await vi.waitFor(() =>
      expect(state.alert).toHaveBeenCalledWith("unsupported_document"),
    );
    const next = render();
    expect(find(next, "AutosizeTextArea").props.value).toBe("Local");
    expect(saveButton(next).props.disabled).toBe(true);
    expect(state.back).not.toHaveBeenCalled();
  });

  it("reloads ordinary content only through the explicitly destructive conflict action", async () => {
    const { ApiError } = await import("@/data/api");
    state.update.mockRejectedValueOnce(new ApiError("conflict", 409));
    const nodes = seed();
    find(nodes, "AutosizeTextArea").props.onChangeText("Local");
    saveButton(render()).props.onPress();
    await vi.waitFor(() => expect(state.alert).toHaveBeenCalled());
    const replace = state.alert.mock.lastCall?.[2][1];
    expect(replace).toMatchObject({
      text: "replace_input_with_latest",
      style: "destructive",
    });
    expect(find(render(), "AutosizeTextArea").props.value).toBe("Local");
    state.document = {
      ...state.document,
      title: "Remote",
      description: "Remote body",
      document_revision: 5,
    };
    replace.onPress();
    await vi.waitFor(() =>
      expect(find(render(), "AutosizeTextArea").props.value).toBe(
        "Remote body",
      ),
    );
    expect(find(render(), "TextInput").props.value).toBe("Remote");
  });
});
