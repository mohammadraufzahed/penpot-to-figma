import { afterEach, expect, it, vi } from 'vitest';
import { fixedLayout, handleInspectionPreview, type InspectionReport } from '../src/shared/inspection';
import { handleInspection } from '../src/sandbox/inspection';
import { parsePenpotFile } from '../src/shared/parser';
import type { PenpotShape } from '../src/shared/penpot';
import { memoryArchive } from './driver';
import { buildFixture } from './fixtures';

afterEach(() => { vi.unstubAllGlobals(); });

it('inspects all shared styles without pages or media reads when images are disabled', async () => {
  const doc = await parsePenpotFile(await buildFixture());
  doc.files[0].pages = [];
  doc.files[0].colors.set('photo', { id: 'photo', name: 'Photo', image: { id: 'missing' } });
  const archive = memoryArchive(doc);
  const media = vi.spyOn(archive, 'media');
  const postMessage = vi.fn();
  vi.stubGlobal('self', { postMessage });
  await handleInspectionPreview(archive, { type: 'inspection:scan', session: 'assets', selection: {}, options: { scope: 'styles', skipImages: true } });
  expect(postMessage).toHaveBeenCalledWith(expect.objectContaining({ type: 'inspection:report', report: expect.objectContaining({
    styles: [expect.objectContaining({ name: 'Photo' })], warningCount: 0
  }) }));
  expect(media).not.toHaveBeenCalled();
});

it('inspects selected layers, ancestors and linked dependencies in import order without counting unrelated text', async () => {
  const doc = await parsePenpotFile(await buildFixture());
  const file = doc.files[0];
  file.pages = [{ id: 'page', name: 'Design' }, { id: 'library', name: 'Components' }];
  const pages: [string, PenpotShape[]][] = [
    ['page', [
      { id: 'outer', name: 'Board', type: 'frame', shapes: ['copy', 'other'], layout: 'flex', layoutPadding: { p1: -2 } },
      { id: 'copy', name: 'Card', type: 'instance', componentId: 'card', interactions: [{ actionType: 'navigate', destination: 'excluded' }] },
      { id: 'other', name: 'Unselected', type: 'text', characters: 'Not imported' }
    ]],
    ['library', [
      { id: 'title', type: 'text', name: 'Title', content: { type: 'root', children: [{ type: 'paragraph-set', children: [
        { type: 'paragraph', text: '', fontFamily: 'Vazirmatn', children: [{ text: 'سلام' }, { text: '!', fontWeight: 'bold' }] }
      ] }] } },
      { id: 'main', type: 'frame', name: 'Card', mainInstance: true, componentId: 'card', shapes: ['body', 'icon'] },
      { id: 'icon', type: 'circle', name: 'Icon' },
      { id: 'body', type: 'group', name: 'Body', shapes: ['title'] }
    ]]
  ];
  file.shapes = new Map(pages.map(([page, shapes]) => [page, new Map(shapes.map(s => [s.id, s]))]));
  const messages: { type: string; report: InspectionReport }[] = [];
  vi.stubGlobal('self', { postMessage: (m: typeof messages[number]) => messages.push(m) });
  await handleInspectionPreview(memoryArchive(doc), { type: 'inspection:scan', session: 'one', selection: { 1: ['copy'] } });
  const report = messages.find(m => m.type === 'inspection:report')!.report;
  expect(report).toMatchObject({ layers: 6, dependencies: 1, instances: 1, layouts: 1,
    components: [{ id: 'card', name: 'Card', signature: '2,1,0,0', types: ['COMPONENT', 'FRAME', 'TEXT', 'ELLIPSE'] }],
    fonts: [{ family: 'Vazirmatn', faces: ['400', '700'], rtl: true }] });
  expect(report.warnings.some(w => w.message.includes('excluded'))).toBe(true);
});

