import { describe, expect, it } from 'vitest';
import { parsePenpotFile } from '../src/shared/parser';
import { deserializePenpotDocument, serializePenpotDocument } from '../src/shared/transfer';
import { buildFixture } from './fixtures';

function containsMap(value: unknown): boolean {
  if (value instanceof Map) return true;
  if (!value || typeof value !== 'object' || value instanceof Uint8Array) return false;
  if (Array.isArray(value)) return value.some(containsMap);
  return Object.values(value).some(containsMap);
}

describe('plugin message transfer serialization', () => {
  it('converts every Map to plain entry arrays and reconstructs the document', async () => {
    const doc = await parsePenpotFile(await buildFixture());

    const transfer = serializePenpotDocument(doc);

    expect(containsMap(transfer)).toBe(false);
    expect(Array.isArray(transfer.files[0]?.shapes)).toBe(true);
    expect(Array.isArray(transfer.media)).toBe(true);

    const restored = deserializePenpotDocument(transfer);
    const originalFile = doc.files[0]!;
    const restoredFile = restored.files[0]!;
    const pageId = originalFile.pages[0]!.id;

    expect(restoredFile.shapes.get(pageId)?.size).toBe(originalFile.shapes.get(pageId)?.size);
    expect(restoredFile.pageRootIds.get(pageId)).toBe(originalFile.pageRootIds.get(pageId));
    expect(restored.media).toBeInstanceOf(Map);
  });

  it('transfers aliased media bytes only once', async () => {
    const doc = await parsePenpotFile(await buildFixture());
    const bytes = new Uint8Array([1, 2, 3]);
    doc.media.set('storage-id', { ids: ['storage-id'], bytes, contentType: 'image/png', name: 'image' });
    doc.media.set('file-media-id', { ids: ['file-media-id'], bytes, contentType: 'image/png', name: 'image' });

    const transfer = serializePenpotDocument(doc);

    expect(transfer.media).toHaveLength(1);
    expect(transfer.media[0]?.[1].ids).toEqual(['storage-id', 'file-media-id']);
  });
});
