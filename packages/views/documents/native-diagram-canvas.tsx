"use client";

import { diagramElementCount, maxDiagramElements } from "@multica/core/documents/capacity";

import {
  createContext,
  memo,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useState,
} from "react";
import {
  ReactFlow,
  ReactFlowProvider,
  Handle,
  Position,
  NodeResizer,
  MarkerType,
  BaseEdge,
  getBezierPath,
  getSmoothStepPath,
  type Edge,
  type EdgeProps,
  applyNodeChanges,
  useReactFlow,
  type Node,
  type NodeProps,
  type NodeChange,
} from "@xyflow/react";
import "@xyflow/react/dist/style.css";
import {
  addDiagramEdge,
  addDiagramNode,
  type Diagram,
  removeDiagramElements,
  updateDiagramEdge,
  updateDiagramNode,
  type DiagramNode,
  type DiagramEdge,
} from "@multica/core/documents/diagram";
import { Button } from "@multica/ui/components/ui/button";
import { Input } from "@multica/ui/components/ui/input";
import { Textarea } from "@multica/ui/components/ui/textarea";
import { useT } from "../i18n";
import { curveThrough, edgeLanes, type EdgeLane } from "./diagram-edge-lanes";
import { editedMembers, memberText } from "./diagram-members";
import { DocumentPrintImage } from "./document-print-image";

const handleSize = 12;
type ShapeData = {
  type: DiagramNode["type"];
  label: string;
  fields: string;
  methods: string;
  editable: boolean;
};
type CanvasNode = Node<ShapeData, "diagram">;
const ResizeContext = createContext<
  (id: string, changes: Partial<DiagramNode>) => void
>(() => {});
function ResizeControls({ id, visible }: { id: string; visible: boolean }) {
  const resize = useContext(ResizeContext);
  return (
    <NodeResizer
      isVisible={visible}
      minWidth={100}
      minHeight={60}
      handleStyle={{ zIndex: 10 }}
      lineStyle={{ zIndex: 5 }}
      onResizeEnd={(_, { x, y, width, height }) =>
        resize(id, { position: { x, y }, width, height })
      }
    />
  );
}

// React Flow positions the wrapper. Only the resize controls need the
// current writer when another node moves and the source is revalidated.
const Shape = memo(function Shape(props: ShapeData & { id: string; selected: boolean }) {
  const { id, selected, label, fields, methods, editable } = props;
  const decision = props.type === "decision";
  return (
    <>
      <ResizeControls id={id} visible={editable && selected} />
      <Handle
        type="target"
        position={Position.Left}
        isConnectable={editable}
        style={{ zIndex: 20, width: handleSize, height: handleSize }}
      />
      <div
        className={
          "relative h-full w-full text-label " +
          (selected ? "ring-2 ring-ring" : "")
        }
      >
        <div
          className={
            "absolute inset-0 bg-background " +
            (props.type === "text" ? "" : "border border-foreground/70 ") +
            (props.type === "rounded" ? "rounded-lg" : "")
          }
          style={
            decision
              ? {
                  clipPath: "polygon(50% 0, 100% 50%, 50% 100%, 0 50%)",
                  background: "var(--foreground)",
                }
              : undefined
          }
        />
        {decision && (
          <div
            className="absolute inset-px bg-background"
            style={{ clipPath: "polygon(50% 0, 100% 50%, 50% 100%, 0 50%)" }}
          />
        )}
        <div
          className={
            "relative flex h-full flex-col overflow-hidden " +
            (decision ? "justify-center px-8 text-center" : "p-2")
          }
        >
          <div className="whitespace-pre-wrap break-words text-center">
            {label}
          </div>
          {props.type === "class" && (
            <>
              <div className="mt-2 border-t pt-1 whitespace-pre-wrap">
                {fields}
              </div>
              <div className="mt-2 border-t pt-1 whitespace-pre-wrap">
                {methods}
              </div>
            </>
          )}
        </div>
      </div>
      <Handle
        type="source"
        position={Position.Right}
        isConnectable={editable}
        style={{ zIndex: 20, width: handleSize, height: handleSize }}
      />
    </>
  );
});

function DiagramShape({ id, data, selected }: NodeProps<CanvasNode>) {
  return <Shape id={id} selected={selected} {...data} />;
}
const nodeTypes = { diagram: DiagramShape };

type Connection = Edge<
  { start: DiagramNode; end: DiagramNode; lane: EdgeLane },
  "connection"
>;

