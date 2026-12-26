import {it,expect,vi} from 'vitest';
import JSZip from 'jszip';
import {PenpotWriter} from '../src/shared/exportZip';
import {openArchive} from '../src/shared/parser';
import {compareGeometry,diffPixels} from '../src/shared/comparison';
import {pathContent, textContent} from '../src/sandbox/exportGeometry';
import {handleExportBridge} from '../src/sandbox/exportBridge';

it('writes editable hierarchy and metadata readable by an independent ZIP implementation',async()=>{
  const writer=new PenpotWriter('design','Demo');
  writer.page('page','Screens',0,['frame']);
  writer.shape('page',{id:'frame',name:'Home',width:400,height:200,type:'frame',shapes:['label']});
  writer.shape('page',{id:'label',name:'Title',type:'text',parentId:'frame',content:{type:'root',children:[{type:'paragraph-set',children:[{type:'paragraph',children:[{text:'سلام'}]}]}]}});
  const blob=writer.finish();const zip=await JSZip.loadAsync(await blob.arrayBuffer(),{checkCRC32:true});
  expect(JSON.parse(await zip.file('files/design/pages/page/label.json')!.async('text')).content.children[0].children[0].children[0].text).toBe('سلام');
  const archive=await openArchive(blob);try{
    const report=await compareGeometry(archive,'Home',[{type:'FRAME',path:'',width:410,height:200}],new AbortController().signal);
    expect(report).toContain('1 missing');expect(report).toContain('Home: size');expect(report).toContain('Missing: Title');
  }finally{await archive.close()}
});
it('compares premultiplied colors with a tolerance and rejects mismatched buffers',()=>{
  const a=new Uint8ClampedArray([0,0,0,0,32,32,32,255,80,80,80,255]);
  const b=new Uint8ClampedArray([255,255,255,0,30,30,30,255,90,90,90,255]);
  expect(diffPixels(a,b,2)).toBe(1);
  expect(()=>diffPixels(a,b.subarray(4),2)).toThrow();
});
it('exports rotated Figma paths in Penpot world coordinates',()=>{
  const result=pathContent([{data:'M 2 3 L 5 7',windingRule:'NONZERO'}],[[0,-1,40],[1,0,30]]);
  expect(result.map(s=>s.params)).toEqual([{x:37,y:32},{x:33,y:35}]);
});

it('writes canonical flow keys and native flex order without mutating the logical tree', async () => {
  const writer = new PenpotWriter('design', 'App');
  const flow = { id: 'start', name: 'Checkout', startingFrame: 'frame' };
  writer.page('page', 'Screens', 0, ['frame'], undefined, [flow]);
  const children = ['a', 'b'];
  writer.shape('page', { id: 'frame', type: 'frame', layout: 'flex', shapes: children });
  const zip = await JSZip.loadAsync(await writer.finish().arrayBuffer());
  const base = 'files/design/pages/page';
  expect(JSON.parse(await zip.file(`${base}.json`)!.async('text')).flows).toEqual({ start: flow });
  expect(JSON.parse(await zip.file(`${base}/frame.json`)!.async('text')).shapes).toEqual(['b', 'a']);
  expect(children).toEqual(['a', 'b']);
});

it('uses the first strong letter per paragraph across runs and detaches absent typography', () => {
  const text = textContent({
    textAlignHorizontal: 'JUSTIFIED', textAlignVertical: 'TOP',
    getStyledTextSegments: () => ['123 ', 'سلام', ' world\nHello دنیا'].map((characters) => ({
      characters, fontName: { family: 'Inter', style: 'Regular' }, fontSize: 14,
      lineHeight: { unit: 'AUTO' }, letterSpacing: { value: 0, unit: 'PIXELS' },
      fills: [], textDecoration: 'NONE', textStyleId: 'remote',
    })),
  } as unknown as TextNode, String, 'file', undefined, new Set());
  const paragraphs = text.children[0].children;
  expect(paragraphs.map(p => p.textDirection)).toEqual(['rtl', 'ltr']);
  expect(paragraphs[0].textAlign).toBe('justify');
  expect(paragraphs[0].children[1]).toMatchObject({ text: 'سلام', typographyRefId: undefined });
});

