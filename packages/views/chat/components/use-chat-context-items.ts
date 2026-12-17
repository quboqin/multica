"use client";

import { issueStatusCategory } from "@multica/core/issues";
import { useMemo } from "react";
import { useQueries, useQuery } from "@tanstack/react-query";
import { selectRecentContexts, useRecentContextStore, type RecentContextEntry } from "@multica/core/chat";
import { useDocumentPreferences } from "@multica/core/documents";
import { issueDetailOptions, recentTasksOptions } from "@multica/core/issues/queries";
import { projectDetailOptions } from "@multica/core/projects/queries";
import type { Issue, Project } from "@multica/core/types";
import type { MentionItem } from "../../editor/extensions/mention-suggestion";
import { useNavigation } from "../../navigation";

const MAX_RECENT_MENTION_ITEMS = 8;

function mentionKey(item: Pick<MentionItem, "type" | "id">): string {
  return `${item.type}:${item.id}`;
}

function issueToMentionItem(
  issue: Pick<Issue, "id" | "identifier" | "title" | "status"> & Partial<Pick<Issue, "status_category">>,
  group: "current" | "recent",
): MentionItem {
  return {
    id: issue.id,
    label: issue.identifier,
    type: "issue",
    description: issue.title,
    status: issue.status,
    // Carried, not dropped: the list picks its glyph and its dimming from the
    // category, so losing it here made a custom done status in Current/Recent
    // render as an active Todo. (MUL-6243)
    statusCategory: issueStatusCategory(issue) ?? undefined,
    group,
  };
}

function projectToMentionItem(project: Pick<Project, "id" | "title" | "description" | "icon" | "status">, group: "current" | "recent"): MentionItem {
  return {
    id: project.id,
    label: project.title,
    type: "project",
    description: project.description ?? undefined,
    icon: project.icon,
    projectStatus: project.status,
    group,
  };
}

function recentEntryToMentionItem(entry: RecentContextEntry): MentionItem {
  return {
    id: entry.id,
    label: entry.label ?? entry.id,
    type: entry.type,
    description: entry.subtitle,
    status: entry.status,
    projectStatus: entry.projectStatus,
    icon: entry.icon,
    group: "recent",
  };
}

export function parseCurrentContextRoute(pathname: string, searchParams: URLSearchParams): { type: "issue" | "project"; id: string } | null {
  const issueMatch = pathname.match(/^\/[^/]+\/issues\/([^/]+)$/);
  if (issueMatch?.[1]) return { type: "issue", id: decodeURIComponent(issueMatch[1]) };

  const projectMatch = pathname.match(/^\/[^/]+\/projects\/([^/]+)$/);
  if (projectMatch?.[1]) return { type: "project", id: decodeURIComponent(projectMatch[1]) };

  const inboxMatch = pathname.match(/^\/[^/]+\/inbox$/);
  const inboxIssueId = searchParams.get("issue");
  if (inboxMatch && inboxIssueId) return { type: "issue", id: inboxIssueId };

  return null;
}

export function useChatContextItems(wsId: string): MentionItem[] {
  const { pathname, searchParams } = useNavigation();
  const currentRoute = parseCurrentContextRoute(pathname, searchParams);
  const recentEntries = useRecentContextStore(selectRecentContexts(wsId));
  // Older clients also recorded document titles as recent issue contexts.
  // Don't render or prefetch those entries while opening a saved draft.
  const documents = useDocumentPreferences(state => state.recent[wsId]);
  const opening = pathname.match(/^\/[^/]+\/documents\/([^/]+)\/?$/)?.[1];
  const visibleRecentEntries = useMemo(
    () => recentEntries.filter(entry => entry.type !== "issue" ||
      (entry.id !== opening && !documents?.includes(entry.id))).slice(0, MAX_RECENT_MENTION_ITEMS),
    [recentEntries, documents, opening],
  );

  const { data: currentIssue } = useQuery({
    ...issueDetailOptions(wsId, currentRoute?.type === "issue" ? currentRoute.id : ""),
    enabled: currentRoute?.type === "issue",
  });

  const { data: currentProject } = useQuery({
    ...projectDetailOptions(wsId, currentRoute?.type === "project" ? currentRoute.id : ""),
    enabled: currentRoute?.type === "project",
  });

  const { data: tasks } = useQuery(recentTasksOptions(wsId,
    visibleRecentEntries.filter(entry => entry.type === "issue").map(entry => entry.id)));
  const projects = useMemo(() => visibleRecentEntries.filter(entry => entry.type === "project"), [visibleRecentEntries]);
  const recentQueries = useQueries({
    queries: projects.map(entry => ({ ...projectDetailOptions(wsId, entry.id), staleTime: 30_000 })),
  });

  return useMemo(() => {
    const currentItems: MentionItem[] = [];
    if (currentIssue) currentItems.push(issueToMentionItem(currentIssue, "current"));
    if (currentProject) currentItems.push(projectToMentionItem(currentProject, "current"));

    const hidden = new Set(currentItems.map(mentionKey));
    const recentItems = visibleRecentEntries
      .flatMap((entry) => {
        if (entry.type === "issue") {
          const task = tasks?.find(item => item.id === entry.id);
          return task ? [issueToMentionItem(task, "recent")] : [];
        }
        const project = recentQueries[projects.indexOf(entry)]?.data;
        return [project ? projectToMentionItem(project, "recent") : recentEntryToMentionItem(entry)];
      })
      .filter((item) => !hidden.has(mentionKey(item)))
      .slice(0, MAX_RECENT_MENTION_ITEMS);

    return [...currentItems, ...recentItems];
  }, [currentIssue, currentProject, tasks, projects, recentQueries, visibleRecentEntries]);
}

