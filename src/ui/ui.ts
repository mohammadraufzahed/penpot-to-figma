import type { ImportChunk, ImportOptions, ImportProgress, ImportResult, ImportStats, SandboxToUIMessage, UIToSandboxMessage } from '../shared/messages';
import type { PenpotMediaEntry } from '../shared/penpot';
import ArchiveWorker from './worker?worker&inline';

const el = (id: string) => document.getElementById(id)!;
const input = (id: string) => el(id) as HTMLInputElement;
const fileInput = input('fileInput');
const dropzone = el('dropzone') as HTMLButtonElement;
const options = el('options') as HTMLFormElement;
const importBtn = el('importBtn') as HTMLButtonElement;
const pauseBtn = el('pauseBtn') as HTMLButtonElement;
const cancelBtn = el('cancelBtn') as HTMLButtonElement;
const backBtn = el('backBtn');
const progressBar = el('progressBar') as HTMLProgressElement;
const fromPage = input('fromPage'), toPage = input('toPage');
const fromRoot = input('fromRoot'), toRoot = input('toRoot');
const format = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 }).format;
const counters = ['pages', 'nodes', 'components', 'images', 'textNodes', 'variables', 'instances', 'restored', 'failed'] as const;
const phases: Record<string, string> = {
  index: 'Indexing archive', libraries: 'Preparing libraries', layers: 'Importing layers',
  page: 'Opening page', fonts: 'Loading fonts', layout: 'Finishing layout', order: 'Restoring layer order',
  prototype: 'Linking interactions', done: 'Finishing import'
};

const units: Record<string, string> = { layers: ' layers', index: ' entries', layout: ' containers', order: ' moves', prototype: ' interactions' };
let archiveWorker: Worker | undefined;
let opening: AbortController | undefined;
let chunkId = 0;
let selectedFile: File | undefined;
const sectionRetry = el('sectionRetry') as HTMLButtonElement;
const sectionOption = document.querySelector<HTMLInputElement>('input[value="sections"]')!;
let pageBoxes: HTMLInputElement[] = [];
function destinationHint() {
  const n = pageBoxes.filter(box => box.checked).length;
  const separate = document.querySelector<HTMLInputElement>('input[value="pages"]')!.checked;
  el('pageSummary').textContent = `${n} of ${pageBoxes.length} selected · Choose pages`;
  importBtn.disabled = !archiveWorker || n === 0;
  el('destinationHint').textContent = !n ? 'Select at least one page.' : separate
    ? `Up to ${n} new Figma pages. Your plan’s page limit applies.`
    : `${sectionOption.checked ? `Up to ${n} named sections.` : 'Source coordinates may overlap.'} No new Figma pages.`;
}
function selectPages(all?: boolean) {
  fromPage.value = toPage.value = '';
  toPage.min = '1';
  if (all !== undefined) for (const box of pageBoxes) box.checked = all;
  destinationHint();
}
el('pageList').onchange = () => selectPages();
el('allPages').onclick = () => selectPages(true);
el('noPages').onclick = () => selectPages(false);

function state(label: string, tone = '') {
  const badge = el('state');
  if (badge.textContent !== label) badge.textContent = label;
  if (badge.dataset.tone !== tone) badge.dataset.tone = tone;
}

function status(message: string, error = false): void {
  if (el('status').textContent !== message) el('status').title = el('status').textContent = message;
  el('status').classList.toggle('error', error);
}

function setup(message: string, error = false): void {
  state(error ? 'Check file' : archiveWorker ? 'Ready' : 'Local only', error ? 'waiting' : '');
  options.hidden = false;
  el('dashboard').hidden = true;
  importBtn.disabled = !archiveWorker || !pageBoxes.some(box => box.checked);
  status(message, error);
}

function dashboard(preparing: boolean): void {
  state(preparing ? 'Reading' : 'Starting');
  el('layer').textContent = '';
  options.hidden = true;
  importBtn.disabled = true;
  el('dashboard').hidden = false;
  el('stats').hidden = el('timing').hidden = pauseBtn.hidden = preparing;
  backBtn.hidden = true;
  sectionRetry.hidden = true;
  cancelBtn.hidden = cancelBtn.disabled = pauseBtn.disabled = false;
  pauseBtn.textContent = 'Pause';
  el('warnings').hidden = el('warningCount').hidden = true;
  el('warnings').removeAttribute('open');
  el('warningList').replaceChildren();
  progressBar.removeAttribute('value');
  el('page').textContent = el('amount').textContent = el('percent').textContent = '';
  el('phase').textContent = preparing ? 'Reading archive' : 'Preparing import';
}

