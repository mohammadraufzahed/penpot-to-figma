import type { PenpotFill, PenpotGradient, PenpotStroke } from "../penpot";
import { parseHexColor } from "./color";

export type FigmaPaint = SolidPaint | GradientPaint | ImagePaint;

function stopsFromGradient(gradient: PenpotGradient): ColorStop[] {
  return (gradient.stops ?? []).map((stop) => {
    const color = parseHexColor(stop.color) ?? { r: 0, g: 0, b: 0, a: 1 };
    color.a *= stop.opacity ?? 1;
    return { position: Math.min(1, Math.max(0, stop.offset ?? 0)), color };
  });
}

/**
 * Penpot → Figma gradientTransform.
 *
 * Figma's gradientTransform maps node-local coordinates into a normalized
 * gradient space: linear gradients run from (0, 0.5) to (1, 0.5), radial
 * gradients are centered at (0.5, 0.5) with the edge at (1, 0.5).
 * (Verified against penpot-exporter-figma-plugin's calculateLinearGradient,
 * which inverts fill.gradientTransform and applies it to those normalized
 * points to recover Penpot's node-local start/end.)
 */
export function gradientTransform(
  kind: "linear" | "radial",
  startX: number,
  startY: number,
  endX: number,
  endY: number,
): Transform {
  const dx = endX - startX;
  const dy = endY - startY;
  const lengthSquared = dx * dx + dy * dy;
  if (lengthSquared < 1e-18)
    return [
      [1, 0, 0],
      [0, 1, 0],
    ];

  // Project onto the gradient axis and its perpendicular, then offset the start.
  const start = kind === "radial" ? 0.5 : 0;
  const factor = (1 - start) / lengthSquared;
  const a = dx * factor;
  const b = dy * factor;
  return [
    [a, b, start - a * startX - b * startY],
    [(startY - endY) * factor, a, 0.5 + b * startX - a * startY],
  ];
}

export function gradientToPaint(
  gradient: PenpotGradient,
  opacity: number,
): GradientPaint | null {
  const stops = stopsFromGradient(gradient);
  if (stops.length === 0) return null;
  const transform = gradientTransform(
    gradient.type === "radial" ? "radial" : "linear",
    gradient.startX ?? 0,
    gradient.startY ?? 0,
    gradient.endX ?? 1,
    gradient.endY ?? 0,
  );
  return {
    type: gradient.type === "radial" ? "GRADIENT_RADIAL" : "GRADIENT_LINEAR",
    gradientTransform: transform,
    gradientStops: stops,
    opacity,
    visible: true,
  };
}

/**
 * Convert a Penpot fill to a Figma paint.
 * Image fills require a resolved imageHash (handled by the importer).
 */
export function fillToPaint(
  fill: PenpotFill,
  opacity: number,
  imageHash?: string | null,
): FigmaPaint | null {
  const fillOpacity = (fill.fillOpacity ?? 1) * opacity;

  if (fill.fillColorGradient) {
    return gradientToPaint(fill.fillColorGradient, fillOpacity);
  }

  if (fill.fillImage) {
    if (!imageHash) return null;
    return {
      type: "IMAGE",
      imageHash,
      scaleMode: "FILL",
      opacity: fillOpacity,
      visible: true,
    };
  }

  if (fill.fillColor) {
    const color = parseHexColor(fill.fillColor);
    if (!color) return null;
    return {
      type: "SOLID",
      color: { r: color.r, g: color.g, b: color.b },
      opacity: fillOpacity * color.a,
      visible: true,
    };
  }

  return null;
}

export function strokeToPaint(
  stroke: PenpotStroke,
  opacity: number,
  imageHash?: string | null,
): FigmaPaint | null {
  const strokeOpacity = (stroke.strokeOpacity ?? 1) * opacity;

  if (stroke.strokeColorGradient) {
    return gradientToPaint(stroke.strokeColorGradient, strokeOpacity);
  }

  if (stroke.strokeImage) {
    if (!imageHash) return null;
    return {
      type: "IMAGE",
      imageHash,
      scaleMode: "FILL",
      opacity: strokeOpacity,
      visible: true,
    };
  }

  if (stroke.strokeColor) {
    const color = parseHexColor(stroke.strokeColor);
    if (!color) return null;
    return {
      type: "SOLID",
      color: { r: color.r, g: color.g, b: color.b },
      opacity: strokeOpacity * color.a,
      visible: true,
    };
  }

  return null;
}

export function isMarkerCap(cap: unknown): boolean {
  return (
    (typeof cap === "string" && cap.includes("marker")) ||
    cap === "line-arrow" ||
    cap === "triangle-arrow"
  );
}
