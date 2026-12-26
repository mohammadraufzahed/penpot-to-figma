<script lang="ts">
  import { onMount } from "svelte";
  import { uuid } from "../shared/uuid";
  import ExportWorker from "./exportWorker?worker&inline";
  type Layer = { id: string; name: string; type: string; branch: boolean };
  type Folder = { id?: string; name: string; offset: number };
  let pageId = $state(""), loading = $state(false), total = $state(0);
  let folders = $state<Folder[]>([{ name: "Current page", offset: 0 }]);
  let folder = $derived(folders[folders.length - 1]);
  let rows = $state<Layer[]>([]), picked = $state<Layer[]>([]);
  let scope = $state("layers"),
    format = $state("penpot"),
    libraries = $state(false),
    tokens = $state(false),
    pages = $state<{ id: string; name: string }[]>([]),
    chosen = $state<string[]>([]),
    busy = $state(false),
    status = $state(""),
    url = $state(""),
    filename = $state("");
  let worker: Worker | undefined,
    session = uuid();
  function send(action: string, args: object = {}) {
    parent.postMessage(
      { pluginMessage: { type: `export:${action}`, session, ...args } },
      "*",
    );
  }
  function browse(path: Folder[], refresh = false) {
    const target = path[path.length - 1];
    folders = path;
    loading = true;
    rows = [];
    status = "";
    send("layers", { pageId: refresh ? undefined : pageId, parentId: target.id, offset: target.offset });
  }
  function refreshLayers() {
    browse([{ name: "Current page", offset: 0 }], true);
  }
  function stop(message: string) {
    if (busy) send("cancel");
    worker?.terminate();
    worker = undefined;
    busy = false;
    status = message;
  }
  function start() {
    if (url) {
      URL.revokeObjectURL(url);
      url = "";
    }
    session = uuid();
    busy = true;
    status = "Preparing export…";
    try {
      worker = new ExportWorker();
      worker.onerror = (e) => stop(e.message);
      worker.onmessage = (e) => {
        const m = e.data;
        if (m.type === "error") {
          stop(m.message);
          return;
        }
        if (m.type === "next") {
          status = `Exporting… ${m.count} layers or SVGs written`;
          send("next");
          return;
        }
        url = URL.createObjectURL(m.blob);
        filename = m.name;
        busy = false;
        worker?.terminate();
        worker = undefined;
        status = "Export ready to download. " + (m.warning ?? "");
      };
      send("start", { format, scope, pages: [...chosen],
        ...(scope === "layers" && { pageId, layers: picked.map(layer => layer.id) }),
        libraries: scope === "library" || libraries, tokens });
    } catch (e) {
      stop(String(e));
    }
  }
  onMount(() => {
    const receive = (e: MessageEvent) => {
      const m = e.data?.pluginMessage;
      if (m?.session !== session) return;
      if (m.type === "export:pages") {
        pages = m.pages;
        chosen = [m.current];
      } else if (m.type === "export:layers") {
        pageId = m.pageId;
        folders[0].name = m.pageName;
        rows = m.rows;
        total = m.total;
        if (m.selection) picked = m.selection;
        loading = false;
      } else if (m.type === "export:error") {
        loading = false;
        stop(m.message);
      }
      else if (m.type === "export:batch" && busy) {
        const transfer: Transferable[] = [];
        for (const row of m.rows)
          if (row.bytes instanceof Uint8Array) transfer.push(row.bytes.buffer);
        worker?.postMessage({ format, rows: m.rows, done: m.done }, transfer);
      }
    };
    window.addEventListener("message", receive);
    send("list");
    refreshLayers();
    return () => {
      window.removeEventListener("message", receive);
      stop("");
      if (url) URL.revokeObjectURL(url);
    };
  });
</script>

