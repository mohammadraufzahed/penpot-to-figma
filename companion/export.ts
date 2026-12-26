import type {
  Fill,
  Gradient,
  ImageData,
  Shape,
  Text,
  TextRange,
} from "@penpot/plugin-types";
import { applyToPoint, rotation } from "../src/shared/convert/matrix";
import {
  ROOT_FRAME_ID,
  type PenpotFill,
  type PenpotShape,
} from "../src/shared/penpot";
import { checkImage, limit, type Reply } from "./bridge";
import { readItem, readLayout } from "./layout";

// SDK paints and their nested values can be live proxies, not structured-cloneable objects.
function gradient(g?: Gradient) {
  if (!g) return;
  const { type, startX, startY, endX, endY, width } = g;
  return {
    type,
    startX,
    startY,
    endX,
    endY,
    width,
    stops: g.stops.map(({ color, opacity, offset }) => ({
      color,
      opacity,
      offset,
    })),
  };
}

function geometry(node: Shape) {
  const { center, width, height, rotation: angle = 0, flipX, flipY } = node;
  const x = center.x - width / 2,
    y = center.y - height / 2;
  const transform = rotation(angle);
  const points = [
    [-1, -1],
    [1, -1],
    [1, 1],
    [-1, 1],
  ].map(([u, v]) => {
    const p = applyToPoint(
      transform,
      ((flipX ? -u : u) * width) / 2,
      ((flipY ? -v : v) * height) / 2,
    );
    return { x: center.x + p.x, y: center.y + p.y };
  });
  return {
    x,
    y,
    width,
    height,
    flipX,
    flipY,
    rotation: angle,
    transform,
    transformInverse: rotation(-angle),
    selrect: {
      x,
      y,
      width,
      height,
      x1: x,
      y1: y,
      x2: x + width,
      y2: y + height,
    },
    points,
  };
}

function selection() {
  const nodes = penpot.selection;
  if (!nodes.length)
    throw new Error("Select one or more layers on the canvas first.");
  if (nodes.length > limit.layers)
    throw new Error(`Select at most ${limit.layers} layers.`);
  const selected = new Set(nodes.map((node) => node.id));
  // A selected child under a selected board is already exported with that board.
  const roots = nodes.filter((node) => {
    let depth = 0;
    for (
      let parent = node.parent;
      parent && parent.id !== ROOT_FRAME_ID;
      parent = parent.parent
    ) {
      if (selected.has(parent.id)) return false;
      if (++depth > limit.depth)
        throw new Error("Selection is nested too deeply.");
    }
    return true;
  });
  // parentIndex is the stored index, even when naturalChildOrdering is enabled.
  const order = new Map(roots.map((n) => {
    const parent = n.parent;
    return [n.id, parent?.type === "board" && parent.flex ? -n.parentIndex : n.parentIndex];
  }));
  return roots.sort((a, b) => order.get(a.id)! - order.get(b.id)!);
}