function showProgress(current: number, total: number, unit: string): void {
  if (total <= 0) {
    progressBar.removeAttribute('value');
    el('amount').textContent = el('percent').textContent = '';
    return;
  }
  progressBar.max = total;
  progressBar.value = current;
  el('amount').textContent = `${format(current)} / ${format(total)}${unit}`;
  el('percent').textContent = `${format(progressBar.position * 100)}%`;
}

function showStats(stats: Partial<ImportStats>): void {
  for (const key of counters) {
    const n = stats[key];
    if (n !== undefined) el(key).textContent = format(n);
  }
  if (stats.warnings !== undefined) {
    el('warningCount').hidden = !stats.warnings;
    el('warningCount').textContent = `Warnings: ${format(stats.warnings)}`;
  }
}

function showResult({ stats, warnings }: ImportResult): void {
  showStats(stats);
  if (!warnings.length) return;
  el('warningCount').hidden = true;
  el('warnings').hidden = false;
  el('warningSummary').textContent = `Warnings: ${format(stats.warnings)}` +
    (stats.warnings > warnings.length ? ` (showing first ${warnings.length})` : '');
  for (const warning of warnings) {
    const row = document.createElement('div');
    const name = warning.shapeName || warning.shapeId;
    row.textContent = name ? `[${name}] ${warning.message}` : warning.message;
    el('warningList').appendChild(row);
  }
}

function duration(seconds: number): string {
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds / 60) % 60;
  return `${hours ? `${hours}h ` : ''}${minutes || hours ? `${minutes}m ` : ''}${Math.floor(seconds % 60)}s`;
}

