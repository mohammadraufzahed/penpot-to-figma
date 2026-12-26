import type { Archive } from '../src/shared/parser';
import type { PenpotDocument, PenpotMediaEntry, PenpotShape } from '../src/shared/penpot';
import type { ImportOptions, ImportChunk } from '../src/shared/messages';
import { streamArchive } from '../src/shared/stream';
import { ImportSession } from '../src/sandbox/importer';

export function memoryArchive(doc: PenpotDocument): Archive {
  const pages = new Map(doc.files.flatMap(f => [...f.shapes]));
  return {
    doc, imageCount: new Set(doc.media.values()).size, key: 'fixture', close: async () => undefined,
    hasImage: id => doc.media.has(id),
    count: id => pages.get(id)?.size ?? 0,
    async *scan(id) {
      let chunk: PenpotShape[] = [];
      for (const s of pages.get(id)?.values() ?? []) {
        chunk.push(s);
        if (chunk.length === 128) { yield chunk; chunk = []; }
      }
      if (chunk.length) yield chunk;
    },
    async read(id, ids) { return ids.map(key => pages.get(id)!.get(key)!); },
    async *media(ids = doc.media.keys()) {
      const seen = new Set<PenpotMediaEntry>();
      for (const id of ids) {
        const entry = doc.media.get(id);
        if (entry && !seen.has(entry)) { seen.add(entry); yield entry; }
      }
    }
  };
}

export async function runArchive(source: Archive, options: ImportOptions, observe?: (chunk: ImportChunk, session: ImportSession) => void) {
  let session!: ImportSession;
  await streamArchive(source, options, async payload => {
    const chunk = structuredClone(payload);
    if (chunk.kind === 'start') session = new ImportSession(chunk, () => undefined);
    else await session.consume(chunk);
    observe?.(chunk, session);
  }, new AbortController().signal, () => undefined);
  return session.result();
}

export function importDocument(doc: PenpotDocument, options: ImportOptions) { return runArchive(memoryArchive(doc), options); }
