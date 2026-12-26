<script lang="ts">
  import { onMount } from "svelte";
  import { comparisonSize, diffPixels, type ComparedLayer } from "../shared/comparison";
  import GeometryWorker from "./geometryWorker?worker&inline";

  let mode = $state("slider"), level = $state(50), threshold = $state(12),
    equalWidth = $state(true), source = $state(""), target = $state(""),
    info = $state("Choose a reference rendered by Penpot and select one corresponding frame in Figma."),
    stats = $state(""), details = $state(""), error = $state(""),
    native = $state(false), busy = $state(false),
    size = $state<ReturnType<typeof comparisonSize>>(),
    geometryWorker = $state.raw<Worker>(), refs = $state.raw<ComparedLayer[]>([]);
  let rootName = "", generation = 0, heat: HTMLCanvasElement;
  const session = "compare-" + Math.random().toString(36).slice(2);

  function stopGeometry() {
    geometryWorker?.terminate();
    geometryWorker = undefined;
    details = "";
  }
  function clearImages() {
    generation++;
    size = undefined;
    stats = error = "";
    heat.width = heat.height = 0;
  }
  onMount(() => {
    const receive = (e: MessageEvent) => {
      const m = e.data?.pluginMessage;
      if (e.source !== parent || !m || m.session !== session) return;
      busy = false;
      if (m.type === "compare:error") info = m.message;
      if (m.type === "compare:rendered") {
        refs = m.layers;
        rootName = m.name;
        target = URL.createObjectURL(new Blob([m.bytes], { type: "image/png" }));
        info = `${m.name} · ${Math.round(m.width)} × ${Math.round(m.height)} document units · ${Math.round(m.scale * 100)}% render`;
        void compare();
      }
    };
    window.addEventListener("message", receive);
    return () => {
      generation++;
      stopGeometry();
      window.removeEventListener("message", receive);
      if (source) URL.revokeObjectURL(source);
      if (target) URL.revokeObjectURL(target);
    };
  });
  function render() {
    busy = true;
    stopGeometry();
    clearImages();
    refs = [];
    if (target) URL.revokeObjectURL(target);
    target = "";
    info = "Capturing selection…";
    parent.postMessage({ pluginMessage: { type: "compare:render", session, layer: native } }, "*");
  }
  function reference(file: File) {
    clearImages();
    if (source) URL.revokeObjectURL(source);
    source = "";
    if (file.size > 64 * 1024 * 1024) {
      error = "Choose a reference image no larger than 64 MiB.";
      return;
    }
    source = URL.createObjectURL(file);
    void compare();
  }
  async function compare() {
    clearImages();
    const id = generation;
    if (!source || !target) return;
    try {
      const [a, b] = await Promise.all([source, target].map(async (url) => {
        const im = new Image();
        await new Promise<void>((resolve, reject) => {
          im.onload = () => resolve();
          im.onerror = () => reject(Error("Could not load the render. Choose a valid reference image."));
          im.src = url;
        });
        if (id !== generation) return im;
        if (!im.width || !im.height || im.width * im.height > 32 * 1024 * 1024)
          throw Error("Choose a non-empty render no larger than 32 megapixels.");
        await im.decode();
        return im;
      }));
      if (id !== generation) return;
      const layout = comparisonSize(a, b, equalWidth);
      const { width, height } = layout;
      heat.width = width;
      heat.height = height;
      const ctx = heat.getContext("2d", { willReadFrequently: true });
      if (!ctx) throw Error("Could not allocate the comparison canvas.");
      const pixels = (im: HTMLImageElement, rect: typeof layout.left) => {
        ctx.clearRect(0, 0, width, height);
        ctx.drawImage(im, 0, 0, rect.width, rect.height);
        return ctx.getImageData(0, 0, width, height);
      };
      const left = pixels(a, layout.left), right = pixels(b, layout.right);
      const diff = diffPixels(left.data, right.data, threshold);
      ctx.putImageData(right, 0, 0);
      size = layout;
      const total = width * height;
      const percent = 100 * diff / total;
      stats = `${diff} / ${total} pixels differ (${diff && percent < 0.01 ? "<0.01" : percent.toFixed(2)}%) at tolerance ${threshold} · ${width} × ${height} sample · Penpot ${a.width} × ${a.height}, Figma ${b.width} × ${b.height}.`;
    } catch (e) {
      if (id === generation) error = String(e);
    }
  }
  function geometry(file: File) {
    stopGeometry();
    try {
      const worker = new GeometryWorker();
      geometryWorker = worker;
      details = "Comparing source hierarchy…";
      function finish(message: string) {
        if (geometryWorker !== worker) return;
        stopGeometry();
        details = message;
      }
      worker.onmessage = e => finish(e.data.message);
      worker.onerror = e => finish(e.message || "Geometry comparison failed.");
      worker.onmessageerror = () => finish("Could not read the geometry report.");
      worker.postMessage({ file, name: rootName, layers: refs });
    } catch (e) {
      stopGeometry();
      details = String(e);
    }
  }
