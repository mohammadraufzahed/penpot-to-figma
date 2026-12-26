import type { Archive } from "./parser";
import { parseHexColor, rgbToHex } from "./convert/color";
import { shapeGeometry } from "./convert/transform";
import { ROOT_FRAME_ID } from "./penpot";

export interface ComparedLayer {
  path: string;
  type: string;
  width: number;
  height: number;
  color?: string;
  fillOpacity?: number;
  fillType?: string;
  x?: number;
  y?: number;
  angle?: number;
  visible?: boolean;
  opacity?: number;
  overflow?: string;
  missingFont?: boolean;
  textLength?: number;
  maxLines?: number;
}

// Encoded paths cross the sandbox boundary. Bound cumulative bytes, not just depth.
export class ComparisonPaths {
  private bytes = 0;

  child(parent: string, name: string, siblings: Map<string, number>) {
    const n = siblings.get(name) ?? 0;
    siblings.set(name, n + 1);
    const path = parent + "/" + encodeURIComponent(name) + ":" + n;
    this.bytes += path.length;
    if (this.bytes > 16 * 1024 * 1024)
      throw Error("Layer paths exceed 16 MiB. Compare a smaller hierarchy.");
    return path;
  }
}

export function comparisonSize(
  a: { width: number; height: number },
  b: { width: number; height: number },
  equalWidth: boolean,
) {
  const w = Math.max(a.width, b.width);
  const h = equalWidth
    ? w * Math.max(a.height / a.width, b.height / b.width)
    : Math.max(a.height, b.height);
  const scale = Math.min(1, 2048 / Math.max(w, h));
  const width = Math.max(1, Math.round(w * scale));
  const height = Math.max(1, Math.round(h * scale));
  const fit = (image: typeof a) => {
    const factor = equalWidth ? w / image.width : 1;
    return {
      width: Math.max(1, Math.round((width * image.width * factor) / w)),
      height: Math.max(1, Math.round((height * image.height * factor) / h)),
    };
  };
  return { width, height, left: fit(a), right: fit(b) };
}

// Compare premultiplied RGBA: differences in fully transparent RGB have no visual effect.
export function diffPixels(
  left: Uint8ClampedArray,
  right: Uint8ClampedArray,
  tolerance: number,
) {
  if (left.length !== right.length || left.length % 4)
    throw Error("Image buffers differ in size");
  if (!Number.isFinite(tolerance) || tolerance < 0 || tolerance > 255)
    throw Error("Pixel tolerance must be between 0 and 255");
  const limit = tolerance * 255;
  let differences = 0;
  for (let i = 0; i < left.length; i += 4) {
    const a = left[i + 3], b = right[i + 3];
    const delta = Math.max(
      Math.abs(left[i] * a - right[i] * b),
      Math.abs(left[i + 1] * a - right[i + 1] * b),
      Math.abs(left[i + 2] * a - right[i + 2] * b),
      Math.abs(a - b) * 255,
    );
    const changed = delta > limit;
    if (changed) differences++;
    right[i] = changed ? 245 : 45;
    right[i + 1] = changed ? 210 - (170 * delta) / 65025 : 45;
    right[i + 2] = changed ? 50 : 45;
    right[i + 3] = 255;
  }
  return differences;
}

