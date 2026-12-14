import { useState } from "react";
import {
  Alert,
  KeyboardAvoidingView,
  Platform,
  ScrollView,
  TextInput,
  View,
} from "react-native";
import {
  Stack,
  router,
  useLocalSearchParams,
  useNavigation,
} from "expo-router";
import { onlineManager, useQuery, useQueryClient } from "@tanstack/react-query";
import { Button } from "@/components/ui/button";
import { Text } from "@/components/ui/text";
import { AutosizeTextArea } from "@/components/ui/autosize-textarea";
import { ResourceState } from "@/components/resource/resource-state";
import { api, ApiError } from "@/data/api";
import { documentAccessOptions, documentKeys } from "@/data/queries/resources";
import { issueDetailOptions } from "@/data/queries/issues";
import { issueKeys } from "@/data/queries/issue-keys";
import { useWorkspaceStore } from "@/data/workspace-store";
import {
  buildDocumentUpdate,
  isUnsupportedDocument,
  type DocumentBase,
} from "@/data/resource-edits";
import { useIssueRealtime } from "@/data/realtime/use-issue-realtime";
import { useT } from "@/lib/i18n";

// A shared query may pause until reconnect. Stop waiting for this action
// without cancelling other readers or applying its result to later edits.
async function readWhileOnline<T>(read: () => Promise<T>): Promise<T | null> {
  if (!onlineManager.isOnline()) return null;
  let unsubscribe: (() => void) | undefined;
  const offline = new Promise<null>((resolve) => {
    unsubscribe = onlineManager.subscribe((online) => {
      if (!online) resolve(null);
    });
  });
  try {
    const result = await Promise.race([offline, read()]);
    return onlineManager.isOnline() ? result : null;
  } finally {
    unsubscribe?.();
  }
}

