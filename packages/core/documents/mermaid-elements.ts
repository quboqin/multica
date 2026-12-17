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
  events: number;
  dataItems: number;
  series: number;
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
  if (!value || typeof value !== "object" || Array.isArray(value) || value instanceof Map || value instanceof Set) throw new Error("model shape");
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

function treeElements(roots: unknown[]): { nodes: number; edges: number } {
  const pending = [...roots];
  const seen = new Set<unknown>();
  let edges = 0;
  while (pending.length) {
    const node = record(pending.pop());
    if (seen.has(node)) throw new Error("model tree");
    seen.add(node);
    const children = array(node.children);
    edges += children.length;
    pending.push(...children);
  }
  return { nodes: seen.size, edges };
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
export function countMermaidElements(diagram: unknown, packetAst?: unknown): MermaidElementAnalysis {
  let kind: string | null = null;
  const categories: MermaidElementCounts = { nodes: 0, edges: 0, containers: 0, notes: 0, activations: 0, destructions: 0, branches: 0, events: 0, dataItems: 0, series: 0 };
  try {
    const model = record(diagram);
    kind = id(model.type);
    const db = record(model.db);
    switch (kind) {
      case "flowchart":
      case "flowchart-elk":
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
      case "state":
      case "stateDiagram": {
        // StateDB has already expanded nested states and parallel regions. Its note
        // parent and note leader are layout helpers, not author states/transitions.
        const data = record(read(db, "getData"));
        for (const value of array(data.nodes)) {
          const node = record(value);
          if (node.shape === "noteGroup") continue;
          if (node.shape === "note") categories.notes++;
          else if (node.isGroup === true) categories.containers++;
          else if (node.isGroup === false) categories.nodes++;
          else throw new Error("model state");
        }
        for (const value of array(data.edges)) {
          const edge = record(value);
          if (edge.classes === "transition note-edge") continue;
          if (edge.classes !== "transition") throw new Error("model transition");
          categories.edges++;
        }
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
      case "requirement": {
        categories.nodes = map(read(db, "getRequirements")).size + map(read(db, "getElements")).size;
        categories.edges = array(read(db, "getRelationships")).length;
        break;
      }
      case "c4": {
        categories.nodes = array(read(db, "getC4ShapeArray")).length;
        categories.containers = array(read(db, "getBoundaries")).filter((value) => {
          const boundary = record(value);
          return !(boundary.alias === "global" && boundary.parentBoundary === "");
        }).length;
        categories.edges = array(read(db, "getRels")).length;
        break;
      }
      case "architecture": {
        categories.nodes = array(read(db, "getServices")).length + array(read(db, "getJunctions")).length;
        categories.containers = array(read(db, "getGroups")).length;
        categories.edges = array(read(db, "getEdges")).length;
        break;
      }
      case "block": {
        const blocks = array(read(db, "getBlocksFlat"));
        const root = record(blocks[0]);
        if (root.id !== "root" || root.type !== "composite") throw new Error("model root");
        const seen = new Set<string>();
        for (const value of blocks) {
          const block = record(value);
          if (value === root || block.type === "space") continue;
          const blockId = id(block.id);
          if (seen.has(blockId)) continue;
          seen.add(blockId);
          if (block.type === "composite") categories.containers++;
          else categories.nodes++;
        }
        categories.edges = array(read(db, "getEdges")).length;
        break;
      }
      case "mindmap":
      case "ishikawa": {
        const root = read(db, kind === "mindmap" ? "getMindmap" : "getRoot");
        Object.assign(categories, treeElements(root == null ? [] : [root]));
        break;
      }
      case "treeView": {
        // The parser's root is synthetic; its outgoing edges are not author relationships.
        Object.assign(categories, treeElements(array(record(read(db, "getRoot")).children)));
        break;
      }
      case "kanban": {
        for (const value of array(record(read(db, "getData")).nodes)) {
          const node = record(value);
          if (node.isGroup === true) categories.containers++;
          else if (node.isGroup === false) categories.nodes++;
          else throw new Error("model group");
        }
        break;
      }
      case "timeline": {
        categories.containers = array(read(db, "getSections")).length;
        const tasks = array(read(db, "getTasks"));
        categories.nodes = tasks.length;
        categories.events = tasks.reduce<number>((sum, task) => sum + array(record(task).events).length, 0);
        break;
      }
      case "journey": {
        categories.containers = array(read(db, "getSections")).length;
        categories.events = array(read(db, "getTasks")).length;
        categories.nodes = new Set(array(read(db, "getActors")).map(id)).size;
        break;
      }
      case "gitGraph": {
        const commits = [...map(read(db, "getCommits")).values()];
        categories.nodes = commits.length;
        categories.containers = map(read(db, "getBranches")).size;
        categories.edges = commits.reduce<number>((sum, commit) => sum + array(record(commit).parents).length, 0);
        break;
      }
      case "gantt": {
        const tasks = array(read(db, "getTasks")).map(record);
        const taskIds = new Set(tasks.map((task) => id(task.id)));
        categories.nodes = tasks.length;
        categories.containers = array(read(db, "getSections")).length;
        for (const task of tasks) {
          const start = record(record(task.raw).startTime);
          if (start.type === "prevTaskEnd") {
            if (start.id != null && taskIds.has(id(start.id))) categories.edges++;
          } else if (start.type === "getStartDate" && typeof start.startData === "string") {
            // This is the locked parser's parsed start expression, not source text.
            // Match its dependency resolver; absolute dates and click URLs add none.
            const after = /^after\s+([\d\w- ]+)/.exec(start.startData.trim())?.[1];
            if (after !== undefined) categories.edges += after.split(" ").filter((dependency) => taskIds.has(dependency)).length;
          } else throw new Error("model task start");
          const end = record(record(task.raw).endTime).data;
          if (typeof end !== "string") throw new Error("model task end");
          const until = /^until\s+([\d\w- ]+)/.exec(end.trim())?.[1];
          if (until !== undefined) categories.edges += until.split(" ").filter((dependency) => taskIds.has(dependency)).length;
        }
        break;
      }
      case "pie": {
        categories.dataItems = map(read(db, "getSections")).size;
        break;
      }
      case "quadrantChart": {
        categories.dataItems = array(record(read(db, "getQuadrantData")).points).length;
        break;
      }
      case "xychart": {
        const plots = array(record(read(db, "getXYChartData")).plots);
        categories.series = plots.length;
        categories.dataItems = plots.reduce<number>((sum, plot) => sum + array(record(plot).data).length, 0);
        break;
      }
      case "radar": {
        categories.nodes = array(read(db, "getAxes")).length;
        const curves = array(read(db, "getCurves"));
        categories.series = curves.length;
        categories.dataItems = curves.reduce<number>((sum, curve) => sum + array(record(curve).entries).length, 0);
        break;
      }
      case "sankey": {
        categories.nodes = array(read(db, "getNodes")).length;
        categories.edges = array(read(db, "getLinks")).length;
        break;
      }
      case "treemap": {
        categories.nodes = array(read(db, "getNodes")).length;
        break;
      }
      case "packet": {
        const ast = record(packetAst);
        if (ast.$type !== "Packet") throw new Error("model packet");
        for (const value of array(ast.blocks)) {
          if (record(value).$type !== "PacketBlock") throw new Error("model field");
          categories.dataItems++;
        }
        break;
      }
      case "venn": {
        const regions = new Set(array(read(db, "getSubsetData")).map((value) =>
          JSON.stringify([...new Set(array(record(value).sets).map(id))].sort()),
        ));
        categories.dataItems = regions.size;
        categories.notes = array(read(db, "getTextData")).length;
        break;
      }
      case "wardley-beta": {
        const data = record(read(db, "getWardleyData"));
        categories.nodes = array(data.nodes).length;
        categories.edges = array(data.links).length;
        categories.containers = array(data.pipelines).length + (data.annotationsBox == null ? 0 : 1);
        categories.notes = array(data.annotations).length + array(data.notes).length;
        categories.events = array(data.trends).length + array(data.accelerators).length + array(data.deaccelerators).length;
        break;
      }
      case "info": {
        categories.nodes = 1;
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