async function run(worker: Worker, settings: ImportOptions): Promise<void> {
  const session = crypto.getRandomValues(new Uint32Array(4)).join('-');
  function post(message: UIToSandboxMessage | { type: 'ping' }) {
    parent.postMessage({ pluginMessage: { ...message, session } }, '*');
  }
  let connected!: () => void;
  const ready = new Promise<void>(resolve => { connected = resolve; });
  const controller = new AbortController();
  const { signal } = controller;
  let started = false;
  let pending: { id: number; resolve: () => void; reject: (error: Error) => void } | undefined;
  let result: ImportResult | undefined;
  let failure: string | undefined;
  let finish!: () => void;
  const terminal = new Promise<void>(resolve => { finish = resolve; });
  let resume: (() => void) | undefined;
  let paused: Promise<void> | undefined;
  let pausedAt = 0;
  let start = performance.now();
  let layerStart: number | undefined;
  let layers = 0, total = 0;
  let layerEnd: number | undefined;
  let sampleTime = 0, sampleNodes = 0, recentSpeed = 0;
  let phase = 'Connecting to Figma';
  let description = 'Checking the Figma connection before indexing…';
  let lastActivity = performance.now();
  let disconnected = false;
  let stopWaiting!: () => void;
  const stopped = new Promise<void>(resolve => { stopWaiting = resolve; });
  const elapsed = () => ((paused ? pausedAt : performance.now()) - start) / 1000;

  function watch(): void {
    tick();
    if ((paused && !signal.aborted) || result || disconnected) return;
    const idle = performance.now() - lastActivity;
    if (!signal.aborted) state(idle < 1500 ? 'Live' : `Updated ${Math.floor(idle / 1000)}s ago`, idle >= 15000 ? 'waiting' : 'live');
    if (phase === 'Connecting to Figma' && idle >= 15000 && !signal.aborted) {
      failure = 'Figma did not answer the connection check. No layers were changed. Reopen the plugin before retrying.';
      cancel();
      return;
    }
    if (signal.aborted) {
      if (idle < 15000) return;
      // Never start another writer if the previous sandbox might still be running.
      disconnected = true;
      failure = `${failure ?? ''} Cancellation not confirmed. Close and reopen the plugin, then resume with the same file and options.`.trim();
      pending?.reject(new Error(failure));
      pending = undefined;
      finish();
    } else if (idle >= 120000) {
      const location = [phases[phase] ?? phase, el('page').textContent, el('amount').textContent].filter(Boolean).join(' · ');
      failure = `No progress for two minutes: ${location}.`;
      cancel();
    } else if (idle >= 15000) {
      status(`${description} No update for ${Math.floor(idle / 1000)}s. You can cancel and resume.`);
    }
  }

  function tick(): void {
    const seconds = elapsed();
    const layerSeconds = (layerEnd ?? seconds) - (layerStart ?? seconds);
    const average = layerSeconds > 0 ? layers / layerSeconds : 0;
    const interval = seconds - sampleTime;
    if (layerStart !== undefined && interval >= 1) {
      recentSpeed = (layers - sampleNodes) / interval;
      sampleTime = seconds;
      sampleNodes = layers;
    }
    const speed = layerEnd !== undefined || sampleTime === layerStart ? average : recentSpeed;
    el('elapsed').textContent = duration(seconds);
    el('speed').textContent = layerStart === undefined || paused ? '—' : format(speed);
    el('eta').textContent = phase === 'layers' && speed && total > layers
      ? duration(Math.ceil((total - layers) / speed)) : '—';
  }

  function update(p: ImportProgress): void | Promise<void> {
    if (signal.aborted) return;
    lastActivity = performance.now();
    if (!paused) state('Live', 'live');
    el('layer').title = el('layer').textContent = p.layer ? `Latest layer · ${p.layer}` : '';
    phase = p.phase;
    el('phase').textContent = phases[phase] ?? phase;
    description = p.message || (phase === 'layers' ? 'Creating editable layers in Figma…' : 'Preparing styles and assets…');
    if (!paused) status(description);
    el('page').title = el('page').textContent = p.page ?? '';
    showProgress(p.current, p.total, units[phase] ?? '');
    if (phase === 'layers') {
      layers = p.current;
      total = p.total;
      if (total && layers === total) layerEnd ??= elapsed();
    }
    showStats(p);
    tick();
    return paused;
  }

  function receive(event: MessageEvent): void {
    const msg = event.data?.pluginMessage as ((SandboxToUIMessage | { type: 'ready' }) & { session: string }) | undefined;
    if (msg?.session !== session) return;
    if (msg.type === 'ready') { connected(); return; }
    if (!started) return;
    if (msg.type === 'progress') update(msg.progress);
    if (msg.type === 'ack' && pending && msg.id === pending.id) {
      if (msg.progress) update(msg.progress);
      pending.resolve();
      pending = undefined;
    }
    if (msg.type === 'result' || msg.type === 'error') {
      if (msg.type === 'result') {
        result = msg;
        pending?.resolve();
      } else {
        failure ??= msg.message;
        pending?.reject(new Error(msg.message));
        controller.abort();
      }
      pending = undefined;
      resume?.();
      finish();
    }
  }

  async function send(chunk: ImportChunk): Promise<void> {
    if (paused) await paused;
    signal.throwIfAborted();
    if (chunk.kind === 'media') {
      await convertImage(chunk.entry, signal);
      if (paused) await paused;
      signal.throwIfAborted();
    }
    lastActivity = performance.now();
    if (chunk.kind === 'start') {
      total = chunk.total;
      update({ phase: 'Starting Figma import', current: 0, total: 0, message: 'Index complete. Opening the import checkpoint…' });
    }
    if (chunk.kind === 'layers' && layerStart === undefined) sampleTime = layerStart = elapsed();
    await new Promise<void>((resolve, reject) => {
      const id = ++chunkId;
      pending = { id, resolve, reject };
      post({ type: 'chunk', id, chunk });
      started = true;
    });
  }

  function cancel(): void {
    worker.postMessage({ type: 'cancel' });
    lastActivity = performance.now();
    controller.abort();
    stopWaiting();
    cancelBtn.disabled = pauseBtn.disabled = true;
    state('Stopping');
    status('Waiting for Figma to confirm cancellation…');
    resume?.();
    if (started) post({ type: 'cancel' });
  }

  pauseBtn.onclick = () => {
    if (paused) {
      start += performance.now() - pausedAt;
      lastActivity = performance.now();
      paused = undefined;
      resume?.();
      resume = undefined;
      worker.postMessage({ type: 'resume' });
      if (started) post({ type: 'resume' });
      pauseBtn.textContent = 'Pause';
      state('Resuming');
      status(description);
    } else {
      pausedAt = performance.now();
      paused = new Promise<void>(resolve => { resume = resolve; });
      worker.postMessage({ type: 'pause' });
      if (started) post({ type: 'pause' });
      pauseBtn.textContent = 'Resume';
      state('Paused');
      status('Paused');
    }
    tick();
  };
  cancelBtn.onclick = cancel;
  fileInput.disabled = dropzone.disabled = true;
  dashboard(false);
  status(description);
  for (const key of counters) el(key).textContent = '—';
  tick();
  const timer = window.setInterval(watch, 1000);
  window.addEventListener('message', receive);
  try {
    el('phase').textContent = phase;
    post({ type: 'ping' });
    await Promise.race([ready, stopped]);
    signal.throwIfAborted();
    await update({ phase: 'index', current: 0, total: 0, message: 'Connected. Reading the first page…' });
    signal.throwIfAborted();
    await Promise.race([new Promise<void>((resolve, reject) => {
      worker.onerror = event => reject(new Error(event.message || 'Archive worker stopped'));
      worker.onmessage = ({ data: msg }) => {
        if (msg.type === 'chunk') void send(msg.chunk).then(() => {
          if (!signal.aborted) worker.postMessage({ type: 'ack', id: msg.id });
        }).catch(reject);
        else if (msg.type === 'progress') update(msg.progress);
        else if (msg.type === 'done') resolve();
        else if (msg.type === 'error') reject(new Error(msg.message));
      };
      worker.postMessage({ type: 'start', options: settings });
    }), stopped]);
  } catch (err) {
    if (!signal.aborted) {
      failure = err instanceof Error ? err.message : String(err);
      if (started && !result) cancel();
    }
  }
  worker.onmessage = worker.onerror = null;
  if (failure || signal.aborted) {
    worker.terminate();
    archiveWorker = undefined;
  }
  // The sandbox retains ownership until the final response, including cancellation between chunks.
  if (started) await terminal;
  window.removeEventListener('message', receive);
  window.clearInterval(timer);
  pauseBtn.onclick = cancelBtn.onclick = null;
  pauseBtn.hidden = cancelBtn.hidden = true;
  fileInput.disabled = dropzone.disabled = backBtn.hidden = disconnected;
  const success = !failure && result?.success;
  const cancelled = signal.aborted && !failure && !success;
  state(success ? 'Complete' : cancelled ? 'Stopped' : 'Needs attention', success ? 'success' : cancelled ? '' : 'waiting');
  el('layer').textContent = '';
  paused = undefined;
  el('phase').textContent = success ? 'Import complete' : cancelled ? 'Import cancelled' : 'Import failed';
  status(failure ?? result?.message ?? 'Import cancelled', !success && !cancelled);
  sectionRetry.hidden = disconnected || !failure?.startsWith('Figma page limit:');
  if (disconnected) {
    progressBar.value = 0;
    el('percent').textContent = '';
  } else if (total) {
    if (result) layers = result.stats.nodes;
    el('page').textContent = '';
    showProgress(layers, total, ' layers');
  } else if (success) {
    progressBar.value = progressBar.max;
    el('percent').textContent = '100%';
  } else if (progressBar.position < 0) progressBar.value = 0;
  if (result) showResult(result);
  phase = 'done';
  tick();
}

