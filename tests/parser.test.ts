import { describe, it, expect } from 'vitest';
import JSZip from 'jszip';
import { openArchive, parsePenpotFile, ROOT_FRAME_ID } from '../src/shared/parser';

const FILE_ID = '11111111-1111-1111-1111-111111111111';
const PAGE_ID = '22222222-2222-2222-2222-222222222222';
const RECT_ID = '33333333-3333-3333-3333-333333333333';
const TEXT_ID = '44444444-4444-4444-4444-444444444444';
const MEDIA_STORAGE_ID = '55555555-5555-5555-5555-555555555555';
const MEDIA_FILE_ID = '66666666-6666-6666-6666-666666666666';
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);

async function buildFixture(): Promise<ArrayBuffer> {
  const zip = new JSZip();

  zip.file('manifest.json', JSON.stringify({
    type: 'penpot/export-files',
    version: 3,
    files: [{ id: FILE_ID, name: 'Test File' }]
  }));

  zip.file(`files/${FILE_ID}.json`, JSON.stringify({ id: FILE_ID, name: 'Test File' }));

  zip.file(`files/${FILE_ID}/pages/${PAGE_ID}.json`, JSON.stringify({
    id: PAGE_ID,
    name: 'Page 1',
    index: 0,
    background: '#ffffff'
  }));

  zip.file(`files/${FILE_ID}/pages/${PAGE_ID}/${ROOT_FRAME_ID}.json`, JSON.stringify({
    id: ROOT_FRAME_ID,
    name: 'Root',
    type: 'frame',
    x: 0,
    y: 0,
    width: 1000,
    height: 800,
    shapes: [RECT_ID, TEXT_ID]
  }));

  zip.file(`files/${FILE_ID}/pages/${PAGE_ID}/${RECT_ID}.json`, JSON.stringify({
    id: RECT_ID,
    name: 'Card',
    type: 'rect',
    x: 10,
    y: 20,
    width: 200,
    height: 100,
    r1: 8,
    fills: [{ fillColor: '#ff0000', fillOpacity: 1 }],
    strokes: [{ strokeColor: '#00ff00', strokeWidth: 2 }]
  }));

  zip.file(`files/${FILE_ID}/pages/${PAGE_ID}/${TEXT_ID}.json`, JSON.stringify({
    id: TEXT_ID,
    name: 'Title',
    type: 'text',
    x: 10,
    y: 140,
    width: 300,
    height: 40,
    content: {
      type: 'root',
      children: [
        {
          type: 'paragraph-set',
          children: [
            {
              type: 'paragraph',
              textAlign: 'left',
              children: [
                { text: 'Hello ', fontSize: '16', fontWeight: 'bold' },
                { text: 'World', fontSize: '16', fontWeight: 'regular', fontStyle: 'italic' }
              ]
            }
          ]
        }
      ]
    }
  }));

  // Tokens (W3C-style)
  zip.file(`files/${FILE_ID}/tokens.json`, JSON.stringify({
    color: {
      primary: { $value: '#3366ff', $type: 'color' },
      alias: { $value: '{color.primary}', $type: 'color' }
    }
  }));

  // Media: storage object + metadata + file media entry
  zip.file(`objects/${MEDIA_STORAGE_ID}.png`, PNG_BYTES);
  zip.file(`objects/${MEDIA_STORAGE_ID}.json`, JSON.stringify({ contentType: 'image/png' }));
  zip.file(`files/${FILE_ID}/media/${MEDIA_FILE_ID}.json`, JSON.stringify({
    id: MEDIA_FILE_ID,
    name: 'photo.png',
    mediaId: MEDIA_STORAGE_ID,
    mtype: 'image/png',
    width: 100,
    height: 100
  }));

  return zip.generateAsync({ type: 'arraybuffer' });
}