// React Flow reports the outer tips of the drag handles. Parallel lines
// terminate on the shape itself, leaving the handles available for new links.
function sideInset(node: DiagramNode, shift: number) {
  if (shift === 0) return 0;
  const slope = node.type === "decision" ? node.width / node.height : 0;
  return handleSize / 2 + Math.abs(shift) * slope;
}

function DiagramConnection(props: EdgeProps<Connection>) {
  const { label } = props;
  const { start, end, lane } = props.data!;
  // EdgeText measures again whenever its label reference changes.
  const { content, lineCount } = useMemo(() => {
    const lines = typeof label === "string" ? label.split(/\r\n?|\n/) : [];
    const content = lines.length <= 1
      ? label
      : lines.map((line, index) => (
          // Override EdgeText's first-glyph dy so every row has equal leading.
          <tspan key={index} x={0} y={`${1 + index * 1.4}em`} dy={0} xmlSpace="preserve">
            {line || " "}
          </tspan>
        ));
    return { content, lineCount: lines.length };
  }, [label]);
  const step = Math.min(32, Math.min(start.height, end.height) * 0.7 / lane.count);
  const shift = (lane.index - (lane.count - 1) / 2) * step;
  const sourceX = props.sourceX - sideInset(start, shift);
  const targetX = props.targetX + sideInset(end, shift);
  const sourceY = props.sourceY + shift;
  const targetY = props.targetY + shift;
  // Right-to-left edges in the same row would cross their own nodes.
  // Stack loops above the node and return paths below both endpoints.
  const around = props.sourceX >= props.targetX &&
    Math.abs(props.sourceY - props.targetY) < (start.height + end.height) / 2;
  const gap = 12 + lineCount * 7 + lane.preceding;
  const dx = targetX - sourceX;
  const dy = targetY - sourceY;
  const side = dx * dy > 0 ? -1 : 1;
  const midX = (sourceX + targetX) / 2 +
    (Math.abs(dx) < Math.abs(dy) ? side * lane.offset : 0);
  const midY = (props.sourceY + props.targetY) / 2 + lane.offset;
  const points = { ...props, sourceX, sourceY, targetX, targetY };
  const [path, labelX, labelY] = around
    ? getSmoothStepPath({
        ...points,
        centerY: props.source === props.target
          ? props.sourceY - start.height / 2 - gap
          : Math.max(props.sourceY + start.height / 2, props.targetY + end.height / 2) + gap,
      })
    : lane.offset === 0
      ? getBezierPath(points)
      : [curveThrough(sourceX, sourceY, targetX, targetY, midX, midY), midX, midY] as const;
  return (
    <BaseEdge
      path={path}
      style={props.style}
      markerEnd={props.markerEnd}
      labelX={labelX}
      labelY={labelY}
      labelStyle={props.labelStyle}
      labelBgStyle={props.labelBgStyle}
      label={content}
    />
  );
}

const edgeTypes = { connection: DiagramConnection };

interface CanvasProps {
  raw: string;
  diagram: Diagram;
  onChange?: (raw: string) => void;
}

// A textarea exposes LF even when the stored label uses CRLF or CR.
// Breaks before the edit keep their index, those after it align from the end.
function editedLabel(previous: string, field: HTMLTextAreaElement) {
  const { value, selectionEnd } = field;
  if (!previous.includes("\r")) return value;
  const endings = previous.match(/\r\n?|\n/g)!;
  const shift = endings.length - (value.match(/\n/g)?.length ?? 0);
  let index = 0;
  let afterLoneCR = -1;
  return value.replace(/\n/g, (_, offset: number) => {
    const original = index++ + (offset < selectionEnd ? 0 : shift);
    const ending = endings[original] ?? endings[0]!;
    if (ending === "\r") afterLoneCR = offset + 1;
    // Adjacent CR and LF would otherwise collapse into one break on reload.
    return ending === "\n" && offset === afterLoneCR ? "\r\n" : ending;
  });
}

function LabelField({ value, readOnly, onChange }: {
  value: string;
  readOnly: boolean;
  onChange: (label: string) => void;
}) {
  // Deleting the final line break must not replace the focused control.
  const [editingLines, setEditingLines] = useState(false);
  if (!readOnly && !editingLines && !/[\r\n]/.test(value))
    return <Input value={value} onChange={(event) => onChange(event.currentTarget.value)} />;
  return (
    <Textarea
      readOnly={readOnly}
      value={value.replace(/\r\n?/g, "\n")}
      onFocus={() => setEditingLines(true)}
      onBlur={() => setEditingLines(false)}
      onChange={(event) => onChange(editedLabel(value, event.currentTarget))}
    />
  );
}

