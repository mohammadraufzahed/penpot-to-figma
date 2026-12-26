import type { Archive } from "./parser";
import { drawLayer } from "../ui/previewCanvas";
import { ROOT_FRAME_ID, type PenpotShape } from "./penpot";
import { normalizePathSegments, segmentsToSvgPath } from "./convert/path";
import { parseTextShape } from "./convert/text";
import { shapeGeometry, type Geometry } from "./convert/transform";
import { resolveSelection, type LayerSelection } from "./selection";

export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}
export function intersects(a: Box, b: Box) {
  return (
    a.x <= b.x + b.width &&
    b.x <= a.x + a.width &&
    a.y <= b.y + b.height &&
    b.y <= a.y + a.height
  );
}
// Interval tree: visit only branches overlapping the viewport's x range, then
// test y and restore document stacking order for paint and hit-testing.
export function viewportIndex(layers: Layer[]) {
  interface Entry {
    index: number;
    right: number;
    max: number;
    left?: Entry;
    next?: Entry;
  }
  const drawable = layers.filter((n) => !n.hidden);
  const bounds = extent(drawable);
  let root: Entry | undefined;
  function build(lo: number, hi: number): Entry | undefined {
    if (lo >= hi) return;
    const m = (lo + hi) >>> 1,
      index = ordered[m],
      right = layers[index].x + layers[index].width,
      left = build(lo, m),
      next = build(m + 1, hi);
    return {
      index,
      right,
      left,
      next,
      max: Math.max(right, left?.max ?? -Infinity, next?.max ?? -Infinity),
    };
  }
  const ordered: number[] = [];
  return (box: Box) => {
    if (!drawable.length || !intersects(bounds, box)) return [];
    if (box.x <= bounds.x && box.y <= bounds.y &&
        box.x + box.width >= bounds.x + bounds.width &&
        box.y + box.height >= bounds.y + bounds.height) return drawable;
    if (!root) {
      for (let i = 0; i < layers.length; i++) if (!layers[i].hidden) ordered.push(i);
      ordered.sort((a, b) => layers[a].x - layers[b].x);
      root = build(0, ordered.length);
      ordered.length = 0;
    }
    const found: number[] = [];
    function visit(entry?: Entry) {
      if (!entry || entry.max < box.x) return;
      visit(entry.left);
      const n = layers[entry.index];
      if (n.x > box.x + box.width) return;
      if (entry.right >= box.x && intersects(n, box)) found.push(entry.index);
      visit(entry.next);
    }
    visit(root);
    return found.sort((a, b) => a - b).map((i) => layers[i]);
  };
}
export function extent(items: Iterable<Box>): Box {
  let x = Infinity,
    y = Infinity,
    r = -Infinity,
    b = -Infinity;
  for (const s of items) {
    x = Math.min(x, s.x);
    y = Math.min(y, s.y);
    r = Math.max(r, s.x + s.width);
    b = Math.max(b, s.y + s.height);
  }
  return x === Infinity
    ? { x: 0, y: 0, width: 1, height: 1 }
    : { x, y, width: r - x, height: b - y };
}
export interface Layer
  extends Box, Pick<PenpotShape, "id" | "name" | "type" | "fills" | "strokes"> {
  parent?: string;
  depth: number;
  hidden: boolean;
  locked?: boolean;
  component?: string;
  main?: boolean;
  geometry?: Omit<Geometry, "local">;
  opacity: number;
  image?: string;
  text?: string;
  font?: string;
  size: number;
  path?: string;
}
export function matchesLayer(n: Layer, filter: {
  query: string; kind: string; visibility: string; component: string;
  width?: number; height?: number;
}) {
  return (!filter.kind || filter.kind === n.type) &&
    (!filter.visibility || n.hidden === (filter.visibility === "hidden")) &&
    (!filter.component || (filter.component === "main" ? n.main : n.component && !n.main)) &&
    (filter.width == null || Math.round(n.geometry?.width ?? n.width) === filter.width) &&
    (filter.height == null || Math.round(n.geometry?.height ?? n.height) === filter.height) &&
    (!filter.query || n.name.toLowerCase().includes(filter.query) ||
      !!n.component?.toLowerCase().includes(filter.query));
}

// Layers are in preorder. Include an entire matched subtree even if its descendants
// lie outside the viewport; skip nested matches instead of repeatedly walking them.
export function selectBranches(layers: Layer[], match: (n: Layer) => boolean, into = new Set<string>()) {
  let depth = Infinity;
  for (const n of layers) {
    if (n.depth <= depth) {
      depth = Infinity;
      if (!match(n)) continue;
      depth = n.depth;
    }
    into.add(n.id);
  }
  return into;
}

