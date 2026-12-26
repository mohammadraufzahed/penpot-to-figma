import type {
  ImportChunk,
  ImportOptions,
  ImportProgress,
  ImportResult,
  ImportStats,
  SandboxToUIMessage,
  UIToSandboxMessage,
} from "../shared/messages";
import type { PenpotMediaEntry } from "../shared/penpot";
import {
  estimateSeconds,
  groups,
  RollingRate,
  type Profile,
} from "../shared/performance";
import { version } from "../../package.json";

export const format = new Intl.NumberFormat("en-US", {
  maximumFractionDigits: 1,
}).format;
export const counters = {
  pages: "Pages",
  nodes: "Nodes",
  components: "Components",
  images: "Images",
  textNodes: "Text nodes",
  variables: "Variables",
  instances: "Instances",
  restored: "Restored",
  failed: "Failed",
} as const;
export const statKeys = Object.keys(counters) as (keyof typeof counters)[];
const phases: Record<string, string> = {
  index: "Indexing archive",
  libraries: "Preparing libraries",
  layers: "Importing layers",
  page: "Opening page",
  fonts: "Loading fonts",
  layout: "Finishing layout",
  order: "Restoring layer order",
  prototype: "Linking interactions",
  done: "Finishing import",
};

const units: Record<string, string> = {
  layers: " layers",
  index: " entries",
  layout: " containers",
  order: " moves",
  prototype: " interactions",
};

function report(
  settings: ImportOptions,
  success: boolean,
  cancelled: boolean,
  lastPhase: string,
  seconds: number,
  total: number,
  stats: Partial<ImportStats>,
  indexMs: number | undefined,
  readMs: number,
  workload?: number[],
  metrics?: Profile,
) {
  const mode = settings.performanceMode ? "Performance" : "Stable";
  const rate = seconds ? (stats.nodes ?? 0) / seconds : 0;
  // Only export counts and timings; progress messages and warnings can identify private designs.
  const counts = Object.fromEntries(
    [...statKeys, "warnings"].map((key) => [
      key,
      stats[key as keyof ImportStats],
    ]),
  );
  const byType = groups.map((type, i) => ({
    type,
    planned: workload?.[i],
    completed: metrics?.completed[i],
    ms: metrics?.layerMs[i],
  }));
  return {
    version,
    mode,
    outcome: success ? "complete" : cancelled ? "cancelled" : "failed",
    lastPhase,
    activeSeconds: seconds,
    overallLayersPerSecond: rate,
    plannedLayers: total,
    counts,
    indexMs,
    readMs,
    byType,
    fontMs: metrics?.fontMs,
    layoutMs: metrics?.layoutMs,
    checkpointMs: metrics?.checkpointMs,
    checkpointWrites: metrics?.checkpointWrites,
    batches: metrics?.batches,
    slices: metrics?.slices,
    native: metrics?.native,
  };
}

export class ImportView {
  badge = $state("Starting");
  board = $state("");
  memoryPressure = $state(false);
  canvas?: HTMLCanvasElement;
  tone = $state("");
  message = $state("Checking the Figma connection before indexing…");
  phase = $state("Connecting to Figma");
  page = $state("");
  layer = $state("");
  amount = $state("");
  percent = $state("");
  fraction = $state<number>();
  elapsed = $state("0s");
  speed = $state("—");
  eta = $state("—");
  stats = $state<Partial<ImportStats>>({});
  warnings = $state.raw<ImportResult["warnings"]>([]);
  focusId = $state<string>();
  report = $state.raw<ReturnType<typeof report>>();
  paused = $state(false);
  stopping = $state(false);
  disconnected = $state(false);
  retrySections = $state(false);
  pause?: () => void;
  cancel?: () => void;

  progress(current: number, total: number, unit: string) {
    this.fraction =
      total > 0 ? Math.max(0, Math.min(1, current / total)) : undefined;
    this.amount =
      total > 0 ? format(current) + " / " + format(total) + unit : "";
    this.percent =
      this.fraction === undefined ? "" : format(this.fraction * 100) + "%";
  }

  updateStats(stats: Partial<ImportStats>) {
    for (const key of statKeys) {
      if (stats[key] !== undefined) this.stats[key] = stats[key];
    }
    if (stats.warnings !== undefined) this.stats.warnings = stats.warnings;
  }
}

export function duration(seconds: number): string {
  if (seconds > 0 && seconds < 1) return "<1s";
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds / 60) % 60;
  return `${hours ? `${hours}h ` : ""}${minutes || hours ? `${minutes}m ` : ""}${Math.floor(seconds % 60)}s`;
}

