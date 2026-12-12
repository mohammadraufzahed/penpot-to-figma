import type { PenpotShape, PenpotTextSpan } from '../shared/penpot';
import { parseTextShape, parseLineHeight, parseLetterSpacing, parseFontSize, parseFontWeight, normalizeFontStyle, normalizeTextCase, normalizeTextDecoration, normalizeTextAlign } from '../shared/convert/text';
import type { WarningCollector } from '../shared/convert/warnings';
import { resolveFills } from './paints';
import type { ShapeContext } from './shapes';

const weights = ['Thin', 'Extra Light', 'Light', 'Regular', 'Medium', 'Semi Bold', 'Bold', 'Extra Bold', 'Black'];

// One cache per import, shared by typography styles, text layers and instance overrides.
interface FontCache {
  loads: Map<string, Promise<FontName | null>>;
  resolved: Map<string, Promise<FontName>>;
}
const fontCaches = new WeakMap<WarningCollector, FontCache>();

function loadFont(cache: FontCache, family: string, style: string): Promise<FontName | null> {
  const key = `${family}|${style}`;
  let load = cache.loads.get(key);
  if (!load) {
    const font = { family, style };
    load = figma.loadFontAsync(font).then(() => font, () => null);
    cache.loads.set(key, load);
  }
  return load;
}

export function resolveFont(
  family: string | undefined, weight: string | number | undefined, style: string | undefined,
  warnings: WarningCollector, shape?: { id?: string; name?: string }
): Promise<FontName> {
  let cache = fontCaches.get(warnings);
  if (!cache) {
    cache = { loads: new Map(), resolved: new Map() };
    fontCaches.set(warnings, cache);
  }
  const requested = family?.trim() || 'Inter';
  const index = Math.round((parseFontWeight(weight) ?? 400) / 100) - 1;
  const face = weights[Math.max(0, Math.min(index, weights.length - 1))];
  const italic = normalizeFontStyle(style) === 'italic';
  const variant = italic ? (face === 'Regular' ? 'Italic' : `${face} Italic`) : face;
  const key = `${requested}|${variant}`;
  const cached = cache.resolved.get(key);
  if (cached) return cached;

  const resolution = (async () => {
    const exact = await loadFont(cache, requested, variant);
    if (exact) return exact;
    if (face.includes(' ')) {
      const compact = await loadFont(cache, requested, variant.replace(face, face.replace(' ', '')));
      if (compact) return compact;
    }
    const fallback = (italic && await loadFont(cache, requested, face))
      || (italic && await loadFont(cache, requested, 'Italic'))
      || await loadFont(cache, requested, 'Regular')
      || await loadFont(cache, 'Inter', 'Regular');
    if (!fallback) throw new Error(`Cannot load "${requested}" (${variant}) or Inter Regular`);
    warnings.add(`Font "${requested}" (${variant}) not available; using ${fallback.family} ${fallback.style}`, shape);
    return fallback;
  })();
  cache.resolved.set(key, resolution);
  return resolution;
}

function resizeText(node: TextNode, shape: PenpotShape): void {
  const width = shape.width ?? shape.selrect?.width;
  const height = shape.height ?? shape.selrect?.height;
  const grow = String(shape.growType ?? 'fixed');
  if (grow === 'auto-width' || grow === 'autoWidth' || width === undefined) {
    node.textAutoResize = 'WIDTH_AND_HEIGHT';
    return;
  }
  // Resizing itself can change Figma's auto-resize mode. Restore it last.
  node.resize(Math.max(0.01, width), Math.max(0.01, height ?? node.height));
  node.textAutoResize = grow === 'auto-height' || grow === 'autoHeight' || height === undefined ? 'HEIGHT' : 'NONE';
}

/** Create a text layer or update the editable text of an existing instance. */
export async function createTextNode(shape: PenpotShape, ctx: ShapeContext, existing?: TextNode): Promise<TextNode> {
  const { text, runs, paragraphs, verticalAlign } = parseTextShape(shape);
  const defaults: Partial<PenpotTextSpan> = shape;
  const fonts = runs.length ? await Promise.all(runs.map(({ span }) => resolveFont(
    span.fontFamily ?? defaults.fontFamily, span.fontWeight ?? defaults.fontWeight,
    span.fontStyle ?? defaults.fontStyle, ctx.warnings, shape
  ))) : [await resolveFont(defaults.fontFamily, defaults.fontWeight, defaults.fontStyle, ctx.warnings, shape)];
  const node = existing ?? figma.createText();
  node.fontName = fonts[0];
  node.characters = text;
  node.name = shape.name ?? 'Text';

  const first = runs[0]?.span ?? defaults;
  const defaultSize = parseFontSize(shape.fontSize) ?? node.fontSize;
  const size = parseFontSize(first.fontSize) ?? defaultSize;
  const height = parseLineHeight(first.lineHeight ?? shape.lineHeight);
  const spacing = parseLetterSpacing(first.letterSpacing ?? shape.letterSpacing);
  const textCase = normalizeTextCase(first.textTransform ?? defaults.textTransform);
  const decoration = normalizeTextDecoration(first.textDecoration ?? defaults.textDecoration);
  if (typeof size === 'number') node.fontSize = size;
  if (height) node.lineHeight = height;
  if (spacing) node.letterSpacing = spacing;
  node.textCase = textCase;
  node.textDecoration = decoration;
  const alignment = normalizeTextAlign(paragraphs[0]?.align ?? shape.textAlign);
  node.textAlignHorizontal = alignment;
  node.textAlignVertical = verticalAlign === 'bottom' ? 'BOTTOM' : verticalAlign === 'center' ? 'CENTER' : 'TOP';
  if (paragraphs.some(p => normalizeTextAlign(p.align) !== alignment)) {
    ctx.warnings.add('Mixed paragraph alignment is not supported by Figma; using the first paragraph’s alignment', shape);
  }

  // An absent shape fill must not clear Figma's default text color or any range overrides.
  if (shape.fills?.length) {
    const paints = resolveFills(shape.fills, 1, ctx.resolveImage, ctx.warnings, shape);
    if (paints.length) node.fills = paints;
  }
  for (let i = 0; i < runs.length; i++) {
    const { span, start, end } = runs[i];
    if (end <= start) continue;
    if (fonts[i] !== fonts[0]) node.setRangeFontName(start, end, fonts[i]);
    if (i > 0) {
      const runSize = parseFontSize(span.fontSize) ?? defaultSize;
      if (typeof runSize === 'number' && runSize !== size) node.setRangeFontSize(start, end, runSize);
      if (span.lineHeight !== first.lineHeight) {
        node.setRangeLineHeight(start, end, parseLineHeight(span.lineHeight ?? shape.lineHeight) ?? { unit: 'AUTO' });
      }
      if (span.letterSpacing !== first.letterSpacing) {
        node.setRangeLetterSpacing(start, end, parseLetterSpacing(span.letterSpacing ?? shape.letterSpacing) ?? { unit: 'PIXELS', value: 0 });
      }
      const runCase = normalizeTextCase(span.textTransform ?? defaults.textTransform);
      const runDecoration = normalizeTextDecoration(span.textDecoration ?? defaults.textDecoration);
      if (runCase !== textCase) node.setRangeTextCase(start, end, runCase);
      if (runDecoration !== decoration) node.setRangeTextDecoration(start, end, runDecoration);
    }
    if (span.fills?.length) {
      const paints = resolveFills(span.fills, 1, ctx.resolveImage, ctx.warnings, shape);
      if (paints.length) node.setRangeFills(start, end, paints);
    }
  }
  resizeText(node, shape);
  return node;
}
