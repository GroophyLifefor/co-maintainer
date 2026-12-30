/** Draws a simple Mermaid flowchart as an inline SVG, on the server.
 *
 * Only a small part of the syntax is read: the `flowchart` or `graph` header,
 * nodes, four kinds of edge with an optional label, chains and `%%` comments.
 * Anything else returns undefined, and the caller shows the source instead. */
import { escapeHtml } from "./escape.ts";

type Direction = "LR" | "RL" | "TD" | "TB";
type Shape = "rect" | "round" | "diamond" | "circle";
type Line = "-->" | "---" | "-.->" | "==>";

interface Node {
  id: string;
  text: string;
  shape: Shape;
}
interface Edge {
  from: string;
  to: string;
  line: Line;
  label: string;
}
interface Chart {
  direction: Direction;
  nodes: Map<string, Node>;
  edges: Edge[];
}

const MAX_NODES = 60;
const MAX_EDGES = 200;
/** Bounds the work before anything is read. */
const MAX_SOURCE = 20_000;
/** An id, a node text or an edge label. The name of the picture repeats them
 * once for each edge, so this bounds the size of the output. */
const MAX_TEXT = 200;

/** Words Mermaid keeps for itself. A line that starts with one is a feature
 * that is not drawn here. */
const RESERVED = new Set([
  "subgraph",
  "end",
  "classDef",
  "class",
  "style",
  "linkStyle",
  "click",
  "direction",
]);

const ID = /\s*([\p{L}\p{N}_]+)/uy;
// Quoted text may hold brackets. Unquoted text may not, as in Mermaid.
const TEXT = String.raw`("[^"]*"|[^\[\](){}"|]+)`;
const SHAPES: [RegExp, Shape][] = [
  [new RegExp(String.raw`\(\(${TEXT}\)\)`, "y"), "circle"],
  [new RegExp(String.raw`\(${TEXT}\)`, "y"), "round"],
  [new RegExp(String.raw`\[${TEXT}\]`, "y"), "rect"],
  [new RegExp(String.raw`\{${TEXT}\}`, "y"), "diamond"],
];
const ARROW = /\s*(-->|---|-\.->|==>)(?:\s*\|([^|]*)\|)?/y;
const WORDED_ARROW = /\s*--\s+([^|]*?)(-->|---)/y;

function matchAt(
  pattern: RegExp,
  line: string,
  at: number,
): RegExpExecArray | null {
  pattern.lastIndex = at;
  return pattern.exec(line);
}

function unquote(value: string): string {
  const trimmed = value.trim();
  return trimmed.startsWith('"') && trimmed.endsWith('"')
    ? trimmed.slice(1, -1).trim()
    : trimmed;
}

/** Reads one `A --> B --> C` statement into the chart. A chain stops at the
 * first node or edge over the limits, however long the line is. */
function parseStatement(line: string, chart: Chart): boolean {
  let at = 0;
  let previous: string | undefined;
  let pending: { line: Line; label: string } | undefined;
  for (;;) {
    const id = matchAt(ID, line, at);
    if (!id || RESERVED.has(id[1]) || id[1].length > MAX_TEXT) return false;
    at = ID.lastIndex;
    let node = chart.nodes.get(id[1]);
    if (!node) {
      if (chart.nodes.size === MAX_NODES) return false;
      node = { id: id[1], text: id[1], shape: "rect" };
      chart.nodes.set(id[1], node);
    }
    for (const [pattern, shape] of SHAPES) {
      const found = matchAt(pattern, line, at);
      if (!found) continue;
      const text = unquote(found[1]);
      // `[/text/]` and `[\text\]` are other shapes of Mermaid.
      if (!text || text.length > MAX_TEXT || /^[/\\]/.test(found[1])) {
        return false;
      }
      node.text = text;
      node.shape = shape;
      at = pattern.lastIndex;
      break;
    }
    if (pending && previous !== undefined) {
      if (pending.label.length > MAX_TEXT) return false;
      if (chart.edges.length === MAX_EDGES) return false;
      chart.edges.push({ from: previous, to: node.id, ...pending });
    }
    if (at === line.length) return true;
    previous = node.id;

    const arrow = matchAt(ARROW, line, at);
    if (arrow) {
      at = ARROW.lastIndex;
      pending = { line: arrow[1] as Line, label: unquote(arrow[2] ?? "") };
      continue;
    }
    const worded = matchAt(WORDED_ARROW, line, at);
    if (!worded || !worded[1].trim()) return false;
    at = WORDED_ARROW.lastIndex;
    pending = { line: worded[2] as Line, label: unquote(worded[1]) };
  }
}

