import type { Layer } from "../shared/preview";
import type { PenpotGradient } from "../shared/penpot";
export type PreviewContext =
  CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
function paint(
  c: PreviewContext,
  s: Pick<Layer, "x" | "y" | "width" | "height">,
  color: string | undefined,
  g?: PenpotGradient,
) {
  if (!g) return color ?? "transparent";
  const x = s.x + s.width * g.startX,
    y = s.y + s.height * g.startY,
    ex = s.x + s.width * g.endX,
    ey = s.y + s.height * g.endY;
  const grad =
    g.type === "radial"
      ? c.createRadialGradient(x, y, 0, x, y, Math.hypot(ex - x, ey - y))
      : c.createLinearGradient(x, y, ex, ey);
  for (const stop of g.stops) {
    if (!Number.isFinite(stop.offset)) continue;
    try {
      grad.addColorStop(
        Math.max(0, Math.min(1, stop.offset)),
        stop.opacity !== undefined && /^#[a-f\d]{6}$/i.test(stop.color)
          ? stop.color +
              Math.round(Math.max(0, Math.min(1, stop.opacity)) * 255)
                .toString(16)
                .padStart(2, "0")
          : stop.color,
      );
    } catch {
      /* Ignore invalid archive colours. */
    }
  }
  return grad;
}
export function drawLayer(
  c: PreviewContext,
  s: Layer,
  image: (id: string) => ImageBitmap | undefined,
  paths: Map<string, Path2D>,
) {
  if (!s.opacity || (!s.image && !s.fills?.length && !s.strokes?.length && s.type !== "text")) return;
  // Penpot vector commands already use world coordinates.
  const geo = !s.path && s.geometry;
  const box = geo ? { x: 0, y: 0, width: geo.width, height: geo.height } : s;
  const { x, y, width: w, height: h } = box;
  if (w < 0 || h < 0) return;
  let p = paths.get(s.id);
  if (!p) {
    p = new Path2D(s.path ?? "");
    if (!s.path) {
      if (s.type === "circle")
        p.ellipse(x + w / 2, y + h / 2, w / 2, h / 2, 0, 0, Math.PI * 2);
      else p.rect(x, y, w, h);
    }
    if (s.path) paths.set(s.id, p);
  }
  c.save();
  if (geo) {
    const m = geo.world;
    c.transform(m.a, m.b, m.c, m.d, m.e, m.f);
  }
  const bitmap = (id: string) => {
    const img = image(id);
    if (img) {
      c.save();
      c.clip(p!);
      c.drawImage(img, x, y, w, h);
      c.restore();
    }
  };
  function fill() {
    if (s.type === "text") {
      c.font = `${s.size}px ${JSON.stringify(s.font ?? "sans-serif")}`;
      c.textBaseline = "top";
      for (const [i, line] of (s.text ?? "").split("\n").entries())
        if (w > 0) c.fillText(line, x, y + i * s.size * 1.2, w);
    } else c.fill(p!);
  }
  if (!s.fills?.length && s.type === "text") {
    c.globalAlpha = s.opacity;
    c.fillStyle = "#252525";
    fill();
  }
  for (let i = (s.fills?.length ?? 0) - 1; i >= 0; i--) {
    const f = s.fills![i];
    c.globalAlpha = s.opacity * (f.fillOpacity ?? 1);
    if (f.fillImage) bitmap(f.fillImage.id);
    else {
      c.fillStyle = paint(c, box, f.fillColor, f.fillColorGradient);
      fill();
    }
  }
  if (s.image) {
    c.globalAlpha = s.opacity;
    bitmap(s.image);
  }
  for (const a of s.strokes ?? []) {
    if (a.strokeStyle === "none" || a.strokeWidth === 0) continue;
    c.globalAlpha = s.opacity * (a.strokeOpacity ?? 1);
    c.lineWidth = a.strokeWidth ?? 1;
    c.strokeStyle = paint(c, box, a.strokeColor, a.strokeColorGradient);
    c.stroke(p);
  }
  c.restore();
}
