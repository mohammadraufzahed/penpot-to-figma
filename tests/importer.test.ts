import { describe, it, expect, vi, afterEach } from 'vitest';
import { parsePenpotFile } from '../src/shared/parser';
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

  it('adds phase context to fatal import errors', async () => {
    installFigmaMock();
    const doc = await parsePenpotFile(await buildFixture());
    const broken = { ...doc, media: {} } as unknown as PenpotDocument;

    await expect(importDocument(broken, { skipLibraries: true, skipPrototype: true })).rejects.toThrow('registering images');
  });
});