// Paint only the active root into a fixed bitmap. Never retain previous chunks.
function drawProgress(view: ImportView, records: Extract<ImportChunk, {kind: "layers"}>["records"]) {
  const canvas = view.canvas!;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  let first = records.length - 1;
  while (first > 0 && records[first].depth) first--;
  for (let i = first; i < records.length; i++) {
    const {shape, depth} = records[i];
    const box = shape.selrect ?? shape;
    const {x = 0, y = 0, width = 0, height = 0} = box;
    if (!depth) {
      view.board = shape.name || shape.type;
      ctx.resetTransform();
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      const scale = Math.min((canvas.width - 12) / Math.max(1, width), (canvas.height - 12) / Math.max(1, height));
      ctx.translate(canvas.width / 2, canvas.height / 2);
      ctx.scale(scale, scale);
      ctx.translate(-x - width / 2, -y - height / 2);
      ctx.strokeStyle = "#12a889";
      ctx.lineWidth = 4 / scale;
      ctx.strokeRect(x, y, width, height);
    }
    if (shape.hidden || width <= 0 || height <= 0) continue;
    const color = shape.fills?.[0]?.fillColor;
    ctx.fillStyle = color && /^#[a-f\d]{6}$/i.test(color) ? color : "rgba(85,140,164,.22)";
    ctx.fillRect(x, y, width, height);
  }
}

