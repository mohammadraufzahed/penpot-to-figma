import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChangeTracker, handleChanges } from '../src/sandbox/changes';
import { handleChangesPreview, shapeSource, type ReviewRow, type Source } from '../src/shared/changes';
import { WarningCollector } from '../src/shared/convert/warnings';
import type { PenpotShape } from '../src/shared/penpot';
import type { Archive } from '../src/shared/parser';

const source=(shape:PenpotShape,parent='',order=0)=>shapeSource(shape,{parent,order,children:0},new Map(),false);
async function setup(name = 'Original'){
  const props=new Map<string,string>(), messages:Record<string,unknown>[]=[];
  const page={id:'native-page',type:'PAGE',children:[] as {id:string}[],insertChild(index:number,child:{id:string}){this.children.splice(index,0,child);}};
  const nodes=new Map<string,object>([[page.id,page]]);
  function layer(id:string,name:string){const node={id,type:'RECTANGLE',name,relativeTransform:[[1,0,0],[0,1,0]],parent:page,visible:true,locked:false,remove(){nodes.delete(id);page.children.splice(page.children.indexOf(this),1);}};nodes.set(id,node);page.children.push(node);return node;}
  vi.stubGlobal('figma',{root:{getPluginData:(k:string)=>props.get(k)??'',setPluginData:(k:string,v:string)=>props.set(k,v)},getNodeByIdAsync:async(id:string)=>nodes.get(id)??null,ui:{postMessage:(m:Record<string,unknown>)=>messages.push(m)}});
  const original:PenpotShape={id:'shape',name,type:'rect'},node=layer('native',name),tracker=new ChangeTracker({trackChanges:true,skipLibraries:true});
  tracker.page('page',page as unknown as PageNode);tracker.layer({shape:original,depth:0,children:0},node as unknown as SceneNode,'page');await tracker.finish(new WarningCollector(),async()=>{});
  async function compare(records:Source[]){await handleChanges({type:'changes:begin',session:'review',pageId:'page',fileId:'file'});await handleChanges({type:'changes:compare',session:'review',records,done:true});return messages[messages.length-1].rows as ReviewRow[];}
  return {original,node,page,layer,compare,messages,props};
}
afterEach(()=>vi.unstubAllGlobals());
describe('review before updating',()=>{
  it('round-trips oversized Unicode layer names in bounded journal entries', async () => {
    const {original,compare,props} = await setup('عنوان𐐀'.repeat(12000));
    for (const [key,value] of props) expect(Buffer.byteLength('penpot-import'+key+value)).toBeLessThan(100000);
    expect(await compare([source(original)])).toEqual([]);
    expect((await compare([source({...original,name:'New'})]))[0].fields).toContain('Name');
  });
  it('omits unchanged layers, distinguishes geometry and local changes, and never modifies a node during review',async()=>{
    const {original,node,compare}=await setup();expect(await compare([source(original)])).toEqual([]);
    expect((await compare([source({...original,x:20})]))[0].kind).toBe('Moved');
    node.name='Figma';expect((await compare([source(original)]))[0].kind).toBe('Locally modified');
    const next={...original,name:'Penpot'};expect((await compare([source(next)]))[0].kind).toBe('Conflict');expect(node.name).toBe('Figma');
    await handleChanges({type:'changes:apply',session:'review',id:original.id,decision:'keep'});
    expect(await compare([source(next)])).toEqual([]);expect(node.name).toBe('Figma');
    expect((await compare([source({...next,name:'Third revision'})]))[0].kind).toBe('Conflict');
  });
  it('retains outstanding properties after a partial decision and preserves local edits',async()=>{
    const {original,node,compare,messages}=await setup();
    node.name='Local';
    const shape={...original,x:20,name:'Revised',opacity:0.5};
    const [row]=await compare([source(shape)]);
    expect(row.actions).toContain('geometry');
    await handleChanges({type:'changes:apply',session:'review',id:original.id,decision:'geometry',detail:{shape}});
    expect(node.relativeTransform[0][2]).toBe(20);
    expect(node.name).toBe('Local');
    await handleChanges({type:'changes:list',session:'review'});
    expect(messages.pop()).toMatchObject({rows:[{fields:['Name','Appearance'],kind:'Conflict'}]});
    await handleChanges({type:'changes:apply',session:'review',id:original.id,decision:'name'});
    expect(node.name).toBe('Revised');
    expect((await compare([source(shape)]))[0].fields).toEqual(['Appearance']);
  });
  it('refuses writes when a parent is locked between review and confirmation',async()=>{
    const {original,node,page,compare}=await setup();
    const shape={...original,name:'Update'};
    await compare([source(shape)]);
    Object.assign(page,{locked:true});
    await expect(handleChanges({type:'changes:apply',session:'review',id:original.id,decision:'apply',detail:{shape}})).rejects.toThrow('protected');
    expect(node.name).toBe(original.name);
    expect((await compare([source(shape)]))[0].actions).toEqual(['keep']);
    expect((await compare([]))[0].actions).toEqual(['keep']);
  });
  it('keeps local deletions and requires an explicit restore for later source changes',async()=>{
    const {original,node,compare}=await setup();
    node.remove();
    const [row]=await compare([source(original)]);
    expect(row).toMatchObject({kind:'Locally modified',actions:['keep','apply']});
    await handleChanges({type:'changes:apply',session:'review',id:original.id,decision:'keep'});
    expect(await compare([source(original)])).toEqual([]);
    expect((await compare([source({...original,name:'New'})]))[0].kind).toBe('Conflict');
  });
  it('updates scaled geometry without resetting unrelated fields',async()=>{
    const {original,node,compare}=await setup();
    const resize=vi.fn();Object.assign(node,{resize});
    const shape={...original,selrect:{x:3,y:4,width:100,height:80},transform:{a:2,b:0,c:0,d:1,e:0,f:0}};
    await compare([source(shape)]);
    await handleChanges({type:'changes:apply',session:'review',id:original.id,decision:'apply',detail:{shape}});
    expect(resize).toHaveBeenCalledWith(200,80);
    expect(await compare([source(shape)])).toEqual([]);
  });
  it('does not empty a group that Figma would remove with its final child',async()=>{
    const {page,compare}=await setup();
    page.type='GROUP';
    expect((await compare([]))[0].actions).toEqual(['keep']);
  });
  it('only removes a reviewed, unchanged leaf and forgets it after confirmation',async()=>{
    const {node,page,compare}=await setup();
    const other={id:'untracked'};page.children.push(other);
    await compare([]);
    await handleChanges({type:'changes:apply',session:'review',id:'shape',decision:'delete'});
    expect(page.children).not.toContain(node);
    expect(page.children).toContain(other);
    expect(await compare([])).toEqual([]);
  });
  it('identifies a changed background blur as appearance',async()=>{
    const {original,compare}=await setup();
    expect((await compare([source({...original,backgroundBlur:{value:12}})]))[0].fields).toEqual(['Appearance']);
  });
  it('requires a new review after destination changes and refuses unsafe removal',async()=>{
    const {node,compare,page}=await setup();const [removal]=await compare([]);expect(removal.actions).toContain('delete');node.name='Local edit';
    await expect(handleChanges({type:'changes:apply',session:'review',id:'shape',decision:'delete'})).rejects.toThrow('since review');
    const [conflict]=await compare([]);expect(conflict.actions).not.toContain('delete');expect(page.children).toContain(node);
  });
  it('refuses deletion even when an unchanged container has an untracked child',async()=>{
    const {node,original,compare,page}=await setup();Object.assign(node,{children:[{id:'user-layer'}]});
    const tracker=new ChangeTracker({trackChanges:true,skipLibraries:true});tracker.page('page',page as unknown as PageNode);tracker.layer({shape:original,depth:0,children:0},node as unknown as SceneNode,'page');await tracker.finish(new WarningCollector(),async()=>{});
    expect((await compare([]))[0].actions).toEqual(['keep']);
  });
  it('keeps new layers outside an unrelated, untracked page out of the review',async()=>{
    await setup();await expect(handleChanges({type:'changes:begin',session:'review',pageId:'other',fileId:'file'})).rejects.toThrow('No tracked import');
  });
  it('detects an image revision under the same media ID and a change beyond a long path prefix',()=>{
    const image:PenpotShape={id:'a',name:'Image',type:'image',metadata:{id:'same-id'}},position={parent:'',order:0,children:0};
    expect(shapeSource(image,position,new Map([['same-id','first']]),false).fields.Images).not.toEqual(shapeSource(image,position,new Map([['same-id','second']]),false).fields.Images);
    const shape:PenpotShape={id:'t',name:'Notes',type:'text',characters:'x'.repeat(100000)};expect(source(shape).fields.Content).not.toEqual(source({...shape,characters:shape.characters+'!'}).fields.Content);
  });
  it('refuses a mismatched batch before it can be interpreted as a deletion',async()=>{
    const shape:PenpotShape={id:'tracked',name:'Layer',type:'rect'};
    const archive={doc:{files:[{meta:{id:'f'},pages:[{id:'p'}],components:new Map()}]},count:()=>1,async *scan(){yield [shape];},async read(){return [{...shape,id:'other'}];}} as unknown as Archive;
    const postMessage=vi.fn();vi.stubGlobal('self',{postMessage});
    const session='mismatch';
    await handleChangesPreview(archive,{type:'changes:open',session});
    await expect(handleChangesPreview(archive,{type:'changes:index',session,policy:{skipLibraries:true,skipImages:true,partial:false,skipPrototype:true,fixed:false}})).rejects.toThrow('out-of-order');
    expect(postMessage).not.toHaveBeenCalledWith(expect.objectContaining({type:'changes:batch'}));
    await handleChangesPreview(archive,{type:'changes:close',session});
  });
  it('streams metadata in bounded batches and reads only the confirmed shape payload',async()=>{
    const shapes=Array.from({length:70},(_,i):PenpotShape=>({id:String(i),name:'Shape '+i,type:'rect'}));const byId=new Map(shapes.map(s=>[s.id,s]));
    const archive={doc:{files:[{meta:{id:'f'},pages:[{id:'p',name:'Page'}],components:new Map()}]},count:()=>shapes.length,async *scan(){yield shapes;},async read(_:string,ids:string[]){return ids.map(id=>byId.get(id)!);},async *media(){}} as unknown as Archive;
    const messages:Record<string,unknown>[]=[];vi.stubGlobal('self',{postMessage:(m:Record<string,unknown>)=>messages.push(m)});
    const route=(type:string,data:object={})=>handleChangesPreview(archive,{session:'w',type:'changes:'+type,...data});
    await route('open');expect(messages.pop()).toMatchObject({pageId:'p',fileId:'f'});await route('index',{policy:{skipLibraries:true,skipImages:true}});const first=messages.pop()!;expect(first.done).toBe(false);expect((first.records as Source[]).every(s=>!('shape' in s))).toBe(true);
    await route('next');expect(messages.pop()).toMatchObject({done:true});await route('detail',{id:'69'});expect(messages.pop()).toMatchObject({detail:{shape:{name:'Shape 69'}}});await route('close');
  });
});
