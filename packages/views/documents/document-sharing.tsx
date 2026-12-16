"use client";

import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api, errorCode } from "@multica/core/api";
import { collectionKeys } from "@multica/core/collections";
import {
  documentAccessOptions,
  documentKeys,
  type DocumentAccess,
} from "@multica/core/documents";
import { projectListOptions } from "@multica/core/projects/queries";
import { memberListOptions } from "@multica/core/workspace/queries";
import { issueKeys } from "@multica/core/issues/queries";
import { Button } from "@multica/ui/components/ui/button";
import { Input } from "@multica/ui/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
  DialogTrigger,
} from "@multica/ui/components/ui/dialog";
import {
  Select,
  SelectTrigger,
  SelectValue,
  SelectContent,
  SelectItem,
} from "@multica/ui/components/ui/select";
import { useT } from "../i18n";

const DOCUMENT_COLLABORATOR_LIMIT = 200;

type Role = "view" | "edit";
function RolePicker({
  value,
  onChange,
  label,
  disabled,
}: {
  value: Role;
  onChange: (value: Role) => void;
  label: string;
  disabled: boolean;
}) {
  const { t } = useT("issues");
  return (
    <Select
      disabled={disabled}
      items={{
        view: t(($) => $.cortex_docs.can_read),
        edit: t(($) => $.cortex_docs.can_edit),
      }}
      value={value}
      onValueChange={(value) => {
        if (value === "view" || value === "edit") onChange(value);
      }}
    >
      <SelectTrigger aria-label={label} className="w-32">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <SelectItem value="view">{t(($) => $.cortex_docs.can_read)}</SelectItem>
        <SelectItem value="edit">{t(($) => $.cortex_docs.can_edit)}</SelectItem>
      </SelectContent>
    </Select>
  );
}
export function ResourceSharing({
  kind,
  id,
  wsId,
  access,
  disabled,
  canRead,
}: {
  canRead?: (id: string) => boolean;
  id: string;
  wsId: string;
  access: DocumentAccess;
  disabled?: boolean;
  kind: "document" | "collection";
}) {
  const { t } = useT("issues");
  const [openForm, setOpenForm] = useState<symbol | null>(null);
  function closeForm() {
    // A document save can finish after the user dismisses and reopens the dialog.
    setOpenForm((current) =>
      kind === "document" && current !== openForm ? current : null,
    );
  }
  return (
    <Dialog
      open={openForm !== null}
      onOpenChange={(open) => setOpenForm(open ? Symbol() : null)}
    >
      <DialogTrigger render={<Button size="sm" disabled={disabled} />}>
        {t(($) => $.cortex_docs.share)}
      </DialogTrigger>
      <DialogContent className="max-h-[85%] overflow-y-auto sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>
            {t(($) =>
              kind === "document"
                ? $.cortex_docs.share_document
                : $.cortex_table.share_table,
            )}
          </DialogTitle>
        </DialogHeader>
        {openForm !== null && (
          <SharingForm
            kind={kind}
            id={id}
            wsId={wsId}
            access={access}
            canRead={canRead}
            onSaved={closeForm}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}
function SharingForm({
  kind,
  id,
  wsId,
  access,
  onSaved,
  canRead,
}: {
  canRead?: (id: string) => boolean;
  id: string;
  wsId: string;
  access: DocumentAccess;
  onSaved: () => void;
  kind: "document" | "collection";
}) {
  const { t } = useT("issues");
  const qc = useQueryClient();
  const [sharingRevision] = useState(access.revision);
  const [scope, setScope] = useState(access.scope);
  const [role, setRole] = useState(access.scope_role);
  const [projectId, setProjectId] = useState(access.project_id ?? "");
  const [people, setPeople] = useState(access.collaborators);
  const [search, setSearch] = useState("");
  const memberQuery = useQuery(memberListOptions(wsId));
  const members = memberQuery.data ?? [];
  const needsMembers = kind === "document" && memberQuery.data === undefined;
  const projectQuery = useQuery(projectListOptions(wsId));
  const projects = scope === "project" ? projectQuery.data ?? [] : [];
  const projectTitleCounts = new Map<string, number>();
  if (kind === "document") {
    for (const { title } of projects) {
      projectTitleCounts.set(title, (projectTitleCounts.get(title) ?? 0) + 1);
    }
  }
  const projectItems = projects.map(({ id, title }) => {
    const showId = (projectTitleCounts.get(title) ?? 0) > 1;
    const label = showId ? (
      <span className="min-w-0">
        <span className="block truncate">{title}</span>
        <span className="block text-caption break-all whitespace-normal text-muted-foreground">
          {id}
        </span>
      </span>
    ) : title;
    return { value: id, label, showId };
  });
  const selectedProject = projectItems.find((item) => item.value === projectId);
  const noProjectOptions = kind === "document" && projects.length === 0;
  const unlistedProject =
    kind === "document" &&
    scope === "project" &&
    projectId !== "" &&
    projectQuery.isSuccess &&
    projects.length > 0 &&
    !selectedProject;
  const isSharingConflict = (error: unknown) =>
    kind === "document" && errorCode(error) === "document_sharing_conflict";
  const isUnconfirmedSave = (error: unknown) =>
    kind === "document" && error instanceof TypeError;
  const save = useMutation({
    mutationFn: () => {
      if (canRead && !canRead(id)) throw new DOMException("Verification required", "AbortError");
      return (kind === "document"
        ? api.updateDocumentAccess.bind(api)
        : api.updateCollectionAccess.bind(api))(
        id,
        {
          scope,
          scope_role: role,
          project_id: scope === "project" ? projectId : null,
          collaborators: people,
          expected_revision: sharingRevision,
        },
        wsId,
      );
    },
    onError: async (error) => {
      if (canRead && !canRead(id)) return;
      const unconfirmed = isUnconfirmedSave(error);
      if (!unconfirmed && !isSharingConflict(error)) return;
      const { queryKey } = documentAccessOptions(wsId, id);
      if (unconfirmed || qc.getQueryData(queryKey)?.revision === sharingRevision) {
        await qc.invalidateQueries({ queryKey, exact: true });
      }
    },
    onSuccess: async () => {
      // A PUT already accepted by the server must not trigger a content
      // refetch while identity is pending. Verification reads fresh access.
      if (canRead && !canRead(id)) return;
      await Promise.all([
        qc.invalidateQueries({
          queryKey:
            kind === "document"
              ? documentKeys.all(wsId)
              : collectionKeys.all(wsId),
        }),
        ...(kind === "document"
          ? [qc.invalidateQueries({ queryKey: issueKeys.detail(wsId, id) })]
          : []),
      ]);
      onSaved();
    },
  });
  const conflict = isSharingConflict(save.error);
  const savingDocument = kind === "document" && save.isPending;
  const removeLabel = t(($) => $.cortex_docs.remove_collaborator);
  const candidates = members.filter(
    (m) =>
      m.user_id !== access.owner_id &&
      !people.some((p) => p.user_id === m.user_id) &&
      (m.name + " " + m.email)
        .toLocaleLowerCase()
        .includes(search.toLocaleLowerCase()),
  );
  return (
    <div className="space-y-5">
      <section className="space-y-2">
        <h3 className="text-label font-medium">
          {t(($) => $.cortex_docs.collaborators)}
        </h3>
        <div className="flex items-center justify-between gap-2 text-body">
          <span className="truncate">
            {members.find((m) => m.user_id === access.owner_id)?.name ??
              access.owner_id}
          </span>
          <span className="text-caption text-muted-foreground">
            {t(($) => $.cortex_docs.document_owner)}
          </span>
        </div>
        {people.map((person) => {
          const member = members.find((m) => m.user_id === person.user_id);
          const unlisted = kind === "document" && memberQuery.isSuccess && !member;
          const name = unlisted
            ? t(($) => $.cortex_docs.collaborator_unlisted)
            : member?.name ?? person.user_id;
          const email =
            kind === "document" &&
            member &&
            members.some((m) => m.user_id !== person.user_id && m.name === name)
              ? member.email
              : undefined;
          const detail = unlisted ? person.user_id : email;
          const suffix = detail ? ` · ${name} (${detail})` : "";
          return (
            <div key={person.user_id} className="flex items-center gap-2">
              <div className="min-w-0 flex-1">
                <div className={unlisted ? "text-body" : "truncate text-body"}>
                  {name}
                </div>
                {detail && (
                  <div className="break-all text-caption text-muted-foreground">
                    {detail}
                  </div>
                )}
              </div>
              <RolePicker
                disabled={savingDocument}
                value={person.role}
                label={t(($) => $.cortex_docs.permission) + suffix}
                onChange={(role) =>
                  setPeople(
                    people.map((p) =>
                      p.user_id === person.user_id ? { ...p, role } : p,
                    ),
                  )
                }
              />
              <Button
                disabled={savingDocument}
                aria-label={detail ? removeLabel + suffix : undefined}
                variant="ghost"
                size="sm"
                onClick={() =>
                  setPeople(people.filter((p) => p.user_id !== person.user_id))
                }
              >
                {removeLabel}
              </Button>
            </div>
          );
        })}
        {kind === "document" && people.length >= DOCUMENT_COLLABORATOR_LIMIT && (
          <p
            role="status"
            className={
              people.length > DOCUMENT_COLLABORATOR_LIMIT
                ? "text-caption text-destructive"
                : "text-caption text-muted-foreground"
            }
          >
            {people.length > DOCUMENT_COLLABORATOR_LIMIT
              ? t(($) => $.cortex_docs.too_many_collaborators, {
                  selected: people.length,
                  limit: DOCUMENT_COLLABORATOR_LIMIT,
                })
              : t(($) => $.cortex_docs.collaborator_limit, {
                  limit: DOCUMENT_COLLABORATOR_LIMIT,
                })}
          </p>
        )}
        <Input
          aria-label={t(($) => $.cortex_docs.find_collaborator)}
          placeholder={t(($) => $.cortex_docs.find_collaborator)}
          disabled={savingDocument}
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <div className="max-h-40 overflow-y-auto rounded-md border">
          {needsMembers && memberQuery.isError ? (
            <div className="flex flex-wrap items-center justify-between gap-2 p-2">
              <p role="alert" className="text-caption text-destructive">
                {t(($) => $.cortex_docs.members_failed)}
              </p>
              <Button
                variant="outline"
                size="sm"
                onClick={() => void memberQuery.refetch()}
              >
                {t(($) => $.cortex_docs.retry_members)}
              </Button>
            </div>
          ) : needsMembers ? (
            <p role="status" className="p-2 text-caption text-muted-foreground">
              {t(($) => $.cortex_docs.loading)}
            </p>
          ) : candidates.length === 0 ? (
            <p className="p-2 text-caption text-muted-foreground">
              {t(($) => $.cortex_docs.no_members)}
            </p>
          ) : (
            candidates.map((m) => (
              <button
                type="button"
                key={m.user_id}
                disabled={savingDocument}
                onClick={() => {
                  setPeople([...people, { user_id: m.user_id, role: "view" }]);
                  setSearch("");
                }}
                className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-body enabled:hover:bg-accent focus-visible:bg-accent disabled:opacity-50"
              >
                <span className="truncate">{m.name}</span>
                <span className="truncate text-caption text-muted-foreground">
                  {m.email}
                </span>
              </button>
            ))
          )}
        </div>
      </section>
      <section className="space-y-3">
        <h3 className="text-label font-medium">
          {t(($) => $.cortex_docs.shared_scope)}
        </h3>
        <div className="flex flex-wrap items-center gap-2">
          <Select
            items={{
              private: t(($) => $.cortex_docs.only_collaborators),
              project: t(($) => $.cortex_docs.project_share),
              workspace: t(($) => $.cortex_docs.workspace_share),
            }}
            disabled={savingDocument}
            value={scope}
            onValueChange={(value) => {
              if (
                value === "private" ||
                value === "project" ||
                value === "workspace"
              )
                setScope(value);
            }}
          >
            <SelectTrigger
              className="min-w-48 flex-1"
              aria-label={t(($) => $.cortex_docs.shared_scope)}
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="private">
                {t(($) => $.cortex_docs.only_collaborators)}
              </SelectItem>
              <SelectItem value="project">
                {t(($) => $.cortex_docs.project_share)}
              </SelectItem>
              <SelectItem value="workspace">
                {t(($) => $.cortex_docs.workspace_share)}
              </SelectItem>
            </SelectContent>
          </Select>
          {scope !== "private" && (
            <RolePicker
              disabled={savingDocument}
              value={role}
              onChange={setRole}
              label={t(($) => $.cortex_docs.permission)}
            />
          )}
        </div>
        {scope === "project" && (
          <>
            <Select
              items={projectItems}
              disabled={savingDocument || noProjectOptions}
              value={projectId}
              onValueChange={(value) => setProjectId(value ?? "")}
            >
              <SelectTrigger
                aria-label={t(($) => $.cortex_docs.select_project)}
                className={
                  selectedProject?.showId
                    ? "w-full data-[size=default]:h-auto *:data-[slot=select-value]:line-clamp-none"
                    : "w-full"
                }
              >
                <SelectValue
                  placeholder={t(($) => $.cortex_docs.select_project)}
                  className={selectedProject?.showId ? "min-w-0" : undefined}
                  title={unlistedProject ? projectId : undefined}
                >
                  {unlistedProject ? t(($) => $.cortex_docs.project_unlisted) : undefined}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                {projectItems.map(({ value, label }) => (
                  <SelectItem key={value} value={value}>
                    {label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {noProjectOptions && (
              projectQuery.isError ? (
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p role="alert" className="text-caption text-destructive">
                    {t(($) => $.cortex_docs.projects_failed)}
                  </p>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => void projectQuery.refetch()}
                  >
                    {t(($) => $.cortex_docs.retry_projects)}
                  </Button>
                </div>
              ) : (
                <p role="status" className="text-caption text-muted-foreground">
                  {projectQuery.isPending
                    ? t(($) => $.cortex_docs.loading)
                    : t(($) => $.cortex_docs.projects_empty)}
                </p>
              )
            )}
            <p className="text-caption text-muted-foreground">
              {t(($) => $.cortex_docs.project_audience)}
            </p>
          </>
        )}
        {scope === "private" && people.length === 0 && (
          <p className="text-caption text-muted-foreground">
            {t(($) => $.cortex_docs.owner_only)}
          </p>
        )}
        {scope !== "private" && (
          <p className="text-caption text-muted-foreground">
            {t(($) => $.cortex_docs.highest_permission)}
          </p>
        )}
      </section>
      {kind === "document" && access.revision !== sharingRevision && save.isIdle && (
        <p role="status" className="text-caption text-foreground">
          {t(($) => $.cortex_docs.sharing_conflict)}
        </p>
      )}
      {save.error && (
        <p role="alert" className="text-caption text-destructive">
          {conflict
            ? t(($) => $.cortex_docs.sharing_conflict)
            : isUnconfirmedSave(save.error)
              ? t(($) => $.cortex_docs.sharing_unconfirmed)
              : save.error.message}
        </p>
      )}
      <DialogFooter>
        <Button variant="outline" disabled={save.isPending} onClick={onSaved}>
          {t(($) => $.cortex_docs.cancel_sharing)}
        </Button>
        <Button
          disabled={save.isPending || conflict || (scope === "project" && !projectId)}
          onClick={() => {
            if (!canRead || canRead(id)) save.mutate();
          }}
        >
          {t(($) =>
            save.isPending ? $.cortex.saving : $.cortex_docs.save_sharing,
          )}
        </Button>
      </DialogFooter>
    </div>
  );
}

export function DocumentSharing(
  props: Omit<Parameters<typeof ResourceSharing>[0], "kind">,
) {
  return <ResourceSharing {...props} kind="document" />;
}