function parse(source: string): Chart | undefined {
  if (source.length > MAX_SOURCE) return undefined;
  let chart: Chart | undefined;
  for (const raw of source.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("%%")) continue;
    if (!chart) {
      const header = /^(?:flowchart|graph)\s+(LR|RL|TD|TB)$/.exec(line);
      if (!header) return undefined;
      chart = {
        direction: header[1] as Direction,
        nodes: new Map(),
        edges: [],
      };
      continue;
    }
    if (!parseStatement(line, chart)) return undefined;
  }
  return chart?.nodes.size ? chart : undefined;
}

/** The edges that close a cycle. They are laid out backwards, so the rest of
 * the chart has a first and a last layer. */
function backEdges(chart: Chart): Set<Edge> {
  const out = new Map<string, Edge[]>();
  for (const edge of chart.edges) {
    const list = out.get(edge.from);
    if (list) list.push(edge);
    else out.set(edge.from, [edge]);
  }
  const back = new Set<Edge>();
  const state = new Map<string, "open" | "done">();
  const visit = (id: string) => {
    state.set(id, "open");
    for (const edge of out.get(id) ?? []) {
      if (edge.to === id) continue;
      const seen = state.get(edge.to);
      if (seen === "open") back.add(edge);
      else if (!seen) visit(edge.to);
    }
    state.set(id, "done");
  };
  for (const id of chart.nodes.keys()) if (!state.has(id)) visit(id);
  return back;
}

/** Each node sits one layer after its deepest parent. */
function layerOf(chart: Chart, back: Set<Edge>): Map<string, number> {
  const layers = new Map<string, number>();
  for (const id of chart.nodes.keys()) layers.set(id, 0);
  const forward = chart.edges
    .filter((edge) => edge.from !== edge.to)
    .map((edge) =>
      back.has(edge) ? [edge.to, edge.from] : [edge.from, edge.to],
    );
  // Without cycles a longest path is shorter than the number of nodes.
  for (let pass = 0, moved = true; moved && pass < chart.nodes.size; pass++) {
    moved = false;
    for (const [from, to] of forward) {
      const next = layers.get(from)! + 1;
      if (next > layers.get(to)!) {
        layers.set(to, next);
        moved = true;
      }
    }
  }
  return layers;
}

const LINE_HEIGHT = 18;
const WRAP = 28;

