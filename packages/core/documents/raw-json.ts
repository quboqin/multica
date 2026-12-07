import { parseTree, type Node, type ParseError } from "jsonc-parser";
import { mergeSequence } from "./sequence-merge";

interface Value {
  raw: string;
  signature: string;
  fields?: Map<string, Value>;
  items?: Value[];
  string?: string;
}
const conflict = Symbol("conflict");

function parse(source: string): Value {
  const errors: ParseError[] = [];
  const root = parseTree(source, errors, { disallowComments: true, allowTrailingComma: false });
  if (!root || errors.length) throw new Error("Invalid JSON source");
  const visit = (node: Node): Value => {
    const raw = source.slice(node.offset, node.offset + node.length);
    if (node.type === "object") {
      const fields = new Map<string, Value>();
      for (const property of node.children ?? []) {
        const [key, value] = property.children ?? [];
        if (!key || !value || typeof key.value !== "string" || fields.has(key.value)) throw new Error("Ambiguous JSON property");
        fields.set(key.value, visit(value));
      }
      return { raw, fields, signature: "{" + [...fields].sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => JSON.stringify(key) + ":" + value.signature).join(",") + "}" };
    }
    if (node.type === "array") {
      const items = (node.children ?? []).map(visit);
      return { raw, items, signature: "[" + items.map((item) => item.signature).join(",") + "]" };
    }
    if (node.type === "string") return { raw, string: node.value, signature: JSON.stringify(node.value) };
    // Never round numbers through a JavaScript Number, including unknown fields.
    return { raw, signature: raw };
  };
  return visit(root);
}

function idItems(items: Value[]): Map<string, Value> | null {
  const result = new Map<string, Value>();
  for (const item of items) {
    const id = item.fields?.get("id")?.string;
    if (!id || result.has(id)) return null;
    result.set(id, item);
  }
  return result;
}

type MergeStrings = (base: string, local: string, remote: string) => string | null;
function merge(base: Value | undefined, local: Value | undefined, remote: Value | undefined, childMerge?: MergeStrings, path: string[] = []): string | undefined | typeof conflict {
  if (local?.signature === remote?.signature || base?.signature === remote?.signature) return local?.raw;
  if (base?.signature === local?.signature) return remote?.raw;
  if (childMerge && path.length === 3 && path[0] === "columns" && path[2] === "body" && base?.string !== undefined && local?.string !== undefined && remote?.string !== undefined) {
    const value = childMerge(base.string, local.string, remote.string);
    return value === null ? conflict : JSON.stringify(value);
  }
  if (base?.fields && local?.fields && remote?.fields) {
    const keys = new Set([...remote.fields.keys(), ...local.fields.keys(), ...base.fields.keys()]);
    const fields: string[] = [];
    for (const key of keys) {
      const value = merge(base.fields.get(key), local.fields.get(key), remote.fields.get(key), childMerge, [...path, key]);
      if (value === conflict) return conflict;
      if (value !== undefined) fields.push(JSON.stringify(key) + ":" + value);
    }
    return "{" + fields.join(",") + "}";
  }
  if (base?.items && local?.items && remote?.items) {
    const b = idItems(base.items), l = idItems(local.items), r = idItems(remote.items);
    if (!b || !l || !r) return conflict;
    const order = mergeSequence([...b.keys()], [...l.keys()], [...r.keys()]);
    if (!order || new Set(order).size !== order.length) return conflict;
    const values = new Map<string, string>();
    for (const id of new Set([...b.keys(), ...l.keys(), ...r.keys()])) {
      const value = merge(b.get(id), l.get(id), r.get(id), childMerge, [...path, id]);
      if (value === conflict) return conflict;
      if (value !== undefined) values.set(id, value);
    }
    return "[" + order.map((id) => values.get(id)).join(",") + "]";
  }
  return conflict;
}

/** Three-way field merge, retaining each unchanged value's original JSON bytes. */
export function mergeRawJson(base: string, local: string, remote: string, childMerge?: MergeStrings): string | null {
  try {
    const result = merge(parse(base), parse(local), parse(remote), childMerge);
    return typeof result === "string" ? result : null;
  } catch { return null; }
}