export async function run(
  worker: Worker,
  settings: ImportOptions,
  view: ImportView,
): Promise<void> {
  let chunkId = 0;
  function state(label: string, tone = "") {
    view.badge = label;
    view.tone = tone;
  }
  const session = crypto.getRandomValues(new Uint32Array(4)).join("-");
  function post(message: UIToSandboxMessage | { type: "ping" }) {
    parent.postMessage({ pluginMessage: { ...message, session } }, "*");
  }
  let connected!: () => void;
  const ready = new Promise<void>((resolve) => {
    connected = resolve;
  });
  const controller = new AbortController();
  const { signal } = controller;
  let started = false;
  let pending:
    | { id: number; resolve: () => void; reject: (error: Error) => void }
    | undefined;
  let result: ImportResult | undefined;
  let failure: string | undefined;
  let finish!: () => void;
  const terminal = new Promise<void>((resolve) => {
    finish = resolve;
  });
  let resume: (() => void) | undefined;
  let paused: Promise<void> | undefined;
  let pausedAt = 0;
  let start = performance.now();
  let layerStart: number | undefined;
  let layers = 0,
    total = 0;
  let layerEnd: number | undefined;
  const rolling = new RollingRate();
  let profile: Profile | undefined, workload: number[] | undefined;
  let indexMs: number | undefined,
    readMs = 0,
    lastRender = -Infinity;
  let lastStats: Partial<ImportStats> | undefined;
  let phase = view.phase;
  let description = view.message;
  let lastActivity = performance.now();
  let disconnected = false;
  let stopWaiting!: () => void;
  const stopped = new Promise<void>((resolve) => {
    stopWaiting = resolve;
  });
  const elapsed = () =>
    ((paused ? pausedAt : performance.now()) - start) / 1000;

  function watch(): void {
    const heap = (performance as Performance & { memory?: { usedJSHeapSize: number; jsHeapSizeLimit: number } }).memory;
    view.memoryPressure = !!heap && heap.jsHeapSizeLimit > 0 && heap.usedJSHeapSize > heap.jsHeapSizeLimit * 0.85;
    tick();
    if ((paused && !signal.aborted) || result || disconnected) return;
    const idle = performance.now() - lastActivity;
    if (!signal.aborted)
      state(
        idle < 1500 ? "Live" : `Updated ${Math.floor(idle / 1000)}s ago`,
        idle >= 15000 ? "waiting" : "live",
      );
    if (phase === "Connecting to Figma" && idle >= 15000 && !signal.aborted) {
      failure =
        "Figma did not answer the connection check. No layers were changed. Reopen the plugin before retrying.";
      cancel();
      return;
    }
    if (signal.aborted) {
      if (idle < 15000) return;
      // Never start another writer if the previous sandbox might still be running.
      disconnected = true;
      failure =
        `${failure ?? ""} Cancellation not confirmed. Close and reopen the plugin, then resume with the same file and options.`.trim();
      pending?.reject(new Error(failure));
      pending = undefined;
      finish();
    } else if (idle >= 120000) {
      const location = [phases[phase] ?? phase, view.page, view.amount]
        .filter(Boolean)
        .join(" · ");
      failure = `No progress for two minutes: ${location}.`;
      cancel();
    } else if (idle >= 15000) {
      view.message = `${description} No update for ${Math.floor(idle / 1000)}s. You can cancel and resume.`;
    }
  }

  function tick(): void {
    const seconds = elapsed();
    const layerSeconds = (layerEnd ?? seconds) - (layerStart ?? seconds);
    const average = layerSeconds > 0 ? layers / layerSeconds : 0;
    const speed =
      layerStart === undefined || layerEnd !== undefined
        ? average
        : rolling.sample(layerSeconds, layers);
    view.elapsed = duration(seconds);
    view.speed = layerStart === undefined || paused ? "—" : format(speed);
    view.eta =
      !paused && phase === "layers" && speed && total > layers
        ? duration(
            Math.ceil(
              estimateSeconds(total - layers, speed, workload, profile),
            ),
          )
        : "—";
  }

  function update(p: ImportProgress): void | Promise<void> {
    if (signal.aborted) return;
    lastActivity = performance.now();
    if (p.profile) profile = p.profile;
    if (p.nodes !== undefined) lastStats = p;
    if (
      settings.performanceMode &&
      phase === p.phase &&
      p.current < p.total &&
      lastActivity - lastRender < 200
    )
      return paused;
    lastRender = lastActivity;
    if (!paused) state("Live", "live");
    view.layer = p.layer ? `Latest layer · ${p.layer}` : "";
    phase = p.phase;
    view.phase = phases[phase] ?? phase;
    description =
      p.message ||
      (phase === "layers"
        ? "Creating editable layers in Figma…"
        : "Preparing styles and assets…");
    if (!paused) view.message = description;
    view.page = p.page ?? "";
    view.progress(p.current, p.total, units[phase] ?? "");
    if (phase === "layers") {
      layers = p.current;
      total = p.total;
      if (total && layers === total) layerEnd ??= elapsed();
    }
    view.updateStats(p);
    tick();
    return paused;
  }

  function receive(event: MessageEvent): void {
    const msg = event.data?.pluginMessage as
      | ((SandboxToUIMessage | { type: "ready" }) & { session: string })
      | undefined;
    if (msg?.session !== session) return;
    if (msg.type === "ready") {
      connected();
      return;
    }
    if (!started) return;
    if (msg.type === "progress") update(msg.progress);
    if (msg.type === "ack" && pending && msg.id === pending.id) {
      if (msg.progress) update(msg.progress);
      pending.resolve();
      pending = undefined;
    }
    if (msg.type === "result" || msg.type === "error") {
      if (msg.type === "result") {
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
    if (chunk.kind === "media") {
      await convertImage(chunk.entry, signal);
      if (paused) await paused;
      signal.throwIfAborted();
    }
    lastActivity = performance.now();
    if (chunk.kind === "start") {
      total = chunk.total;
      workload = chunk.workload;
      indexMs = chunk.indexMs;
      update({
        phase: "Starting Figma import",
        current: 0,
        total: 0,
        message: "Index complete. Opening the import checkpoint…",
      });
    }
    if (chunk.kind === "layers") {
      readMs += chunk.readMs ?? 0;
      if (view.canvas && !settings.performanceMode) drawProgress(view, chunk.records);
      if (layerStart === undefined) {
        layerStart = elapsed();
        rolling.sample(0, 0);
      }
    }
    await new Promise<void>((resolve, reject) => {
      const id = ++chunkId;
      pending = { id, resolve, reject };
      post({ type: "chunk", id, chunk });
      started = true;
    });
  }

  function cancel(): void {
    worker.postMessage({ type: "cancel" });
    lastActivity = performance.now();
    controller.abort();
    stopWaiting();
    view.stopping = true;
    state("Stopping");
    view.message = "Waiting for Figma to confirm cancellation…";
    resume?.();
    if (started) post({ type: "cancel" });
  }

  view.pause = () => {
    if (paused) {
      start += performance.now() - pausedAt;
      lastActivity = performance.now();
      paused = undefined;
      resume?.();
      resume = undefined;
      worker.postMessage({ type: "resume" });
      if (started) post({ type: "resume" });
      view.paused = false;
      state("Resuming");
      view.message = description;
    } else {
      pausedAt = performance.now();
      paused = new Promise<void>((resolve) => {
        resume = resolve;
      });
      worker.postMessage({ type: "pause" });
      if (started) post({ type: "pause" });
      view.paused = true;
      state("Paused");
      view.message = "Paused";
    }
    tick();
  };
  view.cancel = cancel;
  tick();
  const timer = window.setInterval(watch, 1000);
  window.addEventListener("message", receive);
  try {
    post({ type: "ping" });
    await Promise.race([ready, stopped]);
    signal.throwIfAborted();
    await update({
      phase: "index",
      current: 0,
      total: 0,
      message: "Connected. Reading the first page…",
    });
    signal.throwIfAborted();
    await Promise.race([
      new Promise<void>((resolve, reject) => {
        worker.onerror = (event) =>
          reject(new Error(event.message || "Archive worker stopped"));
        worker.onmessage = ({ data: msg }) => {
          if (msg.type === "chunk")
            void send(msg.chunk)
              .then(() => {
                if (!signal.aborted)
                  worker.postMessage({ type: "ack", id: msg.id });
              })
              .catch(reject);
          else if (msg.type === "progress") update(msg.progress);
          else if (msg.type === "done") resolve();
          else if (msg.type === "error") reject(new Error(msg.message));
        };
        worker.postMessage({ type: "start", options: settings });
      }),
      stopped,
    ]);
  } catch (err) {
    if (!signal.aborted) {
      failure = err instanceof Error ? err.message : String(err);
      if (started && !result) cancel();
    }
  }
  worker.onmessage = worker.onerror = null;
  if (failure || signal.aborted) worker.terminate();
  // The sandbox retains ownership until the final response, including cancellation between chunks.
  if (started) await terminal;
  window.removeEventListener("message", receive);
  window.clearInterval(timer);
  view.pause = view.cancel = undefined;
  view.disconnected = disconnected;
  const success = !failure && !!result?.success;
  const cancelled = signal.aborted && !failure && !success;
  state(
    success ? "Complete" : cancelled ? "Stopped" : "Needs attention",
    success ? "success" : cancelled ? "" : "waiting",
  );
  view.layer = "";
  if (paused) start += performance.now() - pausedAt;
  paused = undefined;
  view.phase = success
    ? "Import complete"
    : cancelled
      ? "Import cancelled"
      : "Import failed";
  view.message = failure ?? result?.message ?? "Import cancelled";
  view.retrySections =
    !disconnected && !!failure?.startsWith("Figma page limit:");
  if (disconnected) {
    view.fraction = 0;
    view.percent = "";
  } else if (total) {
    if (result) layers = result.stats.nodes;
    view.page = "";
    view.progress(layers, total, " layers");
  } else if (success) {
    view.fraction = 1;
    view.percent = "100%";
  } else view.fraction ??= 0;
  if (result) {
    view.warnings = result.warnings;
    view.focusId = result.focusId;
  }
  if (result || lastStats) view.updateStats(result?.stats ?? lastStats!);
  const seconds = elapsed();
  layerEnd ??= seconds;
  const lastPhase = phase;
  phase = "done";
  tick();
  view.report = report(
    settings,
    success,
    cancelled,
    lastPhase,
    seconds,
    total,
    view.stats,
    indexMs,
    readMs,
    workload,
    result?.profile ?? profile,
  );
}

/** Rasterize only referenced image paints, before transferring their media chunk. */
async function convertImage(
  entry: PenpotMediaEntry,
  signal: AbortSignal,
): Promise<void> {
  if (
    entry.contentType !== "image/webp" &&
    entry.contentType !== "image/svg+xml"
  )
    return;
  const blob = new Blob([entry.bytes as BlobPart], { type: entry.contentType });
  const url = URL.createObjectURL(blob);
  const image = new Image();
  const abort = () => image.removeAttribute("src");
  signal.addEventListener("abort", abort);
  try {
    image.src = url;
    await image.decode();
    if (signal.aborted) return;
    const canvas = document.createElement("canvas");
    canvas.width = image.naturalWidth;
    canvas.height = image.naturalHeight;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.drawImage(image, 0, 0);
    const png = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob(resolve, "image/png"),
    );
    canvas.width = 0;
    if (!png || signal.aborted) return;
    entry.bytes = new Uint8Array(await png.arrayBuffer());
    entry.contentType = "image/png";
  } catch {
    // Keep original bytes for the sandbox to try and report if unsupported.
  } finally {
    signal.removeEventListener("abort", abort);
    URL.revokeObjectURL(url);
  }
}