options.onsubmit = event => {
  event.preventDefault();
  if (!archiveWorker || options.hidden) return;
  const destination = (document.querySelector('input[name="destination"]:checked') as HTMLInputElement).value as 'pages' | 'sections' | 'current';
  void run(archiveWorker, {
    destination,
    pageNumbers: !fromPage.value && !toPage.value && pageBoxes.some(box => !box.checked)
      ? pageBoxes.filter(box => box.checked).map(box => Number(box.value)) : undefined,
    skipLibraries: !input('optLibraries').checked,
    skipPrototype: !input('optPrototype').checked,
    resume: input('optResume').checked,
    fromPage: fromPage.valueAsNumber || undefined, toPage: toPage.valueAsNumber || undefined,
    fromRoot: fromRoot.valueAsNumber || undefined, toRoot: toRoot.valueAsNumber || undefined
  });
};
for (const [from, to] of [[fromPage, toPage], [fromRoot, toRoot]]) {
  from.oninput = () => { to.min = from.value || '1'; };
}
backBtn.onclick = () => setup('Ready to import');
el('destinationMode').addEventListener('change', destinationHint);
for (const field of [fromPage, toPage]) field.addEventListener('input', () => {
  const first = fromPage.valueAsNumber || 1, last = toPage.valueAsNumber || pageBoxes.length;
  pageBoxes.forEach((box, i) => { box.checked = i + 1 >= first && i + 1 <= last; });
  destinationHint();
});
sectionRetry.onclick = async () => {
  if (!selectedFile) return;
  const fields = [fromPage, toPage, fromRoot, toRoot];
  const values = fields.map(field => field.value);
  const selection = pageBoxes.map(box => box.checked);
  await handleFile(selectedFile);
  if (!archiveWorker) return;
  fields.forEach((field, i) => { field.value = values[i]; field.dispatchEvent(new Event('input')); });
  pageBoxes.forEach((box, i) => { box.checked = selection[i]; });
  sectionOption.checked = true;
  destinationHint();
  setup('Review the range, then select Import. Existing pages will not be deleted.');
};

