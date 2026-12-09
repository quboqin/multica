export const diagramElementsContract = "diagram-elements-v1";
export const mermaidElementsParser = "mermaid@11.14.0";

export type MermaidElementCounts = {
  nodes: number;
  edges: number;
  containers: number;
  notes: number;
  activations: number;
  destructions: number;
  branches: number;
};

export type MermaidElementAnalysis = {
  contract: typeof diagramElementsContract;
  parser: typeof mermaidElementsParser;
  kind: string | null;
} & (
  | { status: "counted"; count: number; categories: MermaidElementCounts }
  | { status: "unsupported"; count: null; categories: null }
);

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object") throw new Error("model shape");
  return value as Record<string, unknown>;
}

function read(db: Record<string, unknown>, name: string): unknown {
  const getter = db[name];
  if (typeof getter !== "function") throw new Error("model getter");
  return getter.call(db);
}

function array(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error("model array");
  return value;
}

function map(value: unknown): Map<unknown, unknown> {
  if (!(value instanceof Map)) throw new Error("model map");
  return value;
}

function id(value: unknown): string {
  if (typeof value !== "string" || !value) throw new Error("model id");
  return value;
}

// Names are the locked parser's semantic events, not source lines or SVG shapes.
const sequenceEvents = {
  edges: ["SOLID", "DOTTED", "SOLID_CROSS", "DOTTED_CROSS", "SOLID_OPEN", "DOTTED_OPEN", "SOLID_POINT", "DOTTED_POINT", "BIDIRECTIONAL_SOLID", "BIDIRECTIONAL_DOTTED", "SOLID_TOP", "SOLID_BOTTOM", "STICK_TOP", "STICK_BOTTOM", "SOLID_ARROW_TOP_REVERSE", "SOLID_ARROW_BOTTOM_REVERSE", "STICK_ARROW_TOP_REVERSE", "STICK_ARROW_BOTTOM_REVERSE", "SOLID_TOP_DOTTED", "SOLID_BOTTOM_DOTTED", "STICK_TOP_DOTTED", "STICK_BOTTOM_DOTTED", "SOLID_ARROW_TOP_REVERSE_DOTTED", "SOLID_ARROW_BOTTOM_REVERSE_DOTTED", "STICK_ARROW_TOP_REVERSE_DOTTED", "STICK_ARROW_BOTTOM_REVERSE_DOTTED", "CENTRAL_CONNECTION", "CENTRAL_CONNECTION_REVERSE", "CENTRAL_CONNECTION_DUAL"],
  containers: ["LOOP_START", "ALT_START", "OPT_START", "PAR_START", "RECT_START", "CRITICAL_START", "BREAK_START", "PAR_OVER_START"],
  branches: ["ALT_ELSE", "PAR_AND", "CRITICAL_OPTION"],
  notes: ["NOTE"],
  activations: ["ACTIVE_START"],
  ignored: ["LOOP_END", "ALT_END", "OPT_END", "ACTIVE_END", "PAR_END", "RECT_END", "AUTONUMBER", "CRITICAL_END", "BREAK_END"],
} as const;

/** Accept only the locked semantic model. An unadapted family or changed model is never zero. */
export function countMermaidElements(diagram: unknown): MermaidElementAnalysis {
  let kind: string | null = null;
  const categories: MermaidElementCounts = { nodes: 0, edges: 0, containers: 0, notes: 0, activations: 0, destructions: 0, branches: 0 };
  try {
    const model = record(diagram);
    kind = id(model.type);
    const db = record(model.db);
    switch (kind) {
      case "flowchart":
      case "flowchart-v2": {
        const groups = new Set(array(read(db, "getSubGraphs")).map((group) => id(record(group).id)));
        const vertices = map(read(db, "getVertices"));
        categories.nodes = [...vertices.keys()].filter((key) => !groups.has(id(key))).length;
        categories.containers = groups.size;
        categories.edges = array(read(db, "getEdges")).length;
        break;
      }
      case "class":
      case "classDiagram": {
        categories.nodes = map(read(db, "getClasses")).size + array(db.interfaces).length;
        categories.containers = map(read(db, "getNamespaces")).size;
        categories.edges = array(read(db, "getRelations")).length;
        categories.notes = map(read(db, "getNotes")).size;
        break;
      }
      case "er": {
        categories.nodes = map(read(db, "getEntities")).size;
        categories.edges = array(read(db, "getRelationships")).length;
        break;
      }
      case "sequence": {
        categories.nodes = map(read(db, "getActors")).size;
        categories.containers = array(read(db, "getBoxes")).length;
        categories.destructions = map(read(db, "getDestroyedActors")).size;
        const types = record(db.LINETYPE);
        const events = new Map<number, keyof typeof sequenceEvents>();
        for (const [category, names] of Object.entries(sequenceEvents)) {
          for (const name of names) {
            const type = types[name];
            if (typeof type !== "number" || events.has(type)) throw new Error("model event");
            events.set(type, category as keyof typeof sequenceEvents);
          }
        }
        for (const message of array(read(db, "getMessages"))) {
          const type = record(message).type;
          const category = typeof type === "number" ? events.get(type) : undefined;
          if (!category) throw new Error("unknown event");
          if (category !== "ignored") categories[category]++;
        }
        break;
      }
      default:
        throw new Error("unadapted family");
    }
    return { contract: diagramElementsContract, parser: mermaidElementsParser, kind, status: "counted", count: Object.values(categories).reduce((sum, count) => sum + count, 0), categories };
  } catch {
    return { contract: diagramElementsContract, parser: mermaidElementsParser, kind, status: "unsupported", count: null, categories: null };
  }
}