</script>

<section>
  <h2>Compare renders</h2>
  <p aria-live="polite">{info}</p>
  <label>Penpot reference image
    <input type="file" accept="image/*" onchange={(e) => {
      const f = e.currentTarget.files?.[0];
      if (f) reference(f);
    }} />
  </label>
  <label><input type="checkbox" disabled={busy} bind:checked={native} onchange={() => {
    stopGeometry();
    refs = [];
  }} /> Include layer geometry diagnostics</label>
  <button disabled={busy} onclick={render}>Capture Figma selection</button>
  {#if native}
    {#if refs.length}
      <label>Compare original .penpot hierarchy
        <input type="file" accept=".penpot,.zip" onchange={(e) => {
          const f = e.currentTarget.files?.[0];
          e.currentTarget.value = "";
          if (f) geometry(f);
        }} />
      </label>
      {#if geometryWorker}<button onclick={stopGeometry}>Cancel diagnostics</button>{/if}
      {#if details}
        <pre aria-live="polite">{details}</pre>
        <p>Matched by name and sibling occurrence. Size and position tolerance: 1 unit. Color checks use the first solid paint when available. Text overflow is estimated.</p>
      {/if}
    {:else if !busy}<p>Capture a selection with diagnostics enabled, then choose the original .penpot file.</p>{/if}
  {/if}
  {#if error}<p role="alert">{error}</p>{/if}
  {#if source && target}
    <label>View <select bind:value={mode}>
      <option value="side">Side by side</option>
      <option value="slider">Before / after slider</option>
      <option value="overlay">Overlay</option>
      <option value="heat">Difference heatmap</option>
    </select></label>
    <label><input type="checkbox" checked={equalWidth} onchange={e => {
      equalWidth = e.currentTarget.checked;
      void compare();
    }} /> Align to equal width (off: original pixel sizes)</label>
    {#if mode === "slider" || mode === "overlay"}
      <label>{mode === "slider" ? "Penpot left / Figma right" : "Figma opacity"}
        <input type="range" bind:value={level} /> {level}%
      </label>
    {:else if mode === "heat"}
      <p>Gray: within tolerance. Yellow to red: increasing difference.</p>
    {:else}<p>Penpot left · Figma right</p>{/if}
    <label>Pixel tolerance <input type="number" min="0" max="255" required value={threshold}
      onchange={e => {
        const input = e.currentTarget;
        if (!input.checkValidity()) {
          input.value = String(threshold);
          return;
        }
        threshold = input.valueAsNumber;
        void compare();
      }} /></label>
    {#if size && mode !== "heat"}
      <div class="images" class:side={mode === "side"}>
        {#each [size.left, size.right] as rect, i}
          <div class="surface" style:aspect-ratio={`${size.width} / ${size.height}`}
            style:opacity={mode === "overlay" ? (i ? level : 100 - level) / 100 : 1}
            style:mix-blend-mode={mode === "overlay" ? "plus-lighter" : "normal"}
            style:clip-path={mode === "slider" ? (i ? `inset(0 0 0 ${level}%)` : `inset(0 ${100 - level}% 0 0)`) : undefined}>
            <img src={i ? target : source} alt={i ? "Figma selection" : "Penpot reference"}
              style:width={`${rect.width / size.width * 100}%`} style:height={`${rect.height / size.height * 100}%`} />
          </div>
        {/each}
        {#if mode === "slider"}<div class="divider" style:left={`${level}%`}></div>{/if}
      </div>
    {/if}
  {/if}
  <canvas bind:this={heat} hidden={!size || mode !== "heat"} aria-label="Pixel differences"></canvas>
  {#if stats}<p aria-live="polite">{stats}</p>{/if}
</section>

<style>
  section { display: grid; grid-template-columns: minmax(0, 1fr); gap: 12px; padding: 12px; }
  label { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
  input, select { max-width: 100%; }
  .images { position: relative; display: grid; isolation: isolate; overflow: hidden; }
  .surface { grid-area: 1 / 1; width: 100%; position: relative; }
  .images.side { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 4px; }
  .side .surface { grid-area: auto; }
  img { position: absolute; inset: 0; }
  .divider { position: absolute; inset-block: 0; width: 1px; background: white; box-shadow: 0 0 2px black; }
  canvas { width: 100%; }
  pre { white-space: pre-wrap; overflow-wrap: anywhere; max-height: 230px; overflow: auto; }
  p { color: var(--muted); overflow-wrap: anywhere; }
</style>
