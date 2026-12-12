import { afterEach, expect, it, vi } from 'vitest';
import { crc32 } from 'node:zlib';
import { openArchive } from '../src/shared/parser';
import { runArchive } from './driver';

// JSZip's writer wraps entry counts to 16 bits. Write stored records and a ZIP64
// directory directly, without allocating a JSZip object for each tiny rectangle.
function fixture(pages: number, count: number) {
  const local = Buffer.alloc((count + pages + 1) * 170);
  const directory = Buffer.alloc((count + pages + 1) * 100 + 98);
  let pos = 0, at = 0, entries = 0;
  function add(path: string, data: unknown) {
    const body = JSON.stringify(data);
    const crc = crc32(body);
    local.writeUInt32LE(0x04034b50, pos);
    local.writeUInt16LE(20, pos + 4);
    local.writeUInt32LE(crc, pos + 14);
    local.writeUInt32LE(body.length, pos + 18);
    local.writeUInt32LE(body.length, pos + 22);
    local.writeUInt16LE(path.length, pos + 26);
    local.write(path, pos + 30);
    local.write(body, pos + 30 + path.length);
    directory.writeUInt32LE(0x02014b50, at);
    directory.writeUInt16LE(45, at + 4);
    local.copy(directory, at + 6, pos + 4, pos + 30);
    directory.writeUInt32LE(pos, at + 42);
    directory.write(path, at + 46);
    at += 46 + path.length;
    pos += 30 + path.length + body.length;
    entries++;
  }
  add('manifest.json', { type: 'penpot/export-files', version: 1, files: [{ id: 'f', name: 'Stress' }] });
  for (let p = 0; p < pages; p++) {
    add(`files/f/pages/${p}.json`, { id: String(p), name: String(p), index: p });
    for (let j = 0; j < count / pages; j++) {
      const id = String(p * count / pages + j);
      add(`files/f/pages/${p}/${id}.json`, { id, name: id, type: 'rect', x: j, width: 10, height: 12 });
    }
  }
  directory.writeUInt32LE(0x06064b50, at);
  directory.writeBigUInt64LE(BigInt(44), at + 4);
  directory.writeUInt16LE(45, at + 12);
  directory.writeUInt16LE(45, at + 14);
  directory.writeBigUInt64LE(BigInt(entries), at + 24);
  directory.writeBigUInt64LE(BigInt(entries), at + 32);
  directory.writeBigUInt64LE(BigInt(at), at + 40);
  directory.writeBigUInt64LE(BigInt(pos), at + 48);
  directory.writeUInt32LE(0x07064b50, at + 56);
  directory.writeBigUInt64LE(BigInt(pos + at), at + 64);
  directory.writeUInt32LE(1, at + 72);
  directory.writeUInt32LE(0x06054b50, at + 76);
  directory.fill(255, at + 84, at + 96);
  return new Blob([local.subarray(0, pos), directory.subarray(0, at + 98)]);
}

afterEach(() => { vi.unstubAllGlobals(); });

const count = process.env.PENPOT_STRESS ? 500_000 : 1000;
it.each([1, 20])(`streams ${count} layers over %i page(s) in order`, async pages => {
  let created = 0, page = 0, peakBatch = 0, appended = 0;
  const data = new Map<string, string>();
  const api = {
    root: { getPluginData: (key: string) => data.get(key) ?? '', setPluginData: (key: string, value: string) => data.set(key, value) },
    currentPage: { id: 'initial' },
    setCurrentPageAsync: async (p: { id: string }) => { api.currentPage = p; },
    createPage: () => ({ id: `page${++page}`, appendChild() { appended++; } }),
    createRectangle: () => {
      const number = created++;
      return { id: String(number), name: '', x: -1, y: -1, fills: [], strokes: [],
        resize(w: number, h: number) {
          if (this.name !== String(number) || w !== 10 || h !== 12) throw new Error('Wrong order or geometry');
        } };
    }
  };
  vi.stubGlobal('figma', api);
  const blob = fixture(pages, count);
  const start = performance.now();
  const source = await openArchive(blob);
  try {
    const result = await runArchive(source, {}, chunk => {
      if (chunk.kind === 'layers') peakBatch = Math.max(peakBatch, chunk.records.length);
    });
    process.stdout.write(JSON.stringify({ pages, created, peakBatch, ms: Math.round(performance.now() - start) }) + '\n');
    expect(result.stats).toMatchObject({ pages, nodes: count, warnings: 0, failed: 0 });
    expect(created).toBe(count);
    expect(appended).toBe(count);
    expect(peakBatch).toBeLessThanOrEqual(128);
  } finally { await source.close(); }
}, 120_000);
