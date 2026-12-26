import svgpath from "svgpath";
import { applyToPoint, invert } from "../shared/convert/matrix";
import { parseFontWeight } from "../shared/convert/text";

export const hex = (c: RGB) =>
  "#" +
  [c.r, c.g, c.b]
    .map((n) =>
      Math.round(n * 255)
        .toString(16)
        .padStart(2, "0"),
    )
    .join("");
export function geometry(n: SceneNode) {
  const [[a, c, e], [b, d, f]] = n.absoluteTransform,
    { width, height } = n;
  const world = { a, b, c, d, e, f },
    transform = { a, b, c, d, e: 0, f: 0 };
  const transformInverse = invert(transform);
  if (!transformInverse) throw Error(`Non-invertible transform on ${n.name}`);
  const x = e + ((a - 1) * width + c * height) / 2,
    y = f + (b * width + (d - 1) * height) / 2;
  return {
    x,
    y,
    width,
    height,
    rotation: (Math.atan2(b, a) * 180) / Math.PI,
    transform,
    transformInverse,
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
    points: [
      [0, 0],
      [width, 0],
      [width, height],
      [0, height],
    ].map(([x, y]) => applyToPoint(world, x, y)),
  };
}
export function pathContent(
  paths: readonly VectorPath[],
  [[a, c, e], [b, d, f]]: Transform,
) {
  const out: Array<{ command: string; params: Record<string, number> }> = [];
  for (const path of paths)
    svgpath(path.data)
      .abs()
      .unshort()
      .unarc()
      .matrix([a, b, c, d, e, f])
      .iterate((s, _i, x, y) => {
        const [cmd, ...args] = s;
        const v = args as number[];
        if (cmd === "M" || cmd === "L" || cmd === "H" || cmd === "V")
          out.push({
            command: cmd === "M" ? "move-to" : "line-to",
            params: {
              x: cmd === "V" ? x : v[0],
              y: cmd === "H" ? y : cmd === "V" ? v[0] : v[1],
            },
          });
        else if (cmd === "C" || cmd === "Q") {
          const q = cmd === "Q",
            ex = v[q ? 2 : 4],
            ey = v[q ? 3 : 5];
          out.push({
            command: "curve-to",
            params: {
              x: ex,
              y: ey,
              c1x: q ? (x + 2 * v[0]) / 3 : v[0],
              c1y: q ? (y + 2 * v[1]) / 3 : v[1],
              c2x: q ? (ex + 2 * v[0]) / 3 : v[2],
              c2y: q ? (ey + 2 * v[1]) / 3 : v[3],
            },
          });
        } else if (cmd.toUpperCase() === "Z")
          out.push({ command: "close-path", params: {} });
      });
  return out;
}
type Images = ReadonlyMap<string, { width: number; height: number; mtype: string }>;
export function paint(
  p: Paint,
  key: "fill" | "stroke",
  id: (s: string) => string,
  images?: Images,
) {
  const result: Record<string, unknown> = {
    [key + "Opacity"]: p.visible === false ? 0 : (p.opacity ?? 1),
  };
  if (p.type === "SOLID") result[key + "Color"] = hex(p.color);
  else if (p.type === "IMAGE" && p.imageHash)
    result[key + "Image"] = {
      id: id(p.imageHash), name: p.imageHash, ...images?.get(p.imageHash),
      keepAspectRatio: p.scaleMode !== "CROP",
    };
  else if ("gradientStops" in p) {
    const [[a, c, e], [b, d, f]] = p.gradientTransform;
    const inv = invert({ a, b, c, d, e, f });
    if (!inv) throw Error("Cannot export a gradient with a singular transform.");
    const s = applyToPoint(inv, 0, 0.5),
      t = applyToPoint(inv, 1, 0.5),
      u = applyToPoint(inv, 0, 1);
    result[key + "ColorGradient"] = {
      type: p.type === "GRADIENT_LINEAR" ? "linear" : "radial",
      startX: s.x,
      startY: s.y,
      endX: t.x,
      endY: t.y,
      width:
        (2 * Math.hypot(u.x - s.x, u.y - s.y)) /
        (Math.hypot(t.x - s.x, t.y - s.y) || 1),
      stops: p.gradientStops.map((v) => ({
        color: hex(v.color),
        opacity: v.color.a,
        offset: v.position,
      })),
    };
  }
  return result;
}
export function typography(r: Pick<TextStyle, "fontName" | "fontSize" | "lineHeight" | "letterSpacing" | "textCase"> & { fontWeight?: number }) {
  const italic = /italic|oblique/i.test(r.fontName.style);
  const weight = r.fontWeight ?? parseFontWeight(r.fontName.style.replace(/italic|oblique/i, "")) ?? 400;
  return {
    fontFamily: r.fontName.family,
    fontId: r.fontName.family === "Source Sans Pro" ? "sourcesanspro" : `gfont-${r.fontName.family.toLowerCase().replace(/\s+/g, "-")}`,
    fontVariantId: weight === 400 ? (italic ? "italic" : "regular") : `${weight}${italic ? "italic" : ""}`,
    fontStyle: italic ? "italic" : "normal",
    fontWeight: String(weight),
    fontSize: String(r.fontSize),
    lineHeight: r.lineHeight.unit === "AUTO" ? "1.2" : String(
      r.lineHeight.value / (r.lineHeight.unit === "PIXELS" ? r.fontSize : 100),
    ),
    letterSpacing: String(r.letterSpacing.value *
      (r.letterSpacing.unit === "PERCENT" ? r.fontSize / 100 : 1)),
    textTransform: r.textCase === "UPPER" ? "uppercase" : r.textCase === "LOWER" ? "lowercase" : r.textCase === "TITLE" ? "capitalize" : "none",
  };
}

