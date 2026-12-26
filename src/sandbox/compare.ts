import { ComparisonPaths, type ComparedLayer } from "../shared/comparison";
import { rgbToHex } from "../shared/convert/color";

// Figma exposes no measured line count. Report evidence, not the truncation setting alone.
function overflowRisk(node: TextNode, characters: string) {
  if (!characters) return;
  let lines = 1;
  for (let i = 0; i < characters.length; i++) if (characters[i] === "\n") lines++;
  if (node.textTruncation === "ENDING" && node.maxLines && lines > node.maxLines)
    return `${lines} explicit lines exceed the ${node.maxLines}-line limit`;
  if (node.textAutoResize !== "NONE" && node.textAutoResize !== "TRUNCATE") return;
  const line = node.lineHeight;
  if (line !== figma.mixed) {
    const height = line.unit === "PIXELS" ? line.value
      : line.unit === "PERCENT" && typeof node.fontSize === "number"
        ? node.fontSize * line.value / 100 : 0;
    if (lines * height > node.height + 1) return "line heights exceed the text box";
  }
  if (!node.effects.length && !node.strokes.length && !node.rotation) {
    const ink = node.absoluteRenderBounds, box = node.absoluteBoundingBox;
    if (ink && box && (ink.width > box.width + 1 || ink.height > box.height + 1))
      return "rendered text exceeds the text box";
  }
}

interface CompareRequest {
  type: string;
  session: string;
  layer?: boolean;
}
export async function handleCompare(message: CompareRequest) {
  if (message.type !== "compare:render") return;
  const selection = figma.currentPage.selection;
  if (selection.length !== 1)
    throw new Error("Select one frame or layer in Figma to compare.");
  const root = selection[0],
    rect =
      ("absoluteRenderBounds" in root && root.absoluteRenderBounds) ||
      root.absoluteBoundingBox;
  if (!rect || !(rect.width > 0 && rect.height > 0))
    throw new Error("Selected layer has no visible bounds.");
  const scale = Math.min(1, 2048 / Math.max(rect.width, rect.height));
  const bytes = await root.exportAsync({
    format: "PNG",
    constraint: { type: "SCALE", value: scale },
  });
  const layers: ComparedLayer[] = [];
  if (message.layer) {
    const origin = root.absoluteTransform;
    const queue = [{ node: root, path: "" }];
    const paths = new ComparisonPaths();
    let last = Date.now();
    while (queue.length) {
      const { node, path } = queue.pop()!;
      const fills = "fills" in node ? node.fills : undefined;
      const paint = Array.isArray(fills) ? fills.find((p) => p.visible !== false) : undefined;
      const transform = node.absoluteTransform;
      const text = node.type === "TEXT" ? node.characters : "";
      layers.push({
        path,
        type: node.type,
        width: node.width,
        height: node.height,
        x: transform[0][2] - origin[0][2],
        y: transform[1][2] - origin[1][2],
        angle: Math.atan2(transform[1][0], transform[0][0]),
        visible: node.visible,
        opacity: "opacity" in node ? node.opacity : undefined,
        fillType: paint?.type.startsWith("GRADIENT") ? "GRADIENT"
          : paint?.type ?? (Array.isArray(fills) ? "NONE" : undefined),
        fillOpacity: paint ? (paint.opacity ?? 1) : undefined,
        color: paint?.type === "SOLID"
          ? rgbToHex(paint.color.r, paint.color.g, paint.color.b) : undefined,
        overflow: node.type === "TEXT" ? overflowRisk(node, text) : undefined,
        missingFont: (node.type === "TEXT" && node.hasMissingFont) || undefined,
        textLength:
          node.type === "TEXT" && node.textTruncation === "ENDING"
            ? text.length
            : undefined,
        maxLines:
          node.type === "TEXT" ? (node.maxLines ?? undefined) : undefined,
      });
      if ("children" in node) {
        const seen = new Map<string, number>(),
          kids = node.children;
        if (layers.length + queue.length + kids.length > 50000)
          throw Error("Geometry diagnostics exceed 50,000 layers. Select a smaller frame or disable diagnostics.");
        for (const child of kids) {
          queue.push({ node: child, path: paths.child(path, child.name, seen) });
        }
      }
      if (Date.now() - last > 15) {
        await new Promise((r) => setTimeout(r, 0));
        last = Date.now();
      }
    }
  }
  figma.ui.postMessage({
    type: "compare:rendered",
    session: message.session,
    bytes,
    width: rect.width,
    height: rect.height,
    name: root.name,
    scale,
    layers,
  });
}
