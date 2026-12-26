<script lang="ts">
  import type { ImportOptions } from "../shared/messages";
  import ArchiveWorker from "./worker?worker&inline";
  import { format, ImportView, run } from "./session.svelte.js";
  import Dashboard from "./Dashboard.svelte";
  import Workspace from "./Workspace.svelte";
  import Inspector from "./Inspector.svelte";
  import Changes from "./Changes.svelte";
  import Compare from "./Compare.svelte";
  import Export from "./Export.svelte";
  type Screen =
    "Import" | "Browse" | "Inspect" | "Export" | "Updates" | "Compare";
  const screens: Screen[] = [
    "Import",
    "Browse",
    "Inspect",
    "Export",
    "Updates",
    "Compare",
  ];
  let screen = $state<Screen>("Import"),
    size = $state("compact");
  let selection = $state.raw<Record<string, string[]>>(),
    overrides = $state.raw<Partial<ImportOptions>>({});
  let scope = $state<NonNullable<ImportOptions["scope"]>>("design"),
    dependencies =
      $state<NonNullable<ImportOptions["dependencies"]>>("include");
  let includeTargets = $state(false),
    trackChanges = $state(false);
  function resize(value: string) {
    size = value;
    parent.postMessage(
      { pluginMessage: { type: "workspace:resize", size } },
      "*",
    );
  }
  function navigate(next: Screen) {
    screen = next;
    if (next !== "Import" && size === "compact") resize("workspace");
  }
  function applySelection(value: Record<string, string[]>) {
    selection = value;
    fromPage = toPage = fromRoot = toRoot = undefined;
    selected = selected.map((_, i) => !!value[i + 1]);
    scope = "design";
    navigate("Import");
  }
  function applyOptions(value: Partial<ImportOptions>) {
    overrides = { ...overrides, ...value };
    if (value.destination) destination = value.destination;
    if (value.skipPrototype !== undefined) prototype = !value.skipPrototype;
  }

  type ArchiveInfo = {
    names: string[];
    entries: number;
    components: number;
    media: number;
  };
  let fileInput = $state<HTMLInputElement>();
  let file = $state<File>();
  let archive = $state.raw<ArchiveInfo>();
  let worker = $state<Worker>();
  let view = $state<ImportView>();
  let reading = $state(false);
  let dragging = $state(false);
  let error = $state(false);
  let message = $state("Choose an export to read it locally.");
  let pageChoiceOpen = $state(false);
  let selected = $state<boolean[]>([]);
  let fromPage = $state<number>(),
    toPage = $state<number>();
  let fromRoot = $state<number>(),
    toRoot = $state<number>();
  let destination = $state<ImportOptions["destination"]>("sections");
  let libraries = $state(true),
    images = $state(true),
    prototype = $state(true),
    resume = $state(true);
  let performanceMode = $state(false);

  const count = $derived(
    selected.reduce((n, checked) => n + Number(checked), 0),
  );
  const libraryOnly = $derived(scope === "tokens" || scope === "styles");
  const visual = $derived(scope === "design" && !!selection);
  const pageSelection = $derived(Object.fromEntries(
    selected.flatMap((checked, i) => checked ? [[String(i + 1), visual ? selection?.[i + 1] ?? [] : []]] : []),
  ) as Record<string, string[]>);
  const locked = $derived(!!view && (!view.report || view.disconnected));
  const status = $derived(view?.message ?? message);
  const fileSize = $derived(
    file &&
      (file.size < 1048576
        ? `${format(file.size / 1024)} KB`
        : `${format(file.size / 1048576)} MB`),
  );
  const hint = $derived(
    !count
      ? "Select at least one page."
      : destination === "pages"
        ? `Up to ${count} new Figma ${count === 1 ? "page" : "pages"}. Your plan’s page limit applies.`
        : `${destination === "sections" ? `Up to ${count} named ${count === 1 ? "section" : "sections"}.` : "Source coordinates may overlap."} No new Figma pages.`,
  );

  function range(first?: number, last?: number) {
    fromPage = first;
    toPage = last;
    selected = selected.map(
      (_, i) => i + 1 >= (first ?? 1) && i + 1 <= (last ?? selected.length),
    );
  }

  function choose(checked: boolean, index?: number) {
    fromPage = toPage = undefined;
    if (index === undefined) selected.fill(checked);
    else selected[index] = checked;
  }

  function closeArchive(reason: string, failed = false) {
    worker?.terminate();
    worker = undefined;
    reading = false;
    error = failed;
    message = reason;
  }

  function openArchive(source: File, retry = false) {
    if (locked) return;
    worker?.terminate();
    file = source;
    archive = view = undefined;
    reading = true;
    error = false;
    message = "Reading page and asset information…";
    if (!retry) {
      selection = undefined;
      overrides = {};
      scope = "design";
      destination = "sections";
      pageChoiceOpen = false;
      selected = [];
      fromPage = toPage = fromRoot = toRoot = undefined;
    }
    const failed = (reason: string) =>
      closeArchive(`Could not read archive: ${reason}`, true);
    try {
      worker = new ArchiveWorker();
      worker.onerror = (event) =>
        failed(event.message || "Background worker unavailable");
      worker.onmessage = ({ data }) => {
        if (data.type === "error") return failed(data.message);
        if (data.type !== "ready" || !worker) return;
        worker.onmessage = worker.onerror = null;
        archive = data;
        reading = false;
        if (!retry) selected = data.names.map(() => true);
        message = retry
          ? "Review your selection, then import. Existing pages will not be deleted."
          : `${format(data.components)} ${data.components === 1 ? "component" : "components"} · ${format(data.media)} media ${data.media === 1 ? "item" : "items"} · Processed locally`;
      };
      worker.postMessage({ type: "open", file: source });
    } catch (err) {
      failed(err instanceof Error ? err.message : String(err));
    }
  }

  function importOptions(): ImportOptions {
    return {
        ...overrides,
        destination,
        fromPage: libraryOnly ? undefined : fromPage,
        toPage: libraryOnly ? undefined : toPage,
        fromRoot: !visual && scope === "design" ? fromRoot : undefined,
        toRoot: !visual && scope === "design" ? toRoot : undefined,
        resume,
        performanceMode,
        scope,
        dependencies,
        includeTargets,
        trackChanges: trackChanges && scope === "design",
        selection: visual ? pageSelection : undefined,
        skipImages: !images,
        pageNumbers:
          !libraryOnly && !fromPage && !toPage && count !== selected.length
            ? selected.flatMap((checked, i) => (checked ? [i + 1] : []))
            : undefined,
        skipLibraries: scope === "design" && !libraries,
        skipPrototype: !prototype,
    };
  }

  function start(event: SubmitEvent) {
    event.preventDefault();
    if (!worker || view || !archive || (!libraryOnly && !count)) return;
    view = new ImportView();
    void run(worker, importOptions(), view);
  }

  function back(sections = false) {
    if (sections) destination = "sections";
    if (file && view?.report?.outcome !== "complete") openArchive(file, true);
    else view = undefined;
  }