dropzone.onclick = () => fileInput.click();
fileInput.onchange = () => {
  const file = fileInput.files?.[0];
  fileInput.value = '';
  if (file) void handleFile(file);
};
dropzone.ondragover = event => {
  event.preventDefault();
  if (!dropzone.disabled) dropzone.classList.add('dragover');
};
dropzone.ondragleave = () => dropzone.classList.remove('dragover');
dropzone.ondrop = event => {
  event.preventDefault();
  dropzone.classList.remove('dragover');
  const file = event.dataTransfer?.files[0];
  if (file) void handleFile(file);
};

async function handleFile(file: File): Promise<void> {
  if (dropzone.disabled) return;
  selectedFile = file;
  opening?.abort();
  opening = new AbortController();
  const { signal } = opening;
  archiveWorker?.terminate();
  archiveWorker = undefined;
  const size = file.size < 1048576 ? `${format(file.size / 1024)} KB` : `${format(file.size / 1048576)} MB`;
  el('fileName').title = el('fileName').textContent = file.name;
  el('fileInfo').textContent = size;
  el('change').textContent = 'Change';
  sectionOption.checked = true;
  pageBoxes = [];
  el('pageChoice').hidden = true;
  for (const field of [fromPage, toPage, fromRoot, toRoot]) {
    field.value = '';
    field.min = '1';
    field.removeAttribute('max');
  }
  toPage.placeholder = 'Last';
  dashboard(true);
  status('Reading page and asset information…');
  cancelBtn.onclick = () => {
    opening?.abort();
    setup('Preparation cancelled. Choose a file to start again.');
  };
  try {
    const worker = new ArchiveWorker();
    signal.addEventListener('abort', () => worker.terminate(), { once: true });
    const { names, entries, components, media } = await new Promise<{ names: string[]; entries: number; components: number; media: number }>((resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('Cancelled')), { once: true });
      worker.onerror = event => { worker.terminate(); reject(new Error(event.message || 'Background worker unavailable')); };
      worker.onmessage = ({ data }) => {
        if (data.type === 'ready') resolve(data);
        else if (data.type === 'error') { worker.terminate(); reject(new Error(data.message)); }
      };
      worker.postMessage({ type: 'open', file });
    });
    if (signal.aborted) return;
    worker.onmessage = worker.onerror = null;
    archiveWorker = worker;
    const pages = names.length;
    const list = el('pageList');
    list.replaceChildren();
    pageBoxes = names.map((name, i) => {
      const label = document.createElement('label'), box = document.createElement('input');
      box.type = 'checkbox';
      box.checked = true;
      box.value = String(i + 1);
      label.append(box, `${i + 1}. ${name}`);
      list.append(label);
      return box;
    });
    el('pageChoice').hidden = false;
    fromPage.max = toPage.max = String(pages);
    destinationHint();
    toPage.placeholder = String(pages);
    el('fileInfo').textContent = `${size} · ${format(pages)} ${pages === 1 ? 'page' : 'pages'} · ${format(entries)} ${entries === 1 ? 'entry' : 'entries'}`;
    setup(`Ready to import · ${format(components)} components · ${format(media)} media items`);
  } catch (err) {
    if (!signal.aborted) setup(`Could not read archive: ${err instanceof Error ? err.message : String(err)}`, true);
  }
}

/** Rasterize only referenced image paints, before transferring their media chunk. */
async function convertImage(entry: PenpotMediaEntry, signal: AbortSignal): Promise<void> {
  if (entry.contentType !== 'image/webp' && entry.contentType !== 'image/svg+xml') return;
  const blob = new Blob([entry.bytes as BlobPart], { type: entry.contentType });
  const url = URL.createObjectURL(blob);
  const image = new Image();
  const abort = () => image.removeAttribute('src');
  signal.addEventListener('abort', abort);
  try {
    image.src = url;
    await image.decode();
    if (signal.aborted) return;
    const canvas = document.createElement('canvas');
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.drawImage(image, 0, 0);
    const png = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/png'));
    canvas.width = 0;
    if (!png || signal.aborted) return;
    entry.bytes = new Uint8Array(await png.arrayBuffer());
    entry.contentType = 'image/png';
  } catch {
    // Keep original bytes for the sandbox to try and report if unsupported.
  } finally {
    signal.removeEventListener('abort', abort);
    URL.revokeObjectURL(url);
  }
}