export function matchingProperties(layers: Layer[], seed: Layer) {
  const color = seed.fills?.[0]?.fillColor?.toLowerCase();
  return layers.filter(n => {
    if (seed.component) return n.component === seed.component;
    if (n.type !== seed.type) return false;
    if (seed.type === "text" && (n.font !== seed.font || n.size !== seed.size)) return false;
    if (color) return n.fills?.[0]?.fillColor?.toLowerCase() === color;
    if (seed.image) return n.image === seed.image;
    return n.width === seed.width && n.height === seed.height;
  });
}

export function similarBoards(layers: Layer[], selected: Set<string>) {
  const size = (n: Layer) => `${Math.round(n.width)}x${Math.round(n.height)}`;
  const sizes = new Set<string>();
  for (const n of layers)
    if (!n.depth && n.type === "frame" && selected.has(n.id)) sizes.add(size(n));
  return selectBranches(layers, n => !n.depth && n.type === "frame" && sizes.has(size(n)));
}

export function summarize(s: PenpotShape): Layer {
  const t = s.type === "text" ? parseTextShape(s) : undefined,
    span = t?.runs[0]?.span;
  const n: Layer = {
    id: s.id,
    name: s.name,
    type: s.type,
    parent: s.parentId ?? s.frameId,
    depth: 0,
    hidden: !!s.hidden,
    locked: s.blocked || s.locked,
    opacity: s.opacity ?? 1,
    x: s.selrect?.x ?? s.x ?? 0,
    y: s.selrect?.y ?? s.y ?? 0,
    width: s.selrect?.width ?? s.width ?? 0,
    height: s.selrect?.height ?? s.height ?? 0,
    fills: s.fills?.length ? s.fills : span?.fills,
    strokes: s.strokes,
    image: s.metadata?.id,
    text: t?.text,
    font: span?.fontFamily,
    size: parseFloat(String(span?.fontSize ?? s.fontSize)) || 14,
    path:
      s.type === "path" || s.type === "bool"
        ? typeof s.content === "string" ? s.content : segmentsToSvgPath(normalizePathSegments(s.content))
        : undefined,
  };
  if (s.componentId || s.mainInstance || s.type === "component" || s.type === "instance") {
    n.component = s.componentId ?? s.id;
    n.main = !!s.mainInstance || s.type === "component";
  }
  if (s.rotation || s.flipX || s.flipY || s.transform) {
    const { world, width, height } = shapeGeometry(s);
    const { a, b, c, d, e, f } = world;
    if (a !== 1 || b || c || d !== 1 || e !== n.x || f !== n.y || width !== n.width || height !== n.height) {
      n.geometry = { world, width, height };
      n.x = e + Math.min(0, a * width) + Math.min(0, c * height);
      n.y = f + Math.min(0, b * width) + Math.min(0, d * height);
      n.width = Math.abs(a * width) + Math.abs(c * height);
      n.height = Math.abs(b * width) + Math.abs(d * height);
    }
  }
  return n;
}
export async function previewPage(
  archive: Pick<Archive, "scan"> & Partial<Pick<Archive, "doc">>,
  pageId: string,
  signal: AbortSignal,
) {
  const nodes = new Map<string, Layer>(),
    children = new Map<string, string[]>(),
    explicit = new Map<string, string>();
  const mains = new Map<string, string>();
  for (const file of archive.doc?.files ?? [])
    for (const a of file.components.values())
      if (!a.deleted && a.mainInstanceId) mains.set(a.mainInstanceId, a.id);
  for await (const batch of archive.scan(pageId, signal))
    for (const s of batch) {
      if (s.id !== ROOT_FRAME_ID) nodes.set(s.id, summarize(s));
      if (s.shapes?.length) {
        children.set(s.id, [...s.shapes]);
        for (const id of s.shapes) explicit.set(id, s.id);
      }
    }
  for (const n of nodes.values()) {
    const component = mains.get(n.id);
    if (component) {
      n.component = component;
      n.main = true;
    }
    const p = explicit.get(n.id) ?? n.parent;
    n.parent = p && nodes.has(p) ? p : undefined;
    if (!explicit.has(n.id)) {
      const id = n.parent ?? ROOT_FRAME_ID;
      const list = children.get(id);
      if (list) list.push(n.id);
      else children.set(id, [n.id]);
    }
  }
  const result: Layer[] = [],
    seen = new Set<string>();
  function walk(ids: string[]) {
    const stack = ids.slice().reverse();
    while (stack.length) {
      const id = stack.pop()!,
        n = nodes.get(id);
      if (!n || seen.has(id)) continue;
      seen.add(id);
      const parent = n.parent && nodes.get(n.parent);
      if (parent && seen.has(parent.id) && parent !== n) {
        n.depth = parent.depth + 1;
        n.hidden ||= parent.hidden;
        n.locked ||= parent.locked;
        n.opacity *= parent.opacity;
      } else n.parent = undefined;
      result.push(n);
      const kids = children.get(id);
      if (kids) for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
    }
  }
  walk(children.get(ROOT_FRAME_ID) ?? []);
  for (const id of nodes.keys()) if (!seen.has(id)) walk([id]);
  return result;
}
type Request = {
  type: string;
  session: string;
  page: number;
  ids: string[];
  widths?: Record<string, number>;
  selection: LayerSelection;
  components: boolean;
  prototypes: boolean;
};
const running = new Map<string, AbortController>();
let thumbnails = Promise.resolve();
let current:
  { session: string; page: number; layers: Promise<Layer[]> } | undefined;