/** A width estimate for 13px text. The server cannot measure a font. */
function textWidth(value: string): number {
  let width = 0;
  for (const char of value) {
    if (/[\u1100-\u{3FFFF}]/u.test(char)) width += 13;
    else if (/[mwMW@%]/.test(char)) width += 11;
    else if (/[iIljtf.,:' |!()[\]]/.test(char)) width += 4.5;
    else if (/[A-Z]/.test(char)) width += 9;
    else width += 7.2;
  }
  return Math.ceil(width);
}

/** Splits at `<br>` and wraps long lines at spaces, or inside a long word. */
function wrap(value: string): string[] {
  const lines: string[] = [];
  for (const part of value.split(/<br\s*\/?>/i)) {
    let current = "";
    for (const word of part.split(/\s+/).filter(Boolean)) {
      let rest = Array.from(word);
      if (current && current.length + rest.length >= WRAP) {
        lines.push(current);
        current = "";
      }
      while (rest.length > WRAP) {
        lines.push(rest.slice(0, WRAP).join(""));
        rest = rest.slice(WRAP);
      }
      current = current ? `${current} ${rest.join("")}` : rest.join("");
    }
    if (current) lines.push(current);
  }
  return lines;
}

interface Box {
  node?: Node;
  lines: string[];
  w: number;
  h: number;
  /** Along the layers, and across them. */
  m: number;
  c: number;
  /** The room the box takes across its layer, with its loop and labels. */
  room: number;
}

function box(node: Node): Box {
  const lines = wrap(node.text);
  const textW = Math.max(0, ...lines.map(textWidth));
  const textH = Math.max(1, lines.length) * LINE_HEIGHT;
  let w = Math.max(48, textW + 24);
  let h = textH + 16;
  if (node.shape === "diamond") {
    // The text rectangle has to fit inside the four corners.
    w = Math.max(64, Math.ceil((textW + 8) * 1.5));
    h = (textH + 4) * 3;
  } else if (node.shape === "circle") {
    w = h = Math.max(48, Math.ceil(Math.hypot(textW, textH)) + 12);
  }
  return { node, lines, w, h, m: 0, c: 0, room: 0 };
}

interface Route {
  edge: Edge;
  /** The boxes it passes, from the first layer to the last. */
  path: Box[];
  reversed: boolean;
  lines: string[];
  /** Moves apart the edges that join the same two nodes. */
  shift: number;
}

const STUB = 12;

/** How far from the middle of a box its outline is, along the layers, at
 * `shift` across them. */
function reach(item: Box, shift: number, across: boolean): number {
  const main = (across ? item.h : item.w) / 2;
  const cross = (across ? item.w : item.h) / 2;
  if (!item.node) return 0;
  const off = Math.min(Math.abs(shift), cross);
  if (item.node.shape === "diamond") return main * (1 - off / cross);
  if (item.node.shape === "circle") return Math.sqrt(main ** 2 - off ** 2);
  return main;
}

/** One box for each node, in its layer. */
function boxLayers(
  chart: Chart,
  layerIndex: Map<string, number>,
  down: boolean,
): { layers: Box[][]; boxes: Map<string, Box> } {
  const layers: Box[][] = [];
  const boxes = new Map<string, Box>();
  for (const node of chart.nodes.values()) {
    const item = box(node);
    item.room = down ? item.w : item.h;
    boxes.set(node.id, item);
    (layers[layerIndex.get(node.id)!] ??= []).push(item);
  }
  return { layers, boxes };
}

/** The boxes an edge passes. Adds its lanes to the layers it crosses. */
function edgePath(
  layers: Box[][],
  layerIndex: Map<string, number>,
  boxes: Map<string, Box>,
  first: string,
  last: string,
): Box[] {
  const path = [boxes.get(first)!];
  // A long edge gets a narrow lane of its own in each layer it crosses, so
  // it does not run through the boxes there.
  for (let i = layerIndex.get(first)! + 1; i < layerIndex.get(last)!; i++) {
    const lane: Box = { lines: [], w: 0, h: 0, m: 0, c: 0, room: 4 };
    layers[i].push(lane);
    path.push(lane);
  }
  path.push(boxes.get(last)!);
  return path;
}

/** Moves apart the edges of each pair of boxes. */
function shiftPairs(pairs: Iterable<Route[]>): void {
  for (const same of pairs) {
    same.forEach((route, i) => {
      route.shift = (i - (same.length - 1) / 2) * (LINE_HEIGHT + 4);
    });
  }
}

/** The routes between boxes, and the loops of nodes that point to themselves.
 * Makes room in the layers for both. */
function edgeRoutes(
  chart: Chart,
  back: Set<Edge>,
  layerIndex: Map<string, number>,
  layers: Box[][],
  boxes: Map<string, Box>,
  down: boolean,
): { routes: Route[]; loops: Route[] } {
  const pairs = new Map<string, Route[]>();
  const routes: Route[] = [];
  const loops: Route[] = [];
  for (const edge of chart.edges) {
    const lines = wrap(edge.label);
    if (edge.from === edge.to) {
      const item = boxes.get(edge.from)!;
      const labelW = Math.max(0, ...lines.map(textWidth));
      const loopRoom = down
        ? item.w + 2 * (labelW + 32)
        : item.h + 48 + 2 * lines.length * LINE_HEIGHT;
      item.room = Math.max(item.room, loopRoom);
      loops.push({ edge, path: [item], reversed: false, lines, shift: 0 });
      continue;
    }
    const reversed = back.has(edge);
    const [first, last] = reversed
      ? [edge.to, edge.from]
      : [edge.from, edge.to];
    const path = edgePath(layers, layerIndex, boxes, first, last);
    const route = { edge, path, reversed, lines, shift: 0 };
    routes.push(route);
    const key = [edge.from, edge.to].sort().join(" ");
    const same = pairs.get(key);
    if (same) same.push(route);
    else pairs.set(key, [route]);
  }
  shiftPairs(pairs.values());
  return { routes, loops };
}

/** Orders each layer by where its parents are, which avoids most crossings.
 * Returns the parents of each box. */
function orderLayers(layers: Box[][], routes: Route[]): Map<Box, Box[]> {
  const parents = new Map<Box, Box[]>();
  for (const { path } of routes) {
    for (let i = 1; i < path.length; i++) {
      const list = parents.get(path[i]);
      if (list) list.push(path[i - 1]);
      else parents.set(path[i], [path[i - 1]]);
    }
  }
  const order = new Map<Box, number>();
  for (const layer of layers) {
    const weight = new Map(
      layer.map((item, i) => {
        const from = parents.get(item);
        const mean = from
          ? from.reduce((sum, p) => sum + order.get(p)!, 0) / from.length
          : i;
        return [item, mean];
      }),
    );
    layer.sort((a, b) => weight.get(a)! - weight.get(b)!);
    layer.forEach((item, i) => order.set(item, i));
  }
  return parents;
}

/** The gap after each layer, wide enough for the labels in it. */
function layerGaps(
  layers: Box[][],
  routes: Route[],
  layerIndex: Map<string, number>,
  down: boolean,
): number[] {
  // Down the page, a label needs its width across the layer.
  if (down) {
    for (const { path, lines } of routes) {
      const labelW = Math.max(0, ...lines.map(textWidth));
      if (labelW) path[1].room = Math.max(path[1].room, labelW + 8);
    }
  }

  const gaps = layers.map(() => 40);
  for (const { path, lines } of routes) {
    if (!lines.length) continue;
    const gap = layerIndex.get(path[0].node!.id)!;
    const need = down
      ? lines.length * LINE_HEIGHT + 32
      : Math.max(...lines.map(textWidth)) + 24;
    gaps[gap] = Math.max(gaps[gap], need);
  }
  return gaps;
}

interface Band {
  start: number;
  end: number;
}

/** Gives each layer a band along the main axis, and each box its position. */
function placeBands(layers: Box[][], gaps: number[], down: boolean): Band[] {
  const spans = layers.map(
    (layer) =>
      layer.reduce((sum, item) => sum + item.room, 0) + 16 * (layer.length - 1),
  );
  const widest = Math.max(...spans);
  const bands: Band[] = [];
  let main = 0;
  layers.forEach((layer, i) => {
    const size = Math.max(...layer.map((item) => (down ? item.h : item.w)));
    const band = { start: main, end: main + size + 2 * STUB };
    bands.push(band);
    let cross = (widest - spans[i]) / 2;
    for (const item of layer) {
      item.m = (band.start + band.end) / 2;
      item.c = cross + item.room / 2;
      cross += item.room + 16;
    }
    main = band.end + gaps[i];
  });
  return bands;
}

interface Bounds {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

/** Widens the bounds to hold a point. */
function include(bounds: Bounds, x: number, y: number): void {
  bounds.x1 = Math.min(bounds.x1, x);
  bounds.y1 = Math.min(bounds.y1, y);
  bounds.x2 = Math.max(bounds.x2, x);
  bounds.y2 = Math.max(bounds.y2, y);
}

/** How the two axes of the layout map to the page, and what is drawn so far. */
interface View {
  down: boolean;
  mirrored: boolean;
  length: number;
  bounds: Bounds;
}

type Point = [number, number];

function point(view: View, m: number, c: number): Point {
  const along = view.mirrored ? view.length - m : m;
  const [x, y] = view.down ? [c, along] : [along, c];
  include(view.bounds, x, y);
  return [x, y];
}

const n = (value: number) => Math.round(value * 10) / 10;

const pointList = (points: Point[]) =>
  points.map(([x, y]) => `${n(x)},${n(y)}`).join(" ");

function textSvg(lines: string[], x: number, y: number, kind: string): string {
  const top = y - ((lines.length - 1) * LINE_HEIGHT) / 2;
  return `<text class="${kind}" text-anchor="middle">${lines
    .map(
      (line, i) =>
        `<tspan x="${n(x)}" y="${n(top + i * LINE_HEIGHT)}" dy="0.35em">${escapeHtml(line)}</tspan>`,
    )
    .join("")}</text>`;
}

/** Adds the label of an edge, centred on `at`. */
function pushLabel(
  labelSvg: string[],
  bounds: Bounds,
  lines: string[],
  [x, y]: Point,
): void {
  if (!lines.length) return;
  const w = Math.max(...lines.map(textWidth)) + 8;
  const h = lines.length * LINE_HEIGHT;
  include(bounds, x - w / 2, y - h / 2);
  include(bounds, x + w / 2, y + h / 2);
  labelSvg.push(
    `<rect class="fc-label-bg" x="${n(x - w / 2)}" y="${n(y - h / 2)}" width="${n(w)}" height="${h}"/>${textSvg(lines, x, y, "fc-label")}`,
  );
}

/** Adds the line of an edge and its arrow head. */
function pushLine(edgeSvg: string[], edge: Edge, points: Point[]): void {
  const kind =
    edge.line === "-.->"
      ? "fc-edge fc-dotted"
      : edge.line === "==>"
        ? "fc-edge fc-thick"
        : "fc-edge";
  edgeSvg.push(`<polyline class="${kind}" points="${pointList(points)}"/>`);
  if (edge.line === "---") return;
  const [x, y] = points[points.length - 1];
  const [px, py] = points[points.length - 2];
  const size = Math.hypot(x - px, y - py) || 1;
  const [ux, uy] = [(x - px) / size, (y - py) / size];
  const base: Point = [x - ux * 8, y - uy * 8];
  edgeSvg.push(
    `<polygon class="fc-head" points="${pointList([
      [x, y],
      [base[0] - uy * 4, base[1] + ux * 4],
      [base[0] + uy * 4, base[1] - ux * 4],
    ])}"/>`,
  );
}

/** Draws the edges between boxes, with their labels. */
function drawRoutes(
  routes: Route[],
  layerIndex: Map<string, number>,
  bands: Band[],
  parents: Map<Box, Box[]>,
  view: View,
  edgeSvg: string[],
  labelSvg: string[],
): void {
  const { down } = view;
  for (const { edge, path, reversed, lines, shift } of routes) {
    const first = path[0];
    const last = path[path.length - 1];
    let labelAt: Point | undefined;
    const points = [
      point(view, first.m + reach(first, shift, down), first.c + shift),
    ];
    for (let i = 1; i < path.length; i++) {
      const gap = layerIndex.get(first.node!.id)! + i - 1;
      const from = [bands[gap].end, path[i - 1].c + shift];
      const to = [bands[gap + 1].start, path[i].c + shift];
      points.push(point(view, from[0], from[1]), point(view, to[0], to[1]));
      if (i === 1) {
        // Down the page the edges of one node part slowly, so a label goes
        // nearer the end where its edge is alone.
        const t = !down ? 0.5 : parents.get(path[i])!.length > 1 ? 0.3 : 0.7;
        labelAt = point(
          view,
          from[0] + (to[0] - from[0]) * t,
          from[1] + (to[1] - from[1]) * t,
        );
      }
    }
    points.push(point(view, last.m - reach(last, shift, down), last.c + shift));
    pushLine(edgeSvg, edge, reversed ? points.reverse() : points);
    pushLabel(labelSvg, view.bounds, lines, labelAt!);
  }
}

/** Draws the edges from a node to itself, with their labels. */
function drawLoops(
  loops: Route[],
  view: View,
  edgeSvg: string[],
  labelSvg: string[],
): void {
  const { down } = view;
  for (const { edge, path, lines } of loops) {
    const item = path[0];
    // Below a box in a left to right chart, beside it in a top to bottom one.
    const side = (down ? item.w : item.h) / 2;
    const inner = item.c + side / 2;
    const outer = item.c + side + 20;
    const start = item.node!.shape === "rect" ? item.c + side : inner;
    pushLine(edgeSvg, edge, [
      point(view, item.m - 8, start),
      point(view, item.m - 8, outer),
      point(view, item.m + 8, outer),
      point(view, item.m + 8, start),
    ]);
    const [x, y] = point(view, item.m, outer);
    const labelW = Math.max(0, ...lines.map(textWidth));
    pushLabel(
      labelSvg,
      view.bounds,
      lines,
      down
        ? [x + labelW / 2 + 8, y]
        : [x, y + (lines.length * LINE_HEIGHT) / 2 + 2],
    );
  }
}

/** The outline and the text of one box. */
function boxSvg(item: Box, view: View): string {
  const [x, y] = point(view, item.m, item.c);
  const [w, h] = [item.w / 2, item.h / 2];
  include(view.bounds, x - w, y - h);
  include(view.bounds, x + w, y + h);
  const shape = item.node!.shape;
  const outline =
    shape === "diamond"
      ? `<polygon class="fc-node" points="${pointList([
          [x, y - h],
          [x + w, y],
          [x, y + h],
          [x - w, y],
        ])}"/>`
      : shape === "circle"
        ? `<circle class="fc-node" cx="${n(x)}" cy="${n(y)}" r="${n(w)}"/>`
        : `<rect class="fc-node" x="${n(x - w)}" y="${n(y - h)}" width="${n(item.w)}" height="${n(item.h)}" rx="${shape === "round" ? 14 : 4}"/>`;
  return `${outline}${textSvg(item.lines, x, y, "fc-text")}`;
}

/** The `<svg>` around the parts, sized to the bounds. */
function svgElement(chart: Chart, bounds: Bounds, parts: string): string {
  // The picture is one image to a screen reader, so its name says the links.
  const name = (id: string) => chart.nodes.get(id)!.text;
  const spoken = chart.edges.length
    ? chart.edges
        .map(
          (edge) =>
            `${name(edge.from)} to ${name(edge.to)}${edge.label ? ` (${edge.label})` : ""}`,
        )
        .join(", ")
    : [...chart.nodes.keys()].map(name).join(", ");

  const pad = 4;
  const width = Math.ceil(bounds.x2 - bounds.x1) + 2 * pad;
  const height = Math.ceil(bounds.y2 - bounds.y1) + 2 * pad;
  return `<div class="flowchart" tabindex="0"><svg role="img" aria-label="${escapeHtml(`Flowchart: ${spoken}`)}" width="${width}" height="${height}" style="min-width:${Math.round(width * 0.8)}px" viewBox="${n(bounds.x1 - pad)} ${n(bounds.y1 - pad)} ${width} ${height}">${parts}</svg></div>`;
}

function draw(chart: Chart): string {
  // In a top to bottom chart the layers run down the page.
  const down = chart.direction === "TD" || chart.direction === "TB";
  const back = backEdges(chart);
  const layerIndex = layerOf(chart, back);
  const { layers, boxes } = boxLayers(chart, layerIndex, down);
  const { routes, loops } = edgeRoutes(
    chart,
    back,
    layerIndex,
    layers,
    boxes,
    down,
  );
  const parents = orderLayers(layers, routes);
  const gaps = layerGaps(layers, routes, layerIndex, down);
  const bands = placeBands(layers, gaps, down);
  const view: View = {
    down,
    mirrored: chart.direction === "RL",
    length: bands[bands.length - 1].end,
    bounds: { x1: Infinity, y1: Infinity, x2: -Infinity, y2: -Infinity },
  };
  const edgeSvg: string[] = [];
  const labelSvg: string[] = [];
  drawRoutes(routes, layerIndex, bands, parents, view, edgeSvg, labelSvg);
  drawLoops(loops, view, edgeSvg, labelSvg);
  const nodeSvg = [...boxes.values()].map((item) => boxSvg(item, view));
  return svgElement(
    chart,
    view.bounds,
    `${edgeSvg.join("")}${nodeSvg.join("")}${labelSvg.join("")}`,
  );
}

/** The SVG of a flowchart, or undefined when the source is not one that can be
 * drawn here. */
export function flowchartSvg(source: string): string | undefined {
  const chart = parse(source);
  return chart && draw(chart);
}
