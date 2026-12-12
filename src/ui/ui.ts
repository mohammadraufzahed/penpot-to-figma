import { parsePenpotFile } from '../shared/parser';
import { serializePenpotDocument } from '../shared/transfer';
import type { PenpotDocument, PenpotMediaEntry } from '../shared/penpot';
import type { ImportOptions, SandboxToUIMessage } from '../shared/messages';

const dropzone = document.getElementById('dropzone') as HTMLLabelElement;
const fileInput = document.getElementById('fileInput') as HTMLInputElement;
const importBtn = document.getElementById('importBtn') as HTMLButtonElement;
const statusEl = document.getElementById('status') as HTMLDivElement;
const warningsEl = document.getElementById('warnings') as HTMLDivElement;
const progressBar = document.getElementById('progressBar') as HTMLDivElement;
const optPages = document.getElementById('optPages') as HTMLInputElement;
const optLibraries = document.getElementById('optLibraries') as HTMLInputElement;
const optPrototype = document.getElementById('optPrototype') as HTMLInputElement;

let parsedDoc: PenpotDocument | null = null;

function setStatus(msg: string): void {
  statusEl.textContent = msg;
}

function setProgress(pct: number): void {
  progressBar.style.width = `${Math.round(pct * 100)}%`;
}

function showWarnings(warnings: Array<{ message: string; shapeId?: string; shapeName?: string }>): void {
  warningsEl.innerHTML = '';
  if (warnings.length === 0) return;
  const header = document.createElement('div');
  header.textContent = `Warnings (${warnings.length}):`;
  header.style.fontWeight = 'bold';
  warningsEl.appendChild(header);
  for (const w of warnings.slice(0, 100)) {
    const div = document.createElement('div');
    div.className = 'warning';
    div.textContent = `${w.shapeName ? `[${w.shapeName}] ` : ''}${w.message}`;
    warningsEl.appendChild(div);
  }
  if (warnings.length > 100) {
    const more = document.createElement('div');
    more.textContent = `…and ${warnings.length - 100} more`;
    warningsEl.appendChild(more);
  }
}

dropzone.addEventListener('keydown', e => {
  if (e.key === 'Enter' || e.key === ' ') {
    e.preventDefault();
    fileInput.click();
  }
});
fileInput.addEventListener('change', () => {
  const file = fileInput.files?.[0];
  if (file) {
    void handleFile(file);
    fileInput.value = '';
  }
});

for (const eventName of ['dragenter', 'dragover']) {
  dropzone.addEventListener(eventName, e => {
    e.preventDefault();
    dropzone.classList.add('dragover');
  });
}
dropzone.addEventListener('dragleave', () => dropzone.classList.remove('dragover'));
dropzone.addEventListener('drop', e => {
  e.preventDefault();
  dropzone.classList.remove('dragover');

  let file: File | null = null;
  if (e.dataTransfer?.items) {
    for (const item of Array.from(e.dataTransfer.items)) {
      if (item.kind === 'file') {
        file = item.getAsFile();
        break;
      }
    }
  }
  file ??= e.dataTransfer?.files?.[0] ?? null;
  if (file) void handleFile(file);
});

importBtn.addEventListener('click', () => {
  if (!parsedDoc) return;
  const options: ImportOptions = {
    createPages: optPages.checked,
    skipLibraries: !optLibraries.checked,
    skipPrototype: !optPrototype.checked
  };
  importBtn.disabled = true;
  setStatus('Importing…');
  setProgress(0);
  try {
    parent.postMessage({ pluginMessage: { type: 'import', document: serializePenpotDocument(parsedDoc), options } }, '*');
  } catch (err) {
    importBtn.disabled = false;
    setStatus(`Error sending import: ${err instanceof Error ? err.message : String(err)}`);
  }
});

window.onmessage = (event: MessageEvent) => {
  const msg = event.data?.pluginMessage as SandboxToUIMessage | undefined;
  if (!msg) return;

  if (msg.type === 'progress') {
    const { current, total, message } = msg.progress;
    setProgress(total > 0 ? current / total : 0);
    setStatus(message ?? `${msg.progress.phase} ${current}/${total}`);
  } else if (msg.type === 'result') {
    importBtn.disabled = false;
    setProgress(1);
    setStatus(msg.message ?? (msg.success ? 'Import complete' : 'Import failed'));
    showWarnings(msg.warnings ?? []);
  } else if (msg.type === 'error') {
    importBtn.disabled = false;
    setStatus(`Error: ${msg.message}`);
  }
};

async function handleFile(file: File): Promise<void> {
  setStatus('Parsing .penpot file…');
  setProgress(0.1);
  try {
    const buffer = await file.arrayBuffer();
    const doc = await parsePenpotFile(buffer);
    await convertWebpImages(doc);
    parsedDoc = doc;
    importBtn.disabled = false;
    const fileCount = doc.files.length;
    const pageCount = doc.files.reduce((sum, f) => sum + f.pages.length, 0);
    const mediaCount = new Set(Array.from(doc.media.values(), entry => entry.bytes)).size;
    setStatus(`Ready: ${fileCount} file(s), ${pageCount} page(s), ${mediaCount} media item(s)`);
    setProgress(0);
  } catch (err) {
    setStatus(`Failed to parse: ${err instanceof Error ? err.message : String(err)}`);
    parsedDoc = null;
    importBtn.disabled = true;
  }
}

/** Figma createImage doesn't support WebP; convert to PNG via canvas in the UI iframe. */
async function convertWebpImages(doc: PenpotDocument): Promise<void> {
  const groups = new Map<Uint8Array, PenpotMediaEntry[]>();
  for (const entry of doc.media.values()) {
    if (entry.contentType !== 'image/webp') continue;
    const entries = groups.get(entry.bytes) ?? [];
    entries.push(entry);
    groups.set(entry.bytes, entries);
  }

  const work = Array.from(groups.values());
  let next = 0;
  const workers = Array.from({ length: Math.min(2, work.length) }, async () => {
    while (next < work.length) {
      const entries = work[next++];
      const first = entries?.[0];
      if (!entries || !first) continue;
      try {
        const blob = new Blob([first.bytes as unknown as BlobPart], { type: 'image/webp' });
        const bitmap = await createImageBitmap(blob);
        const canvas = document.createElement('canvas');
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        const ctx = canvas.getContext('2d');
        if (!ctx) continue;
        ctx.drawImage(bitmap, 0, 0);
        const pngBlob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/png'));
        if (!pngBlob) continue;
        const pngBytes = new Uint8Array(await pngBlob.arrayBuffer());
        for (const entry of entries) {
          entry.bytes = pngBytes;
          entry.contentType = 'image/png';
        }
      } catch {
        // Leave as-is; sandbox will skip with warning.
      }
    }
  });
  await Promise.all(workers);
}
