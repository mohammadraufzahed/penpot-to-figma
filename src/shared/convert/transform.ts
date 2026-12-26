import type { PenpotShape } from "../penpot";
import {
  IDENTITY,
  isIdentity,
  multiply,
  parseMatrix,
  rotation,
  type Mat3,
} from "./matrix";

export interface Geometry {
  width: number;
  height: number;
  world: Mat3;
  local: Mat3;
}

// Penpot stores selection boxes in page space and transforms around their centre.
// Figma stores unit axes in parent space and scale in width/height.
export function shapeGeometry(
  shape: PenpotShape,
  parentInverse: Mat3 = IDENTITY,
): Geometry {
  const x = shape.x ?? shape.selrect?.x ?? 0;
  const y = shape.y ?? shape.selrect?.y ?? 0;
  const w = shape.width ?? shape.selrect?.width ?? 0;
  const h = shape.height ?? shape.selrect?.height ?? 0;
  let m = parseMatrix(shape.transform);
  if (isIdentity(m) && shape.rotation) m = rotation(shape.rotation);
  const sx = Math.hypot(m.a, m.b) || 1;
  const sy = Math.hypot(m.c, m.d) || 1;
  const fx = shape.flipX ? -1 : 1;
  const fy = shape.flipY ? -1 : 1;
  const world = {
    a: (m.a * fx) / sx,
    b: (m.b * fx) / sx,
    c: (m.c * fy) / sy,
    d: (m.d * fy) / sy,
    e: x + w / 2 + m.e - (m.a * fx * w + m.c * fy * h) / 2,
    f: y + h / 2 + m.f - (m.b * fx * w + m.d * fy * h) / 2,
  };
  return {
    width: w * sx,
    height: h * sy,
    world,
    local: multiply(parentInverse, world),
  };
}

const blendModes = new Set([
  "NORMAL",
  "DARKEN",
  "MULTIPLY",
  "COLOR_BURN",
  "LIGHTEN",
  "SCREEN",
  "COLOR_DODGE",
  "OVERLAY",
  "SOFT_LIGHT",
  "HARD_LIGHT",
  "DIFFERENCE",
  "EXCLUSION",
  "HUE",
  "SATURATION",
  "COLOR",
  "LUMINOSITY",
  "PASS_THROUGH",
]);

export function blendModeToFigma(mode: string): BlendMode {
  if (mode === "darken-only") return "DARKEN";
  if (mode === "lighten-only") return "LIGHTEN";
  const normalized = mode.replace(/-/g, "_").toUpperCase();
  return blendModes.has(normalized) ? (normalized as BlendMode) : "NORMAL";
}

export function constraintsToFigma(
  horizontal: string | undefined,
  vertical: string | undefined,
) {
  const hMap: Record<string, "MIN" | "CENTER" | "MAX" | "STRETCH" | "SCALE"> = {
    left: "MIN",
    center: "CENTER",
    right: "MAX",
    leftright: "STRETCH",
    scale: "SCALE",
  };
  const vMap: Record<string, "MIN" | "CENTER" | "MAX" | "STRETCH" | "SCALE"> = {
    top: "MIN",
    center: "CENTER",
    bottom: "MAX",
    topbottom: "STRETCH",
    scale: "SCALE",
  };
  return {
    horizontal: hMap[horizontal ?? ""] ?? "MIN",
    vertical: vMap[vertical ?? ""] ?? "MIN",
  } as {
    horizontal: "MIN" | "CENTER" | "MAX" | "STRETCH" | "SCALE";
    vertical: "MIN" | "CENTER" | "MAX" | "STRETCH" | "SCALE";
  };
}