describe('openArchive', () => {
  it('normalizes native flex children once per read without reversing grid children', async () => {
    const zip = await JSZip.loadAsync(await buildFixture());
    for (const layout of ['flex', 'grid']) {
      zip.file(`files/${FILE_ID}/pages/${PAGE_ID}/${layout}.json`, JSON.stringify({
        id: layout, type: 'frame', layout, shapes: [TEXT_ID, RECT_ID]
      }));
    }
    const archive = await openArchive(await zip.generateAsync({type: 'uint8array'}));
    try {
      for (let i = 0; i < 2; i++) {
        const [flex, grid] = await archive.read(PAGE_ID, ['flex', 'grid']);
        expect(flex.shapes).toEqual([RECT_ID, TEXT_ID]);
        expect(grid.shapes).toEqual([TEXT_ID, RECT_ID]);
      }
      expect(archive.hasImage?.(MEDIA_FILE_ID)).toBe(true);
      expect(archive.hasImage?.('missing')).toBe(false);
    } finally { await archive.close(); }
  });
  it('indexes compressed Files without loading them whole and reads only ordered batches', async () => {
    const zip = await JSZip.loadAsync(await buildFixture());
    const base = `files/${FILE_ID}/pages/${PAGE_ID}`;
    for (let i = 0; i < 300; i++) {
      zip.file(`${base}/${i}.json`, JSON.stringify({ id: `s-${i}`, name: `Item ${i}`, type: 'rect' }));
    }
    zip.file('objects/unused.png', new Uint8Array(2 * 1024 * 1024), { compression: 'STORE' });
    const buffer = await zip.generateAsync({ type: 'arraybuffer', compression: 'DEFLATE', streamFiles: true });
    const ranges: number[] = [];
    class RangedBlob extends Blob {
      override slice(start?: number, end?: number) {
        const part = super.slice(start, end);
        ranges.push(part.size);
        return part;
      }
      override async arrayBuffer(): Promise<ArrayBuffer> { throw new Error('Read the whole file'); }
    }
    const archive = await openArchive(new RangedBlob([buffer]));
    try {
      expect(archive.doc.files[0].shapes.size).toBe(0);
      expect(archive.doc.media.size).toBe(0);
      expect(archive.imageCount).toBe(2);
      expect(archive.count(PAGE_ID)).toBe(303);
      const ids = [];
      for await (const batch of archive.scan(PAGE_ID)) {
        expect(batch.length).toBeLessThanOrEqual(128);
        ids.push(...batch.map(shape => shape.id));
      }
      expect(ids).toEqual([ROOT_FRAME_ID, RECT_ID, TEXT_ID, ...Array.from({ length: 300 }, (_, i) => `s-${i}`)]);
      const requested = ['s-299', 's-0', TEXT_ID, 's-299'];
      const shapes = await archive.read(PAGE_ID, requested);
      expect(shapes.map(shape => shape.id)).toEqual(requested);
      expect(shapes[0].name).toBe('Item 299');
      expect(archive.size?.(PAGE_ID, 's-299')).toBe(JSON.stringify(shapes[0]).length);
      await expect(archive.read(PAGE_ID, ['missing'])).rejects.toThrow('missing');
      const media = [];
      for await (const item of archive.media([MEDIA_FILE_ID, MEDIA_STORAGE_ID, MEDIA_FILE_ID])) media.push(item);
      expect(media).toHaveLength(1);
      expect(media[0].ids).toEqual([MEDIA_STORAGE_ID, MEDIA_FILE_ID]);
      expect(media[0].bytes).toEqual(PNG_BYTES);
      expect(media[0].bytes.buffer.byteLength).toBe(PNG_BYTES.length);
      expect(ranges.reduce((sum, n) => sum + n, 0)).toBeLessThan(buffer.byteLength);
    } finally { await archive.close(); }
  });

  it('preserves duplicate IDs, including colliding filenames, during random access and rescans', async () => {
    const zip = await JSZip.loadAsync(await buildFixture());
    const base = `files/${FILE_ID}/pages/${PAGE_ID}`;
    zip.file(`${base}/other.json`, JSON.stringify({ id: RECT_ID, name: 'Other', type: 'circle' }));
    zip.file(`${base}/last.json`, JSON.stringify({ id: 'other', name: 'Last', type: 'rect' }));
    const archive = await openArchive(await zip.generateAsync({ type: 'uint8array' }));
    try {
      expect((await archive.read(PAGE_ID, ['other']))[0].name).toBe('Last');
      const scanned = [];
      for await (const batch of archive.scan(PAGE_ID)) scanned.push(...batch);
      expect(new Set(scanned.map(shape => shape.id)).size).toBe(5);
      expect(scanned[3]).toMatchObject({ name: 'Other', type: 'circle', importError: expect.stringContaining(RECT_ID) });
      expect(await archive.read(PAGE_ID, scanned.map(shape => shape.id))).toEqual(scanned);
    } finally { await archive.close(); }
  });

  it('changes the resume key for a same-size edit and accepts subarray inputs', async () => {
    const bytes = await buildFixture();
    const zip = await JSZip.loadAsync(bytes);
    const path = `files/${FILE_ID}/pages/${PAGE_ID}/${RECT_ID}.json`;
    const shape = zip.file(path)!;
    zip.file(path, (await shape.async('string')).replace('Card', 'Tile'), { date: shape.date });
    const edited = await zip.generateAsync({ type: 'arraybuffer' });
    expect(edited.byteLength).toBe(bytes.byteLength);
    const padded = new Uint8Array(bytes.byteLength + 10);
    padded.set(new Uint8Array(bytes), 5);
    const archives = await Promise.all([openArchive(bytes), openArchive(padded.subarray(5, -5)), openArchive(edited)]);
    try {
      expect(archives[0].key).toBe(archives[1].key);
      expect(archives[0].key).not.toBe(archives[2].key);
    } finally { await Promise.all(archives.map(archive => archive.close())); }
  });

  it('reads ZIP64 entry offsets even in small archives', async () => {
    const bytes = Buffer.from(await buildFixture());
    const end = bytes.length - 22;
    const first = bytes.readUInt32LE(end + 16);
    const extra = first + 46 + bytes.readUInt16LE(first + 28);
    const field = Buffer.alloc(12);
    field.writeUInt16LE(1, 0);
    field.writeUInt16LE(8, 2);
    field.writeBigUInt64LE(BigInt(bytes.readUInt32LE(first + 42)), 4);
    bytes.writeUInt32LE(0xffffffff, first + 42);
    bytes.writeUInt16LE(field.length, first + 30);
    bytes.writeUInt32LE(bytes.readUInt32LE(end + 12) + field.length, end + 12);
    const archive = await openArchive(Buffer.concat([bytes.subarray(0, extra), field, bytes.subarray(extra)]));
    try { expect(archive.doc.manifest.files[0].id).toBe(FILE_ID); }
    finally { await archive.close(); }
  });

  it('reports a lazy media checksum failure once with all aliases and continues reading', async () => {
    const bytes = Buffer.from(await buildFixture());
    bytes[bytes.indexOf(PNG_BYTES)] ^= 1;
    const archive = await openArchive(bytes);
    try {
      const items = [];
      for await (const image of archive.media([MEDIA_FILE_ID, MEDIA_STORAGE_ID])) items.push(image);
      expect(items).toEqual([expect.objectContaining({
        ids: [MEDIA_STORAGE_ID, MEDIA_FILE_ID], bytes: new Uint8Array(), importError: expect.stringContaining('checksum')
      })]);
      expect((await archive.read(PAGE_ID, [RECT_ID]))[0].name).toBe('Card');
    } finally { await archive.close(); }
  });

  it('aborts indexing and lazy reads without converting cancellation into a fallback', async () => {
    const buffer = await buildFixture();
    const controller = new AbortController();
    const archive = await openArchive(buffer);
    try {
      const { signal } = controller;
      controller.abort(new Error('Stopped'));
      await expect(openArchive(buffer, signal)).rejects.toThrow('Stopped');
      await expect(archive.scan(PAGE_ID, signal)[Symbol.asyncIterator]().next()).rejects.toThrow('Stopped');
      await expect(archive.read(PAGE_ID, [RECT_ID], signal)).rejects.toThrow('Stopped');
      await expect(archive.media([MEDIA_FILE_ID], signal)[Symbol.asyncIterator]().next()).rejects.toThrow('Stopped');
    } finally { await archive.close(); }
  });
});