<section>
  <h2>Export from Figma</h2>
  <p>Package native layers locally. Nothing is uploaded.</p>
  <fieldset disabled={busy}>
    <legend>Export settings</legend><label
      >Format <select bind:value={format}
        ><option value="penpot">Editable Penpot file (.penpot)</option><option
          value="svg">SVGs (.zip)</option
        ><option value="assets">Assets, SVGs and library (.zip)</option><option
          value="json">Design records (.json)</option
        ><option value="tokens">Design tokens (tokens.json)</option></select
      ></label
    >
    {#if format !== "tokens"}<label
        >Source <select bind:value={scope}
          ><option value="layers">Choose layers</option>
          <option value="selection">Current Figma selection</option><option
            value="current">Current page</option
          ><option value="pages">Choose pages</option><option value="all"
            >All pages</option
          ><option value="library">{format === "svg" ? "Components only" : "Components and styles only"}</option></select
        ></label
      >
      {#if scope === "layers"}
        <div class="tools">
          <button disabled={loading} onclick={refreshLayers}>Refresh from Figma selection</button>
          <button disabled={!picked.length || loading} onclick={() => picked = []}>Clear ({picked.length})</button>
        </div>
        <small>Check layers to export. Open a frame or group to pick individual layers. Checked parents include all children.</small>
        {#if picked.length}
          <div class="tools picked">{#each picked as item (item.id)}
            <button title="Remove from export" onclick={() => picked = picked.filter(p => p.id !== item.id)}>{item.name} ×</button>
          {/each}</div>
        {/if}
        <div class="tools">
          {#if folders.length > 1}<button disabled={loading} onclick={() => browse(folders.slice(0, -1))}>Back</button>{/if}
          <strong>{folder.name}</strong>
        </div>
        <div class="pages" aria-busy={loading}>
          {#each rows as layer (layer.id)}
            <div class="layer">
              <label><input type="checkbox" checked={picked.some(p => p.id === layer.id)}
                onchange={e => picked = e.currentTarget.checked ? [...picked, layer] : picked.filter(p => p.id !== layer.id)} />
                <span>{layer.name}</span> <small>{layer.type}</small></label>
              {#if layer.branch}<button aria-label={`Open ${layer.name}`} onclick={() => browse([...folders, { id: layer.id, name: layer.name, offset: 0 }])}>Open ›</button>{/if}
            </div>
          {:else}<small>{loading ? "Loading layers…" : "No layers here."}</small>{/each}
        </div>
        {#if total > 100 && !loading}
          <div class="tools">
            <button disabled={!folder.offset} onclick={() => { folder.offset -= 100; browse(folders); }}>Previous</button>
            {folder.offset + 1}–{folder.offset + rows.length} of {total}
            <button disabled={folder.offset + rows.length >= total} onclick={() => { folder.offset += rows.length; browse(folders); }}>Next</button>
          </div>
        {/if}
      {/if}
      {#if scope === "pages"}<div class="pages">
          {#each pages as page (page.id)}<label
              ><input
                type="checkbox"
                bind:group={chosen}
                value={page.id}
              />{page.name}</label
            >{/each}
        </div>{/if}
      {#if format !== "svg"}<label
          ><input type="checkbox" checked={scope === "library" || libraries} disabled={scope === "library"} onchange={(e) => libraries = e.currentTarget.checked} /> Include local color
          and text styles</label
        ><label
          ><input type="checkbox" bind:checked={tokens} /> Include variable collections
          and modes</label
        >{/if}{/if}
  </fieldset>
  {#if busy}<button onclick={() => stop("Export cancelled.")}
      >Cancel export</button
    >{:else}<button
      onclick={start}
      disabled={loading || (format !== "tokens" && ((scope === "pages" && !chosen.length) || (scope === "layers" && !picked.length)))}
      >Export</button
    >{/if}<output aria-live="polite">{status}</output>{#if url}<a
      href={url}
      download={filename}>Download {filename}</a
    >{/if}
</section>

<style>
  section,
  fieldset,
  .pages {
    display: grid;
    gap: 12px;
  }
  section {
    padding: 16px;
  }
  fieldset {
    border: 1px solid var(--figma-color-border, #ccc);
    padding: 12px;
  }
  label {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .pages {
    max-height: 160px;
    overflow: auto;
  }
  .tools, .layer { display: flex; align-items: center; gap: 8px; overflow-wrap: anywhere; }
  .tools { flex-wrap: wrap; }
  .picked { max-height: 80px; overflow: auto; }
  .layer label { flex: 1; min-width: 0; }
  .layer small { opacity: .7; font-size: 10px; }
  .tools button, .layer button { padding: 4px 8px; max-width: 100%; white-space: normal; }
  select {
    max-width: 100%;
  }
  output {
    overflow-wrap: anywhere;
  }
</style>
