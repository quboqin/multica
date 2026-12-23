"use client";

import {
  DocumentVersionList,
  type DocumentHistoryState,
} from "./document-history";
import { useMemo, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { AtSign, ChevronDown, ChevronRight, FileText, LayoutGrid } from "@multica/ui/icons";
import { emptyDocumentReading, revealDocumentSection, toggleDocumentSection, useDocumentReading } from "@multica/core/documents/reading";
import { useWorkspaceId } from "@multica/core/hooks";
import { issueViewDetailOptions } from "@multica/core/issue-views/queries";
import { useWorkspacePaths } from "@multica/core/paths";
import type { Issue } from "@multica/core/types";
import { Button } from "@multica/ui/components/ui/button";
import {
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@multica/ui/components/ui/tabs";
import { AppLink } from "../navigation";
import { useT } from "../i18n";
import {
  parseOutline,
  parseReferences,
  scrollToHeading,
  type DocumentReference,
  type OutlineHeading,
} from "./document-structure";

export type DocumentRailTab = "outline" | "backlinks" | "versions" | "comments";

export function DocumentRail({
  readingScope,
  body,
  headings,
  documents,
  incoming,
  commentCount,
  tab,
  onTabChange,
  onJumpToComments,
  canEdit = false,
  history,
}: {
  readingScope: string;
  canEdit?: boolean;
  history: DocumentHistoryState;
  /** The body as the author currently sees it (local draft or saved). */
  body: string;
  headings?: OutlineHeading[];
  documents: readonly Issue[];
  incoming: { doc: Issue; count: number }[];
  commentCount: number;
  tab: DocumentRailTab;
  onTabChange: (tab: DocumentRailTab) => void;
  onJumpToComments: () => void;
}) {
  const { t } = useT("issues");
  const incomingCount = incoming.reduce((sum, entry) => sum + entry.count, 0);
  return (
    <aside
      aria-label={t(($) => $.cortex_docs.rail)}
      className="flex max-h-64 w-full shrink-0 flex-col border-t md:max-h-none md:w-[280px] md:border-l md:border-t-0"
    >
      <Tabs
        value={tab}
        onValueChange={(value) => onTabChange(value as DocumentRailTab)}
        className="min-h-0 flex-1 gap-0"
      >
        <div className="flex h-12 shrink-0 items-center border-b px-3">
          <TabsList variant="line" className="h-8 w-full justify-start gap-0.5">
            <RailTrigger value="outline">
              {t(($) => $.cortex_docs.tab_outline)}
            </RailTrigger>
            <RailTrigger value="backlinks" count={incomingCount}>
              {t(($) => $.cortex_docs.tab_backlinks)}
            </RailTrigger>
            <RailTrigger value="versions">
              {t(($) => $.cortex_docs.tab_versions)}
            </RailTrigger>
            <RailTrigger value="comments" count={commentCount}>
              {t(($) => $.cortex_docs.tab_comments)}
            </RailTrigger>
          </TabsList>
        </div>
        <div
          className={
            tab === "versions"
              ? "flex min-h-0 flex-1 flex-col"
              : "min-h-0 flex-1 overflow-y-auto p-3"
          }
        >
          <TabsContent value="outline">
            <Outline body={body} scope={readingScope} suppliedHeadings={headings} />
          </TabsContent>
          <TabsContent value="backlinks" className="space-y-4">
            <Backlinks body={body} documents={documents} incoming={incoming} />
          </TabsContent>
          <TabsContent
            value="versions"
            className={
              tab === "versions" ? "flex min-h-0 flex-1 flex-col" : "hidden"
            }
          >
            {canEdit ? (
              <DocumentVersionList history={history} />
            ) : (
              <p className="p-3 text-caption text-muted-foreground">
                {t(($) => $.cortex_docs.can_read)}
              </p>
            )}
          </TabsContent>
          <TabsContent value="comments" className="space-y-3">
            <p className="text-body">
              {t(($) => $.cortex_docs.comment_count, { count: commentCount })}
            </p>
            <Button variant="outline" size="sm" onClick={onJumpToComments}>
              {t(($) => $.cortex_docs.jump_to_comments)}
            </Button>
          </TabsContent>
        </div>
      </Tabs>
    </aside>
  );
}

function RailTrigger({
  value,
  count,
  children,
}: {
  value: DocumentRailTab;
  count?: number;
  children: string;
}) {
  return (
    <TabsTrigger value={value} className="flex-none px-1.5 text-caption">
      {children}
      {count ? (
        <span className="text-caption tabular-nums text-brand">{count}</span>
      ) : null}
    </TabsTrigger>
  );
}

function Outline({ body, scope, suppliedHeadings }: { body: string; scope: string; suppliedHeadings?: OutlineHeading[] }) {
  const { t } = useT("issues");
  const reading = useDocumentReading((state) => state.views[scope] ?? emptyDocumentReading);
  const headings = useMemo(() => suppliedHeadings ?? parseOutline(body), [body, suppliedHeadings]);
  if (!headings.length)
    return (
      <p className="text-caption text-muted-foreground">
        {t(($) => $.cortex_docs.outline_empty)}
      </p>
    );
  return (
    <nav aria-label={t(($) => $.cortex_docs.tab_outline)}>
      <ul className="border-l">
        {headings.map((heading, index) => (
          <li key={heading.id ?? `${index}:${heading.text}`} className="flex items-center" style={{ paddingInlineStart: (heading.level - 1) * 12 }}>
            {heading.id && <Button variant="ghost" size="icon-xs" disabled={!!reading.query} aria-expanded={!reading.collapsed.includes(heading.id)}
              aria-label={t(($) => reading.collapsed.includes(heading.id!) ? $.document_reading.expand_section : $.document_reading.collapse_section, { title: heading.text })}
              onClick={() => toggleDocumentSection(scope, heading.id!)}>
              {reading.collapsed.includes(heading.id) ? <ChevronRight /> : <ChevronDown />}
            </Button>}
            <button
              type="button"
              className="min-w-0 flex-1 truncate border-l-2 border-transparent py-1 pl-2 pr-1 text-left text-label text-muted-foreground transition-colors hover:border-foreground/40 hover:text-foreground"
              onClick={() => {
                const root = document.querySelector("[data-document-body]");
                if (heading.id) revealDocumentSection(scope, headings, heading.id);
                requestAnimationFrame(() => { if (root) scrollToHeading(root, heading); });
              }}
            >
              {heading.text}
            </button>
          </li>
        ))}
      </ul>
    </nav>
  );
}

function RailSection({
  title,
  children,
}: {
  title: string;
  children: ReactNode;
}) {
  return (
    <section>
      <h3 className="mb-2 text-caption font-medium text-muted-foreground">
        {title}
      </h3>
      {children}
    </section>
  );
}

const cardClass =
  "block rounded-lg border bg-card px-3 py-2 transition-colors hover:bg-accent/50";

function Backlinks({
  body,
  documents,
  incoming,
}: {
  body: string;
  documents: readonly Issue[];
  incoming: { doc: Issue; count: number }[];
}) {
  const { t } = useT("issues");
  const paths = useWorkspacePaths();
  const outgoing = useMemo(() => parseReferences(body), [body]);
  const none = (
    <p className="text-caption text-muted-foreground">
      {t(($) => $.cortex_docs.no_references)}
    </p>
  );
  return (
    <>
      <RailSection title={t(($) => $.cortex_docs.outgoing)}>
        {outgoing.length ? (
          <ul className="space-y-2">
            {outgoing.map((ref) => (
              <li key={`${ref.kind}:${ref.id}`}>
                {ref.kind === "view" ? (
                  <ViewReferenceCard reference={ref} />
                ) : (
                  <IssueReferenceCard reference={ref} documents={documents} />
                )}
              </li>
            ))}
          </ul>
        ) : (
          none
        )}
      </RailSection>
      <RailSection title={t(($) => $.cortex_docs.incoming)}>
        {incoming.length ? (
          <ul className="space-y-2">
            {incoming.map(({ doc, count }) => (
              <li key={doc.id}>
                <AppLink
                  href={paths.documentDetail(doc.id)}
                  className={cardClass}
                >
                  <span className="flex items-center gap-1.5 text-label font-medium">
                    <FileText className="size-3.5 shrink-0 text-brand" />
                    <span className="truncate">
                      {doc.title || t(($) => $.cortex_docs.untitled)}
                    </span>
                  </span>
                  <span className="mt-0.5 block text-caption text-muted-foreground">
                    {t(($) => $.cortex_docs.inline_mentions, { count })}
                  </span>
                </AppLink>
              </li>
            ))}
          </ul>
        ) : (
          none
        )}
      </RailSection>
    </>
  );
}

function IssueReferenceCard({
  reference,
  documents,
}: {
  reference: DocumentReference;
  documents: readonly Issue[];
}) {
  const { t } = useT("issues");
  const paths = useWorkspacePaths();
  const doc = documents.find((item) => item.id === reference.id);
  return (
    <AppLink
      href={
        doc ? paths.documentDetail(doc.id) : paths.issueDetail(reference.id)
      }
      className={cardClass}
    >
      <span className="flex items-center gap-1.5 text-label font-medium">
        {doc ? (
          <FileText className="size-3.5 shrink-0 text-brand" />
        ) : (
          <AtSign className="size-3.5 shrink-0 text-muted-foreground" />
        )}
        <span className="truncate">{doc?.title || reference.label}</span>
      </span>
      <span className="mt-0.5 block text-caption text-muted-foreground">
        {t(($) => $.cortex_docs.inline_mention)}
      </span>
    </AppLink>
  );
}

function ViewReferenceCard({ reference }: { reference: DocumentReference }) {
  const { t } = useT("issues");
  const wsId = useWorkspaceId();
  const paths = useWorkspacePaths();
  const { data: view, isError } = useQuery(
    issueViewDetailOptions(wsId, reference.id),
  );
  if (isError) {
    return (
      <span className="flex items-center gap-1.5 rounded-lg border bg-card px-3 py-2 text-label text-muted-foreground">
        <LayoutGrid className="size-3.5 shrink-0" />
        {t(($) => $.cortex_docs.view_unavailable)}
      </span>
    );
  }
  const href = view?.collection_id
    ? paths.collectionDetail(view.collection_id)
    : paths.issues();
  return (
    <AppLink href={href} className={cardClass}>
      <span className="flex items-center gap-1.5 text-label font-medium">
        <LayoutGrid className="size-3.5 shrink-0 text-brand" />
        <span className="truncate">
          {view?.name || t(($) => $.cortex_docs.saved_view)}
        </span>
      </span>
      <span className="mt-0.5 block text-caption text-muted-foreground">
        {t(($) => $.cortex_docs.live_view)}
      </span>
    </AppLink>
  );
}