export function textContent(
  n: TextNode,
  id: (s: string) => string,
  file: string,
  images?: Images,
  styles?: ReadonlySet<string>,
) {
  const para = () => ({
    type: "paragraph",
    textAlign: n.textAlignHorizontal === "JUSTIFIED" ? "justify" : n.textAlignHorizontal.toLowerCase(),
    textDirection: undefined as "rtl" | "ltr" | undefined,
    children: [] as object[],
  });
  let current = para();
  const paragraphs: (typeof current)[] = [];
  for (const r of n.getStyledTextSegments([
    "fontName",
    "fontSize",
    "fontWeight",
    "lineHeight",
    "letterSpacing",
    "fills",
    "textDecoration",
    "textCase",
    "textStyleId",
  ])) {
    const linked = r.textStyleId && (!styles || styles.has(r.textStyleId));
    const style = {
      ...typography(r),
      textDecoration:
        r.textDecoration === "STRIKETHROUGH"
          ? "line-through"
          : r.textDecoration.toLowerCase(),
      typographyRefFile: linked ? file : undefined,
      typographyRefId: linked ? id(r.textStyleId) : undefined,
      fills: r.fills.map((p) => paint(p, "fill", id, images))
        .filter((p) => p.fillColor || p.fillImage || p.fillColorGradient),
    };
    const lines = r.characters.split("\n");
    for (let i = 0; i < lines.length; i++) {
      if (i) {
        paragraphs.push(current);
        current = para();
      }
      // Figma exposes no paragraph direction. Use the first strong character across styled runs.
      if (!current.textDirection) {
        const strong = lines[i].match(/[\p{L}\u200e\u200f]/u)?.[0];
        if (strong) current.textDirection = /[\u0590-\u08ff\u200f\ufb1d-\ufdff\ufe70-\ufeff]/.test(strong) ? "rtl" : "ltr";
      }
      current.children.push({ ...style, text: lines[i] });
    }
  }
  if (!current.children.length) current.children.push({ text: "" });
  paragraphs.push(current);
  return {
    type: "root",
    verticalAlign: n.textAlignVertical.toLowerCase(),
    children: [{ type: "paragraph-set", children: paragraphs }],
  };
}
