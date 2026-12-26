import type { PenpotShape, PenpotTrack } from "../shared/penpot";
import type { InspectionOptions } from "../shared/inspection";
import svgpath from "svgpath";
import { parts } from "./pluginData";
import {
  normalizePathSegments,
  segmentsToSvgPath,
} from "../shared/convert/path";
import {
  blendModeToFigma,
  constraintsToFigma,
  type Geometry,
} from "../shared/convert/transform";
import { invert } from "../shared/convert/matrix";
import { gradientToPaint } from "../shared/convert/paint";
import type { WarningCollector } from "../shared/convert/warnings";
import {
  applyEffects,
  resolveFills,
  applyStrokes,
  type ImageResolver,
} from "./paints";
import { createTextNode } from "./text";

export interface ShapeContext {
  inspection?: InspectionOptions;
  textStyles?: Map<string, TextStyle>;
  colorStyles?: Map<string, PaintStyle | string>;
  performanceMode?: boolean;
  native?: { avoided: number };
  resolveImage: ImageResolver;
  warnings: WarningCollector;
}

interface SvgElement {
  tag: string;
  attrs?: Record<string, string | number | Record<string, string>>;
  content?: (SvgElement | string)[];
}
type SvgShape = PenpotShape & {
  svgDefs?: Record<string, SvgElement>;
  svgViewbox?: { x: number; y: number; width: number; height: number };
  svgAttrs?: SvgElement["attrs"];
};

// Penpot stores CSS properties and SVG presentation attributes in camelCase.
function svgName(name: string) {
  if (name === "xlinkHref") return "xlink:href";
  if (
    /^(?:fill|stroke|stop|font|text|clip|color|flood|letter|word|dominant|alignment|shape|pointer|vector|mask|paint|mix)[A-Z]/.test(
      name,
    ) &&
    !/Units$|^maskContentUnits$|^textLength$/.test(name)
  ) {
    return name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
  }
  return name;
}

