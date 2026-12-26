import { expect,it } from 'vitest';
import { ROOT_FRAME_ID,type PenpotShape } from '../src/shared/penpot';
import { previewPage, intersects, extent, matchesLayer, matchingProperties, selectBranches, similarBoards, summarize, viewportIndex } from '../src/shared/preview';

it('previews explicit stacking order and inherited visibility despite unordered batches',async()=>{
 const shapes:PenpotShape[]=[{id:'label',type:'text',name:'Label',content:'Preview'}, {id:'other',type:'rect',name:'Other'}, {id:'group',type:'group',name:'Group',hidden:true,shapes:['label']},{id:ROOT_FRAME_ID,type:'frame',name:'Root',shapes:['group','other']}];
 const archive={async *scan(){for(const shape of shapes)yield [shape];}};
 const result=await previewPage(archive,'page',new AbortController().signal);
 expect(result.map(n=>[n.name,n.depth,n.hidden])).toEqual([['Group',0,true],['Label',1,true],['Other',0,false]]);
 expect(result[1].text).toBe('Preview');
});
it('fits negative page coordinates and retains paths crossing viewport edges',()=>{
 const a={x:-40,y:-20,width:45,height:0},b={x:200,y:40,width:8,height:8};
 expect(extent([a,b])).toEqual({x:-40,y:-20,width:248,height:68});
 expect(intersects(a,{x:0,y:-30,width:20,height:30})).toBe(true);
 expect(intersects(a,b)).toBe(false);
});

it('honors component role and dimensions without confusing rotated bounds with layer size', () => {
  const layer = summarize({ id: 'copy', name: 'Copy', type: 'frame', componentId: 'Header',
    x: 10, y: 20, width: 100, height: 20, rotation: 90 });
  const filter = { query: 'header', kind: 'frame', component: 'copy', visibility: 'visible', width: 100, height: 20 };
  expect(matchesLayer(layer, filter)).toBe(true);
  expect(matchesLayer(layer, { ...filter, component: 'main' })).toBeFalsy();
  expect(layer.width).toBeCloseTo(20);
  expect(layer.height).toBeCloseTo(100);
  expect(matchingProperties([layer, { ...layer, id: 'other', component: 'Footer' }], layer)).toEqual([layer]);
  expect(viewportIndex([layer])({ x: 60, y: -10, width: 1, height: 1 })).toEqual([layer]);
});

it('selects whole matching board branches but not nested lookalikes or adjacent siblings', () => {
  const board = (id: string, depth = 0, width = 100) => ({
    ...summarize({ id, name: id, type: 'frame', width, height: 80 }), depth,
  });
  const layers = [board('a'), board('a1', 1), board('a2', 2), board('b', 0, 200),
    board('b1', 1), board('c'), board('c1', 1)];
  expect([...similarBoards(layers, new Set(['a', 'a1']))]).toEqual(['a', 'a1', 'a2', 'c', 'c1']);
  expect([...selectBranches(layers, n => n.id === 'a1')]).toEqual(['a1', 'a2']);
});

it('keeps stacking order across fit, zoom and offscreen queries while pruning hidden artwork', () => {
  const layers = [90, -100, 30, 500].map((x, i) => summarize({
    id: String(i), name: String(i), type: 'rect', x, y: 0, width: 200, height: 50, hidden: i === 2,
  }));
  const query = viewportIndex(layers);
  expect(query(extent(layers)).map(n => n.id)).toEqual(['0', '1', '3']);
  expect(query({ x: 94, y: 12, width: 1, height: 1 }).map(n => n.id)).toEqual(['0', '1']);
  expect(query({ x: 94, y: 100, width: 1, height: 1 })).toEqual([]);
});

it('walks deeply nested archives iteratively and inherits locked and hidden flags', async () => {
  const shapes: PenpotShape[] = Array.from({ length: 12000 }, (_, i) => ({
    id: `g${i}`, name: 'Group', type: 'group', hidden: i === 0, locked: i === 1,
    parentId: i ? `g${i - 1}` : ROOT_FRAME_ID,
  }));
  const result = await previewPage({ async *scan() { yield shapes; } }, 'p', new AbortController().signal);
  expect(result[11999]).toMatchObject({ id: 'g11999', depth: 11999, hidden: true, locked: true });
});