export async function handlePreview(archive: Archive, m: Request) {
  const key = m.session + ":" + m.type;
  if (m.type === "preview:close") {
    if (current?.session === m.session) current = undefined;
    for (const [k, c] of running)
      if (k.startsWith(m.session + ":")) {
        c.abort();
        running.delete(k);
      }
    return;
  }
  if (m.type === "preview:page") {
    for (const [k, c] of running)
      if (k.startsWith(m.session + ":preview:media:")) c.abort();
  }
  if (m.type === "preview:page" || m.type === "preview:resolve")
    running.get(key)?.abort();
  const jobKey =
    m.type === "preview:thumb"
      ? key + ":" + m.page
      : m.type === "preview:media"
        ? key + ":" + m.ids.join(",")
        : key;
  const ctl = new AbortController();
  running.set(jobKey, ctl);
  const signal = ctl.signal;
  let release: (() => void) | undefined;
  if (m.type === "preview:thumb") {
    const previous = thumbnails;
    thumbnails = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
  }
  const send = (type: string, data: object) => {
    if (!signal.aborted)
      self.postMessage({ type, session: m.session, page: m.page, ...data });
  };
  try {
    if (m.type === "preview:resolve") {
      const r = await resolveSelection(
        archive,
        m.selection,
        { components: m.components, prototypes: m.prototypes },
        signal,
      );
      send("preview:resolved", r);
      return;
    }
    if (m.type === "preview:media") {
      for await (const e of archive.media(m.ids, signal)) {
        const blob = new Blob([e.bytes as Uint8Array<ArrayBuffer>], { type: e.contentType });
        let width = 0;
        for (const id of e.ids) width = Math.max(width, m.widths?.[id] ?? 0);
        send("preview:image", { ids: e.ids, blob, width });
      }
      return;
    }
    const page = archive.doc.files.flatMap((f) => f.pages)[m.page - 1];
    if (!page) throw Error("Page unavailable");
    if (m.type === "preview:thumb") {
      if (signal.aborted) return;
      const shared =
        current?.session === m.session && current.page === m.page
          ? current.layers
          : undefined;
      const layers = await (shared?.catch(() => previewPage(archive, page.id, signal)) ??
        previewPage(archive, page.id, signal));
      send("preview:thumbnail", { blob: await renderThumbnail(archive, layers, signal) });
    } else if (m.type === "preview:page") {
      current = {
        session: m.session,
        page: m.page,
        layers: previewPage(archive, page.id, signal),
      };
      const layers = await current.layers;
      send("preview:layers", { layers });
      if (!signal.aborted) current = undefined;
    }
  } catch (e) {
    send("preview:error", { action: m.type, message: String(e) });
  } finally {
    release?.();
    if (running.get(jobKey) === ctl) running.delete(jobKey);
  }
}

export async function renderThumbnail(
  archive: Pick<Archive, "media">,
  layers: Layer[],
  signal: AbortSignal,
  width = 104,
  height = 60,
): Promise<Blob> {
  signal.throwIfAborted();
  const visible = layers.filter(n => !n.hidden);
  const bounds = extent(visible);
  const canvas = new OffscreenCanvas(width, height);
  const c = canvas.getContext("2d");
  if (!c) throw Error("Thumbnail canvas unavailable");
  const z = Math.min(
    (width - 4) / Math.max(1, bounds.width),
    (height - 4) / Math.max(1, bounds.height),
  );
  c.setTransform(z, 0, 0, z,
    (width - z * bounds.width) / 2 - z * bounds.x,
    (height - z * bounds.height) / 2 - z * bounds.y,
  );
  const images = new Map<string, ImageBitmap>();
  const ids = new Set<string>();
  for (const n of visible) {
    if (n.width * z < 1 || n.height * z < 1) continue;
    if (n.image) ids.add(n.image);
    for (const f of n.fills ?? []) if (f.fillImage) ids.add(f.fillImage.id);
  }
  try {
    if (ids.size)
      for await (const e of archive.media(ids, signal)) {
        try {
          const img = await createImageBitmap(
            new Blob([e.bytes as Uint8Array<ArrayBuffer>], { type: e.contentType }),
            { resizeWidth: width, resizeQuality: "low" },
          );
          for (const id of e.ids) images.set(id, img);
        } catch {
          /* Draw remaining readable artwork. */
        }
      }
    const paths = new Map<string, Path2D>();
    const image = (id: string) => images.get(id);
    for (const n of visible) {
      drawLayer(c, n, image, paths);
      paths.clear();
    }
    return await canvas.convertToBlob();
  } finally {
    for (const image of new Set(images.values())) image.close();
  }
}
