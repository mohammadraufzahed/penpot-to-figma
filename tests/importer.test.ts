import { describe, it, expect, vi, afterEach } from 'vitest';
import { parsePenpotFile, ROOT_FRAME_ID } from '../src/shared/parser';
import { importDocument, memoryArchive, runArchive } from './driver';
import { ImportSession } from '../src/sandbox/importer';
import { openArchive } from '../src/shared/parser';
import { readFile } from 'node:fs/promises';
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
      setPluginData() {}, exportSettings: [], visible: true,
      children: [],
      x: 0,
      y: 0,
      fills: [], strokes: [], effects: [], constraints: {}, relativeTransform: [], reactions: [], blendMode: 'NORMAL',
      setGridChildPosition(row: number, column: number) { node.cell = [row, column]; },
      setReactionsAsync: async (reactions: Reaction[]) => { node.reactions = reactions; },
      setStrokeStyleIdAsync: async (id: string) => { node.strokeStyleId = id; },
      appendChild(child: MockNode) {
        if (child.parent === this) this.children.splice(this.children.indexOf(child), 1);
        child.parent = this;
        this.children.push(child);
      },
      insertChild(index: number, child: MockNode) {
        if (child.parent === this) this.children.splice(this.children.indexOf(child), 1);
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

    if (type === 'FRAME') node.clone = () => {
      const copy = (source: MockNode): MockNode => {
        const result = makeNode(source.type);
        for (const key of ['name', 'x', 'y', 'width', 'height', 'fills', 'opacity', 'locked', 'visible']) result[key] = structuredClone(source[key]);
        for (const child of source.children) result.appendChild(copy(child));
        return result;
      };
      return copy(node);
    };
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

  const data = new Map<string, string>();
  const figmaMock = {
    root: { getPluginData: (key: string) => data.get(key) ?? '', setPluginData(key: string, value: string) {
      if (Buffer.byteLength('penpot-import' + key + value) > 100_000) throw Error('Plugin data exceeds 100 kB');
      data.set(key, value);
    } },
    base64Decode: (value: string) => Buffer.from(value, 'base64'),
    currentPage: initialPage,
    setCurrentPageAsync: async (page: MockNode) => {
      figmaMock.currentPage = page;
    },
    createSection: () => {
      const section = makeNode('SECTION');
      section.resizeWithoutConstraints = section.resize;
      figmaMock.currentPage.appendChild(section);
      return section;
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
    createNodeFromSvg: () => makeNode('FRAME'),
    createImage: () => ({ hash: `image-${++nextId}` }),
    loadFontAsync: async () => undefined,
    getNodeByIdAsync: async (id: string) => nodes.get(id) ?? null,
    getLocalPaintStylesAsync: async () => paintStyles,
    getLocalTextStylesAsync: async () => textStyles,
    createPaintStyle: () => {
      const style: Record<string, unknown> = { id: `paint-${paintStyles.length}`, name: '', paints: [] };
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

    const result = await importDocument(doc, { destination: 'pages', skipLibraries: true, skipPrototype: true });

    expect(result.success).toBe(true);
    expect(result.stats.pages).toBe(1);
    expect(result.stats.nodes).toBe(2);
    expect(result.stats.textNodes).toBe(1);
    expect(result.message).toMatch(/across 1 page\b/);
    expect(pages).toHaveLength(2);
    expect(pages[1]!.children.map(n => n.name)).toEqual(['Rect', 'Text']);
  });

  it.each([false, true])('links selected stroke styles without importing siblings (performance: %s)', async performanceMode => {
    const { pages } = installFigmaMock();
    const doc = await parsePenpotFile(await buildFixture());
    const file = doc.files[0];
    const rect = [...file.shapes.get(file.pages[0].id)!.values()].find(s => s.type === 'rect')!;
    rect.strokes = [{ strokeColorRefId: 'border', strokeColor: '#3366ff', strokeWidth: 2 }];
    file.colors.set('border', { id: 'border', name: 'Border', color: '#3366ff' });
    const result = await importDocument(doc, { destination: 'pages', selection: { 1: [rect.id] }, performanceMode });
    expect(result.stats.nodes).toBe(1);
    expect(pages[1].children[0].strokeStyleId).toBe('paint-0');
  });

  it('retains simultaneous native layer and background blur', async () => {
    const { pages } = installFigmaMock();
    const doc = await parsePenpotFile(await buildFixture());
    const file = doc.files[0];
    const rect = [...file.shapes.get(file.pages[0].id)!.values()].find(s => s.type === 'rect')!;
    rect.blur = { value: 4 };
    rect.backgroundBlur = { value: 12 };
    await importDocument(doc, { destination: 'pages' });
    expect(pages[1].children[0].effects).toMatchObject([
      { type: 'LAYER_BLUR', radius: 4 }, { type: 'BACKGROUND_BLUR', radius: 12 }
    ]);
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

    const result = await importDocument(doc, { destination: 'pages', skipPrototype: true });

    expect(result.success).toBe(true);
    expect(variablesCreated).toHaveLength(1);
    expect(variablesCreated[0]?.type).toBe('COLOR');
    expect(paintStyles[0]?.name).toBe('Primary');
    expect(textStyles[0]?.name).toBe('Body');
  });

  it('resumes large Unicode checkpoint identities without mixing selections', async () => {
    installFigmaMock();
    const archive = memoryArchive(await parsePenpotFile(await buildFixture()));
    archive.key = 'طرح'.repeat(20000);
    const first = await runArchive(archive, {});
    expect(first.stats.nodes).toBeGreaterThan(0);
    expect((await runArchive(archive, {})).stats.restored).toBe(first.stats.nodes);
    archive.key += '2';
    expect((await runArchive(archive, {})).stats.restored).toBe(0);
  });

  it.each([false, true])('recovers a cancelled deep subtree across modes (performance: %s)', async performanceMode => {
    const { pages } = installFigmaMock();
    const doc = await parsePenpotFile(await buildFixture());
    const shapes = doc.files[0].shapes.values().next().value!;
    shapes.clear();
    for (let i = 0; i < 2048; i++) shapes.set(String(i), { id: String(i), type: 'group', name: String(i), parentId: i ? String(i - 1) : ROOT_FRAME_ID });
    await expect(runArchive(memoryArchive(doc), { performanceMode }, (chunk, session) => {
      if (chunk.kind === 'layers') session.control('cancel');
    })).rejects.toThrow('Cancelled');
    const result = await importDocument(doc, { performanceMode: !performanceMode });
    expect(result.stats).toMatchObject({ restored: 128, nodes: 2048 });
    expect(result.profile?.completed[0]).toBe(2048);
    expect(result.profile?.checkpointWrites).toBeGreaterThanOrEqual(15);
    expect(pages).toHaveLength(2);
    expect(pages[1].children).toHaveLength(1);
    let node = pages[1].children[0];
    for (let i = 1; i < 2048; i++) node = node.children[0];
    expect(node.name).toBe('2047');
    expect((await importDocument(doc, {})).stats.restored).toBe(2048);
  });

  it('preserves existing content when merging definitions and copies from separate pages', async () => {
    const { pages } = installFigmaMock();
    const doc = await parsePenpotFile(await buildFixture());
    const file = doc.files[0], first = file.shapes.values().next().value!;
    first.clear();
    first.set('copy', { id: 'copy', type: 'frame', name: 'copy', componentId: 'card' });
    file.pages.push({ id: 'lib', name: 'Library' });
    file.shapes.set('lib', new Map([
      ['other', { id: 'other', type: 'rect', name: 'other' }],
      ['main', { id: 'main', type: 'frame', name: 'main', componentId: 'card', mainInstance: true }]
    ]));
    const existing = figma.createRectangle();
    existing.name = 'existing';
    figma.currentPage.appendChild(existing);
    for (let pass = 0; pass < 2; pass++) {
      const result = await importDocument(doc, { destination: 'current' });
      expect(result.stats.instances).toBe(1);
      expect(pages[0].children.map(n => n.name)).toEqual(['existing', 'copy', 'other', 'main']);
    }
  });

  it('places all eight pages in separate sections on Starter and recovers nonadjacent selections', async () => {
    const { pages } = installFigmaMock();
    const doc = await parsePenpotFile(await buildFixture());
    const file = doc.files[0];
    file.pages = [];
    file.shapes.clear();
    for (let i = 1; i <= 8; i++) {
      const id = `p${i}`;
      file.pages.push({ id, name: id });
      file.shapes.set(id, new Map([[id, { id, type: 'frame', name: id, x: -400, y: -200, width: 120, height: 100,
        interactions: i === 1 ? [{ eventType: 'click', actionType: 'navigate', destination: 'p8' }] : [] }]]));
    }
    const create = figma.createPage;
    vi.spyOn(figma, 'createPage').mockImplementation(() => {
      if (pages.length >= 3) throw new Error('The Starter plan only comes with 3 pages');
      return create();
    });
    await expect(importDocument(doc, { destination: 'pages' })).rejects.toThrow('Figma page limit: 2 new pages created');
    expect(pages).toHaveLength(3);
    expect(pages.every(p => !p.children.length)).toBe(true);
    const all = await importDocument(doc, { destination: 'sections' });
    expect(all.stats).toMatchObject({ pages: 8, nodes: 8, failed: 0 });
    expect(pages).toHaveLength(3);
    const sections = pages[0].children;
    expect(sections).toHaveLength(8);
    expect(sections[0].children[0]).toMatchObject({ x: 64, y: 64 });
    expect(sections[1].x).toBeGreaterThan(sections[0].x + Number(sections[0].width));
    expect(JSON.stringify(sections[0].children[0].reactions)).toContain(sections[7].children[0].id);
    for (const restored of [0, 3]) {
      const result = await importDocument(doc, { destination: 'sections', pageNumbers: [1, 3, 8] });
      expect(result.stats).toMatchObject({ pages: 3, nodes: 3, restored });
      expect(sections.slice(8).map(s => s.children[0].name)).toEqual(['p1', 'p3', 'p8']);
    }
    await expect(importDocument(doc, { destination: 'sections', pageNumbers: [] })).rejects.toThrow('No pages');
  });

  it.each([false, true])('keeps nested names, styles, target IDs and recovery with cloning %s', async performanceMode => {
    const { pages } = installFigmaMock();
    const create = vi.spyOn(figma, 'createRectangle');
    const doc = await parsePenpotFile(await buildFixture());
    const shapes = doc.files[0].shapes.values().next().value!;
    shapes.clear();
    for (let i = 0; i < 3; i++) {
      const x = i * 200;
      shapes.set(`card${i}`, { id: `card${i}`, type: 'frame', name: `Card ${i}`, x, width: 150, height: 80 });
      shapes.set(`box${i}`, { id: `box${i}`, name: 'Box', type: 'group', parentId: `card${i}`, x: x + 10, width: 80, height: 40 });
      shapes.set(`icon${i}`, { id: `icon${i}`, type: 'rect', name: `Icon ${i}`, x: x + 15, parentId: `box${i}`,
        width: 20, height: 20, opacity: 1, fills: [{ fillColor: i === 2 ? '#0000ff' : '#ff0000' }],
        interactions: i === 1 ? [{ eventType: 'click', actionType: 'navigate', destination: 'card1' }] : [] });
    }
    const result = await importDocument(doc, { performanceMode, destination: 'sections' });
    expect(result.stats).toMatchObject({ nodes: 9, failed: 0 });
    expect(create).toHaveBeenCalledTimes(performanceMode ? 2 : 3);
    const cards = pages[0].children[0].children;
    expect(cards.map(c => [c.name, c.x])).toEqual([['Card 0', 64], ['Card 1', 264], ['Card 2', 464]]);
    const icons = cards.map(c => c.children[0].children[0]);
    expect(icons[1]).toMatchObject({ name: 'Icon 1', x: 5, fills: icons[0].fills });
    expect(icons[2].fills).not.toEqual(icons[0].fills);
    expect(JSON.stringify(icons[1].reactions)).toContain(cards[1].id);
    expect((await importDocument(doc, { performanceMode: !performanceMode, destination: 'sections' })).stats.restored).toBe(9);
    expect(cards).toHaveLength(3);
  });

  it('removes a malformed clone before rebuilding its subtree', async () => {
    const { pages } = installFigmaMock();
    const create = figma.createFrame;
    const remove = vi.fn();
    vi.spyOn(figma, 'createFrame').mockImplementationOnce(() => {
      const node = create();
      node.clone = () => {
        const empty = create();
        const discard = empty.remove.bind(empty);
        empty.remove = () => { remove(); discard(); };
        return empty;
      };
      return node;
    });
    const doc = await parsePenpotFile(await buildFixture());
    const shapes = doc.files[0].shapes.values().next().value!;
    shapes.clear();
    for (const id of ['one', 'two']) {
      shapes.set(id, { id, name: id, type: 'frame' });
      shapes.set(id + 'r', { id: id + 'r', type: 'rect', name: id, parentId: id });
    }
    const result = await importDocument(doc, { performanceMode: true });
    expect(result.success).toBe(true);
    expect(remove).toHaveBeenCalledOnce();
    expect(pages[1].children.map(n => n.children[0].name)).toEqual(['one', 'two']);
  });

  it('keeps component definitions and instances inside their source sections', async () => {
    const { pages } = installFigmaMock();
    const doc = await parsePenpotFile(await buildFixture());
    const file = doc.files[0], first = file.shapes.values().next().value!;
    first.clear();
    first.set('copy', { id: 'copy', type: 'frame', name: 'copy', componentId: 'card' });
    file.pages.push({ id: 'lib', name: 'Library' });
    file.shapes.set('lib', new Map([
      ['other', { id: 'other', type: 'rect', name: 'other', x: 50 }],
      ['main', { id: 'main', type: 'frame', name: 'main', componentId: 'card', mainInstance: true }]
    ]));
    const result = await importDocument(doc, { destination: 'sections' });
    expect(result.stats.instances).toBe(1);
    expect(pages[0].children.map(s => s.children.map(c => c.name))).toEqual([['copy'], ['other', 'main']]);
    expect(pages[0].children[1].children.map(c => c.x)).toEqual([114, 64]);
  });

  it('reports final stages and leaves the last page open instead of reloading the first', async () => {
    const { pages } = installFigmaMock();
    const phases: string[] = [];
    const session = new ImportSession({ kind: 'start', key: 'stages', pages: 2, total: 2, options: {} }, p => phases.push(p.phase));
    for (const id of ['first', 'last']) {
      await session.consume({ kind: 'page', page: { id, name: id } });
      await session.consume({ kind: 'layers', pageId: id, records: [{ depth: 0, children: 0,
        shape: { id, name: id, type: 'frame', layout: 'flex', interactions: [{ eventType: 'click', actionType: 'prev-screen' }] } }] });
    }
    await session.consume({ kind: 'finish' });
    expect(phases).toEqual(expect.arrayContaining(['page', 'layout', 'prototype', 'done']));
    expect(figma.currentPage).toBe(pages[2]);
    expect(session.result().success).toBe(true);
  });

  it('splits by page and intact root, preserving nested nodes', async () => {
    const { pages } = installFigmaMock();
    const doc = await parsePenpotFile(await buildFixture());
    const file = doc.files[0];
    file.pages.push({ id: 'p2', name: 'Other' });
    file.shapes.set('p2', new Map());
    const shapes = file.shapes.get('p2')!;
    for (const id of ['first', 'second', 'third']) shapes.set(id, { id, type: 'frame', name: id });
    shapes.set('child', { id: 'child', type: 'text', name: 'inside', parentId: 'second', characters: 'سلام World' });
    const result = await importDocument(doc, { fromPage: 2, toPage: 2, fromRoot: 2, toRoot: 2 });
    expect(result.stats).toMatchObject({ nodes: 2, pages: 1 });
    expect(pages[1].children).toMatchObject([{ name: 'second', children: [{ name: 'inside' }] }]);
  });

  it('links thousands of earlier copies directly, preserving page order across repeated imports', async () => {
    const { pages } = installFigmaMock();
    const doc = await parsePenpotFile(await buildFixture());
    const shapes = doc.files[0].shapes.values().next().value!;
    shapes.clear();
    const frames = vi.spyOn(figma, 'createFrame');
    for (let i = 0; i <= 2000; i++) {
      const id = String(i);
      shapes.set(id, { id, name: id, type: 'frame', componentId: 'card', mainInstance: i === 2000, shapes: [id + 'x'] });
      shapes.set(id + 'x', { id: id + 'x', type: 'rect', name: id + ' title' });
    }
    const result = await importDocument(doc, {});
    expect(result.stats).toMatchObject({ instances: 2000, components: 1, nodes: 4002 });
    expect(frames).not.toHaveBeenCalled();
    expect((await importDocument(doc, {})).stats.restored).toBe(4002);
    expect(pages[1].children.map(n => n.name)).toEqual(Array.from({ length: 2001 }, (_, i) => String(i)));
  });

  it.runIf(process.env.PENPOT_FILE)('reconciles a local Penpot export', async () => {
    installFigmaMock();
    const source = await openArchive(new Blob([new Uint8Array(await readFile(process.env.PENPOT_FILE!))]));
    try {
      const result = await runArchive(source, {});
      process.stdout.write(JSON.stringify(result.stats) + '\n');
      expect(result.success).toBe(true);
      expect(result.stats.failed).toBe(0);
      expect(result.warnings.some(w => /No usable SVG markup|Unsupported export format jpeg|set_paddingRight/.test(w.message))).toBe(false);
    } finally { await source.close(); }
  }, 120000);
});
