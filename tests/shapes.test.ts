import { afterEach, describe, expect, it, vi } from 'vitest';
import { createNodeForShape, finishLayout } from '../src/sandbox/shapes';
import { shapeGeometry } from '../src/shared/convert/transform';
import { WarningCollector } from '../src/shared/convert/warnings';
import type { PenpotShape } from '../src/shared/penpot';

function setup() {
  let id = 0;
  function node(type: string) {
    const children: SceneNode[] = [];
    return {
      type, id: String(id++), children, visible: true, layoutMode: 'NONE', layoutSizingHorizontal: 'FIXED',
      fills: [], strokes: [], exportSettings: [], appendChild(child: SceneNode) { children.push(child); },
      setPluginData: vi.fn(), resize: vi.fn()
    };
  }
  const createNodeFromSvg = vi.fn((_svg: string) => node('FRAME'));
  vi.stubGlobal('figma', {
    createFrame: () => node('FRAME'), createRectangle: () => node('RECTANGLE'), createVector: () => node('VECTOR'),
    createText: () => ({ ...node('TEXT'), width: 16, fontSize: 12 }), loadFontAsync: async () => undefined,
    createNodeFromSvg, base64Decode: (data: string) => Buffer.from(data, 'base64'),
    createImage: (data: Uint8Array) => ({ hash: `image:${data.length}` })
  });
  const page = node('PAGE') as unknown as PageNode;
  const warnings = new WarningCollector();
  const ctx = { warnings, resolveImage: () => null };
  const create = (shape: PenpotShape, parent: PageNode | FrameNode = page) =>
    createNodeForShape(shape, ctx, parent, shapeGeometry(shape), !!shape.shapes?.length);
  return { create, createNodeFromSvg, warnings };
}

const shape: PenpotShape = { id: 's', name: 'Layer', type: 'svg-raw', width: 80, height: 20 };
afterEach(() => { vi.unstubAllGlobals(); });

