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
  it('sends the image bytes once and restores all lookup IDs after cloning', async () => {
    const doc = await parsePenpotFile(await buildFixture());
    const image = { ids: ['storage', 'photo', 'avatar'], contentType: 'image/webp', bytes: new Uint8Array([4, 2]) };
    for (const id of image.ids) doc.media.set(id, image);
    const transfer = structuredClone(serializePenpotDocument(doc));
    expect(transfer.media).toHaveLength(1);
    const restored = deserializePenpotDocument(transfer);
    expect(restored.media.get('storage')?.bytes).toEqual(image.bytes);
    expect(restored.media.get('photo')).toBe(restored.media.get('storage'));
    expect(restored.media.get('avatar')).toBe(restored.media.get('storage'));
  });

  it('converts every Map to a plain payload and reconstructs the document', async () => {
    const doc = await parsePenpotFile(await buildFixture());

    const transfer = serializePenpotDocument(doc);

    expect(containsMap(transfer)).toBe(false);
    expect(Array.isArray(transfer.files[0]?.shapes)).toBe(true);
    expect(Array.isArray(transfer.media)).toBe(true);

    const restored = deserializePenpotDocument(transfer);
    const originalFile = doc.files[0]!;
    const restoredFile = restored.files[0]!;
    const pageId = originalFile.pages[0]!.id;

    expect(restoredFile.shapes.get(pageId)).toEqual(originalFile.shapes.get(pageId));
    expect(restoredFile.pageRootIds.get(pageId)).toBe(originalFile.pageRootIds.get(pageId));
    expect(restored.media).toBeInstanceOf(Map);
  });
});
