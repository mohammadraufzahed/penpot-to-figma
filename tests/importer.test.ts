import { describe, it, expect, vi, afterEach } from 'vitest';
import { parsePenpotFile, ROOT_FRAME_ID } from '../src/shared/parser';
import { importDocument } from '../src/sandbox/importer';
import type { PenpotDocument } from '../src/shared/penpot';
import { buildFixture } from './fixtures';

type MockNode = {
  type: string;
  id: string;
  name: string;
  children: MockNode[];
  x: number;
  y: number;
  appendChild: (child: MockNode) => void;
  resize: (width: number, height: number) => void;
  [key: string]: unknown;
};

function installFigmaMock() {
  let nextId = 0;
  const nodes = new Map<string, MockNode>();
  const pages: MockNode[] = [];

  const makeNode = (type: string): MockNode => {
    const node: MockNode = {
      type,
      id: `node-${++nextId}`,
      name: '',
      children: [],
      x: 0,
      y: 0,
      fills: [], strokes: [], constraints: {}, relativeTransform: [], reactions: [], blendMode: 'NORMAL',
      setGridChildPosition(row: number, column: number) { node.cell = [row, column]; },
      setReactionsAsync: async (reactions: Reaction[]) => { node.reactions = reactions; },
      appendChild(child: MockNode) {
        child.parent = this;
        this.children.push(child);
      },
      insertChild(index: number, child: MockNode) {
        child.parent = this;
        this.children.splice(index, 0, child);
      },
      remove() {
        const parent = node.parent as MockNode;
        if (parent) parent.children.splice(parent.children.indexOf(node), 1);
      },
      resize(width: number, height: number) {
        this.width = width;
        this.height = height;
      }
    };

    if (type === 'TEXT') {
      node.setRangeFontName = () => undefined;
      node.setRangeFontSize = () => undefined;
      node.setRangeLineHeight = () => undefined;
      node.setRangeLetterSpacing = () => undefined;
      node.setRangeTextCase = () => undefined;
      node.setRangeTextDecoration = () => undefined;
      node.setRangeFills = () => undefined;
    }

    if (type === 'COMPONENT') {
      node.createInstance = () => {
        function clone(source: MockNode): MockNode {
          const copy = makeNode(source === node ? 'INSTANCE' : source.type);
          for (const child of source.children) copy.appendChild(clone(child));
          return copy;
        }
        return clone(node);
      };
    }
    nodes.set(node.id, node);
    return node;
  };

  const initialPage = makeNode('PAGE');
  initialPage.loadAsync = async () => undefined;
  pages.push(initialPage);

  type MockCollection = { name: string; modes: Array<{ modeId: string }> };
  const variableCollections: MockCollection[] = [];
  const variablesCreated: Array<{ name: string; type: string; values: Map<string, unknown> }> = [];
  const paintStyles: Array<Record<string, unknown>> = [];
  const textStyles: Array<Record<string, unknown>> = [];

  const figmaMock = {
    currentPage: initialPage,
    setCurrentPageAsync: async (page: MockNode) => {
      figmaMock.currentPage = page;
    },
    createPage: () => {
      const page = makeNode('PAGE');
      page.loadAsync = async () => undefined;
      pages.push(page);
      return page;
    },
    createFrame: () => makeNode('FRAME'),
    createRectangle: () => makeNode('RECTANGLE'),
    createEllipse: () => makeNode('ELLIPSE'),
    createVector: () => makeNode('VECTOR'),
    createBooleanOperation: () => makeNode('BOOLEAN_OPERATION'),
    createText: () => makeNode('TEXT'),
    createNodeFromSvg: (svg: string) => {
      const node = makeNode('FRAME');
      node.svg = svg;
      return node;
    },
    createImage: () => ({ hash: `image-${++nextId}` }),
    loadFontAsync: async () => undefined,
    getNodeByIdAsync: async (id: string) => nodes.get(id) ?? null,
    getLocalPaintStylesAsync: async () => paintStyles,
    getLocalTextStylesAsync: async () => textStyles,
    createPaintStyle: () => {
      const style: Record<string, unknown> = { name: '', paints: [] };
      paintStyles.push(style);
      return style;
    },
    createTextStyle: () => {
      const style: Record<string, unknown> = { name: '' };
      textStyles.push(style);
      return style;
    },
    createComponent: () => makeNode('COMPONENT'),
    variables: {
      getLocalVariableCollectionsAsync: async () => variableCollections,
      createVariableCollection: (name: string) => {
        const collection = { name, modes: [{ modeId: `mode-${variableCollections.length + 1}` }] };
        variableCollections.push(collection);
        return collection;
      },
      createVariable: (name: string, _collection: MockCollection, type: string) => {
        const variable = { name, type, values: new Map<string, unknown>() };
        variablesCreated.push(variable);
        return {
          ...variable,
          setValueForMode: (modeId: string, value: unknown) => variable.values.set(modeId, value)
        };
      }
    }
  };

  vi.stubGlobal('figma', figmaMock);
  return { pages, variableCollections, variablesCreated, paintStyles, textStyles };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('importDocument', () => {
  it('imports a basic page and reports accurate page/node stats', async () => {
    const { pages } = installFigmaMock();
    const doc = await parsePenpotFile(await buildFixture());

    const result = await importDocument(doc, { createPages: true, skipLibraries: true, skipPrototype: true });

    expect(result.success).toBe(true);
    expect(result.stats.pages).toBe(1);
    expect(result.stats.nodes).toBe(2);
    expect(result.stats.textNodes).toBe(1);
    expect(result.message).toContain('across 1 pages');
    expect(pages).toHaveLength(2);
    expect(pages[1]!.children.map(n => n.name)).toEqual(['Rect', 'Text']);
  });

  it('keeps every page, hidden parent-only descendants, sibling roots and cyclic orphans', async () => {
    const { pages } = installFigmaMock();
    const doc = await parsePenpotFile(await buildFixture());
    const file = doc.files[0];
    const shapes = file.shapes.get(file.pages[0].id)!;
    shapes.clear();
    file.pageRootIds.clear();
    shapes.set('a', { type: 'frame', name: 'A', id: 'a', x: 100, y: 50, hidden: true, layout: 'flex', layoutFlexDir: 'row', layoutGap: { rowGap: 3, columnGap: 8 } });
    shapes.set('b', { type: 'rect', name: 'B', id: 'b', parentId: 'a', x: 110, y: 70, constraintsH: 'leftright', constraintsV: 'topbottom', blocked: true });
    shapes.set('c', { type: 'frame', name: 'C', id: 'c', parentId: ROOT_FRAME_ID });
    shapes.set('d', { type: 'group', name: 'D', id: 'd', shapes: ['e'] });
    shapes.set('e', { type: 'group', name: 'E', id: 'e', shapes: ['d'] });
    for (let i = 1; i <= 50; i++) file.pages.push({ id: String(i), name: String(i) });
    const result = await importDocument(doc, { skipLibraries: true });
    expect(result.stats).toMatchObject({ pages: 51, nodes: 5 });
    expect(pages[51].name).toContain('50');
    expect(pages[1].children.map(n => n.name)).toEqual(['A', 'C', 'D']);
    expect(pages[1].children[0]).toMatchObject({ visible: false, itemSpacing: 8, children: [{ x: 10, y: 20, locked: true, constraints: { horizontal: 'STRETCH', vertical: 'STRETCH' } }] });
    expect(result.warnings[0].message).toContain('disconnected');
  });

  it('imports page-space SVG strings, image metadata, flips and prototype actions', async () => {
    const { pages } = installFigmaMock();
    const doc = await parsePenpotFile(await buildFixture());
    const shapes = doc.files[0].shapes.values().next().value!;
    const image = { ids: ['storage', 'alias'], contentType: 'image/png', bytes: new Uint8Array(1) };
    for (const id of image.ids) doc.media.set(id, image);
    shapes.set('p', { id: 'p', name: 'Icon', type: 'path', x: 100, y: 30, content: 'M100,30h20v20z', svgAttrs: { fillRule: 'evenodd' }, fills: [{ fillColor: '#fff' }], interactions: [{ eventType: 'click', actionType: 'prev-screen' }, { eventType: 'mouse-leave', actionType: 'close-overlay' }] });
    shapes.set('i', { id: 'i', name: 'Photo', type: 'image', x: 40, width: 50, height: 80, metadata: { id: 'alias' }, flipX: true });
    const result = await importDocument(doc, { skipLibraries: true });
    expect(result.stats.images).toBe(1);
    expect(pages[1].children[2]).toMatchObject({ vectorPaths: [{ windingRule: 'EVENODD', data: 'M 0 0 L 20 0 L 20 20 Z' }], reactions: [{ actions: [{ type: 'BACK' }] }, { actions: [{ type: 'CLOSE' }] }] });
    expect(pages[1].children[3]).toMatchObject({ fills: [{ type: 'IMAGE' }], relativeTransform: [[-1, 0, 90], [expect.closeTo(0), 1, 0]] });
  });

  it('builds main definitions in place and links earlier copies with nested overrides', async () => {
    const { pages } = installFigmaMock();
    const doc = await parsePenpotFile(await buildFixture());
    const shapes = doc.files[0].shapes.values().next().value!;
    shapes.clear();
    for (const id of ['copy', 'main']) {
      shapes.set(id, { id, name: id, type: 'frame', componentId: 'button', mainInstance: id === 'main', componentRoot: true, shapes: [id + '-group'] });
      shapes.set(id + '-group', { id: id + '-group', name: 'Group', type: 'group', shapes: [id + '-rect'] });
      shapes.set(id + '-rect', { id: id + '-rect', name: id + '-rect', type: 'rect', x: 15 });
    }
    const result = await importDocument(doc, {});
    expect(result.stats).toMatchObject({ components: 1, nodes: 6 });
    expect(pages[1].children.map(n => n.type)).toEqual(['INSTANCE', 'COMPONENT']);
    expect(pages[1].children[0].children[0].children[0]).toMatchObject({ name: 'copy-rect', x: 15 });
    expect(pages[1].children[1].children[0].children[0].name).toBe('main-rect');
  });

  it('reports bad paths without losing siblings or unresolved component children', async () => {
    const { pages } = installFigmaMock();
    const doc = await parsePenpotFile(await buildFixture());
    const shapes = doc.files[0].shapes.values().next().value!;
    shapes.clear();
    shapes.set('bad', { id: 'bad', type: 'path', name: 'Broken', content: 'unknown' });
    shapes.set('copy', { id: 'copy', type: 'frame', name: 'Copy', componentId: 'missing', shapes: ['item'] });
    shapes.set('item', { id: 'item', name: 'Item', type: 'rect', blendMode: 'darken-only' });
    const result = await importDocument(doc, {});
    expect(result.success).toBe(false);
    expect(result.message).toContain('1 failed');
    expect(result.warnings.some(w => w.message.includes('missing component'))).toBe(true);
    expect(pages[1].children).toMatchObject([{ name: 'Broken' }, { name: 'Copy', children: [{ name: 'Item', blendMode: 'DARKEN' }] }]);
  });

  it('keeps native grid placement, editable booleans and their operands', async () => {
    const { pages } = installFigmaMock();
    const doc = await parsePenpotFile(await buildFixture());
    const shapes = doc.files[0].shapes.values().next().value!;
    shapes.clear();
    shapes.set('grid', { id: 'grid', name: 'Grid', type: 'frame', layout: 'grid', layoutGridRows: [{ type: 'auto' }], layoutGridColumns: [{ type: 'fixed', value: 30 }, { type: 'flex', value: 2 }], layoutGridCells: { cell: { row: 1, column: 2, rowSpan: 1, columnSpan: 1, shapes: ['bool'] } } });
    shapes.set('bool', { id: 'bool', name: 'Cut', type: 'bool', boolType: 'difference', parentId: 'grid', shapes: ['a', 'b'] });
    for (const id of ['a', 'b']) shapes.set(id, { id, name: id, type: 'circle' });
    await importDocument(doc, { skipLibraries: true });
    expect(pages[1].children[0]).toMatchObject({ layoutMode: 'GRID', gridColumnSizes: [{ type: 'FIXED', value: 30 }, { type: 'FLEX', value: 2 }], children: [{ booleanOperation: 'SUBTRACT', cell: [0, 1], children: [{ name: 'a' }, { name: 'b' }] }] });
  });

  it('visits wide pages in a bounded number of passes without dropping layers', async () => {
    const { pages } = installFigmaMock();
    const doc = await parsePenpotFile(await buildFixture());
    const shapes = doc.files[0].shapes.values().next().value!;
    for (let i = 0; i < 2000; i++) shapes.set(String(i), { type: 'rect', name: String(i), id: String(i), parentId: ROOT_FRAME_ID });
    const scans = vi.spyOn(shapes, 'values');
    const result = await importDocument(doc, { skipLibraries: true });
    expect(result.stats.nodes).toBe(2002);
    expect(pages[1].children[2001].name).toBe('1999');
    expect(scans.mock.calls.length).toBeLessThan(10);
  });



  it('serializes svg-raw object trees including inline styles', async () => {
    const { pages } = installFigmaMock();
    const doc = await parsePenpotFile(await buildFixture());
    const shapes = doc.files[0].shapes.values().next().value!;
    shapes.set('svg', {
      id: 'svg',
      name: 'Raw SVG',
      type: 'svg-raw',
      parentId: ROOT_FRAME_ID,
      width: 10,
      height: 10,
      content: {
        tag: 'svg',
        attrs: { viewBox: '0 0 10 10' },
        content: [
          {
            tag: 'path',
            attrs: { d: 'M0 0L10 10', style: { strokeWidth: 2, fill: 'none' } },
            content: []
          }
        ]
      }
    });

    const result = await importDocument(doc, { skipLibraries: true, skipPrototype: true });
    const node = pages[1]!.children.find(child => child.name === 'Raw SVG');

    expect(result.success).toBe(true);
    expect(node).toBeDefined();
    expect(String(node!.svg)).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(String(node!.svg)).toContain('viewBox="0 0 10 10"');
    expect(String(node!.svg)).toContain('style="stroke-width:2;fill:none"');
  });

  it('clamps negative flex padding instead of rejecting the shape', async () => {
    const { pages } = installFigmaMock();
    const doc = await parsePenpotFile(await buildFixture());
    const shapes = doc.files[0].shapes.values().next().value!;
    shapes.set('pad', {
      id: 'pad',
      name: 'Padded',
      type: 'frame',
      parentId: ROOT_FRAME_ID,
      layout: 'flex',
      layoutFlexDir: 'row',
      layoutPadding: { p1: 8, p2: -12, p3: 8, p4: -4 }
    });

    const result = await importDocument(doc, { skipLibraries: true, skipPrototype: true });
    const frame = pages[1]!.children.find(child => child.name === 'Padded');

    expect(frame).toBeDefined();
    expect(frame!.paddingRight).toBe(0);
    expect(frame!.paddingLeft).toBe(0);
    expect(result.warnings.some(warning => warning.message.includes('Negative padding'))).toBe(true);
  });

  it('uses async dynamic-page APIs for tokens and library styles', async () => {
    const { variablesCreated, paintStyles, textStyles } = installFigmaMock();
    const doc = await parsePenpotFile(await buildFixture());
    const file = doc.files[0]!;
    file.tokens = {
      color: {
        primary: { $value: '#3366ff', $type: 'color' }
      }
    };
    file.colors.set('color-1', { id: 'color-1', name: 'Primary', color: '#3366ff' });
    file.typographies.set('typography-1', { id: 'typography-1', name: 'Body', fontFamily: 'Inter', fontSize: '16' });

    const result = await importDocument(doc, { createPages: true, skipPrototype: true });

    expect(result.success).toBe(true);
    expect(variablesCreated).toHaveLength(1);
    expect(variablesCreated[0]?.type).toBe('COLOR');
    expect(paintStyles[0]?.name).toBe('Primary');
    expect(textStyles[0]?.name).toBe('Body');
  });

  it('adds phase context to fatal import errors', async () => {
    installFigmaMock();
    const doc = await parsePenpotFile(await buildFixture());
    const broken = { ...doc, media: {} } as unknown as PenpotDocument;

    await expect(importDocument(broken, { skipLibraries: true, skipPrototype: true })).rejects.toThrow('registering images');
  });
});