function Canvas({ raw, diagram, onChange }: CanvasProps) {
  const { t } = useT("issues");
  const triangleId = useId().replace(/[^a-zA-Z0-9_-]/g, "");
  const printImage = useCallback(async () => {
    const { nativeDiagramSVG } = await import("./export/graphics");
    return new Blob([nativeDiagramSVG(diagram).svg], { type: "image/svg+xml" });
  }, [diagram]);
  const editable = !!onChange;
  const [selected, setSelected] = useState<{
    kind: "node" | "edge";
    id: string;
  } | null>(null);
  const updateSelection = (kind: "node" | "edge", id: string, active: boolean) => {
    if (active) setSelected({ kind, id });
    else setSelected((current) =>
      current?.kind === kind && current.id === id ? null : current,
    );
  };
  const [error, setError] = useState(false);
  const [relation, setRelation] = useState<DiagramEdge["relation"]>(
    diagram.kind === "uml" ? "association" : "arrow",
  );
  const { fitView, zoomIn, zoomOut } = useReactFlow();
  const projected = useMemo(
    (): CanvasNode[] =>
      diagram.nodes.map((model) => ({
        id: model.id,
        type: "diagram",
        ariaLabel: model.label || undefined,
        position: model.position,
        style: { width: model.width, height: model.height },
        data: {
          type: model.type,
          label: model.label,
          fields: memberText(model.fields),
          methods: memberText(model.methods),
          editable,
        },
      })),
    [diagram, editable],
  );
  const [layout, setLayout] = useState(projected);
  useEffect(() => setLayout(projected), [projected]);
  // Resetting measured nodes on selection briefly unmounts their edges,
  // taking keyboard focus away from the edge that was just selected.
  const selectedNodeId = selected?.kind === "node" ? selected.id : undefined;
  const nodes = useMemo(
    () =>
      layout.map((node) => {
        const active = node.id === selectedNodeId;
        return !!node.selected === active ? node : { ...node, selected: active };
      }),
    [layout, selectedNodeId],
  );
  const endpoints = useMemo(
    () => new Map(diagram.nodes.map((node) => [node.id, node])),
    [diagram.nodes],
  );
  const lanes = useMemo(
    () => edgeLanes(diagram.edges, diagram.edges.map(edge =>
      18 + 14 * edge.label.split(/\r\n?|\n/).length,
    ), "canvas"),
    [diagram.edges],
  );
  // React Flow fits node boxes only. Reserve the part of a loop that extends
  // beyond the outermost node, both on mount and on explicit fit.
  const fitOptions = useMemo(() => {
    if (!diagram.edges.some(edge => edge.source === edge.target)) return;
    const left = Math.min(...diagram.nodes.map(n => n.position.x));
    const right = Math.max(...diagram.nodes.map(n => n.position.x + n.width));
    const top = Math.min(...diagram.nodes.map(n => n.position.y));
    const bottom = Math.max(...diagram.nodes.map(n => n.position.y + n.height));
    let extraX = 0;
    let extraY = 0;
    diagram.edges.forEach((edge, index) => {
      if (edge.source !== edge.target) return;
      const node = endpoints.get(edge.source)!;
      // Smooth steps extend 20 units beyond the handle on both sides.
      const side = 20 + handleSize;
      const above = lanes[index]!.preceding + 24 + 14 * edge.label.split(/\r\n?|\n/).length;
      extraX = Math.max(extraX, left - node.position.x + side, node.position.x + node.width + side - right);
      extraY = Math.max(extraY, top - node.position.y + above);
    });
    return {
      padding: {
        x: Math.max(0.1, 2 * extraX / (right - left)),
        y: Math.max(0.1, 2 * extraY / (bottom - top)),
      },
    };
  }, [diagram, endpoints, lanes]);
  const connections = useMemo(
    (): Connection[] =>
      diagram.edges.map((edge, index) => ({
        type: "connection",
        data: {
          lane: lanes[index]!,
          start: endpoints.get(edge.source)!,
          end: endpoints.get(edge.target)!,
        },
        id: edge.id,
        source: edge.source,
        target: edge.target,
        label: edge.label,
        ariaLabel: edge.label || undefined,
        selected: false,
        markerEnd:
          edge.relation === "association"
            ? undefined
            : edge.relation === "arrow"
              ? { type: MarkerType.ArrowClosed, color: "var(--foreground)" }
              : triangleId,
        style: {
          stroke: "var(--foreground)",
          strokeDasharray:
            edge.relation === "implementation" ? "6 4" : undefined,
        },
        // EdgeText measures the background once. Keep glyph advances stable on zoom.
        labelStyle: {
          fill: "var(--foreground)",
          textRendering: "geometricPrecision",
        },
        labelBgStyle: { fill: "var(--background)" },
      })),
    [diagram, endpoints, lanes, triangleId],
  );
  // React Flow subscribes to individual edges by identity. Only the old and
  // new selections should change when moving between two connections.
  const selectedEdgeId = selected?.kind === "edge" ? selected.id : undefined;
  const edges = useMemo(() => {
    if (!selectedEdgeId) return connections;
    return connections.map((edge) =>
      edge.id === selectedEdgeId ? { ...edge, selected: true } : edge,
    );
  }, [connections, selectedEdgeId]);
  const onEdgeClick = useCallback((_: unknown, edge: Connection) => {
    setSelected({ kind: "edge", id: edge.id });
  }, []);
  // Keep NodeWrapper callbacks stable during selection and intermediate drag frames.
  const onNodeClick = useCallback((_: unknown, node: CanvasNode) => {
    setSelected({ kind: "node", id: node.id });
  }, []);
  const change = useCallback((edit: (raw: string) => string) => {
    if (!onChange) return;
    try {
      onChange(edit(raw));
      setError(false);
    } catch {
      setError(true);
    }
  }, [onChange, raw]);
  const resizeNode = useCallback(
    (id: string, changes: Partial<DiagramNode>) =>
      change((source) => updateDiagramNode(source, id, changes)),
    [change],
  );
  const node =
    selected?.kind === "node"
      ? diagram.nodes.find((n) => n.id === selected.id)
      : undefined;
  const edge =
    selected?.kind === "edge"
      ? diagram.edges.find((e) => e.id === selected.id)
      : undefined;
  const edgeRelation = edge?.relation;
  const kinds: DiagramNode["type"][] =
    diagram.kind === "uml"
      ? ["class"]
      : ["rectangle", "rounded", "decision", "text"];
  const nodeLabel = (kind: DiagramNode["type"]) =>
    t(($) => $.native_diagram[kind]);
  const relationSelect = (
    value: DiagramEdge["relation"],
    update: (relation: DiagramEdge["relation"]) => void,
  ) => (
    <label className="flex items-center gap-2 text-label">
      {t(($) => $.native_diagram.relation)}
      <select
        aria-label={t(($) => $.native_diagram.relation)}
        className="rounded-md border bg-background p-1"
        value={value}
        onChange={(event) =>
          update(event.target.value as DiagramEdge["relation"])
        }
      >
        {(["association", "inheritance", "implementation"] as const).map(
          (kind) => (
            <option key={kind} value={kind}>
              {t(($) => $.native_diagram[kind])}
            </option>
          ),
        )}
      </select>
    </label>
  );
  return (
    <section
      data-native-diagram={diagram.kind}
      aria-label={t(($) => $.native_diagram[diagram.kind])}
      className="my-3 overflow-hidden rounded-md border bg-background"
      contentEditable={false}
    >
      <DocumentPrintImage create={printImage} label={t(($) => $.native_diagram[diagram.kind])} />
      <div className="flex flex-wrap gap-2 p-2">
        {editable &&
          kinds.map((kind) => (
            <Button
              key={kind}
              size="sm"
              variant="outline"
              onClick={() =>
                change((source) =>
                  addDiagramNode(source, kind, nodeLabel(kind)),
                )
              }
            >
              {nodeLabel(kind)}
            </Button>
          ))}
        {editable &&
          diagram.kind === "uml" &&
          relationSelect(relation, setRelation)}
        <Button
          size="sm"
          variant="ghost"
          onClick={() => void fitView({
            padding: fitOptions
              ? { x: Math.max(0.2, fitOptions.padding.x), y: Math.max(0.2, fitOptions.padding.y) }
              : 0.2,
          })}
        >
          {t(($) => $.native_diagram.fit)}
        </Button>
        <Button size="sm" variant="ghost" onClick={() => void zoomIn()}>
          {t(($) => $.native_diagram.zoom_in)}
        </Button>
        <Button size="sm" variant="ghost" onClick={() => void zoomOut()}>
          {t(($) => $.native_diagram.zoom_out)}
        </Button>
        {editable && (node || edge) && (
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              change((source) =>
                removeDiagramElements(
                  source,
                  node ? [node.id] : [],
                  edge ? [edge.id] : [],
                ),
              );
              setSelected(null);
            }}
          >
            {t(($) => $.native_diagram.remove)}
          </Button>
        )}
      </div>
      {onChange && diagramElementCount(diagram) > maxDiagramElements && <p role="alert">{t(($) => $.native_diagram.capacity_exceeded)}</p>}
      {error && (
        <p role="alert" className="px-2 text-label text-destructive">
          {t(($) => $.native_diagram.invalid)}
        </p>
      )}
      <div className="h-[420px] min-w-0">
        <ResizeContext.Provider value={resizeNode}>
          <ReactFlow<CanvasNode, Connection>
            nodes={nodes}
            edges={edges}
            nodeTypes={nodeTypes}
            edgeTypes={edgeTypes}
            fitView
            fitViewOptions={fitOptions}
            minZoom={0.1}
            maxZoom={3}
            nodesDraggable={editable}
            nodesConnectable={editable}
            elementsSelectable
            nodesFocusable
            edgesFocusable
            deleteKeyCode={null}
            onNodesChange={(changes: NodeChange<CanvasNode>[]) => {
              setLayout((current) => applyNodeChanges(changes, current));
              for (const item of changes)
                if (item.type === "select")
                  updateSelection("node", item.id, item.selected);
              const positions = changes.filter(
                (item) =>
                  item.type === "position" &&
                  item.position &&
                  item.dragging === false,
              );
              if (positions.length)
                change((source) =>
                  positions.reduce(
                    (next, item) =>
                      item.type === "position" && item.position
                        ? updateDiagramNode(next, item.id, {
                            position: item.position,
                          })
                        : next,
                    source,
                  ),
                );
            }}
            onNodeClick={onNodeClick}
            onEdgesChange={(changes) => {
              for (const item of changes)
                if (item.type === "select")
                  updateSelection("edge", item.id, item.selected);
            }}
            onEdgeClick={onEdgeClick}
            onPaneClick={() => setSelected(null)}
            onConnect={({ source, target }) => {
              if (source && target)
                change((raw) => addDiagramEdge(raw, source, target, relation));
            }}
            preventScrolling={false}
            zoomOnScroll={false}
          >
            <svg width="0" height="0" aria-hidden="true">
              <defs>
                <marker
                  id={triangleId}
                  viewBox="0 0 12 12"
                  refX="12"
                  refY="6"
                  markerWidth="18"
                  markerHeight="18"
                  orient="auto-start-reverse"
                >
                  <path
                    d="M1 1 L11 6 L1 11 Z"
                    fill="var(--background)"
                    stroke="var(--foreground)"
                  />
                </marker>
              </defs>
            </svg>
          </ReactFlow>
        </ResizeContext.Provider>
      </div>
      {node && (
        <div className="grid gap-2 border-t p-2">
          <label className="text-label">
            {t(($) => $.native_diagram.label)}
            <LabelField
              key={node.id}
              readOnly={!editable}
              value={node.label}
              onChange={(label) =>
                change((source) => updateDiagramNode(source, node.id, { label }))
              }
            />
          </label>
          {node.type === "class" && (
            <>
              <label className="text-label">
                {t(($) => $.native_diagram.fields)}
                <Textarea
                  readOnly={!editable}
                  value={memberText(node.fields)}
                  onChange={(event) =>
                    change((source) =>
                      updateDiagramNode(source, node.id, {
                        fields: editedMembers(node.fields, event.currentTarget),
                      }),
                    )
                  }
                />
              </label>
              <label className="text-label">
                {t(($) => $.native_diagram.methods)}
                <Textarea
                  readOnly={!editable}
                  value={memberText(node.methods)}
                  onChange={(event) =>
                    change((source) =>
                      updateDiagramNode(source, node.id, {
                        methods: editedMembers(node.methods, event.currentTarget),
                      }),
                    )
                  }
                />
              </label>
            </>
          )}
        </div>
      )}
      {edge && (
        <div className="grid gap-2 border-t p-2">
          <label className="text-label">
            {t(($) => $.native_diagram.label)}
            <LabelField
              key={edge.id}
              readOnly={!editable}
              value={edge.label}
              onChange={(label) =>
                change((source) => updateDiagramEdge(source, edge.id, { label }))
              }
            />
          </label>
          {!editable && diagram.kind === "uml" && edgeRelation && edgeRelation !== "arrow" && (
            <p className="text-label">
              {t(($) => $.native_diagram.relation)}: {t(($) => $.native_diagram[edgeRelation])}
            </p>
          )}
          {editable && diagram.kind === "uml" &&
            relationSelect(edge.relation, (value) =>
              change((source) =>
                updateDiagramEdge(source, edge.id, { relation: value }),
              ),
            )}
        </div>
      )}
    </section>
  );
}
export default function NativeDiagramCanvas(props: CanvasProps) {
  return (
    <ReactFlowProvider>
      <Canvas {...props} />
    </ReactFlowProvider>
  );
}
