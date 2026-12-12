import { describe, it, expect, vi, afterEach } from 'vitest';
import JSZip from 'jszip';
import { parsePenpotFile, ROOT_FRAME_ID } from '../src/shared/parser';
import { importDocument } from '../src/sandbox/importer';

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
  pages.push(initialPage);

  const figmaMock = {
    currentPage: initialPage,
    createPage: () => {
      const page = makeNode('PAGE');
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
    getNodeByIdAsync: async (id: string) => nodes.get(id) ?? null
  };

  vi.stubGlobal('figma', figmaMock);
  return { pages };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

async function buildFixture(): Promise<Uint8Array> {
  const fileId = '11111111-1111-1111-1111-111111111111';
  const pageId = '22222222-2222-2222-2222-222222222222';
  const rectId = '33333333-3333-3333-3333-333333333333';
  const textId = '44444444-4444-4444-4444-444444444444';
  const zip = new JSZip();

  zip.file('manifest.json', JSON.stringify({
    type: 'penpot/export-files',
    version: 1,
    files: [{ id: fileId, name: 'Smoke' }]
  }));
  zip.file(`files/${fileId}.json`, JSON.stringify({ id: fileId, name: 'Smoke' }));
  zip.file(`files/${fileId}/pages/${pageId}.json`, JSON.stringify({ id: pageId, name: 'Page 1', index: 0, background: '#ffffff' }));
  zip.file(`files/${fileId}/pages/${pageId}/${ROOT_FRAME_ID}.json`, JSON.stringify({
    id: ROOT_FRAME_ID,
    name: 'Root',
    type: 'frame',
    x: 0,
    y: 0,
    width: 500,
    height: 500,
    shapes: [rectId, textId]
  }));
  zip.file(`files/${fileId}/pages/${pageId}/${rectId}.json`, JSON.stringify({
    id: rectId,
    name: 'Rect',
    type: 'rect',
    x: 10,
    y: 20,
    width: 200,
    height: 100,
    fills: [{ fillColor: '#ff0000', fillOpacity: 1 }]
  }));
  zip.file(`files/${fileId}/pages/${pageId}/${textId}.json`, JSON.stringify({
    id: textId,
    name: 'Text',
    type: 'text',
    x: 10,
    y: 140,
    width: 300,
    height: 40,
    content: {
      type: 'root',
      children: [{ type: 'paragraph-set', children: [{ type: 'paragraph', children: [{ text: 'Hello', fontSize: '16' }] }] }]
    }
  }));

  return zip.generateAsync({ type: 'uint8array' });
}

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
});