describe('parsePenpotFile', () => {
  it('parses manifest, pages, shapes, tokens and media', async () => {
    const buffer = await buildFixture();
    const doc = await parsePenpotFile(buffer);

    expect(doc.manifest.type).toBe('penpot/export-files');
    expect(doc.files).toHaveLength(1);

    const file = doc.files[0]!;
    expect(file.meta.name).toBe('Test File');
    expect(file.pages).toHaveLength(1);
    expect(file.pages[0]!.name).toBe('Page 1');

    expect(file.pageRootIds.get(PAGE_ID)).toBe(ROOT_FRAME_ID);

    const shapes = file.shapes.get(PAGE_ID)!;
    expect(shapes.size).toBe(3);

    const rect = shapes.get(RECT_ID)!;
    expect(rect.type).toBe('rect');
    expect(rect.fills?.[0]?.fillColor).toBe('#ff0000');
    expect(rect.r1).toBe(8);

    const text = shapes.get(TEXT_ID)!;
    expect(text.type).toBe('text');

    // Media linked under both storage id and file-media id.
    expect(doc.media.has(MEDIA_STORAGE_ID)).toBe(true);
    expect(doc.media.has(MEDIA_FILE_ID)).toBe(true);
    const entry = doc.media.get(MEDIA_FILE_ID)!;
    expect(entry.contentType).toBe('image/png');
    expect(Array.from(entry.bytes)).toEqual(Array.from(PNG_BYTES));
  });

  it('retains rootless siblings and stable shape order across batches and sorts pages by index', async () => {
    const zip = new JSZip();
    const base = `files/${FILE_ID}`;
    zip.file('manifest.json', JSON.stringify({
      type: 'penpot/export-files', version: 1, files: [{ id: FILE_ID, name: 'Design', features: [] }]
    }));
    zip.file(`${base}/pages/${PAGE_ID}.json`, JSON.stringify({ id: PAGE_ID, name: 'Boards', index: 1 }));
    zip.file(`${base}/pages/cover.json`, JSON.stringify({ id: 'cover', name: 'Cover', index: 0 }));
    const ids = Array.from({ length: 35 }, (_, i) => `shape-${i}`);
    for (const id of ids) {
      zip.file(`${base}/pages/${PAGE_ID}/${id}.json`, JSON.stringify({
        id, type: id === ids[0] ? 'frame' : 'rect', parentId: ROOT_FRAME_ID
      }));
    }
    zip.file(`${base}/pages/${PAGE_ID}/thumbnails/bad.json`, 'not a shape');
    zip.file(`${base}/tokens.json`, JSON.stringify({ $metadata: { tokenSetOrder: ['Core'] } }));
    zip.file(`${base}/tokens-status.json`, JSON.stringify({ activeSets: ['Core'], activeThemes: ['Day'] }));
    const doc = await parsePenpotFile(await zip.generateAsync({ type: 'uint8array', compression: 'DEFLATE' }));
    const file = doc.files[0];
    expect(file.pages.map(page => page.name)).toEqual(['Cover', 'Boards']);
    expect(file.pageRootIds.has(PAGE_ID)).toBe(false);
    expect([...file.shapes.get(PAGE_ID)!.keys()]).toEqual(ids);
    expect(file.shapes.get('cover')?.size).toBe(0);
    expect(file.tokens?.$metadata).toEqual({ tokenSetOrder: ['Core'], activeSets: ['Core'], activeThemes: ['Day'] });
  });

  it('shares one image across files and excludes generated object thumbnails', async () => {
    const zip = new JSZip();
    const files = [{ id: FILE_ID, name: 'Design' }, { id: 'library', name: 'Library' }];
    zip.file('manifest.json', JSON.stringify({ type: 'penpot/export-files', version: 1, files }));
    zip.file('objects/preview.png', PNG_BYTES);
    zip.file('objects/preview.json', JSON.stringify({ bucket: 'file-object-thumbnail', contentType: 'image/png' }));
    zip.file(`objects/${MEDIA_STORAGE_ID}.bin`, PNG_BYTES);
    zip.file(`objects/${MEDIA_STORAGE_ID}.json`, JSON.stringify({ 'content-type': 'IMAGE/PNG; charset=binary' }));
    zip.file(`files/${FILE_ID}/media/${MEDIA_FILE_ID}.json`, JSON.stringify({ id: MEDIA_FILE_ID, mediaId: MEDIA_STORAGE_ID }));
    zip.file('files/library/media/other.json', JSON.stringify({ id: 'other', 'media-id': MEDIA_STORAGE_ID }));
    const doc = await parsePenpotFile(await zip.generateAsync({ type: 'uint8array' }));
    const image = doc.media.get(MEDIA_STORAGE_ID)!;
    expect(doc.media.has('preview')).toBe(false);
    expect(image.ids).toEqual([MEDIA_STORAGE_ID, MEDIA_FILE_ID, 'other']);
    expect(image.contentType).toBe('image/png');
    expect(doc.media.get(MEDIA_FILE_ID)).toBe(image);
    expect(doc.media.get('other')).toBe(image);
  });

  it('preserves a corrupt shape by filename with a warning and keeps its siblings', async () => {
    const zip = await JSZip.loadAsync(await buildFixture());
    const path = `files/${FILE_ID}/pages/${PAGE_ID}/${RECT_ID}.json`;
    zip.file(path, '{');
    const doc = await parsePenpotFile(await zip.generateAsync({ type: 'uint8array' }));
    const shapes = doc.files[0].shapes.get(PAGE_ID)!;
    expect(shapes.get(RECT_ID)).toMatchObject({ id: RECT_ID, name: expect.stringContaining(RECT_ID), importError: expect.stringContaining(path) });
    expect(shapes.get(TEXT_ID)?.type).toBe('text');
  });

  it('identifies malformed page metadata instead of producing an empty page', async () => {
    const zip = await JSZip.loadAsync(await buildFixture());
    const path = `files/${FILE_ID}/pages/${PAGE_ID}.json`;
    zip.file(path, '{');
    await expect(openArchive(await zip.generateAsync({ type: 'uint8array' }))).rejects.toThrow(path);
  });

  it('rejects unsupported manifest versions rather than importing an empty document', async () => {
    const zip = new JSZip();
    zip.file('manifest.json', JSON.stringify({ type: 'penpot/export-files', version: 42, files: [{ id: FILE_ID }] }));
    const bytes = await zip.generateAsync({ type: 'uint8array' });
    await expect(parsePenpotFile(bytes)).rejects.toThrow('Unsupported Penpot manifest version: 42');
  });

  it('rejects non-penpot files', async () => {
    const zip = new JSZip();
    zip.file('manifest.json', JSON.stringify({ type: 'something-else' }));
    const buffer = await zip.generateAsync({ type: 'arraybuffer' });
    await expect(parsePenpotFile(buffer)).rejects.toThrow('Not a Penpot .penpot file');
  });
});
