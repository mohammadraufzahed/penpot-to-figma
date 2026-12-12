import type { PenpotShape, PenpotTextSpan } from '../shared/penpot';
import { parseTextShape, parseLineHeight, parseLetterSpacing, parseFontSize, parseFontWeight, normalizeFontStyle, normalizeTextCase, normalizeTextDecoration, normalizeTextAlign, type ParsedText } from '../shared/convert/text';
import type { WarningCollector } from '../shared/convert/warnings';
import { resolveFills } from './paints';
import type { ShapeContext } from './shapes';

const weights = ['Thin', 'Extra Light', 'Light', 'Regular', 'Medium', 'Semi Bold', 'Bold', 'Extra Bold', 'Black'];

// One cache per import, shared by typography styles, text layers and instance overrides.
interface FontCache {
  loads: Map<string, Promise<FontName | null>>;
  resolved: Map<string, Promise<FontName>>;
  available?: Promise<Map<string, FontName[]>>;
  prepared: WeakMap<PenpotShape, Promise<{ parsed: ParsedText; fonts: FontName[] }>>;
}
const fontCaches = new WeakMap<WarningCollector, FontCache>();

function fontCache(warnings: WarningCollector) {
  let cache = fontCaches.get(warnings);
  if (!cache) {
    cache = { loads: new Map(), resolved: new Map(), prepared: new WeakMap() };
    fontCaches.set(warnings, cache);
  }
  return cache;
}

function familyKey(family: string) {
  return family.toLowerCase().replace(/[\s_\-()]/g, '').replace(/(?:fanum|farsinumbers?|persiandigits)$/, 'fn');
}

function availableFonts(cache: FontCache) {
  if (!cache.available) {
    cache.available = figma.listAvailableFontsAsync().then(fonts => {
      const byFamily = new Map<string, FontName[]>();
      for (const { fontName } of fonts) {
        const key = familyKey(fontName.family);
        const variants = byFamily.get(key);
        if (variants) variants.push(fontName);
        else byFamily.set(key, [fontName]);
      }
      return byFamily;
    }, () => new Map<string, FontName[]>());
  }
  return cache.available;
}

// Penpot can use a PostScript family name and Figma the spaced display name.
const alternatives: Record<string, string[]> = {
  sourcesanspro: ['sourcesans3'],
  iransansx: ['iransansxfn', 'iransans', 'vazirmatn', 'notosansarabic'],
  iranyekanfn: ['iranyekan', 'iranyekanxfn', 'iranyekanx', 'vazirmatn', 'notosansarabic']
};

async function nearestFont(cache: FontCache, family: string, weight: number, italic: boolean) {
  const available = await availableFonts(cache);
  const key = familyKey(family);
  const aliases = Array.isArray(alternatives[key]) ? alternatives[key] : [];
  for (const candidate of [key, ...aliases]) {
    // Some local font packages register each weight as a separate family.
    const suffix = weights[weight / 100 - 1].toLowerCase().replace(' ', '');
    const splitFamily = available.get(candidate + suffix);
    if (splitFamily) {
      for (const font of splitFamily) {
        if (font.style.toLowerCase() !== (italic ? 'italic' : 'regular')) continue;
        const loaded = await loadFont(cache, font.family, font.style);
        if (loaded) return { font: loaded, exact: candidate === key };
      }
    }
    const variants = available.get(candidate);
    if (!variants) continue;
    const ranked = variants.map(font => {
      const slanted = /italic|oblique/i.test(font.style);
      const face = font.style.replace(/italic|oblique/i, '').trim() || 'Regular';
      const diff = Math.abs((parseFontWeight(face) ?? 1500) - weight);
      return { font, score: diff + (slanted === italic ? 0 : 1000) };
    }).sort((a, b) => a.score - b.score);
    for (const { font, score } of ranked) {
      const loaded = await loadFont(cache, font.family, font.style);
      if (loaded) return { font: loaded, exact: candidate === key && score === 0 };
    }
  }
}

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
  const cache = fontCache(warnings);
  const requested = family?.trim() || 'Inter';
  const index = Math.max(0, Math.min(Math.round((parseFontWeight(weight) ?? 400) / 100) - 1, weights.length - 1));
  const face = weights[index];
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
    const match = typeof figma.listAvailableFontsAsync === 'function'
      ? await nearestFont(cache, requested, (index + 1) * 100, italic) : undefined;
    if (match?.exact) return match.font;
    const fallback = match?.font || (italic && await loadFont(cache, requested, face))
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

async function prepareText(shape: PenpotShape, ctx: ShapeContext) {
  const parsed = parseTextShape(shape);
  const { runs } = parsed;
  const defaults: Partial<PenpotTextSpan> = shape;
  const fonts = runs.length ? await Promise.all(runs.map(({ span }) => resolveFont(
    span.fontFamily ?? defaults.fontFamily, span.fontWeight ?? defaults.fontWeight,
    span.fontStyle ?? defaults.fontStyle, ctx.warnings, shape
  ))) : [await resolveFont(defaults.fontFamily, defaults.fontWeight, defaults.fontStyle, ctx.warnings, shape)];
  return { parsed, fonts };
}

export async function preloadFonts(shapes: PenpotShape[], ctx: ShapeContext): Promise<void> {
  const { prepared } = fontCache(ctx.warnings);
  const pending = [];
  for (const shape of shapes) {
    if (shape.type !== 'text' || prepared.has(shape)) continue;
    const load = prepareText(shape, ctx);
    prepared.set(shape, load);
    // A missing fallback must fail only this layer, not the entire batch.
    pending.push(load.catch(() => undefined));
  }
  await Promise.all(pending);
}

/** Create a text layer or update the editable text of an existing instance. */
export async function createTextNode(shape: PenpotShape, ctx: ShapeContext, existing?: TextNode): Promise<TextNode> {
  const { prepared } = fontCache(ctx.warnings);
  const { parsed: { text, runs, paragraphs, verticalAlign }, fonts } = await (prepared.get(shape) ?? prepareText(shape, ctx));
  prepared.delete(shape);
  const defaults: Partial<PenpotTextSpan> = shape;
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
  // Figma determines bidi order from the original characters. Never reverse
  // runs or inject direction marks: both would change editable UTF-16 ranges.
  const direction = first.textDirection ?? first.direction ?? defaults.textDirection ?? defaults.direction;
  const rtl = direction === 'rtl' || ((!direction || direction === 'auto') && /^[^a-z\u0590-\u08ff]*[\u0590-\u08ff]/i.test(text));
  const alignment = normalizeTextAlign(paragraphs[0]?.align ?? shape.textAlign ?? (rtl ? 'right' : 'left'));
  node.textAlignHorizontal = alignment;
  node.textAlignVertical = verticalAlign === 'bottom' ? 'BOTTOM' : verticalAlign === 'center' ? 'CENTER' : 'TOP';
  if (paragraphs.some(p => p.align && normalizeTextAlign(p.align) !== alignment)) {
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