export async function* exportSelection(): AsyncGenerator<Reply> {
  const page = penpot.currentPage;
  if (!page) throw new Error("Open a Penpot page first.");
  await penpot.waitForLayoutUpdate?.();
  if (penpot.currentPage?.id !== page.id) throw new Error("Page changed. Export again.");
  const roots = selection();
  yield {
    type: "page",
    name: penpot.currentFile?.name || "Selection",
    page: page.name,
    roots: roots.map((n) => n.id),
  };
  const warnings = new Set<string>();
  const media = new Map<string, ImageData>();
  function image(data?: ImageData) {
    if (!data) return;
    const { id, name, width, height, mtype, keepAspectRatio } = data;
    media.set(id, data);
    if (media.size > limit.images)
      throw new Error(`Select at most ${limit.images} different images.`);
    return { id, name, width, height, mtype, keepAspectRatio };
  }
  function paints(fills: Fill[] | "mixed"): PenpotFill[] {
    if (fills === "mixed") return [];
    return (fills ?? []).map((f) => ({
      fillColor: f.fillColor,
      fillOpacity: f.fillOpacity,
      fillColorGradient: gradient(f.fillColorGradient),
      fillImage: image(f.fillImage),
    }));
  }

  let runs = 0;
  function textContent(node: Text) {
    const value = node.characters;
    if (value.length > 100000)
      throw new Error("Split text layers longer than 100,000 characters.");
    function style(r: Text | TextRange) {
      const {
        fontId,
        fontVariantId,
        fontFamily,
        fontStyle,
        fontSize,
        fontWeight,
        letterSpacing,
        lineHeight,
        textDecoration,
        textTransform,
        direction,
        align,
        fills,
      } = r;
      return {
        fontId,
        fontVariantId,
        fontFamily,
        fontStyle,
        fontSize,
        fontWeight,
        letterSpacing,
        lineHeight,
        textDecoration,
        textTransform,
        textDirection: direction,
        textAlign: align,
        fills,
      };
    }
    const whole = style(node);
    const mixed = Object.values(whole).includes("mixed");
    let offset = 0;
    const paragraphs = value.split("\n").map((line) => {
      const children: object[] = [];
      let align = whole.textAlign;
      // Bisect only mixed ranges; never query the SDK once per character on uniform text.
      function add(start: number, end: number) {
        if (++runs > limit.textRuns)
          throw new Error("Too many text styles. Split the selection.");
        const current =
          mixed && end > start ? style(node.getRange(start, end)) : whole;
        if (end - start > 1 && Object.values(current).includes("mixed")) {
          let mid = Math.floor((start + end) / 2);
          // Penpot ranges are UTF-16 offsets. Never split a surrogate pair.
          if (value.charCodeAt(mid) >= 0xdc00 && value.charCodeAt(mid) <= 0xdfff) mid++;
          if (mid < end) {
            add(start, mid);
            add(mid, end);
            return;
          }
        }
        if (align === "mixed") align = current.textAlign;
        const span = Object.fromEntries(
          Object.entries(current).filter(([, v]) => v != null && v !== "mixed"),
        );
        children.push({
          ...span,
          text: value.slice(start, end),
          fills: paints(current.fills),
        });
      }
      add(offset, offset + line.length);
      offset += line.length + 1;
      return {
        type: "paragraph",
        textAlign: align === "mixed" ? undefined : align,
        children,
      };
    });
    return {
      type: "root",
      verticalAlign: node.verticalAlign ?? "top",
      children: [{ type: "paragraph-set", children: paragraphs }],
    };
  }

  let count = 0,
    bytes = 0;
  const stack = roots
    .reverse()
    .map((node) => ({
      node,
      parentId: ROOT_FRAME_ID,
      frameId: ROOT_FRAME_ID,
      depth: 0,
    }));
  let shapes: PenpotShape[] = [];
  let batchSize = 0;
  while (stack.length) {
    if (penpot.currentPage?.id !== page.id)
      throw new Error("Page changed. Export again.");
    const { node, parentId, frameId, depth } = stack.pop()!;
    if (++count > limit.layers || depth >= limit.depth)
      throw new Error(
        "Selection exceeds 2,500 layers or 64 levels. Split the selection.",
      );
    const { id, name } = node;
    const type = (
      {
        board: "frame",
        group: "group",
        rectangle: "rect",
        ellipse: "circle",
        text: "text",
        path: "path",
        boolean: "path",
        image: "rect",
        "svg-raw": "rect",
      } as const
    )[node.type];
    const shape: PenpotShape = {
      id,
      parentId,
      frameId,
      name,
      type,
      ...geometry(node),
      hidden: node.hidden,
      blocked: node.blocked,
      opacity: node.opacity ?? 1,
      blendMode: node.blendMode,
      constraintsH: node.constraintsHorizontal,
      constraintsV: node.constraintsVertical,
      proportionLock: node.proportionLock,
      exports: node.exports?.map(({ type, scale, suffix }) => ({ type, scale, suffix })),
      shadow: node.shadows?.map(({ id, style, offsetX, offsetY, blur, spread, hidden, color }) => ({
        id, style, offsetX, offsetY, blur, spread, hidden,
        color: color && { color: color.color, opacity: color.opacity },
      })),
      fills: paints(node.fills),
      strokes: (node.strokes ?? []).map((s) => ({
        strokeColor: s.strokeColor,
        strokeOpacity: s.strokeOpacity,
        strokeStyle: s.strokeStyle,
        strokeWidth: s.strokeWidth,
        ...(s.strokeWidthType === "multiple" && {
          strokePerSide: true,
          strokeWidthTop: s.strokeWidthTop,
          strokeWidthRight: s.strokeWidthRight,
          strokeWidthBottom: s.strokeWidthBottom,
          strokeWidthLeft: s.strokeWidthLeft,
        }),
        strokeAlignment: s.strokeAlignment,
        strokeCapStart: s.strokeCapStart,
        strokeCapEnd: s.strokeCapEnd,
        strokeColorGradient: gradient(s.strokeColorGradient),
        strokeImage: image(s.strokeImage),
      })),
      r1: node.borderRadiusTopLeft,
      r2: node.borderRadiusTopRight,
      r3: node.borderRadiusBottomRight,
      r4: node.borderRadiusBottomLeft,
    };
    const { blur, backgroundBlur } = node;
    if (blur) shape.blur = { id: blur.id, value: blur.value, hidden: blur.hidden, type: "layer-blur" };
    if (backgroundBlur) shape.backgroundBlur = { id: backgroundBlur.id,
      value: backgroundBlur.value, hidden: backgroundBlur.hidden, type: "background-blur" };
    if (depth) readItem(node, shape);
    if (node.type === "board" || node.type === "group") {
      const children = node.children;
      if (count + children.length + stack.length > limit.layers)
        throw new Error("Selection exceeds 2,500 layers.");
      if (node.type === "board") {
        shape.showContent = !node.clipContent;
        shape.hideInViewer = !node.showInViewMode;
        readLayout(node, shape, children);
      } else shape.maskedGroup = node.isMask();
      shape.shapes = children.map((child) => child.id);
      for (let i = children.length - 1; i >= 0; i--) {
        stack.push({
          node: children[i],
          parentId: id,
          frameId: type === "frame" ? id : frameId,
          depth: depth + 1,
        });
      }
    } else if (node.type === "text") {
      shape.content = textContent(node);
      shape.growType = node.growType;
    } else if (node.type === "path" || node.type === "boolean") {
      if (node.type === "boolean")
        warnings.add("Boolean results exported as editable paths.");
      const segments = node.commands;
      if (segments.length > 20000)
        throw new Error("Split paths with more than 20,000 segments.");
      // The SDK returns absolute, normalized move/line/curve/close segments.
      shape.content = segments.map(({ command, params }) => {
        if (
          command !== "move-to" &&
          command !== "line-to" &&
          command !== "curve-to" &&
          command !== "close-path"
        ) {
          throw new Error(`${name}: unsupported path command ${command}.`);
        }
        return { command, params: params ?? {} };
      });
    } else if (
      node.type === "svg-raw" ||
      (node.type === "image" && !shape.fills?.some((f) => f.fillImage))
    ) {
      if (node.width * node.height > 16000000 || media.size >= limit.images)
        throw new Error("Reduce the size or count of raster layers.");
      warnings.add("Raw SVG or legacy images rendered as PNG.");
      const { width, height } = node;
      const ref = image({
        id,
        name,
        width,
        height,
        mtype: "image/png",
        data: () => node.export({ type: "png", scale: 1 }),
      });
      shape.fills = [{ fillImage: ref, fillOpacity: 1 }];
      shape.strokes = [];
      // These effects are already baked into the exported bitmap.
      shape.shadow = shape.blur = shape.backgroundBlur = undefined;
      shape.opacity = 1;
    }
    const size = JSON.stringify(shape).length;
    if (size > limit.layer)
      throw new Error(`${name}: layer is too large. Split the selection.`);
    if (batchSize + size > limit.layer || shapes.length === limit.batch) {
      yield { type: "shapes", shapes };
      shapes = [];
      batchSize = 0;
    }
    batchSize += size;
    shapes.push(shape);
  }
  if (shapes.length) yield { type: "shapes", shapes };
  for (const [id, data] of media) {
    const payload = await data.data();
    if (!payload.length)
      throw new Error(`Cannot read image: ${data.name || id}.`);
    bytes = checkImage(payload, bytes);
    const contentType =
      data.mtype ||
      (payload[0] === 0xff
        ? "image/jpeg"
        : payload[0] === 0x89
          ? "image/png"
          : "");
    yield {
      type: "media",
      image: { ids: [id], name: data.name || id, contentType, bytes: payload },
      width: data.width,
      height: data.height,
    };
  }
  yield { type: "done", count, warnings: [...warnings] };
}