function xml(value: string) {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function serializeSvg(element: SvgElement | string): string {
  if (typeof element === "string") return xml(element);
  const { tag, attrs, content } = element;
  if (!/^[a-z][\w:.-]*$/i.test(tag) || /^(script|foreignObject)$/i.test(tag))
    throw new Error("Invalid SVG element");
  let result = `<${tag}`;
  for (const [key, value] of Object.entries(attrs ?? {})) {
    if (!/^[a-z][\w:.-]*$/i.test(key) || /^on/i.test(key) || value == null)
      continue;
    const text =
      typeof value === "object"
        ? Object.entries(value)
            .map(([k, v]) => `${svgName(k)}:${v}`)
            .join(";")
        : String(value);
    result += ` ${svgName(key)}="${xml(text)}"`;
  }
  return `${result}>${content?.map(serializeSvg).join("") ?? ""}</${tag}>`;
}

function svgDocument(shape: SvgShape, geo: Geometry, body: string) {
  const box = shape.svgViewbox;
  const width = geo.width || box?.width || 1;
  const height = geo.height || box?.height || 1;
  const viewBox =
    box && box.width && box.height
      ? `${box.x} ${box.y} ${box.width} ${box.height}`
      : `0 0 ${width} ${height}`;
  const defs = shape.svgDefs
    ? Object.values(shape.svgDefs).map(serializeSvg).join("")
    : "";
  return `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${width}" height="${height}" viewBox="${xml(viewBox)}" preserveAspectRatio="none">${defs ? `<defs>${defs}</defs>` : ""}${body}</svg>`;
}

function storeSvg(node: SceneNode, source: unknown) {
  let part = 0;
  for (const chunk of parts(JSON.stringify(source))) node.setPluginData(`penpotSvg${part++}`, chunk);
}

async function svgText(
  shape: SvgShape,
  content: SvgElement,
  geo: Geometry,
  ctx: ShapeContext,
) {
  const attrs = content.attrs ?? {};
  const css = typeof attrs.style === "object" ? attrs.style : {};
  const shorthand = /^(?:(\d+|bold)\s+)?([\d.]+)px\s+(.+)$/i.exec(
    css.font ?? "",
  );
  const box = shape.svgViewbox;
  const sx = geo.width && box?.width ? geo.width / box.width : 1;
  const sy = geo.height && box?.height ? geo.height / box.height : 1;
  const fontSize =
    (parseFloat(String(css.fontSize ?? shorthand?.[2] ?? attrs.fontSize)) ||
      16) * sy;
  const text = {
    ...shape,
    type: "text" as const,
    content: content.content?.join("") ?? "",
    growType: "auto-width" as const,
    fontFamily: String(
      css.fontFamily ?? shorthand?.[3] ?? attrs.fontFamily ?? "Inter",
    )
      .split(",")[0]
      .replace(/['"]/g, ""),
    fontWeight: String(
      css.fontWeight ?? shorthand?.[1] ?? attrs.fontWeight ?? "400",
    ),
    fontSize,
    letterSpacing:
      parseFloat(String(css.letterSpacing ?? attrs.letterSpacing)) * sx,
    fills: [{ fillColor: String(css.fill ?? attrs.fill ?? "#000") }],
  };
  const label = await createTextNode(text, ctx);
  const frame = figma.createFrame();
  frame.resize(Math.max(geo.width, 0.01), Math.max(geo.height, 0.01));
  frame.fills = [];
  frame.clipsContent = false;
  frame.appendChild(label);
  const anchor =
    attrs.textAnchor === "middle" ? 0.5 : attrs.textAnchor === "end" ? 1 : 0;
  label.x = (Number(attrs.x ?? 0) - (box?.x ?? 0)) * sx - label.width * anchor;
  // SVG y is a baseline. Figma exposes the line box but not glyph metrics.
  label.y = (Number(attrs.y ?? 0) - (box?.y ?? 0)) * sy - fontSize;
  return frame;
}

function rawSvg(shape: SvgShape, geo: Geometry, ctx: ShapeContext) {
  const content = shape.content as (SvgElement & { svg?: string }) | string;
  const source = typeof content === "string" ? content : content?.svg;
  if (source && shape.name !== "svg-node" && /^\s*</.test(source)) {
    return figma.createNodeFromSvg(
      /<svg[\s>]/i.test(source) ? source : svgDocument(shape, geo, source),
    );
  }
  // A linked svg-node is the same text already embedded in its parent's
  // <text> element. Keep it and definition-only subtrees addressable but inert.
  if (
    typeof content === "string" ||
    /^(defs|pattern|linearGradient|radialGradient|clipPath|mask|filter|symbol|marker|metadata|title|desc)$/.test(
      content?.tag,
    )
  ) {
    const node = figma.createFrame();
    node.visible = false;
    storeSvg(node, content);
    return node;
  }
  if (!content?.tag) throw new Error("No usable SVG markup");
  if (
    content.tag === "text" &&
    content.content?.every((item) => typeof item === "string") &&
    !content.attrs?.transform &&
    Number.isFinite(Number(content.attrs?.x ?? 0)) &&
    Number.isFinite(Number(content.attrs?.y ?? 0))
  ) {
    return svgText(shape, content, geo, ctx);
  }
  const body = serializeSvg(content);
  return figma.createNodeFromSvg(
    content.tag === "svg" && !shape.svgDefs
      ? body
      : svgDocument(shape, geo, body),
  );
}

function svgReference(shape: SvgShape, name: string) {
  if (!shape.svgDefs || !shape.svgAttrs?.[name]) return;
  const id = /^url\(\s*['"]?#([^'"\s)]+)['"]?\s*\)$/.exec(
    String(shape.svgAttrs[name]),
  )?.[1];
  return id ? shape.svgDefs[id] : undefined;
}

function svgFill(shape: SvgShape): Paint | null {
  const def = svgReference(shape, "fill");
  if (!def) return null;
  const attrs = def.attrs ?? {};
  if (def.tag === "pattern") {
    const child = def.content?.[0];
    if (!child || typeof child === "string") return null;
    const href = String(child.attrs?.xlinkHref ?? child.attrs?.href ?? "");
    const image =
      child.tag === "use" && href.startsWith("#")
        ? shape.svgDefs?.[href.slice(1)]
        : child;
    const data = String(image?.attrs?.xlinkHref ?? image?.attrs?.href ?? "");
    const header = /^data:image\/(?:png|jpe?g|gif);base64,/i.exec(data);
    if (!header) return null;
    const bytes = figma.base64Decode(data.slice(header[0].length));
    return {
      type: "IMAGE",
      scaleMode: "FILL",
      imageHash: figma.createImage(bytes).hash,
    };
  }
  if (def.tag !== "linearGradient" && def.tag !== "radialGradient") return null;
  const stops = [];
  for (const stop of def.content ?? []) {
    if (typeof stop === "string" || stop.tag !== "stop") continue;
    const a = stop.attrs ?? {};
    const css = typeof a.style === "object" ? a.style : undefined;
    stops.push({
      color: String(css?.stopColor ?? a.stopColor ?? "#000"),
      opacity: Number(css?.stopOpacity ?? a.stopOpacity ?? 1),
      offset: fraction(a.offset, 0),
    });
  }
  const radial = def.tag === "radialGradient";
  const box =
    attrs.gradientUnits === "userSpaceOnUse" ? shape.svgViewbox : undefined;
  const w = box?.width || 1,
    h = box?.height || 1;
  const x = box?.x ?? 0,
    y = box?.y ?? 0;
  const startX = fraction(radial ? attrs.cx : attrs.x1, radial ? 0.5 : 0, w, x);
  const startY = fraction(radial ? attrs.cy : attrs.y1, radial ? 0.5 : 0, h, y);
  const endX = radial
    ? startX + fraction(attrs.r, 0.5, w)
    : fraction(attrs.x2, 1, w, x);
  const endY = radial ? startY : fraction(attrs.y2, 0, h, y);
  const paint = gradientToPaint(
    {
      type: radial ? "radial" : "linear",
      startX,
      startY,
      endX,
      endY,
      width: 1,
      stops,
    },
    Number(shape.svgAttrs?.fillOpacity ?? 1),
  );
  if (paint && box) {
    // SVG user units are absolute; Figma's gradient input is node-relative.
    for (const row of paint.gradientTransform) {
      row[2] += row[0] * x + row[1] * y;
      row[0] *= w;
      row[1] *= h;
    }
  }
  return paint;
}

function fraction(value: unknown, fallback: number, size = 1, origin = 0) {
  if (value == null) return origin + fallback * size;
  const number = parseFloat(String(value));
  return String(value).endsWith("%") ? origin + (number / 100) * size : number;
}

function vectorPaths(shape: PenpotShape, geo: Geometry): VectorPath[] {
  const data =
    typeof shape.content === "string"
      ? shape.content
      : segmentsToSvgPath(normalizePathSegments(shape.content));
  const inverse = invert(geo.world);
  if (!data || !inverse) return [];
  const path = svgpath(data).abs().unshort().unarc();
  if (path.err) throw new Error(path.err);
  const { a, b, c, d, e, f } = inverse;
  const parts: string[] = [];
  path
    .matrix([a, b, c, d, e, f])
    .round(6)
    .iterate((segment, _, x, y) => {
      if (segment[0] === "H") parts.push(`L ${segment[1]} ${y}`);
      else if (segment[0] === "V") parts.push(`L ${x} ${segment[1]}`);
      else if (segment[0] !== "Z" || parts[parts.length - 1] !== "Z")
        parts.push(segment.join(" "));
    });
  const windingRule =
    !shape.fills?.length && !svgReference(shape, "fill")
      ? "NONE"
      : shape.svgAttrs?.fillRule === "evenodd"
        ? "EVENODD"
        : "NONZERO";
  return [{ data: parts.join(" "), windingRule }];
}

async function makeNode(
  shape: PenpotShape,
  ctx: ShapeContext,
  geo: Geometry,
  hasChildren: boolean,
): Promise<SceneNode> {
  switch (shape.type) {
    case "text":
      return createTextNode(shape, ctx);
    case "image":
    case "rect":
      return figma.createRectangle();
    case "circle":
      return figma.createEllipse();
    case "bool":
    case "path": {
      if (shape.type === "bool" && hasChildren) {
        const op = figma.createBooleanOperation();
        const operations = {
          union: "UNION",
          difference: "SUBTRACT",
          intersection: "INTERSECT",
          exclude: "EXCLUDE",
        } as const;
        op.booleanOperation = operations[shape.boolType ?? "union"];
        return op;
      }
      const paths = vectorPaths(shape, geo);
      if (!paths.length) throw new Error("No usable vector path");
      const vector = figma.createVector();
      try {
        vector.vectorPaths = paths;
        return vector;
      } catch (error) {
        vector.remove();
        throw error;
      }
    }
    case "svg-raw":
      return rawSvg(shape, geo, ctx);
    case "frame":
    case "group":
    case "component":
    case "instance":
      return figma.createFrame();
    default:
      throw new Error(`Unsupported shape type ${shape.type}`);
  }
}

function gridTracks(tracks: PenpotTrack[]): GridTrackSize[] {
  return tracks.map((track) => {
    if (track.type === "auto") return { type: "HUG" };
    if (track.type === "fixed")
      return { type: "FIXED", value: track.value ?? 0 };
    return { type: "FLEX", value: track.value ?? 1 };
  });
}

function applyLayout(frame: FrameNode | ComponentNode, shape: PenpotShape) {
  const horizontal = shape.layoutFlexDir?.startsWith("row");
  const { rowGap, columnGap } = shape.layoutGap ?? {};
  // Switching layoutMode can resize a populated frame before we can fix its axes.
  const { width, height } = frame;
  if (shape.layout === "grid") {
    const rows = shape.layoutGridRows;
    const columns = shape.layoutGridColumns;
    if (
      !rows?.length ||
      !columns?.length ||
      rows.some((t) => t.type === "percent") ||
      columns.some((t) => t.type === "percent")
    )
      return;
    frame.layoutMode = "GRID";
    frame.gridRowCount = rows.length;
    frame.gridColumnCount = columns.length;
    frame.gridRowSizes = gridTracks(rows);
    frame.gridColumnSizes = gridTracks(columns);
    frame.gridRowGap = rowGap ?? 0;
    frame.gridColumnGap = columnGap ?? 0;
  } else {
    frame.layoutMode = horizontal ? "HORIZONTAL" : "VERTICAL";
    frame.primaryAxisSizingMode = "FIXED";
    frame.counterAxisSizingMode = "FIXED";
  }
  if (frame.width !== width || frame.height !== height)
    frame.resize(width, height);
  const padding = shape.layoutPadding;
  if (padding) {
    frame.paddingTop = Math.max(0, padding.p1 ?? 0);
    frame.paddingRight = Math.max(0, padding.p2 ?? 0);
    frame.paddingBottom = Math.max(0, padding.p3 ?? 0);
    frame.paddingLeft = Math.max(0, padding.p4 ?? 0);
  }
  if (shape.layout === "grid") return;
  frame.itemSpacing = horizontal
    ? (columnGap ?? rowGap ?? 0)
    : (rowGap ?? columnGap ?? 0);
  if (shape.layoutWrapType === "wrap" && horizontal) {
    frame.layoutWrap = "WRAP";
    frame.counterAxisSpacing = rowGap ?? 0;
  }
  const align = { start: "MIN", center: "CENTER", end: "MAX" } as const;
  const justify = shape.layoutJustifyContent;
  frame.primaryAxisAlignItems =
    justify === "space-between" || justify === "space_between"
      ? "SPACE_BETWEEN"
      : (align[justify as keyof typeof align] ?? "MIN");
  frame.counterAxisAlignItems =
    align[shape.layoutAlignItems as keyof typeof align] ?? "MIN";
}

// Keep only children whose layout depends on the parent already being flex.
interface LayoutItem {
  node: SceneNode;
  absolute?: Transform;
  fillX: boolean;
  fillY: boolean;
}
const pendingLayout = new WeakMap<BaseNode, LayoutItem[]>();

function applyLayoutItem({ node, absolute, fillX, fillY }: LayoutItem) {
  if (!("layoutSizingHorizontal" in node)) return;
  if (absolute) {
    node.layoutPositioning = "ABSOLUTE";
    node.relativeTransform = absolute;
  } else {
    if (fillX) node.layoutSizingHorizontal = "FILL";
    if (fillY) node.layoutSizingVertical = "FILL";
  }
}

/** Enable auto-layout once, after the last child has been appended. */
export function finishLayout(node: SceneNode, shape: PenpotShape): void {
  if (
    shape.layout !== "flex" ||
    (node.type !== "FRAME" && node.type !== "COMPONENT")
  )
    return;
  const items = pendingLayout.get(node);
  pendingLayout.delete(node);
  applyLayout(node, shape);
  if (items) for (const item of items) applyLayoutItem(item);
  if (shape.layoutItemHSizing === "auto") node.layoutSizingHorizontal = "HUG";
  if (shape.layoutItemVSizing === "auto") node.layoutSizingVertical = "HUG";
}

function stageLayoutItem(
  node: SceneNode,
  parent: BaseNode,
  shape: PenpotShape,
  geo: Geometry,
) {
  const fillX = shape.layoutItemHSizing === "fill";
  const fillY = shape.layoutItemVSizing === "fill";
  if (!shape.layoutItemAbsolute && !fillX && !fillY) return;
  const { a, b, c, d, e, f } = geo.local;
  const item: LayoutItem = {
    node,
    fillX,
    fillY,
    absolute: shape.layoutItemAbsolute
      ? [
          [a, c, e],
          [b, d, f],
        ]
      : undefined,
  };
  const pending = pendingLayout.get(parent);
  if (pending) pending.push(item);
  else if ("layoutMode" in parent && parent.layoutMode !== "NONE")
    applyLayoutItem(item);
}

export function restoreLayout(
  node: SceneNode,
  parent: BaseNode,
  shape: PenpotShape,
  geo: Geometry,
) {
  if (pendingLayout.has(parent)) stageLayoutItem(node, parent, shape, geo);
  if (
    shape.layout !== "flex" ||
    !("layoutMode" in node) ||
    node.layoutMode !== "NONE"
  )
    return false;
  pendingLayout.set(node, []);
  return true;
}

function applyGeometry(
  node: SceneNode,
  shape: PenpotShape,
  geo: Geometry,
  fresh?: { avoided: number },
) {
  if (
    "resize" in node &&
    node.type !== "TEXT" &&
    node.type !== "BOOLEAN_OPERATION" &&
    (geo.width || geo.height)
  ) {
    if (fresh && geo.width === 100 && geo.height === 100) fresh.avoided++;
    else node.resize(Math.max(0.01, geo.width), Math.max(0.01, geo.height));
  }
  const { a, b, c, d, e, f } = geo.local;
  if (a === 1 && b === 0 && c === 0 && d === 1) {
    node.x = e;
    node.y = f;
  } else if ("relativeTransform" in node) {
    node.relativeTransform = [
      [a, c, e],
      [b, d, f],
    ];
  }
  if ("constraints" in node) {
    const constraints = constraintsToFigma(
      shape.constraintsH,
      shape.constraintsV,
    );
    if (
      fresh &&
      constraints.horizontal === "MIN" &&
      constraints.vertical === "MIN"
    )
      fresh.avoided++;
    else node.constraints = constraints;
  }
  if ("topLeftRadius" in node && shape.r1 !== undefined) {
    const r = shape.r1,
      tr = shape.r2 ?? r,
      br = shape.r3 ?? r,
      bl = shape.r4 ?? tr;
    if (fresh && r === tr && r === br && r === bl && "cornerRadius" in node) {
      if (r !== 0) node.cornerRadius = r;
      fresh.avoided += r === 0 ? 4 : 3;
    } else {
      node.topLeftRadius = r;
      node.topRightRadius = tr;
      node.bottomRightRadius = br;
      node.bottomLeftRadius = bl;
    }
  }
}

export async function createNodeForShape(
  shape: PenpotShape,
  ctx: ShapeContext,
  parent: BaseNode & ChildrenMixin,
  geo: Geometry,
  hasChildren: boolean,
  existing?: SceneNode,
): Promise<SceneNode> {
  const { warnings, resolveImage } = ctx;
  const node = existing ?? (await makeNode(shape, ctx, geo, hasChildren));
  // Defaults only hold for brand-new primitives, never inherited nodes, SVG or overrides.
  const fast = ctx.performanceMode ? ctx.native : undefined;
  const fresh =
    fast &&
    !existing &&
    (shape.type === "rect" ||
      shape.type === "circle" ||
      shape.type === "frame" ||
      shape.type === "group" ||
      shape.type === "image")
      ? fast
      : undefined;
  if ((fresh && parent.type !== "PAGE") || node.parent?.id !== parent.id)
    parent.appendChild(node);
  if (
    fast &&
    shape.type === "text" &&
    (!existing || existing.type === "TEXT") &&
    (existing || shape.name != null)
  )
    fast.avoided++;
  else node.name = shape.name ?? shape.type;
  if (shape.hidden || existing) node.visible = !shape.hidden;
  if (shape.blocked || shape.locked || existing)
    node.locked = Boolean(shape.blocked || shape.locked);
  try {
    if (existing && node.type === "TEXT")
      await createTextNode(shape, ctx, node);
    applyGeometry(node, shape, geo, fresh);
    if (
      (node.type === "FRAME" || node.type === "COMPONENT") &&
      shape.type !== "svg-raw"
    ) {
      node.clipsContent = shape.type === "frame" && !shape.showContent;
      if (
        shape.layout &&
        shape.layoutPadding &&
        Object.values(shape.layoutPadding).some((value) => value < 0)
      ) {
        warnings.add("Negative layout padding clamped to zero", shape);
      }
      if (shape.layout === "grid") applyLayout(node, shape);
      if (shape.layout === "flex") {
        if (existing && node.type !== "COMPONENT") applyLayout(node, shape);
        else if (hasChildren) pendingLayout.set(node, []);
      }
    }
    if (
      shape.layout === "grid" &&
      "layoutMode" in node &&
      node.layoutMode !== "GRID"
    )
      warnings.add("Grid imported with fixed child positions", shape);
    stageLayoutItem(node, parent, shape, geo);
  } catch (err) {
    warnings.add(`Layout of "${node.name}": ${String(err)}`, shape);
  }
  try {
    if (node.type !== "TEXT" && "fills" in node) {
      let fills = shape.fills ?? [];
      if (shape.type === "image" && !fills.some((fill) => fill.fillImage)) {
        if (shape.metadata?.id)
          fills = [...fills, { fillImage: { id: shape.metadata.id } }];
        else warnings.add(`Missing image reference for "${node.name}"`, shape);
      }
      const svg = shape as SvgShape;
      const paint = !fills.length && svg.svgDefs && svgFill(svg);
      if (paint) node.fills = [paint];
      else if (fills.length || shape.type !== "svg-raw" || !node.visible)
        node.fills = resolveFills(fills, 1, resolveImage, warnings, shape);
      if (
        svg.svgDefs &&
        shape.type !== "svg-raw" &&
        !paint &&
        Object.keys(svg.svgDefs).length
      ) {
        storeSvg(node, {
          attrs: shape.svgAttrs,
          defs: svg.svgDefs,
          viewBox: svg.svgViewbox,
        });
      }
      if (
        svg.svgDefs &&
        shape.type === "group" &&
        node.type === "FRAME" &&
        !existing
      ) {
        const clip = svgReference(svg, "clipPath") ?? svgReference(svg, "mask");
        if (clip?.content?.length) {
          const mask = figma.createNodeFromSvg(
            svgDocument(svg, geo, clip.content.map(serializeSvg).join("")),
          );
          node.appendChild(mask);
          mask.x = mask.y = 0;
          mask.isMask = true;
          mask.maskType = "ALPHA";
        }
      }
    }
    if (
      "strokes" in node &&
      (shape.type !== "svg-raw" || shape.strokes?.length)
    ) {
      if (fresh && !shape.strokes?.length) fresh.avoided++;
      else
        applyStrokes(
          node as SceneNode & { strokes: Paint[] },
          shape.strokes,
          1,
          resolveImage,
          warnings,
          shape,
        );
    }
  } catch (err) {
    warnings.add(`Paints of "${node.name}": ${String(err)}`, shape);
  }
  try {
    if (fresh && shape.opacity === 1) fresh.avoided++;
    else if ((existing || shape.opacity != null) && "opacity" in node)
      node.opacity = shape.opacity ?? 1;
    if (shape.blendMode && "blendMode" in node)
      node.blendMode = blendModeToFigma(shape.blendMode);
    if (shape.shadow || shape.blur || shape.backgroundBlur || existing)
      applyEffects(node, shape.shadow, shape.blur, warnings, shape);
    if (shape.exports?.length && "exportSettings" in node) {
      const settings: ExportSettings[] = [];
      for (const item of shape.exports) {
        const type = item.type?.toUpperCase();
        const format = type === "JPEG" ? "JPG" : type;
        const suffix = item.suffix ?? "";
        if (format === "PNG" || format === "JPG")
          settings.push({
            format,
            suffix,
            constraint: { type: "SCALE", value: item.scale ?? 1 },
          });
        else if (format === "SVG" || format === "PDF")
          settings.push({ format, suffix });
        else warnings.add(`Unsupported export format ${item.type}`, shape);
      }
      node.exportSettings = settings;
    }
  } catch (err) {
    warnings.add(`Appearance of "${node.name}": ${String(err)}`, shape);
  }
  return node;
}