export default function EditDocumentPage() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const wsId = useWorkspaceStore((s) => s.currentWorkspaceId);
  const navigation = useNavigation();
  const qc = useQueryClient();
  const { t } = useT("resources");
  const doc = useQuery(issueDetailOptions(wsId, id));
  const access = useQuery(documentAccessOptions(wsId, id));
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [base, setBase] = useState<(DocumentBase & { id: string }) | null>(
    null,
  );
  const [saving, setSaving] = useState(false);
  useIssueRealtime(id);
  const unsupported =
    isUnsupportedDocument(doc.data ?? {}) ||
    isUnsupportedDocument({ description: base?.body });
  const unsupportedDraft = isUnsupportedDocument({ description: body });
  // A denied refetch can still carry old edit rights. Keep manual rechecks
  // available after transient network failures.
  const denied = [doc.error, access.error].some(
    (error) =>
      error instanceof ApiError && (error.status === 403 || error.status === 404),
  );
  const invalid =
    denied ||
    doc.data?.id !== id ||
    doc.data?.kind !== "doc" ||
    !access.data?.can_edit;

  if (
    base?.id !== id &&
    !doc.isError &&
    !access.isError &&
    access.data &&
    doc.data?.id === id &&
    doc.data.kind === "doc"
  ) {
    const next = {
      id,
      title: doc.data.title,
      body: doc.data.description ?? "",
      revision: doc.data.document_revision ?? 1,
    };
    setBase(next);
    setTitle(next.title);
    setBody(next.body);
  }

  const refreshDocument = () =>
    Promise.all([
      qc.invalidateQueries({ queryKey: issueKeys.detail(wsId, id) }),
      qc.invalidateQueries({ queryKey: documentKeys.list(wsId) }),
    ]);

  const save = async () => {
    if (
      !base ||
      base.id !== id ||
      !title.trim() ||
      invalid ||
      unsupported ||
      unsupportedDraft ||
      saving
    )
      return;
    setSaving(true);
    try {
      const checks = await readWhileOnline(() =>
        Promise.all([doc.refetch(), access.refetch()]),
      );
      if (!checks) {
        Alert.alert(t("document_save_offline"));
        return;
      }
      const [latest, permission] = checks;
      if (
        latest.isError ||
        permission.isError ||
        latest.data?.id !== id ||
        latest.data?.kind !== "doc" ||
        !permission.data?.can_edit
      ) {
        Alert.alert(t("read_only"));
        return;
      }
      if (isUnsupportedDocument(latest.data)) {
        Alert.alert(t("unsupported_document"));
        return;
      }
      const update = buildDocumentUpdate(base, title, body);
      try {
        await api.updateIssue(id, update);
      } catch (error) {
        if (error instanceof ApiError && error.status !== 0) throw error;
        // The PUT may have committed without a response or a realtime event.
        // Refresh the readers without advancing the editor's revision.
        void refreshDocument();
        Alert.alert(t("document_save_unconfirmed"));
        return;
      }
      await refreshDocument();
      if (navigation.isFocused()) router.back();
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) {
        Alert.alert(t("document_conflict"), undefined, [
          { text: t("cancel"), style: "cancel" },
          {
            text: t("replace_input_with_latest"),
            style: "destructive",
            onPress: () => {
              setSaving(true);
              void readWhileOnline(() => doc.refetch())
                .then((latest) => {
                  if (!latest) {
                    Alert.alert(t("document_replace_offline"));
                    return;
                  }
                  if (
                    latest.isError ||
                    latest.data?.id !== id ||
                    latest.data.kind !== "doc"
                  ) {
                    Alert.alert(t("load_failed"));
                    return;
                  }
                  if (isUnsupportedDocument(latest.data)) {
                    Alert.alert(t("unsupported_document"));
                    return;
                  }
                  const next = {
                    id,
                    title: latest.data.title,
                    body: latest.data.description ?? "",
                    revision: latest.data.document_revision ?? 1,
                  };
                  setBase(next);
                  setTitle(next.title);
                  setBody(next.body);
                })
                .catch(() => Alert.alert(t("load_failed")))
                .finally(() => setSaving(false));
            },
          },
        ]);
      } else if (error instanceof ApiError && error.status === 412) {
        void doc.refetch();
        Alert.alert(t("unsupported_document"));
      } else Alert.alert(t("save_failed"));
    } finally {
      setSaving(false);
    }
  };

  return (
    <KeyboardAvoidingView
      className="flex-1 bg-background"
      behavior={Platform.OS === "ios" ? "padding" : undefined}
    >
      <Stack.Screen
        options={{
          headerRight: () => (
            <Button
              testID="document-save"
              variant="ghost"
              disabled={
                saving ||
                !base ||
                invalid ||
                unsupported ||
                unsupportedDraft ||
                !title.trim()
              }
              onPress={() => void save()}
            >
              <Text>{t("save")}</Text>
            </Button>
          ),
        }}
      />
      {(!base || base.id !== id) &&
      (doc.isLoading ||
        access.isLoading ||
        doc.isError ||
        access.isError ||
        invalid) ? (
        <ResourceState
          loading={doc.isLoading || access.isLoading}
          error={doc.isError || access.isError || !access.data}
          empty={t("read_only")}
          retry={() => {
            void doc.refetch();
            void access.refetch();
          }}
        />
      ) : (
        <ScrollView
          className="flex-1"
          keyboardShouldPersistTaps="handled"
          contentContainerClassName="px-4 py-5 gap-6"
        >
          {(unsupported ||
            unsupportedDraft ||
            invalid ||
            doc.isError ||
            access.isError) && (
            <Text
              testID="document-edit-readonly"
              accessibilityRole="alert"
              className="text-sm text-muted-foreground"
            >
              {t(
                unsupported || unsupportedDraft
                  ? "unsupported_document_draft"
                  : "read_only",
              )}
            </Text>
          )}
          <View className="gap-2">
            <Text className="text-sm font-medium">{t("document_title")}</Text>
            <TextInput
              testID="document-title-input"
              editable={
                !saving &&
                !invalid &&
                !unsupported &&
                !doc.isError &&
                !access.isError
              }
              className="text-base text-foreground border border-border rounded-md px-3 py-2"
              value={title}
              onChangeText={setTitle}
              maxLength={2048}
            />
          </View>
          <View className="gap-2">
            <Text className="text-sm font-medium">{t("body")}</Text>
            <AutosizeTextArea
              testID="document-body-input"
              editable={
                !saving &&
                !invalid &&
                !unsupported &&
                !doc.isError &&
                !access.isError
              }
              className="border border-border rounded-md px-3 py-2"
              minHeight={220}
              maxHeight={500}
              value={body}
              onChangeText={setBody}
            />
          </View>
        </ScrollView>
      )}
    </KeyboardAvoidingView>
  );
}
