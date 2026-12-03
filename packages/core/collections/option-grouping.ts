/** Move one membership; the empty group represents no selected options. */
export function moveCollectionOptionGroup(value: unknown, source: string, target: string): string[] | null {
  if (target === "__none__") return null;
  const current = Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
  return [...new Set([...current.filter((id) => id !== source), target])];
}