describe('shape fidelity', () => {
  it('skips fresh defaults but explicitly resets inherited overrides in Performance mode', async () => {
    const { warnings } = setup();
    const parent = figma.createFrame();
    const ctx = { warnings, performanceMode: true, native: { avoided: 0 }, resolveImage: () => null };
    const rect: PenpotShape = { ...shape, type: 'rect', width: 100, height: 100, opacity: 1, r1: 8 };
    const node = await createNodeForShape(rect, ctx, parent, shapeGeometry(rect), false) as RectangleNode;
    expect(node.resize).not.toHaveBeenCalled();
    expect(ctx.native.avoided).toBeGreaterThanOrEqual(3);
    node.opacity = 0.5;
    node.visible = false;
    node.locked = true;
    node.strokes = [{ type: 'SOLID', color: { r: 1, g: 0, b: 0 } }];
    await createNodeForShape(rect, ctx, parent, shapeGeometry(rect), false, node);
    expect(node).toMatchObject({ visible: true, locked: false, opacity: 1, strokes: [] });
    expect(node.resize).toHaveBeenCalledWith(100, 100);
  });

  it('keeps geometry, export scale and child sizing when flex padding is negative', async () => {
    const { create, warnings } = setup();
    const frame: PenpotShape = { ...shape, type: 'frame', x: 30, layout: 'flex', layoutFlexDir: 'row',
      layoutPadding: { p1: 5, p2: -10, p3: 6, p4: -2 }, shapes: ['a', 'b'], layoutItemVSizing: 'auto',
      exports: [{ type: 'jpeg', suffix: '@2x', scale: 2 }] };
    const parent = await create(frame) as FrameNode;
    const child = await create({ ...shape, id: 'a', type: 'rect', layoutItemHSizing: 'fill' }, parent);
    const absolute = await create({ ...shape, id: 'b', type: 'rect', layoutItemAbsolute: true, x: 12, y: 3 }, parent);
    expect(parent.layoutMode).toBe('NONE');
    finishLayout(parent, frame);
    expect(parent).toMatchObject({ x: 30, layoutMode: 'HORIZONTAL', layoutSizingVertical: 'HUG',
      paddingTop: 5, paddingRight: 0, paddingBottom: 6, paddingLeft: 0,
      exportSettings: [{ format: 'JPG', suffix: '@2x', constraint: { type: 'SCALE', value: 2 } }] });
    expect(child).toMatchObject({ layoutSizingHorizontal: 'FILL' });
    expect(absolute).toMatchObject({ layoutPositioning: 'ABSOLUTE', relativeTransform: [[1, 0, 12], [0, 1, 3]] });
    expect(warnings.warnings.map(w => w.message)).toEqual(['Negative layout padding clamped to zero']);
  });

  it('keeps empty defs and duplicate text entries hidden, editable and recoverable', async () => {
    const { create, createNodeFromSvg, warnings } = setup();
    for (const content of [{ tag: 'defs', content: [] }, 'embedded text', { tag: 'pattern', attrs: { id: 'a' } }]) {
      const node = await create({ ...shape, content });
      expect(node.visible).toBe(false);
      expect(node.setPluginData).toHaveBeenCalledWith('penpotSvg0', JSON.stringify(content));
    }
    expect(createNodeFromSvg).not.toHaveBeenCalled();
    expect(warnings.warnings).toEqual([]);
  });

  it('keeps raw SVG text editable at its anchor without rendering the linked text twice', async () => {
    const { create } = setup();
    const frame = await create({ ...shape, content: { tag: 'text', attrs: {
      x: '50', y: '14', textAnchor: 'end', style: { font: '700 12px Arial,sans-serif', fill: '#f00' }
    }, content: ['AB'] } }) as FrameNode;
    await create({ ...shape, id: 'child', name: 'svg-node', content: 'AB' }, frame);
    expect(frame.children).toMatchObject([
      { type: 'TEXT', characters: 'AB', fontName: { family: 'Arial', style: 'Bold' }, fontSize: 12,
        fills: [{ color: { r: 1, g: 0, b: 0 } }], x: 34, y: 2 },
      { visible: false }
    ]);
  });

  it('serializes nested groups with the source view box, definitions, styles and escaped text', async () => {
    const { create, createNodeFromSvg } = setup();
    const raw = { ...shape, svgViewbox: { x: 5, y: 10, width: 40, height: 20 },
      svgDefs: { a: { tag: 'linearGradient', attrs: { id: 'a' }, content: [{ tag: 'stop', attrs: { stopColor: '#fff' } }] } },
      content: { tag: 'g', attrs: { fill: 'url(#a)' }, content: [
        { tag: 'text', attrs: { style: { fontFamily: 'A&B' }, textAnchor: 'end' }, content: ['<label>'] }
      ] } };
    await create(raw);
    const svg = createNodeFromSvg.mock.calls[0][0];
    expect(svg).toContain('viewBox="5 10 40 20"');
    expect(svg).toContain('<defs><linearGradient id="a"><stop stop-color="#fff">');
    expect(svg).toContain('<g fill="url(#a)"><text style="font-family:A&amp;B" text-anchor="end">&lt;label&gt;</text></g>');
  });

  it('imports SVG user-space gradients as editable vector fills, including stop opacity', async () => {
    const { create } = setup();
    const path = { ...shape, type: 'path' as const, content: 'M0 0 L80 0 L80 20 Z', fills: [],
      svgViewbox: { x: 5, y: 3, width: 80, height: 20 }, svgAttrs: { fillRule: 'evenodd' as const, fill: 'url(#g)' },
      svgDefs: { g: { tag: 'linearGradient', attrs: { gradientUnits: 'userSpaceOnUse', x1: '5', y1: '3', x2: '85', y2: '3' },
        content: [{ tag: 'stop', attrs: { stopColor: '#f00' } }, { tag: 'stop', attrs: { stopColor: '#00f', stopOpacity: '0', offset: '100%' } }] } } };
    expect(await create(path)).toMatchObject({ type: 'VECTOR', vectorPaths: [{ windingRule: 'EVENODD' }],
      fills: [{ type: 'GRADIENT_LINEAR', gradientTransform: [[1, 0, 0], [0, 0.25, 0.5]],
        gradientStops: [{ position: 0, color: { r: 1, a: 1 } }, { position: 1, color: { b: 1, a: 0 } }] }] });
  });

  it('keeps group clips and embedded pattern images instead of discarding referenced definitions', async () => {
    const { create } = setup();
    const group = { ...shape, type: 'group' as const, svgAttrs: { clipPath: 'url(#clip)', fillRule: 'nonzero' as const },
      svgDefs: { clip: { tag: 'clipPath', content: [{ tag: 'rect', attrs: { width: 5, height: 5 } }] } } };
    const node = await create(group) as FrameNode;
    const rect = { ...shape, type: 'rect' as const, svgAttrs: { fill: 'url(#p)', fillRule: 'nonzero' as const },
      svgDefs: { p: { tag: 'pattern', content: [{ tag: 'use', attrs: { xlinkHref: '#i' } }] },
        i: { tag: 'image', attrs: { xlinkHref: 'data:image/png;base64,AQID' } } } };
    await create(rect, node);
    expect(node.children).toMatchObject([{ isMask: true, maskType: 'ALPHA' }, { fills: [{ type: 'IMAGE', imageHash: 'image:3' }] }]);
  });
});
