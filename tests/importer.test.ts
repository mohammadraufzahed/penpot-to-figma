import { describe, it, expect, vi, afterEach } from 'vitest';
import { parsePenpotFile } from '../src/shared/parser';
import { importDocument } from '../src/sandbox/importer';
import type { PenpotDocument, PenpotShape } from '../src/shared/penpot';
import { createVectorFromShape, svgRawContentToSvg } from '../src/sandbox/shapes';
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
      appendChild(child: MockNode) {
        this.children.push(child);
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
    createText: () => makeNode('TEXT'),
    createNodeFromSvg: () => makeNode('FRAME'),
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
    expect(result.stats.nodes).toBe(3);
    expect(result.stats.textNodes).toBe(1);
    expect(result.message).toContain('across 1 pages');
    expect(pages).toHaveLength(2);
    expect(pages[1]!.children[0]?.children).toHaveLength(2);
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



  it('imports exported string path content as visible vector nodes', async () => {
    const { pages } = installFigmaMock();
    const doc = await parsePenpotFile(await buildFixture());
    const pageId = doc.files[0]!.pages[0]!.id;
    const shapes = doc.files[0]!.shapes.get(pageId)!;
    const root = shapes.get('00000000-0000-0000-0000-000000000000')!;
    shapes.set('path-1', {
      id: 'path-1',
      name: 'Vector artwork',
      type: 'path',
      x: 100,
      y: 100,
      selrect: { x: 100, y: 100, width: 30, height: 40 },
      rotation: 90,
      content: 'M110 120L130 120L130 140Z',
      fills: [{ fillColor: '#ff0000', fillOpacity: 1 }]
    });
    root.shapes = [...(root.shapes ?? []), 'path-1'];

    const result = await importDocument(doc, { createPages: true, skipLibraries: true, skipPrototype: true });
    const rootNode = pages[1]!.children[0]!;

    expect(result.success).toBe(true);
    const vector = rootNode.children.find(child => child.type === 'VECTOR');
    expect(vector).toBeDefined();
    expect(vector!.rotation).toBeUndefined();
    expect(result.warnings.some(warning => warning.message.includes('no usable path data'))).toBe(false);
  });


  it('does not import boolean operands over the flattened boolean result', async () => {
    const { pages } = installFigmaMock();
    const doc = await parsePenpotFile(await buildFixture());
    const pageId = doc.files[0]!.pages[0]!.id;
    const shapes = doc.files[0]!.shapes.get(pageId)!;
    const root = shapes.get('00000000-0000-0000-0000-000000000000')!;
    shapes.set('bool-1', {
      id: 'bool-1',
      name: 'Subtraction',
      type: 'bool',
      x: 0,
      y: 0,
      width: 20,
      height: 20,
      selrect: { x: 0, y: 0, width: 20, height: 20 },
      content: 'M0 0L20 0L20 20Z',
      shapes: ['operand-1'],
      fills: [{ fillColor: '#ff0000' }]
    });
    shapes.set('operand-1', {
      id: 'operand-1',
      name: 'Cutter',
      type: 'rect',
      x: 5,
      y: 5,
      width: 10,
      height: 10,
      fills: [{ fillColor: '#0000ff' }]
    });
    root.shapes = [...(root.shapes ?? []), 'bool-1'];

    const result = await importDocument(doc, { createPages: true, skipLibraries: true, skipPrototype: true });
    const rootNode = pages[1]!.children[0]!;
    const boolNode = rootNode.children.find(child => child.name === 'Subtraction');

    expect(result.success).toBe(true);
    expect(boolNode).toBeDefined();
    expect(boolNode!.children).toHaveLength(0);
    expect(rootNode.children.some(child => child.name === 'Cutter')).toBe(false);
  });

  it('clamps negative flex padding instead of rejecting the shape', async () => {
    const { pages } = installFigmaMock();
    const doc = await parsePenpotFile(await buildFixture());
    const pageId = doc.files[0]!.pages[0]!.id;
    const root = doc.files[0]!.shapes.get(pageId)!.get('00000000-0000-0000-0000-000000000000')!;
    root.layout = 'flex';
    root.layoutPadding = { p1: 8, p2: -12, p3: 8, p4: -4 };

    const result = await importDocument(doc, { createPages: true, skipLibraries: true, skipPrototype: true });
    const frame = pages[1]!.children[0]!;

    expect(result.success).toBe(true);
    expect(frame.paddingRight).toBe(0);
    expect(frame.paddingLeft).toBe(0);
    expect(result.warnings.some(warning => warning.message.includes('Negative padding'))).toBe(true);
  });

  it('localizes exported page-space path data for Figma vectors', () => {
    installFigmaMock();
    const vector = createVectorFromShape({
      id: 'path-1',
      name: 'Path',
      type: 'path',
      content: 'M110 120L130 120L130 140Z',
      selrect: { x: 100, y: 100, width: 30, height: 40 },
      fills: [{ fillColor: '#ff0000' }]
    } as PenpotShape);

    expect(vector).not.toBeNull();
    expect((vector as unknown as { vectorPaths: Array<{ data: string }> }).vectorPaths[0]!.data).toBe('M 10 20 L 30 20 L 30 40 Z');
  });

  it('serializes Penpot svg-raw object trees back to SVG', () => {
    const svg = svgRawContentToSvg({
      id: 'svg-1',
      name: 'SVG',
      type: 'svg-raw',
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
    } as PenpotShape);

    expect(svg).toContain('xmlns="http://www.w3.org/2000/svg"');
    expect(svg).toContain('viewBox="0 0 10 10"');
    expect(svg).toContain('style="stroke-width:2;fill:none"');
  });

  it('adds phase context to fatal import errors', async () => {
    installFigmaMock();
    const doc = await parsePenpotFile(await buildFixture());
    const broken = { ...doc, media: {} } as unknown as PenpotDocument;

    await expect(importDocument(broken, { skipLibraries: true, skipPrototype: true })).rejects.toThrow('registering images');
  });
});
