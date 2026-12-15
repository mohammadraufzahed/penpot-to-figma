import { openArchive, type Archive } from '../shared/parser';
import { streamArchive } from '../shared/stream';
import type { ImportChunk, ImportOptions, ImportProgress } from '../shared/messages';

type WorkerRequest =
  | { type: 'open'; file: File }
  | { type: 'start'; options: ImportOptions }
  | { type: 'ack'; id: number }
  | { type: 'pause' | 'resume' | 'cancel' };

let archive: Archive | undefined;
let abort: AbortController | undefined;
let paused = false;
let wake: (() => void) | undefined;
let nextId = 0;
let waiting: { id: number; resolve: () => void } | undefined;

async function gate(): Promise<void> {
  while (paused) await new Promise<void>(resolve => { wake = resolve; });
  abort?.signal.throwIfAborted();
}

async function open(file: File): Promise<void> {
  abort?.abort();
  await archive?.close();
  abort = new AbortController();
  archive = await openArchive(file, abort.signal);
  const names: string[] = [];
  let entries = 0, components = 0;
  for (const data of archive.doc.files) {
    components += data.components.size;
    for (const page of data.pages) {
      names.push(archive.doc.files.length > 1 ? `${data.meta.name} / ${page.name}` : page.name);
      entries += archive.count(page.id);
    }
  }
  self.postMessage({ type: 'ready', names, entries, components, media: archive.imageCount });
}

async function start(options: ImportOptions): Promise<void> {
  if (!archive || !abort) throw new Error('Archive is not open');
  await streamArchive(archive, options, async (chunk: ImportChunk) => {
    await gate();
    const id = ++nextId;
    await new Promise<void>((resolve, reject) => {
      waiting = { id, resolve };
      try { self.postMessage({ type: 'chunk', id, chunk }); }
      catch (error) { waiting = undefined; reject(error); }
    });
    waiting = undefined;
  }, abort.signal, async (progress: ImportProgress) => {
    await gate();
    self.postMessage({ type: 'progress', progress });
  });
  self.postMessage({ type: 'done' });
}

self.onmessage = event => {
  const message = event.data as WorkerRequest;
  if (message.type === 'pause') { paused = true; return; }
  if (message.type === 'resume') { paused = false; wake?.(); wake = undefined; return; }
  if (message.type === 'cancel') {
    abort?.abort(); paused = false; wake?.(); wake = undefined; return;
  }
  if (message.type === 'ack') {
    if (waiting?.id === message.id) waiting.resolve();
    return;
  }
  if (message.type === 'open') { void open(message.file).catch(error => self.postMessage({ type: 'error', message: String(error) })); return; }
  if (message.type === 'start') void start(message.options).catch(error => self.postMessage({ type: 'error', message: String(error) }));
};