export async function compareGeometry(
  archive: Archive,
  name: string,
  layers: ComparedLayer[],
  signal: AbortSignal,
) {
  interface Entry {
    id: string;
    parent?: string;
    name: string;
    children?: string[];
    width?: number;
    height?: number;
    color?: string;
    x?: number;
    y?: number;
    angle: number;
    visible: boolean;
    opacity: number;
    fillType?: string;
    fillOpacity?: number;
  }
  signal.throwIfAborted();
  const matches = new Map<string, ComparedLayer>();
  for (const layer of layers) matches.set(layer.path, layer);
  // Retain compact geometry only for the matching page, never entire text, media or path payloads.
  let found: Map<string, Entry> | undefined,
    rootId: string | undefined,
    childLists: Map<string, string[]> | undefined;
  for (const file of archive.doc.files)
    for (const page of file.pages) {
      const byId = new Map<string, Entry>(),
        edges = new Map<string, string[]>(),
        linked = new Set<string>();
      for await (const batch of archive.scan(page.id, signal))
        for (const s of batch) {
          if (s.id === ROOT_FRAME_ID) continue;
          const { width, height, world } = shapeGeometry(s);
          const fill = s.fills?.[0];
          const color = parseHexColor(fill?.fillColor);
          byId.set(s.id, {
            id: s.id,
            parent: s.parentId,
            name: s.name ?? s.type,
            children: s.shapes,
            width: s.width != null || s.selrect ? width : undefined,
            height: s.height != null || s.selrect ? height : undefined,
            x: s.x != null || s.selrect ? world.e : undefined,
            y: s.y != null || s.selrect ? world.f : undefined,
            angle: Math.atan2(world.b, world.a),
            visible: !s.hidden,
            opacity: s.opacity ?? 1,
            fillType: fill?.fillImage ? "IMAGE" : fill?.fillColorGradient ? "GRADIENT"
              : color ? "SOLID" : s.fills?.length === 0 ? "NONE" : undefined,
            color: color ? rgbToHex(color.r, color.g, color.b) : undefined,
            fillOpacity: (color?.a ?? 1) * (fill?.fillOpacity ?? 1),
          });
          if (s.shapes) for (const id of s.shapes) linked.add(id);
          if (s.parentId) {
            const c = edges.get(s.parentId);
            if (c) c.push(s.id);
            else edges.set(s.parentId, [s.id]);
          }
        }
      const roots = [...byId.values()].filter(
        (s) => !linked.has(s.id) && (!s.parent || !byId.has(s.parent)),
      );
      const matching = roots.filter((s) => s.name === name);
      if (matching.length > 1 || (matching.length && found))
        throw Error(
          "Multiple source frames have that name. Use a uniquely named source frame.",
        );
      const root =
        matching[0] ??
        (archive.doc.files.length === 1 &&
        file.pages.length === 1 &&
        roots.length === 1
          ? roots[0]
          : undefined);
      if (root) {
        found = byId;
        rootId = root.id;
        childLists = edges;
      }
    }
  if (!found || !rootId)
    throw Error(
      "No matching top-level source frame. Select a corresponding destination frame.",
    );
  const root = found.get(rootId)!;
  const fmt = (n?: number) => n == null ? "?" : String(Math.round(n * 100) / 100);
  const label = (path: string) => path.split("/").slice(1).map((part) => {
    const index = part.lastIndexOf(":");
    if (index < 0) return part;
    const n = Number(part.slice(index + 1));
    return decodeURIComponent(part.slice(0, index)) + (n ? ` [${n + 1}]` : "");
  }).join(" / ") || root.name;
  const differs = (a?: number, b?: number, tolerance = 1) =>
    a != null && b != null && Math.abs(a - b) > tolerance;
  const stack = [{ id: rootId, path: "" }],
    seen = new Set<string>(),
    diffs: string[] = [];
  const paths = new ComparisonPaths();
  let missing = 0,
    changed = 0,
    total = 0;
  while (stack.length) {
    const { id, path } = stack.pop()!;
    if (seen.has(id)) continue;
    seen.add(id);
    const s = found.get(id);
    if (!s) continue;
    total++;
    const m = matches.get(path);
    if (!m) {
      missing++;
      if (diffs.length < 40) diffs.push("Missing: " + label(path));
    } else {
      matches.delete(path);
      const issues = [];
      if (differs(s.width, m.width) || differs(s.height, m.height))
        issues.push(`size ${fmt(s.width)}×${fmt(s.height)} → ${fmt(m.width)}×${fmt(m.height)}`);
      const x = s.x != null && root.x != null ? s.x - root.x : undefined;
      const y = s.y != null && root.y != null ? s.y - root.y : undefined;
      if (differs(x, m.x) || differs(y, m.y))
        issues.push(`position (${fmt(x)}, ${fmt(y)}) → (${fmt(m.x)}, ${fmt(m.y)})`);
      if (m.angle != null) {
        const d = m.angle - s.angle;
        const degrees = Math.atan2(Math.sin(d), Math.cos(d)) * 180 / Math.PI;
        if (Math.abs(degrees) > 0.1) issues.push(`rotation ${fmt(degrees)}°`);
      }
      if (m.visible != null && m.visible !== s.visible) issues.push("visibility");
      if (differs(s.opacity, m.opacity, 1 / 255)) issues.push("layer opacity");
      if (s.fillType && m.fillType && s.fillType !== m.fillType)
        issues.push(`paint ${s.fillType} → ${m.fillType}`);
      else if (s.fillType === "SOLID") {
        if (m.color && s.color !== m.color.toLowerCase()) issues.push(`paint ${s.color} → ${m.color}`);
        if (differs(s.fillOpacity, m.fillOpacity, 1 / 255)) issues.push("fill opacity");
      }
      if (m.missingFont) issues.push("missing font");
      if (m.overflow) issues.push("possible text overflow: " + m.overflow);
      if (issues.length) {
        changed++;
        if (diffs.length < 40) diffs.push(label(path) + ": " + issues.join(", "));
      }
    }
    const names = new Map<string, number>(),
      explicit = s.children ?? [],
      children = new Set(explicit);
    for (const child of childLists?.get(id) ?? []) children.add(child);
    for (const child of children) {
      const c = found.get(child);
      if (!c) continue;
      stack.push({ id: c.id, path: paths.child(path, c.name, names) });
    }
    if ((total & 2047) === 0) {
      signal.throwIfAborted();
      await new Promise((r) => setTimeout(r, 0));
    }
  }
  for (const path of matches.keys()) {
    if (diffs.length >= 40) break;
    diffs.push("Destination only: " + label(path));
  }
  const omitted = missing + changed + matches.size - diffs.length;
  if (omitted) diffs.push(`… ${omitted} more affected layers`);
  if (root.name !== name) diffs.unshift(`Matched the only source root: ${root.name} → ${name}`);
  return (
    `${total} source layers · ${missing} missing · ${matches.size} destination-only · ${changed} difference${changed === 1 ? "" : "s"}\n` +
    diffs.join("\n")
  );
}
