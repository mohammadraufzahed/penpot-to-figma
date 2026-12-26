import { expect, it } from 'vitest';
import { parsePenpotFile } from '../src/shared/parser';
import type { ImportChunk,ImportOptions } from '../src/shared/messages';
import { streamArchive } from '../src/shared/stream';
import { memoryArchive } from './driver';
import { buildFixture } from './fixtures';
import type { PenpotShape } from '../src/shared/penpot';
import { ROOT_FRAME_ID } from '../src/shared/penpot';
import { resolveSelection } from '../src/shared/selection';

async function collect(options:ImportOptions){
  const doc=await parsePenpotFile(await buildFixture());const f=doc.files[0];
  f.pages=[{id:'one',name:'One'},{id:'two',name:'Two'}];f.components.clear();
  const map=(shapes:Omit<PenpotShape,'name'>[])=>new Map(shapes.map(s=>[s.id,{...s,name:s.id}]));
  f.shapes=new Map([['one',map([{id:'skip',type:'rect'},{id:'outer',type:'frame',shapes:['copy','skip']},{id:'copy',type:'instance',componentId:'component',interactions:[{eventType:'click',actionType:'navigate',destination:'target'}]}])],['two',map([{id:'main',type:'frame',mainInstance:true,componentId:'component'},{id:'target',type:'frame',shapes:['nested']},{id:'nested',type:'rect'},{id:'unused',type:'rect'},{id:ROOT_FRAME_ID,type:'frame',shapes:['target','unused','main']}])]]);
  const chunks:ImportChunk[]=[]; await streamArchive(memoryArchive(doc),options,async c=>{chunks.push(c)},new AbortController().signal,()=>{});return chunks;
}

it('imports exact visual choices, ancestor containers and required dependencies, not neighboring content',async()=>{
  const chunks=await collect({selection:{1:['copy']},dependencies:'include',includeTargets:true});
  const layers=chunks.flatMap(c=>c.kind==='layers'?c.records:[]);
  expect(layers.map(l=>l.shape.id).sort()).toEqual(['outer','copy','main','target','nested'].sort());
  expect(layers.find(l=>l.shape.id==='outer')?.children).toBe(1);
  expect(layers.find(l=>l.shape.id==='copy')?.depth).toBe(1);
  expect(chunks.some(c=>c.kind==='page' && c.dependency && c.page.name.includes('Dependencies'))).toBe(true);
  expect(layers.find(l=>l.shape.id==='target')?.target).toBe(true);
});
it('strict selection leaves dependency pages untouched and sends no extra layers',async()=>{
  const chunks=await collect({selection:{1:['copy']},dependencies:'strict'});
  expect(chunks.flatMap(c=>c.kind==='layers'?c.records.map(l=>l.shape.id):[])).toEqual(['outer','copy']);
  expect(chunks.filter(c=>c.kind==='page')).toHaveLength(1);
});
it.each(['tokens','styles'] as const)('imports %s without creating pages or design layers',async scope=>{
  const chunks=await collect({scope});expect(chunks.map(c=>c.kind)).toEqual(['start','library','finish']);
});

it('uses explicit root membership over stale parent pointers and reports missing component masters', async () => {
  const doc = await parsePenpotFile(await buildFixture());
  const f = doc.files[0];
  f.pages = [{ id: 'one', name: 'One' }];
  f.components.clear();
  const shapes: PenpotShape[] = [
    { id: 'old', name: 'Stale parent', type: 'frame' },
    { id: 'copy', name: 'Copy', type: 'instance', componentId: 'missing', parentId: 'old' },
    { id: ROOT_FRAME_ID, name: 'Root', type: 'frame', shapes: ['copy', 'old'] },
  ];
  f.shapes = new Map([['one', new Map(shapes.map(s => [s.id, s]))]]);
  const result = await resolveSelection(memoryArchive(doc), { 1: ['copy'] },
    { components: true, prototypes: false }, new AbortController().signal);
  expect(result).toEqual({ selected: { 1: ['copy'] }, dependencies: {}, missing: ['missing'] });
});

it('retains whole pages alongside explicit partial selections without dependencies in strict mode', async () => {
  const chunks = await collect({ selection: { 1: [], 2: ['nested'] }, dependencies: 'strict' });
  const layers = chunks.flatMap(c => c.kind === 'layers' ? c.records.map(l => l.shape.id) : []);
  expect(layers.sort()).toEqual(['copy', 'nested', 'outer', 'skip', 'target']);
});
