import { parsePenpotFile } from '../shared/parser';
import { serializePenpotDocument, type TransferPenpotDocument } from '../shared/transfer';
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

let parsedDoc: TransferPenpotDocument | null = null;
let selection: AbortController | undefined;
let importing = false;

function setImporting(active: boolean): void {
  importing = active;
  importBtn.disabled = active || !parsedDoc;
  fileInput.disabled = active;
  dropzone.setAttribute('aria-disabled', String(active));
  optPages.disabled = optLibraries.disabled = optPrototype.disabled = active;
}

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
    if (!importing) dropzone.classList.add('dragover');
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
  if (!parsedDoc || importing) return;
  const options: ImportOptions = {
    createPages: optPages.checked,
    skipLibraries: !optLibraries.checked,
    skipPrototype: !optPrototype.checked
  };
  setImporting(true);
  showWarnings([]);
  setStatus('Importing…');
  setProgress(0);
  try {
    parent.postMessage({ pluginMessage: { type: 'import', document: parsedDoc, options } }, '*');
  } catch (err) {
    setImporting(false);
    setStatus(`Error sending import: ${err instanceof Error ? err.message : String(err)}`);
  }
});

window.onmessage = (event: MessageEvent) => {
  const msg = event.data?.pluginMessage as SandboxToUIMessage | undefined;
  if (!importing || !msg) return;

  if (msg.type === 'progress') {
    const { current, total, message } = msg.progress;
    setProgress(total > 0 ? current / total : 0);
    setStatus(message ?? `${msg.progress.phase} ${current}/${total}`);
  } else if (msg.type === 'result') {
    setImporting(false);
    setProgress(1);
    setStatus(msg.message ?? (msg.success ? 'Import complete' : 'Import failed'));
    showWarnings(msg.warnings ?? []);
  } else if (msg.type === 'error') {
    setImporting(false);
    setProgress(0);
    setStatus(`Error: ${msg.message}`);
  }
};

async function handleFile(file: File): Promise<void> {
  if (importing) return;
  selection?.abort();
  selection = new AbortController();
  const { signal } = selection;
  parsedDoc = null;
  importBtn.disabled = true;
  showWarnings([]);
  setStatus('Parsing .penpot file…');
  setProgress(0.1);
  try {
    const buffer = await file.arrayBuffer();
    if (signal.aborted) return;
    const doc = await parsePenpotFile(buffer, signal);
    if (signal.aborted) return;
    const transfer = serializePenpotDocument(doc);
    await convertImages(transfer, signal);
    if (signal.aborted) return;
    parsedDoc = transfer;
    importBtn.disabled = false;
    const pageCount = transfer.files.reduce((sum, f) => sum + f.pages.length, 0);
    setStatus(`Ready: ${transfer.files.length} file(s), ${pageCount} page(s), ${transfer.media.length} media item(s)`);
    setProgress(0);
  } catch (err) {
    if (signal.aborted) return;
    setProgress(0);
    setStatus(`Failed to parse: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Rasterize unsupported image paints once per storage object, not once per alias. */
async function convertImages(doc: TransferPenpotDocument, signal: AbortSignal): Promise<void> {
  for (const entry of doc.media) {
    if (signal.aborted) return;
    if (entry.contentType !== 'image/webp' && entry.contentType !== 'image/svg+xml') continue;
    const blob = new Blob([entry.bytes as BlobPart], { type: entry.contentType });
    const url = URL.createObjectURL(blob);
    try {
      const image = new Image();
      image.src = url;
      await image.decode();
      if (signal.aborted) return;
      const canvas = document.createElement('canvas');
      canvas.width = image.naturalWidth;
      canvas.height = image.naturalHeight;
      const ctx = canvas.getContext('2d');
      if (!ctx) continue;
      ctx.drawImage(image, 0, 0, canvas.width, canvas.height);
      const png = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/png'));
      if (!png) continue;
      entry.bytes = new Uint8Array(await png.arrayBuffer());
      entry.contentType = 'image/png';
    } catch {
      // Keep the original bytes for the sandbox to try and report if unsupported.
    } finally {
      URL.revokeObjectURL(url);
    }
  }
}