</script>

<header>
  <svg
    width="30"
    height="30"
    viewBox="0 0 30 30"
    fill="none"
    stroke="currentColor"
    stroke-width="1.7"
    stroke-linejoin="round"
    stroke-linecap="round"
    aria-hidden="true"
  >
    <path
      d="M5 15l10 5 10-5M5 20l10 5 10-5M15 5v10m-4-4 4 4 4-4M5 10l4-2m12 0 4 2"
    />
  </svg>
  <h1>Penpot Bridge</h1>
  <span id="state" data-tone={view?.tone ?? (error ? "waiting" : "")}>
    {view?.badge ??
      (reading
        ? "Reading"
        : error
          ? "Check file"
          : archive
            ? "Ready"
            : "Local only")}
  </span>
</header>
<nav aria-label="Bridge tools">
  {#each screens as tab}<button
      type="button"
      aria-pressed={screen === tab}
      disabled={locked ||
        reading ||
        (!archive && ["Browse", "Inspect", "Updates"].includes(tab)) ||
        (tab === "Inspect" && !libraryOnly && !count) ||
        (!!view && ["Browse", "Inspect", "Updates"].includes(tab))}
      onclick={() => navigate(tab)}>{tab}</button
    >{/each}
</nav>
<label class="sizer"
  >Window <select bind:value={size} onchange={() => resize(size)}
    ><option value="compact">Compact</option><option value="workspace"
      >Workspace</option
    ><option value="expanded">Expanded</option></select
  ></label
>
{#if screen === "Export"}<Export />
{:else if screen === "Compare"}<Compare />
{:else if screen === "Updates" && archive && worker}<Changes
    {worker}
    names={archive.names}
  />
{:else if screen === "Inspect" && archive && worker}<Inspector
    {worker}
    names={archive.names}
    options={importOptions()}
    selection={pageSelection}
    onchange={applyOptions}
  />
{:else if screen === "Browse" && archive && worker}<Workspace
    {worker}
    names={archive.names}
    initial={selection || count !== selected.length ? pageSelection : undefined}
    ontokens={() => { scope = "tokens"; navigate("Import"); }}
    onapply={applySelection}
  />
{:else}
  <input
    type="file"
    id="fileInput"
    accept=".penpot,.zip"
    hidden
    bind:this={fileInput}
    disabled={locked}
    onchange={() => {
      const source = fileInput?.files?.[0];
      if (fileInput) fileInput.value = "";
      if (source) openArchive(source);
    }}
  />
  <button
    id="dropzone"
    class:dragging
    class:loaded={!!file}
    type="button"
    disabled={locked}
    onclick={() => fileInput?.click()}
    ondragover={(event) => {
      event.preventDefault();
      dragging = !locked;
    }}
    ondragleave={() => (dragging = false)}
    ondrop={(event) => {
      event.preventDefault();
      dragging = false;
      const source = event.dataTransfer?.files[0];
      if (source) openArchive(source);
    }}
  >
    <svg
      width="22"
      height="24"
      viewBox="0 0 24 26"
      fill="none"
      stroke="currentColor"
      stroke-width="1.6"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <path d="M4 2h10l6 6v16H4zM14 2v6h6M8 13h8M8 17h6" />
    </svg>
    <span id="file">
      <span id="fileName" dir="auto" title={file?.name}
        >{file?.name ?? "Drop a Penpot file here"}</span
      >
      <small id="fileInfo">
        {fileSize ?? ".penpot or .zip"}{#if archive}
          · {format(archive.names.length)}
          {archive.names.length === 1 ? "page" : "pages"} · {format(
            archive.entries,
          )}
          {archive.entries === 1 ? "entry" : "entries"}{/if}
      </small>
    </span>
    <span id="change" hidden={locked}>{file ? "Change" : "Browse"}</span>
  </button>
  <div
    id="status"
    class:error={error || view?.report?.outcome === "failed"}
    role="status"
    title={status}
  >
    {status}
  </div>

  <form id="options" hidden={reading || !!view} onsubmit={start}>
    <section>
      <h2>Source range</h2>
      <label
        >Import scope <select bind:value={scope}
          ><option value="design">Design layers</option><option
            value="components">Component library only</option
          ><option value="styles">Shared styles only</option><option
            value="tokens">Tokens only</option
          ></select
        ></label
      >
      {#if selection && scope === "design"}<p>
          Visual selection applied · {format(
            Object.values(pageSelection).reduce((n, ids) => n + ids.length, 0),
          )} individual IDs plus any whole pages.
          <button
            type="button"
            onclick={() => {
              selection = undefined;
              choose(true);
            }}>Clear visual filter</button
          >
        </p>{/if}
      {#if libraryOnly}
        <small>Imports from the entire archive. No design layers or pages will be created.</small>
      {:else}
      <details id="pageChoice" hidden={!archive} bind:open={pageChoiceOpen}>
        <summary id="pageSummary"
          >{count} of {selected.length} selected · Choose pages</summary
        >
        <div class="selection">
          <button type="button" id="allPages" onclick={() => choose(true)}
            >Select all</button
          >
          <button type="button" id="noPages" onclick={() => choose(false)}
            >Clear selection</button
          >
        </div>
        <div id="pageList">
          {#each archive?.names ?? [] as name, i}
            <label
              ><input
                type="checkbox"
                value={i + 1}
                checked={selected[i]}
                onchange={(event) => choose(event.currentTarget.checked, i)}
              /> <span>{i + 1}. <bdi>{name}</bdi></span></label
            >
          {/each}
        </div>
      </details>
      <div class="range">
        <span>Pages</span>
        <input
          type="number"
          min="1"
          max={archive?.names.length}
          id="fromPage"
          placeholder="1"
          aria-label="First page"
          bind:value={() => fromPage, (value?: number) => range(value, toPage)}
        />
        to
        <input
          type="number"
          min={fromPage || 1}
          max={archive?.names.length}
          id="toPage"
          placeholder={archive ? String(archive.names.length) : "Last"}
          aria-label="Last page"
          bind:value={() => toPage, (value?: number) => range(fromPage, value)}
        />
      </div>
      {#if scope === "design" && !visual}
      <div class="range">
        <span>Top-level layers</span>
        <input
          type="number"
          min="1"
          id="fromRoot"
          placeholder="1"
          aria-label="First top-level layer"
          bind:value={fromRoot}
        />
        to
        <input
          type="number"
          min={fromRoot || 1}
          id="toRoot"
          placeholder="Last"
          aria-label="Last top-level layer"
          bind:value={toRoot}
        />
      </div>
      <small>Layer numbers span selected pages. Leave blank for all.</small>
      {/if}
      {/if}
    </section>
    <fieldset id="destinationMode" hidden={libraryOnly}>
      <legend>Destination</legend>
      <label
        ><input
          type="radio"
          name="destination"
          value="sections"
          bind:group={destination}
        />
        Named sections on this page <small>Starter friendly</small></label
      >
      <label
        ><input
          type="radio"
          name="destination"
          value="pages"
          bind:group={destination}
        /> Separate Figma pages</label
      >
      <label
        ><input
          type="radio"
          name="destination"
          value="current"
          bind:group={destination}
        /> Merge into this page</label
      >
      <small id="destinationHint" aria-live="polite"
        >{archive ? hint : "Sections don’t create new Figma pages."}</small
      >
    </fieldset>
    <section>
      <h2>Import options</h2>
      <details hidden={libraryOnly}>
        <summary>Dependencies &amp; future updates</summary>
        <label
          >References <select bind:value={dependencies}
            ><option value="include">Include required components</option><option
              value="strict">Strict selection</option
            ><option value="independent">Independent editable layers</option
            ></select
          ></label
        >
        <label
          ><input type="checkbox" bind:checked={includeTargets} /> Include prototype
          targets outside visual selection</label
        >
        <label
          ><input type="checkbox" bind:checked={trackChanges} /> Track this import
          for reviewed updates</label
        >
      </details>
      <label
        ><input type="checkbox" id="optImages" bind:checked={images} /> Import images</label
      >
      <label hidden={scope !== "design"}
        ><input type="checkbox" id="optLibraries" bind:checked={libraries} /> Import
        tokens, styles and components</label
      >
      <label
        ><input type="checkbox" id="optPrototype" bind:checked={prototype} /> Import
        prototype interactions</label
      >
      <label
        ><input type="checkbox" id="optResume" bind:checked={resume} /> Resume from
        a saved checkpoint</label
      >
      <label
        ><input
          type="checkbox"
          id="optPerformance"
          bind:checked={performanceMode}
          aria-describedby="modeHint"
        />
        Performance mode <small>Experimental</small></label
      >
      <small id="modeHint"
        >{performanceMode
          ? "Fewer checkpoints. A forced shutdown may leave more unsaved changes."
          : "Stable by default. Performance mode saves less often."}</small
      >
    </section>
    <div class="actions">
      <button
        class="primary"
        id="importBtn"
        disabled={!archive || (!libraryOnly && !count) || reading || locked}>Import</button
      >
    </div>
  </form>
  <Dashboard
    {view}
    {reading}
    {back}
    cancel={() =>
      reading
        ? closeArchive("Preparation cancelled. Choose a file to start again.")
        : view?.cancel?.()}
  />
{/if}

<style>
  nav {
    display: flex;
    flex-wrap: wrap;
    gap: 4px;
    padding-bottom: 8px;
    border-bottom: 1px solid var(--line);
  }
  nav button {
    border: 0;
    background: transparent;
    color: var(--muted);
    padding: 6px 8px;
  }
  nav button[aria-pressed="true"] {
    color: var(--link);
    background: var(--surface);
    font-weight: 650;
  }
  .sizer {
    display: flex;
    justify-content: flex-end;
    align-items: center;
    font-size: 11px;
    color: var(--muted);
    gap: 5px;
    margin: 6px 0;
  }
  select {
    font: inherit;
    color: var(--fg);
    background: var(--bg);
    border: 1px solid var(--line);
    border-radius: 4px;
    padding: 3px;
  }
  :global(:root) {
    color-scheme: light;
    --bg: var(--figma-color-bg, #fff);
    --fg: var(--figma-color-text, #202329);
    --muted: var(--figma-color-text-secondary, #606772);
    --line: var(--figma-color-border, #dce0e6);
    --surface: var(--figma-color-bg-secondary, #f4f6f9);
    --accent: var(--figma-color-bg-brand, #1265ca);
    --link: var(--figma-color-text-brand, #115bb9);
    --danger: var(--figma-color-text-danger, #bb2929);
    --success: var(--figma-color-text-success, #10734b);
    font:
      13px/1.4 Inter,
      -apple-system,
      BlinkMacSystemFont,
      "Segoe UI",
      sans-serif;
    font-variant-numeric: tabular-nums;
  }
  :global(.figma-dark) {
    color-scheme: dark;
    --bg: var(--figma-color-bg, #1c1e24);
    --fg: var(--figma-color-text, #edf1fa);
    --muted: var(--figma-color-text-secondary, #b1b8c6);
    --surface: var(--figma-color-bg-secondary, #282b33);
    --line: var(--figma-color-border, #414651);
    --link: var(--figma-color-text-brand, #90c3ff);
    --danger: var(--figma-color-text-danger, #ff938c);
    --success: var(--figma-color-text-success, #70dbab);
  }
  :global(*) {
    box-sizing: border-box;
  }
  :global([hidden]) {
    display: none !important;
  }
  :global(body) {
    margin: 0;
    padding: 14px 16px 0;
    color: var(--fg);
    background: var(--bg);
    accent-color: var(--accent);
  }
  :global(:focus-visible) {
    outline: 2px solid var(--link);
    outline-offset: 2px;
  }
  :global(button),
  input {
    font: inherit;
    color: inherit;
    border: 1px solid var(--line);
    border-radius: 7px;
    background: transparent;
  }
  :global(button) {
    font-weight: 600;
    min-height: 34px;
    cursor: pointer;
  }
  :global(button:enabled:hover),
  #dropzone.dragging {
    background: var(--surface);
    border-color: var(--link);
  }
  :global(button.primary) {
    background: var(--accent);
    border: none;
    color: var(--figma-color-text-onbrand, #fff);
  }
  :global(button.primary:enabled:hover) {
    background: var(--figma-color-bg-brand-hover, #0b53aa);
  }
  :global(button:disabled) {
    opacity: 0.55;
    cursor: default;
  }
  :global(.actions) {
    display: flex;
    gap: 8px;
    position: sticky;
    bottom: 0;
    background: var(--bg);
    padding: 10px 0 12px;
  }
  :global(.actions button) {
    flex: 1;
    min-height: 36px;
  }
  :global(summary) {
    font-weight: 600;
    cursor: pointer;
  }
  header,
  #dropzone,
  .range,
  label {
    display: flex;
    align-items: center;
    gap: 9px;
  }
  header {
    margin-bottom: 12px;
  }
  header svg {
    background: var(--accent);
    border-radius: 8px;
    color: white;
  }
  h1 {
    font-size: 17px;
    margin: 0;
    letter-spacing: -0.45px;
  }
  #state {
    display: flex;
    align-items: center;
    gap: 6px;
    margin-left: auto;
    font-weight: 600;
    font-size: 11px;
    padding: 4px 9px;
    border-radius: 16px;
    background: var(--surface);
    color: var(--muted);
  }
  #state::before {
    content: "";
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: currentColor;
  }
  #state[data-tone="live"] {
    color: var(--link);
  }
  #state[data-tone="waiting"],
  #status.error {
    color: var(--danger);
  }
  #state[data-tone="success"] {
    color: var(--success);
  }
  #dropzone {
    width: 100%;
    padding: 10px 12px;
    text-align: left;
    border-style: dashed;
    border-radius: 10px;
    background: color-mix(in srgb, var(--accent) 4%, var(--bg));
  }
  #dropzone.loaded {
    border-style: solid;
  }
  #dropzone:disabled {
    opacity: 1;
  }
  #dropzone svg,
  #change,
  #pageChoice {
    color: var(--link);
    flex: none;
  }
  #file {
    flex: 1;
    min-width: 0;
  }
  #fileName,
  #fileInfo {
    display: block;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  small,
  #status {
    color: var(--muted);
    font-size: 12px;
    font-weight: 400;
  }
  #status {
    margin: 7px 0 10px;
    overflow-wrap: anywhere;
  }
  #status:not(.error) {
    display: -webkit-box;
    line-clamp: 2;
    -webkit-line-clamp: 2;
    -webkit-box-orient: vertical;
    overflow: hidden;
  }
  h2,
  legend {
    padding: 0;
    margin: 0;
    font-size: 13px;
    font-weight: 650;
  }
  fieldset {
    min-width: 0;
    margin: 0;
    padding: 0;
    border: 0;
  }
  section:not(:last-of-type),
  fieldset {
    padding-bottom: 10px;
    margin-bottom: 10px;
    border-bottom: 1px solid var(--line);
  }
  #pageChoice {
    margin-top: 5px;
    font-size: 12px;
  }
  .selection {
    margin: 6px 0;
  }
  .selection button {
    min-height: 26px;
    margin-right: 4px;
  }
  #pageList {
    color: var(--fg);
    max-height: 140px;
    overflow: auto;
    overflow-wrap: anywhere;
  }
  .range {
    margin: 5px 0;
  }
  .range span {
    flex: 1;
  }
  input[type="number"] {
    width: min(22%, 88px);
    height: 29px;
    padding: 3px 7px;
  }
  input:invalid {
    border-color: var(--danger);
  }
  label {
    margin: 6px 0;
    cursor: pointer;
  }
  label input {
    flex: none;
    margin: 0;
    width: 15px;
    height: 15px;
    cursor: pointer;
  }
  label small {
    margin-left: auto;
  }
</style>
