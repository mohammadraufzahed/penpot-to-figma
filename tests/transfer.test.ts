import { describe, expect, it } from 'vitest';
import { openArchive, parsePenpotFile } from '../src/shared/parser';
import { streamArchive } from '../src/shared/stream';
import { libraryData, restoreLibrary } from '../src/shared/transfer';
import { buildFixture } from './fixtures';
import { memoryArchive } from './driver';

function containsMap(value: unknown): boolean {
  if (value instanceof Map) return true;
  if (!value || typeof value !== 'object' || value instanceof Uint8Array) return false;
  return Object.values(value).some(containsMap);
}

describe('stream transport', () => {
  it('waits for ACK and registers aliases once, only before their first use', async () => {
    const doc = await parsePenpotFile(await buildFixture());
    const shapes = doc.files[0].shapes.values().next().value!;
    for (let i = 0; i < 300; i++) {
      const id = String(i);
      shapes.set(id, { id, type: 'image', name: id, metadata: { id: i < 150 ? 'photo' : 'alias' } });
    }
    const image = { ids: ['storage', 'photo', 'alias'], contentType: 'image/png', bytes: new Uint8Array([1, 2]) };
    for (const id of image.ids) doc.media.set(id, image);
    const events: string[] = [];
    let busy = false;
    await streamArchive(memoryArchive(doc), {}, async chunk => {
      expect(busy).toBe(false);
      busy = true;
      expect(containsMap(chunk)).toBe(false);
      events.push(chunk.kind);
      if (chunk.kind === 'media') expect(structuredClone(chunk.entry)).toEqual(image);
      if (chunk.kind === 'layers') expect(chunk.records.length).toBeLessThanOrEqual(128);
      await Promise.resolve();
      busy = false;
    }, new AbortController().signal, () => undefined);
    expect(events).toEqual(['start', 'library', 'page', 'media', 'layers', 'layers', 'layers', 'finish']);
  });

  it('keeps file-wide shapes and bytes out of library packets', async () => {
    const source = await openArchive(await buildFixture());
    const file = source.doc.files[0];
    const data = structuredClone(libraryData(file));
    expect(data).not.toHaveProperty('shapes');
    expect(data).not.toHaveProperty('media');
    expect(restoreLibrary(data).tokens).toEqual(file.tokens);
    expect(source.doc.media.size).toBe(0);
    await source.close();
  });
});
