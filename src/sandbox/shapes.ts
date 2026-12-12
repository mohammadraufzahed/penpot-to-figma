import type { PenpotShape, PenpotTrack } from '../shared/penpot';
import svgpath from 'svgpath';
import { normalizePathSegments, segmentsToSvgPath } from '../shared/convert/path';
import { blendModeToFigma, constraintsToFigma, type Geometry } from '../shared/convert/transform';
import { invert } from '../shared/convert/matrix';
import type { WarningCollector } from '../shared/convert/warnings';
import { applyEffects, resolveFills, applyStrokes, type ImageResolver } from './paints';
import { createTextNode } from './text';

export interface ShapeContext {
  resolveImage: ImageResolver;
  warnings: WarningCollector;
}

const SVG_CAMEL_ATTRIBUTES = new Set([
  'viewBox', 'preserveAspectRatio', 'gradientUnits', 'gradientTransform', 'patternUnits', 'patternTransform',
  'clipPathUnits', 'markerWidth', 'markerHeight', 'markerUnits', 'refX', 'refY', 'spreadMethod', 'stdDeviation',
  'baseFrequency', 'numOctaves', 'filterUnits', 'primitiveUnits', 'xlink:href'
]);

function escapeXml(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function xmlAttributeName(key: string): string {
  if (SVG_CAMEL_ATTRIBUTES.has(key) || key.includes('-') || key.includes(':')) return key;
  return key.replace(/[A-Z]/g, char => `-${char.toLowerCase()}`);
}

function cssPropertyName(key: string): string {
  if (key.startsWith('--')) return key;
  return key.replace(/[A-Z]/g, char => `-${char.toLowerCase()}`);
}

function serializeStyleObject(value: Record<string, unknown>): string {
  return Object.entries(value)
    .filter(([, val]) => val !== null && val !== undefined && typeof val !== 'object')
    .map(([key, val]) => `${cssPropertyName(key)}:${String(val)}`)
    .join(';');
}

function serializeSvgNode(value: unknown): string {
  if (typeof value === 'string' || typeof value === 'number') return escapeXml(String(value));
  if (Array.isArray(value)) return value.map(serializeSvgNode).join('');
  if (!value || typeof value !== 'object') return '';
  const node = value as { tag?: unknown; attrs?: unknown; content?: unknown };
  const tag = typeof node.tag === 'string' ? node.tag : '';
  if (!tag || tag.toLowerCase() === 'script') return '';
  const attrs = node.attrs && typeof node.attrs === 'object' && !Array.isArray(node.attrs)
    ? Object.entries(node.attrs as Record<string, unknown>)
        .map(([key, val]): string | null => {
          if (val === null || val === undefined || key.toLowerCase().startsWith('on')) return null;
          if (key === 'style' && typeof val === 'object' && !Array.isArray(val)) {
            const style = serializeStyleObject(val as Record<string, unknown>);
            return style ? ` style="${escapeXml(style)}"` : null;
          }
          if (typeof val === 'object') return null;
          return ` ${xmlAttributeName(key)}="${escapeXml(String(val))}"`;
        })
        .filter((attr): attr is string => attr !== null)
        .join('')
    : '';
  const content = Array.isArray(node.content) ? node.content.map(serializeSvgNode).join('') : '';
  return content ? `<${tag}${attrs}>${content}</${tag}>` : `<${tag}${attrs}/>`;
}

/** Rebuild SVG markup from Penpot svg-raw's parsed object-tree content. */
export function svgRawContentToSvg(shape: PenpotShape): string | null {
  if (typeof shape.content === 'string') return shape.content;
  if (!shape.content || typeof shape.content !== 'object') return null;
  const content = shape.content as Record<string, unknown>;
  const raw = typeof content.svg === 'string' ? content.svg : null;
  if (raw) return raw;
  let serialized = serializeSvgNode(content);
  if (!serialized) return null;
  if (!/^<svg[\s>/]/i.test(serialized)) serialized = `<svg xmlns="http://www.w3.org/2000/svg">${serialized}</svg>`;
  else if (!/^<svg[^>]*xmlns=/i.test(serialized)) serialized = serialized.replace(/^<svg/i, '<svg xmlns="http://www.w3.org/2000/svg"');
  return serialized;
}

function vectorPaths(shape: PenpotShape, geo: Geometry): VectorPath[] {
  const data = typeof shape.content === 'string' ? shape.content : segmentsToSvgPath(normalizePathSegments(shape.content));
  const inverse = invert(geo.world);
  if (!data || !inverse) return [];
  const path = svgpath(data).abs().unshort().unarc();
  if (path.err) throw new Error(path.err);
  const { a, b, c, d, e, f } = inverse;
  const parts: string[] = [];
  path.matrix([a, b, c, d, e, f]).round(6).iterate((segment, _, x, y) => {
    if (segment[0] === 'H') parts.push(`L ${segment[1]} ${y}`);
    else if (segment[0] === 'V') parts.push(`L ${x} ${segment[1]}`);
    else if (segment[0] !== 'Z' || parts[parts.length - 1] !== 'Z') parts.push(segment.join(' '));
  });
  const windingRule = !shape.fills?.length ? 'NONE' : shape.svgAttrs?.fillRule === 'evenodd' ? 'EVENODD' : 'NONZERO';
  return [{ data: parts.join(' '), windingRule }];
}

async function makeNode(shape: PenpotShape, ctx: ShapeContext, geo: Geometry, hasChildren: boolean): Promise<SceneNode> {
  switch (shape.type) {
    case 'text': return createTextNode(shape, ctx);
    case 'image':
    case 'rect': return figma.createRectangle();
    case 'circle': return figma.createEllipse();
    case 'bool':
    case 'path': {
      if (shape.type === 'bool' && hasChildren) {
        const op = figma.createBooleanOperation();
        const operations = { union: 'UNION', difference: 'SUBTRACT', intersection: 'INTERSECT', exclude: 'EXCLUDE' } as const;
        op.booleanOperation = operations[shape.boolType ?? 'union'];
        return op;
      }
      const paths = vectorPaths(shape, geo);
      if (!paths.length) throw new Error('No usable vector path');
      const vector = figma.createVector();
      try {
        vector.vectorPaths = paths;
        return vector;
      } catch (error) {
        vector.remove();
        throw error;
      }
    }
    case 'svg-raw': {
      const svg = svgRawContentToSvg(shape);
      if (!svg) throw new Error('No usable SVG markup');
      return figma.createNodeFromSvg(svg);
    }
    case 'frame': case 'group': case 'component': case 'instance': return figma.createFrame();
    default: throw new Error(`Unsupported shape type ${shape.type}`);
  }
}

function gridTracks(tracks: PenpotTrack[]): GridTrackSize[] {
  return tracks.map(track => {
    if (track.type === 'auto') return { type: 'HUG' };
    if (track.type === 'fixed') return { type: 'FIXED', value: track.value ?? 0 };
    return { type: 'FLEX', value: track.value ?? 1 };
  });
}

function applyLayout(frame: FrameNode | ComponentNode, shape: PenpotShape, warnings: WarningCollector) {
  frame.clipsContent = shape.type === 'frame' && !shape.showContent;
  if (!shape.layout) return;
  const horizontal = shape.layoutFlexDir?.startsWith('row');
  const { rowGap, columnGap } = shape.layoutGap ?? {};
  if (shape.layout === 'grid') {
    const rows = shape.layoutGridRows;
    const columns = shape.layoutGridColumns;
    if (!rows?.length || !columns?.length || rows.some(t => t.type === 'percent') || columns.some(t => t.type === 'percent')) return;
    frame.layoutMode = 'GRID';
    frame.gridRowCount = rows.length;
    frame.gridColumnCount = columns.length;
    frame.gridRowSizes = gridTracks(rows);
    frame.gridColumnSizes = gridTracks(columns);
    frame.gridRowGap = rowGap ?? 0;
    frame.gridColumnGap = columnGap ?? 0;
  } else {
    frame.layoutMode = horizontal ? 'HORIZONTAL' : 'VERTICAL';
    frame.primaryAxisSizingMode = 'FIXED';
    frame.counterAxisSizingMode = 'FIXED';
  }
  const padding = shape.layoutPadding;
  if (padding) {
    const sides = [padding.p1 ?? 0, padding.p2 ?? 0, padding.p3 ?? 0, padding.p4 ?? 0];
    if (sides.some(value => value < 0)) warnings.add(`Negative padding on "${shape.name ?? shape.id}" was clamped to zero`, shape);
    frame.paddingTop = Math.max(0, sides[0] ?? 0);
    frame.paddingRight = Math.max(0, sides[1] ?? 0);
    frame.paddingBottom = Math.max(0, sides[2] ?? 0);
    frame.paddingLeft = Math.max(0, sides[3] ?? 0);
  }
  if (shape.layout === 'grid') return;
  frame.itemSpacing = horizontal ? columnGap ?? rowGap ?? 0 : rowGap ?? columnGap ?? 0;
  if (shape.layoutWrapType === 'wrap' && horizontal) {
    frame.layoutWrap = 'WRAP';
    frame.counterAxisSpacing = rowGap ?? 0;
  }
  const align = { start: 'MIN', center: 'CENTER', end: 'MAX' } as const;
  const justify = shape.layoutJustifyContent;
  frame.primaryAxisAlignItems = justify === 'space-between' || justify === 'space_between' ? 'SPACE_BETWEEN' : align[justify as keyof typeof align] ?? 'MIN';
  frame.counterAxisAlignItems = align[shape.layoutAlignItems as keyof typeof align] ?? 'MIN';
}

function applyGeometry(node: SceneNode, shape: PenpotShape, geo: Geometry) {
  if ('resize' in node && node.type !== 'TEXT' && node.type !== 'BOOLEAN_OPERATION' && (geo.width || geo.height)) {
    node.resize(Math.max(0.01, geo.width), Math.max(0.01, geo.height));
  }
  const { a, b, c, d, e, f } = geo.local;
  if (a === 1 && b === 0 && c === 0 && d === 1) {
    node.x = e;
    node.y = f;
  } else if ('relativeTransform' in node) {
    node.relativeTransform = [[a, c, e], [b, d, f]];
  }
  if ('constraints' in node) node.constraints = constraintsToFigma(shape.constraintsH, shape.constraintsV);
  if ('topLeftRadius' in node && shape.r1 !== undefined) {
    node.topLeftRadius = shape.r1;
    node.topRightRadius = shape.r2 ?? shape.r1;
    node.bottomRightRadius = shape.r3 ?? shape.r1;
    node.bottomLeftRadius = shape.r4 ?? shape.r2 ?? shape.r1;
  }
}

export async function createNodeForShape(shape: PenpotShape, ctx: ShapeContext, parent: BaseNode & ChildrenMixin,
  geo: Geometry, hasChildren: boolean, existing?: SceneNode): Promise<SceneNode> {
  const { warnings, resolveImage } = ctx;
  const node = existing ?? await makeNode(shape, ctx, geo, hasChildren);
  if (node.parent?.id !== parent.id) parent.appendChild(node);
  node.name = shape.name ?? shape.type;
  if (shape.hidden || existing) node.visible = !shape.hidden;
  if (shape.blocked || shape.locked || existing) node.locked = Boolean(shape.blocked || shape.locked);
  try {
    if (existing && node.type === 'TEXT') await createTextNode(shape, ctx, node);
    if ((node.type === 'FRAME' || node.type === 'COMPONENT') && shape.type !== 'svg-raw') applyLayout(node, shape, warnings);
    if (shape.layout === 'grid' && 'layoutMode' in node && node.layoutMode !== 'GRID') warnings.add('Grid imported with fixed child positions', shape);
    const flex = 'layoutMode' in parent && parent.layoutMode !== 'NONE';
    if (flex && shape.layoutItemAbsolute && 'layoutPositioning' in node) node.layoutPositioning = 'ABSOLUTE';
    applyGeometry(node, shape, geo);
    if (flex && !shape.layoutItemAbsolute && 'layoutSizingHorizontal' in node) {
      if (shape.layoutItemHSizing === 'fill') node.layoutSizingHorizontal = 'FILL';
      if (shape.layoutItemVSizing === 'fill') node.layoutSizingVertical = 'FILL';
    }
  } catch (err) {
    warnings.add(`Layout of "${node.name}": ${String(err)}`, shape);
  }
  try {
    if (node.type !== 'TEXT' && 'fills' in node) {
      let fills = shape.fills ?? [];
      if (shape.type === 'image' && !fills.some(fill => fill.fillImage)) {
        if (shape.metadata?.id) fills = [...fills, { fillImage: { id: shape.metadata.id } }];
        else warnings.add(`Missing image reference for "${node.name}"`, shape);
      }
      node.fills = resolveFills(fills, 1, resolveImage, warnings, shape);
    }
    if ('strokes' in node) applyStrokes(node as SceneNode & { strokes: Paint[] }, shape.strokes, 1, resolveImage, warnings, shape);
  } catch (err) {
    warnings.add(`Paints of "${node.name}": ${String(err)}`, shape);
  }
  try {
    if ((existing || shape.opacity != null) && 'opacity' in node) node.opacity = shape.opacity ?? 1;
    if (shape.blendMode && 'blendMode' in node) node.blendMode = blendModeToFigma(shape.blendMode);
    if (shape.shadow || shape.blur || existing) applyEffects(node, shape.shadow, shape.blur, warnings, shape);
    if (shape.exports?.length && 'exportSettings' in node) {
      const settings: ExportSettings[] = [];
      for (const item of shape.exports) {
        const format = item.type?.toUpperCase();
        const suffix = item.suffix ?? '';
        if (format === 'PNG' || format === 'JPG') settings.push({ format, suffix, constraint: { type: 'SCALE', value: item.scale ?? 1 } });
        else if (format === 'SVG' || format === 'PDF') settings.push({ format, suffix });
        else warnings.add(`Unsupported export format ${item.type}`, shape);
      }
      node.exportSettings = settings;
    }
  } catch (err) {
    warnings.add(`Appearance of "${node.name}": ${String(err)}`, shape);
  }
  return node;
}