it('includes image-only library bytes, complete typography, and an empty page without dangling references', async () => {
  const page = { id: 'p', name: 'Styles', loadAsync: async () => {}, findAllWithCriteria: () => [], backgrounds: [] };
  const postMessage = vi.fn();
  vi.stubGlobal('figma', {
    root: { id: 'file', name: 'Demo', children: [page] }, currentPage: page, ui: { postMessage },
    getLocalPaintStylesAsync: async () => [{ id: 'photo', name: 'Photos/Cover', paints: [{ type: 'IMAGE', imageHash: 'photo-bytes', scaleMode: 'FILL' }] }],
    getLocalTextStylesAsync: async () => [{ id: 'bold', name: 'Type/Title', fontName: { family: 'Inter', style: 'Bold Italic' }, fontSize: 20, lineHeight: { unit: 'AUTO' }, letterSpacing: { value: 5, unit: 'PERCENT' }, textCase: 'UPPER' }],
    getImageByHash: () => ({ getBytesAsync: async () => new Uint8Array([0x89, 0x50, 0x4e, 0x47]), getSizeAsync: async () => ({ width: 30, height: 20 }) }),
  });
  try {
    await handleExportBridge({ type: 'export:start', session: 'library', format: 'penpot', scope: 'library', libraries: true });
    const { rows, done } = postMessage.mock.calls[0][0];
    expect(done).toBe(true);
    const [, image, color, typography, outputPage] = rows;
    expect(color.item).toMatchObject({ path: 'Photos', name: 'Cover', image: { id: image.id, width: 30, height: 20, mtype: 'image/png' } });
    expect(typography.item).toMatchObject({ path: 'Type', name: 'Title', fontWeight: '700', fontStyle: 'italic', lineHeight: '1.2', letterSpacing: '1', textTransform: 'uppercase' });
    expect(outputPage).toMatchObject({ kind: 'page', index: 0, roots: [] });
  } finally { vi.unstubAllGlobals(); }
});

it('browses nested layers and exports only checked subtrees, independent of canvas selection', async () => {
  const base = { absoluteTransform: [[1,0,0],[0,1,0]], width: 10, height: 10, visible: true };
  const page = { id: 'page', type: 'PAGE', name: 'Design', backgrounds: [], flowStartingPoints: [], loadAsync: async () => {} };
  const frame = { ...base, id: 'frame', name: 'Card', type: 'FRAME', parent: page };
  const child = { ...base, id: 'child', name: 'Icon', type: 'RECTANGLE', parent: frame };
  const sibling = { ...child, id: 'sibling', name: 'Photo' };
  const other = { ...child, id: 'other', name: 'Outside', parent: page };
  Object.assign(frame, {children: [child, sibling]});
  Object.assign(page, {children: [frame, other], selection: [other]});
  const postMessage = vi.fn();
  vi.stubGlobal('figma', {root: {id: 'file', name: 'Demo'}, currentPage: page, ui: {postMessage},
    getNodeByIdAsync: async (id: string) => [child, frame, sibling, other].find(n => n.id === id)});
  const request = {session: 'pick', pageId: page.id, scope: 'layers', format: 'penpot', type: 'export:start'};
  try {
    await handleExportBridge({...request, type: 'export:layers', parentId: frame.id});
    expect(postMessage.mock.lastCall![0].rows.map((n: SceneNode) => n.name)).toEqual(['Icon', 'Photo']);
    await handleExportBridge({...request, layers: ['child']});
    const names = () => postMessage.mock.lastCall![0].rows.flatMap((r: {item?: {name: string}}) => r.item ? [r.item.name] : []);
    expect(names()).toEqual(['Icon']);
    await handleExportBridge({...request, layers: ['child', 'frame']});
    expect(names()).toEqual(['Card', 'Icon', 'Photo']);
    await expect(handleExportBridge({...request, layers: []})).rejects.toThrow('Select at least one');
    await expect(handleExportBridge({...request, layers: ['deleted']})).rejects.toThrow('removed');
    await expect(handleExportBridge({...request, pageId: 'old', layers: ['child']})).rejects.toThrow('Page changed');
  } finally { vi.unstubAllGlobals(); }
});

it('preserves child links to a selected instance’s main on its dependency page', async () => {
  const base = { absoluteTransform: [[1, 0, 0], [0, 1, 0]], width: 50, height: 40, visible: true };
  const master = { ...base, id: 'main', type: 'COMPONENT', name: 'Buttons/Primary', children: [{ ...base, type: 'RECTANGLE', id: 'face', name: 'Face' }] };
  const copy = { ...base, type: 'INSTANCE', id: 'copy', name: 'Buy', getMainComponentAsync: async () => master,
    children: [{ ...base, type: 'RECTANGLE', id: 'copy-face', name: 'Overridden' }] };
  const page = { id: 'page', name: 'Screens', selection: [copy], flowStartingPoints: [], backgrounds: [], loadAsync: async () => {} };
  const postMessage = vi.fn();
  vi.stubGlobal('figma', { root: { id: 'file', name: 'App' }, currentPage: page, ui: { postMessage } });
  try {
    await handleExportBridge({ type: 'export:start', session: 'instance', scope: 'selection', format: 'penpot' });
    const { rows } = postMessage.mock.calls[0][0];
    const [, , instance, overridden, dependency, component, main, face] = rows;
    expect(instance.item.shapeRef).toBe(main.item.id);
    expect(overridden.item.shapeRef).toBe(face.item.id);
    expect(overridden.item.parentId).toBe(instance.item.id);
    expect(component.item).toMatchObject({ path: 'Buttons', name: 'Primary', mainInstancePage: dependency.id, mainInstanceId: main.item.id });
  } finally { vi.unstubAllGlobals(); }
});
