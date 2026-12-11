import { create } from "zustand";
import type { DraftScope } from "./draft-repository";
import { draftScopeKey } from "./draft-presence";

export interface ReadingUnit { id?: string; level?: number; text: string; scope?: string; parentScope?: string }
export interface DocumentReadingState {
  collapsed: readonly string[];
  query: string;
  match: number;
  revealed: readonly string[];
}
export const emptyDocumentReading: DocumentReadingState = { collapsed: [], query: "", match: 0, revealed: [] };
export const documentReadingKey = (scope: DraftScope) => draftScopeKey(scope);

/** Ephemeral, account/workspace/document-scoped view preferences; never source data. */
export const useDocumentReading = create<{ views: Record<string, DocumentReadingState> }>(() => ({ views: {} }));
export function getDocumentReading(key: string): DocumentReadingState {
  return useDocumentReading.getState().views[key] ?? emptyDocumentReading;
}
export function updateDocumentReading(key: string, patch: Partial<DocumentReadingState>) {
  useDocumentReading.setState(({ views }) => {
    const previous = getDocumentReading(key);
    return { views: { ...views, [key]: { ...previous, ...(patch.query !== undefined && patch.query !== previous.query ? { revealed: [] } : {}), ...patch } } };
  });
}
export function toggleDocumentSection(key: string, id: string) {
  const { collapsed, query } = getDocumentReading(key);
  if (query) return;
  updateDocumentReading(key, { collapsed: collapsed.includes(id) ? collapsed.filter((value) => value !== id) : [...collapsed, id] });
}

/** A heading closes peers and children, including across source block boundaries. */
export function resolveDocumentSections(units: readonly ReadingUnit[], state: DocumentReadingState) {
  const scopes = new Map<string, { id: string; level: number }[]>([["", []]]);
  const parents = units.map((unit) => {
    const key = unit.scope ?? "";
    if (!scopes.has(key)) scopes.set(key, [...(scopes.get(unit.parentScope ?? "") ?? [])]);
    const stack = scopes.get(key)!;
    const inherited = key ? (scopes.get(unit.parentScope ?? "") ?? []).length : 0;
    if (unit.level) while (stack.length > inherited && stack.at(-1)!.level >= unit.level) stack.pop();
    const ancestors = stack.map((heading) => heading.id);
    if (unit.level && unit.id) stack.push({ id: unit.id, level: unit.level });
    return ancestors;
  });
  const query = state.query.trim().toLocaleLowerCase();
  const matches = query ? units.flatMap((unit, index) => unit.text.toLocaleLowerCase().includes(query) ? [index] : []) : [];
  const expanded = new Set([...matches.flatMap((index) => parents[index]!), ...(query ? state.revealed : [])]);
  const folded = new Set(state.collapsed.filter((id) => !expanded.has(id)));
  return {
    parents,
    hidden: parents.map((ids) => ids.some((id) => folded.has(id))),
    matches,
    active: matches.length ? matches[((state.match % matches.length) + matches.length) % matches.length] : undefined,
  };
}

export function revealDocumentSection(key: string, headings: readonly ReadingUnit[], id: string) {
  const state = getDocumentReading(key);
  const index = headings.findIndex((heading) => heading.id === id);
  if (index < 0) return;
  const { parents } = resolveDocumentSections(headings, state);
  revealDocumentAncestors(key, parents[index]!);
}

export function revealDocumentAncestors(key: string, ids: readonly string[]) {
  const state = getDocumentReading(key);
  const ancestors = new Set(ids);
  updateDocumentReading(key, state.query
    ? { revealed: [...new Set([...state.revealed, ...ids])] }
    : { collapsed: state.collapsed.filter((value) => !ancestors.has(value)) });
}
