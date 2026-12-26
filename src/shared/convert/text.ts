import type { PenpotShape, PenpotTextContent, PenpotTextSpan } from "../penpot";

export interface TextRun {
  start: number;
  end: number;
  span: PenpotTextSpan;
}

export interface ParsedText {
  text: string;
  runs: TextRun[];
  paragraphs: Array<{ start: number; end: number; align?: string }>;
  verticalAlign?: PenpotTextContent["verticalAlign"];
}

/** Extract plain text + style runs from a Penpot text shape. */
export function parseTextShape(shape: PenpotShape): ParsedText {
  const content = shape.content as PenpotTextContent | undefined;
  if (content?.type !== "root") {
    const text =
      typeof shape.content === "string"
        ? shape.content
        : (shape.characters ?? "");
    return { text, runs: [], paragraphs: [] };
  }

  const textParts: string[] = [];
  const runs: TextRun[] = [];
  const paragraphs: ParsedText["paragraphs"] = [];
  let offset = 0;
  for (const set of content.children ?? []) {
    for (const { children, type, ...defaults } of set.children ?? []) {
      if (paragraphs.length) {
        textParts.push("\n");
        offset++;
      }
      const start = offset;
      const inherit = Object.keys(defaults).length > 0;
      const spans = children?.length ? children : [defaults];
      for (const span of spans) {
        const value = span.text ?? "";
        textParts.push(value);
        const end = offset + value.length;
        runs.push({
          start: offset,
          end,
          span: inherit && span !== defaults ? { ...defaults, ...span } : span,
        });
        offset = end;
      }
      paragraphs.push({
        start,
        end: offset,
        align: defaults.textAlign ?? spans[0].textAlign ?? shape.textAlign,
      });
    }
  }
  return {
    text: textParts.join(""),
    runs,
    paragraphs,
    verticalAlign: content.verticalAlign,
  };
}

/** Unitless Penpot line heights are multipliers; leave explicit units intact. */
export function parseLineHeight(value: unknown): LineHeight | null {
  const text = typeof value === "string" ? value.trim() : "";
  if (text === "auto" || text === "normal") return { unit: "AUTO" };
  const num = typeof value === "number" ? value : parseFloat(text);
  if (!Number.isFinite(num)) return null;
  if (num <= 0) return { unit: "AUTO" };
  if (text.endsWith("px")) return { unit: "PIXELS", value: num };
  return { unit: "PERCENT", value: text.endsWith("%") ? num : num * 100 };
}

/** Penpot letterSpacing may be px or %; returns Figma LetterSpacing. */
export function parseLetterSpacing(
  value: unknown,
): { unit: "PIXELS" | "PERCENT"; value: number } | null {
  if (value === undefined || value === null) return null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.endsWith("%")) {
      const num = parseFloat(trimmed);
      return Number.isFinite(num) ? { unit: "PERCENT", value: num } : null;
    }
    const num = parseFloat(trimmed);
    return Number.isFinite(num) ? { unit: "PIXELS", value: num } : null;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return { unit: "PIXELS", value };
  }
  return null;
}

export function parseFontSize(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  const num =
    typeof value === "string"
      ? parseFloat(value)
      : typeof value === "number"
        ? value
        : NaN;
  return Number.isFinite(num) && num > 0 ? num : null;
}

const namedWeights: Record<string, number> = {
  thin: 100,
  extralight: 200,
  ultralight: 200,
  light: 300,
  normal: 400,
  regular: 400,
  medium: 500,
  semibold: 600,
  demibold: 600,
  bold: 700,
  extrabold: 800,
  ultrabold: 800,
  black: 900,
  heavy: 900,
};

export function parseFontWeight(value: unknown): number | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const weight =
    typeof value === "number"
      ? value
      : Number(value) ||
        namedWeights[value.toLowerCase().replace(/[\s_-]/g, "")];
  return Number.isFinite(weight) && weight > 0 ? weight : null;
}

export function normalizeFontStyle(style: unknown): "normal" | "italic" {
  return style === "italic" ? "italic" : "normal";
}

export function normalizeTextCase(
  transform: unknown,
): "ORIGINAL" | "UPPER" | "LOWER" | "TITLE" {
  switch (String(transform ?? "none")) {
    case "uppercase":
      return "UPPER";
    case "lowercase":
      return "LOWER";
    case "capitalize":
      return "TITLE";
    default:
      return "ORIGINAL";
  }
}

export function normalizeTextDecoration(
  decoration: unknown,
): "NONE" | "UNDERLINE" | "STRIKETHROUGH" {
  const value = String(decoration ?? "none");
  if (value.includes("underline")) return "UNDERLINE";
  if (value.includes("line-through") || value.includes("strikethrough"))
    return "STRIKETHROUGH";
  return "NONE";
}

export function normalizeTextAlign(
  align: unknown,
): "LEFT" | "CENTER" | "RIGHT" | "JUSTIFIED" {
  switch (String(align ?? "left")) {
    case "center":
      return "CENTER";
    case "right":
      return "RIGHT";
    case "justify":
      return "JUSTIFIED";
    default:
      return "LEFT";
  }
}
