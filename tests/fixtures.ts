import JSZip from 'jszip';
import { ROOT_FRAME_ID } from '../src/shared/parser';

export async function buildFixture(): Promise<Uint8Array> {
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
