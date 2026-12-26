<script lang="ts">
  import {
    counters,
    duration,
    format,
    statKeys,
    type ImportView,
  } from "./session.svelte.js";

  let {
    view,
    reading,
    back,
    cancel,
  }: {
    view?: ImportView;
    reading: boolean;
    back: (sections?: boolean) => void;
    cancel: () => void;
  } = $props();
  const report = $derived(view?.report);
  const warnings = $derived(view?.warnings);
  let search = $state("");
  const matching = $derived(
    warnings?.filter((w) =>
      (w.message + " " + (w.shapeName ?? w.shapeId ?? ""))
        .toLowerCase()
        .includes(search.toLowerCase()),
    ),
  );
  function focus(nodeId: string) {
    parent.postMessage(
      { pluginMessage: { type: "workspace:focus", nodeId } },
      "*",
    );
  }
  const warningCount = $derived(view?.stats.warnings ?? 0);
  const nativeMetrics = [
    ["creations", "Creations"],
    ["reads", "Reads"],
    ["writes", "Writes"],
    ["avoided", "Avoided"],
    ["clones", "Clones"],
    ["textStyles", "Text styles"],
    ["reparentings", "Parent moves"],
    ["checkpointWrites", "Checkpoint writes"],
    ["nativeMs", "Sync API time"],
  ] as const;

  function download() {
    if (!report) return;
    const url = URL.createObjectURL(
      new Blob([JSON.stringify(report, null, 2)], { type: "application/json" }),
    );
    const link = document.createElement("a");
    link.href = url;
    link.download = `penpot-import-${report.version}-${Date.now()}.json`;
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
</script>

<section id="dashboard" hidden={!reading && !view} aria-label="Import progress">
  <div id="activity">
    <div class="row">
      <span id="phase">{view?.phase ?? "Reading archive"}</span>
      <span id="percent">{view?.percent ?? ""}</span>
    </div>
    {#if view?.fraction === undefined}
      <progress id="progressBar" aria-labelledby="phase"></progress>
    {:else}
      <progress id="progressBar" value={view.fraction} aria-labelledby="phase"
      ></progress>
    {/if}
    <div class="row" id="progressDetail">
      <span id="amount">{view?.amount ?? ""}</span>
      <span id="page" title={view?.page} dir="auto">{view?.page ?? ""}</span>
    </div>
    <div id="layer" title={view?.layer} dir="auto">{view?.layer ?? ""}</div>
  </div>
  {#if view}
    {#if !report}
      <div class="active-board" hidden={!view.board}>
        <canvas width="320" height="144" bind:this={view.canvas} aria-label="Current board layout preview"></canvas>
        <span>Processing <strong dir="auto">{view.board}</strong></span>
      </div>
      {#if view.memoryPressure}<p role="alert">High UI memory usage. Close unused documents or import fewer boards at a time.</p>{/if}
    {/if}
    <dl id="timing">
      <div>
        <dt>Elapsed</dt>
        <dd id="elapsed">{view.elapsed}</dd>
      </div>
      <div>
        <dt id="speedLabel">
          {report ? "Avg layers / sec" : "Layers / sec · 10s"}
        </dt>
        <dd id="speed">{view.speed}</dd>
      </div>
      <div>
        <dt>Layer ETA</dt>
        <dd id="eta">{view.eta}</dd>
      </div>
    </dl>
    <dl id="stats">
      {#each statKeys as key}
        {@const value = view.stats[key]}
        <div>
          <dt>{counters[key]}</dt>
          <dd id={key}>{value === undefined ? "—" : format(value)}</dd>
        </div>
      {/each}
    </dl>
  {/if}
  <div id="warningCount" hidden={!warningCount || !!warnings?.length}>
    Warnings: {format(warningCount)}
  </div>
  {#if warnings?.length}
    <details id="warnings">
      <summary id="warningSummary"
        >Warnings: {format(warningCount)}{warningCount > warnings.length
          ? ` (showing first ${warnings.length})`
          : ""}</summary
      >
      <label>Filter warnings <input type="search" bind:value={search} /></label>
      <div id="warningList" role="region" aria-labelledby="warningSummary">
        {#each matching ?? [] as warning}
          {@const name = warning.shapeName || warning.shapeId}
          <div>
            {name ? `[${name}] ` : ""}{warning.message}
            {#if warning.nodeId}<button onclick={() => focus(warning.nodeId!)}
                >Locate</button
              >{/if}
          </div>
        {/each}
      </div>
    </details>
  {/if}
  {#if report}
    {#if view?.focusId}<button onclick={() => focus(view!.focusId!)}
        >Show imported content</button
      >{/if}
    <details id="report">
      <summary>Import report</summary>
      <div id="measurements">
        <p>
          {report.mode} · {duration(report.activeSeconds)} active · {format(
            report.overallLayersPerSecond,
          )} layers/s overall
        </p>
        <p>
          {format(report.counts.restored ?? 0)} restored · {format(
            report.counts.failed ?? 0,
          )} failed · {format(report.counts.warnings ?? 0)} warnings
        </p>
        {#if report.native}
          {@const native = report.native}
          <h2>Native API · measured calls</h2>
          <dl id="nativeMetrics">
            {#each nativeMetrics as [key, label]}
              <div>
                <dt>{label}</dt>
                <dd>{format(native[key])}{key === "nativeMs" ? " ms" : ""}</dd>
              </div>
            {/each}
          </dl>
        {/if}
        <h2>Stage timings</h2>
        <p>
          Index: {report.indexMs === undefined
            ? "incomplete"
            : `${format(report.indexMs)} ms`} · Read &amp; parse: {format(
            report.readMs,
          )} ms
        </p>
        {#if report.fontMs !== undefined}
          {#each report.byType as row}
            <div class="row">
              <span class="category">{row.type}</span><span
                >{format(row.completed!)} layers · {format(row.ms!)} ms</span
              >
            </div>
          {/each}
          <p>
            Fonts: {format(report.fontMs)} ms · Layout: {format(
              report.layoutMs!,
            )} ms
          </p>
          <p>
            Checkpoints: {report.checkpointWrites} writes · {format(
              report.checkpointMs!,
            )} ms
          </p>
        {/if}
      </div>
      <button id="downloadReport" onclick={download}
        >Download diagnostics (.json)</button
      >
    </details>
  {/if}
  <div class="actions" hidden={view?.disconnected}>
    <button
      id="cancelBtn"
      hidden={!!report}
      disabled={view?.stopping}
      onclick={cancel}>Cancel</button
    >
    <button
      class="primary"
      id="pauseBtn"
      hidden={!view || !!report}
      disabled={view?.stopping}
      onclick={() => view?.pause?.()}
      >{view?.paused ? "Resume" : "Pause"}</button
    >
    <button
      id="sectionRetry"
      class="primary"
      hidden={!view?.retrySections}
      onclick={() => back(true)}>Review section import options</button
    >
    <button
      id="backBtn"
      hidden={!report || view?.disconnected}
      onclick={() => back()}>Back to import options</button
    >
  </div>
</section>

<style>
  .active-board { display: flex; align-items: center; gap: 12px; overflow-wrap: anywhere; }
  .active-board canvas { width: 40%; max-width: 160px; background: var(--surface); }
  #activity {
    border: 1px solid var(--line);
    border-radius: 12px;
    padding: 12px 14px;
    background: linear-gradient(
      110deg,
      color-mix(in srgb, var(--accent) 7%, var(--bg)),
      var(--bg)
    );
  }
  .row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  #phase {
    font-size: 15px;
    font-weight: 600;
    letter-spacing: -0.25px;
  }
  #percent {
    color: var(--link);
    font-size: 23px;
    font-weight: 650;
    letter-spacing: -0.8px;
  }
  progress {
    display: block;
    width: 100%;
    height: 8px;
    border: none;
    margin: 8px 0;
  }
  progress::-webkit-progress-bar {
    background: var(--surface);
    border-radius: 8px;
    overflow: hidden;
  }
  progress::-webkit-progress-value {
    background: var(--accent);
    border-radius: 8px;
  }
  #progressDetail,
  dt {
    color: var(--muted);
    font-size: 12px;
  }
  #amount {
    flex: none;
  }
  #page,
  #layer {
    white-space: nowrap;
    text-overflow: ellipsis;
    overflow: hidden;
  }
  #layer {
    font-size: 12px;
    margin-top: 6px;
  }
  #layer:empty {
    display: none;
  }
  dl {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    gap: 12px 8px;
    margin: 12px 0;
    padding: 12px;
  }
  #timing,
  #nativeMetrics {
    border-radius: 10px;
    background: var(--surface);
  }
  dd {
    margin: 2px 0 0;
    font-size: 16px;
    font-weight: 600;
    overflow-wrap: anywhere;
  }
  #timing dd {
    font-size: 18px;
  }
  #stats {
    padding-top: 4px;
  }
  #warningCount,
  #warningSummary {
    color: var(--danger);
  }
  details {
    border-top: 1px solid var(--line);
    padding: 10px 0;
  }
  #warningList {
    max-height: 140px;
    overflow: auto;
    overflow-wrap: anywhere;
    font-size: 12px;
  }
  #warningList div {
    padding: 6px 0;
    border-bottom: 1px solid var(--line);
  }
  #measurements {
    margin: 10px 0;
    font-size: 12px;
  }
  h2 {
    margin: 14px 0 6px;
    font-size: 13px;
  }
  #nativeMetrics {
    margin: 6px 0;
    gap: 8px;
  }
  #nativeMetrics dd {
    font-size: 14px;
  }
  p {
    margin: 5px 0;
  }
  .category {
    text-transform: capitalize;
  }
  #downloadReport {
    width: 100%;
  }
</style>