it('reports missing image bytes without decoding media and exposes normalized local token candidates', async () => {
  const doc = await parsePenpotFile(await buildFixture());
  const file = doc.files[0];
  const page = file.pages[0];
  file.shapes.set(page.id, new Map([['photo', { id: 'photo', name: 'Photo', type: 'image', metadata: { id: 'absent' } }]]));
  file.tokens = { core: { 'space.base': { $value: 4 } } };
  const archive = memoryArchive(doc);
  const messages: { type: string; report: InspectionReport }[] = [];
  vi.stubGlobal('self', { postMessage: (m: typeof messages[number]) => messages.push(m) });
  await handleInspectionPreview(archive, { type: 'inspection:scan', session: 'scan', selection: { 1: [] } });
  const report = messages.find(m => m.type === 'inspection:report')!.report;
  expect(report.warnings.some(w => w.message.includes('absent'))).toBe(true);
  const postMessage = vi.fn();
  vi.stubGlobal('figma', {
    ui: { postMessage }, listAvailableFontsAsync: async () => [], clientStorage: { getAsync: async () => undefined },
    variables: {
      getLocalVariableCollectionsAsync: async () => [{ name: 'core', id: 'c' }],
      getLocalVariablesAsync: async () => [{ name: 'space/base', variableCollectionId: 'c', resolvedType: 'FLOAT' }]
    }
  });
  await handleInspection({ type: 'inspection:match', session: 'scan', variables: report.variables });
  const variables = [{ name: 'space/base', collection: 'core', type: 'FLOAT' }];
  expect(postMessage.mock.calls[0][0].matches).toMatchObject({ variables, local: { variables } });
});
it('honors library-only import scope instead of scanning every layer on selected pages', async () => {
  const doc = await parsePenpotFile(await buildFixture());
  doc.files[0].tokens = { theme: { spacing: { $value: 8 } } };
  const messages: { type: string; report: InspectionReport }[] = [];
  vi.stubGlobal('self', { postMessage: (m: typeof messages[number]) => messages.push(m) });
  await handleInspectionPreview(memoryArchive(doc), { type: 'inspection:scan', session: 'tokens',
    selection: { 1: [] }, options: { scope: 'tokens' } });
  expect(messages.find(m => m.type === 'inspection:report')!.report).toMatchObject({
    layers: 0, tokens: 1, fonts: [], styles: []
  });
});
it('keeps supported native layouts and flags only risky layout conversions', () => {
  const grid: PenpotShape = { id: 'grid', name: 'Grid', type: 'frame', layout: 'grid', layoutGridRows: [{ type: 'flex' }], layoutGridColumns: [{ type: 'auto' }] };
  expect(fixedLayout(grid)).toBe(false);
  expect(fixedLayout({ ...grid, layoutGridRows: [{ type: 'percent', value: 25 }] })).toBe(true);
  expect(fixedLayout({ ...grid, layout: 'flex', layoutFlexDir: 'column', layoutWrapType: 'wrap' })).toBe(true);
  expect(fixedLayout({ ...grid, layout: 'flex', layoutFlexDir: 'row', layoutWrapType: 'wrap' })).toBe(false);
});

it('suggests installed Persian display families and accessible RTL alternatives without changing mappings', async () => {
  const postMessage = vi.fn();
  vi.stubGlobal('figma', {
    ui: { postMessage }, clientStorage: { getAsync: async () => undefined },
    listAvailableFontsAsync: async () => ['IRAN Sans X', 'Vazirmatn'].map(family => ({ fontName: { family, style: 'Regular' } }))
  });
  await handleInspection({ type: 'inspection:match', session: 'fonts', fonts: [
    { family: 'IRANSansX', faces: ['400'], rtl: true }
  ] });
  expect(postMessage.mock.calls[0][0].matches.suggestions).toEqual({ IRANSansX: ['IRAN Sans X', 'Vazirmatn'] });
});
it('rejects same-name components with mismatched types or nesting and saves only portable settings', async () => {
  const master = (id: string, children: object[]) => ({ type: 'COMPONENT', id, name: 'Card', children });
  const text = { type: 'TEXT' };
  const frame = { type: 'FRAME', children: [text] };
  const store = new Map<string, unknown>();
  const postMessage = vi.fn();
  vi.stubGlobal('figma', {
    ui: { postMessage },
    currentPage: { findAllWithCriteria: () => [master('ok', [frame]), master('type', [{ type: 'FRAME', children: [{ type: 'VECTOR' }] }]), master('count', [{ type: 'FRAME' }, text])] },
    listAvailableFontsAsync: async () => [{ fontName: { family: 'Inter', style: 'Semi Bold Italic' } }],
    getLocalTextStylesAsync: async () => [{ name: 'UI/Title' }],
    clientStorage: { setAsync: async (key: string, value: unknown) => store.set(key, value), getAsync: async (key: string) => store.get(key) }
  });
  const portable = { fonts: { Missing: 'Inter' }, prefix: 'Imported/', reuseStyles: true, fixedLayout: false };
  await handleInspection({ type: 'inspection:save', session: 'one', settings: { ...portable, components: { card: { id: 'old-file' } } } });
  expect([...store.values()]).toEqual([portable]);
  await handleInspection({ type: 'inspection:match', session: 'two', components: [{ id: 'card', name: 'Card', signature: '1,1,0', types: ['COMPONENT', 'FRAME', 'TEXT'] }],
    styles: [{ id: 'title', kind: 'text', path: 'UI', name: 'Title' }] });
  expect(postMessage).toHaveBeenLastCalledWith({ type: 'inspection:matches', session: 'two', matches: {
    components: [{ source: 'card', id: 'ok', compatible: true }, { source: 'card', id: 'type', compatible: false }, { source: 'card', id: 'count', compatible: false }],
    fonts: [{ family: 'Inter', faces: ['600 italic'] }], styles: [{ kind: 'text', name: 'UI/Title' }],
    local: { paint: [], text: ['UI/Title'] }, settings: portable
  } });
});
