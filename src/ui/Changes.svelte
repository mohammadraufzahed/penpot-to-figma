<script lang="ts">
  import { onMount } from "svelte";
  import type { Decision, ReviewRow } from "../shared/changes";
  let { worker, names }: { worker: Worker; names: string[] } = $props();
  let page = $state(1),
    busy = $state(false),
    message = $state("Compare the revised page with its last tracked import."),
    rows = $state.raw<ReviewRow[]>([]),
    total = $state(0),
    offset = $state(0),
    scanned = 0;
  let session = "",
    ready = $state(false),
    pending = $state<{ id: string; decision: Decision }>(),
    notice = $state("");
  const labels: Record<Decision, string> = {
    keep: "Keep Figma",
    apply: "Apply Penpot",
    duplicate: "Keep both",
    delete: "Delete Figma layer",
    name: "Apply name only",
    geometry: "Apply geometry only",
  };
  function sandbox(type: string, data: object = {}) {
    parent.postMessage(
      { pluginMessage: { type: `changes:${type}`, session, ...data } },
      "*",
    );
  }
  function background(type: string, data: object = {}) {
    worker.postMessage({ type: `changes:${type}`, session, ...data });
  }
  let preview = $state(""), source = $state(""), target = $state("");
  function clearPreview() {
    if (source) URL.revokeObjectURL(source);
    if (target) URL.revokeObjectURL(target);
    preview = source = target = "";
  }
  function compareLayer(id: string) {
    clearPreview();
    pending = undefined;
    preview = id;
    notice = "";
    busy = true;
    background("preview", { id });
  }
  function close() {
    clearPreview();
    rows = [];
    if (session) {
      background("close");
      sandbox("close");
      session = "";
    }
    busy = false;
    pending = undefined;
  }
  function scan() {
    close();
    session = `updates-${Date.now()}-${Math.random()}`;
    scanned = total = offset = 0;
    notice = "";
    busy = true;
    ready = false;
    message = "Looking up tracked page…";
    background("open", { page });
  }
  function list(start: number) {
    clearPreview();
    pending = undefined;
    busy = true;
    sandbox("list", { offset: start });
  }
  function confirm() {
    if (!pending) return;
    busy = true;
    notice = "";
    const { decision, id } = pending;
    if (decision === "apply" || decision === "duplicate" || decision === "geometry")
      background("detail", { id });
    else sandbox("apply", pending);
  }
  onMount(() => {
    const fromWorker = (event: MessageEvent) => {
      const m = event.data;
      if (m?.session !== session) return;
      if (m.type === "changes:identity")
        sandbox("begin", { pageId: m.pageId, fileId: m.fileId });
      else if (m.type === "changes:batch") {
        scanned += m.records.length;
        message = `Compared ${scanned.toLocaleString()} source items…`;
        sandbox("compare", { records: m.records, done: m.done });
      } else if (m.type === "changes:previewReady" && preview === m.id) {
        source = URL.createObjectURL(m.blob);
        sandbox("preview", { id: preview });
      } else if (m.type === "changes:detailReady" && pending?.id === m.id)
        sandbox("apply", { ...pending, detail: m.detail });
      else if (m.type === "changes:error") {
        clearPreview();
        busy = false;
        notice = m.message;
        pending = undefined;
      }
    };
    const fromFigma = (event: MessageEvent) => {
      if (event.source !== parent) return;
      const m = event.data?.pluginMessage;
      if (m?.session !== session) return;
      if (m.type === "changes:policy") {
        message = "Indexing source hierarchy…";
        background("index", { page, policy: m.policy });
      } else if (m.type === "changes:next") background("next");
      else if (m.type === "changes:result") {
        busy = false;
        ready = true;
        rows = m.rows;
        total = m.total;
        offset = m.offset;
        message = total
          ? `${total.toLocaleString()} outstanding changes`
          : "No outstanding changes on this page.";
      } else if (m.type === "changes:previewReady" && preview === m.id) {
        target = URL.createObjectURL(new Blob([m.bytes], { type: "image/png" }));
        busy = false;
      } else if (m.type === "changes:applied") {
        pending = undefined;
        notice = m.warning
          ? `Applied with warnings: ${m.warning}`
          : m.remaining ? "Property applied. Other changes still need review." : "Decision saved.";
        list(offset && m.total <= offset ? Math.max(0, offset - 40) : offset);
      } else if (m.type === "changes:error") {
        clearPreview();
        busy = false;
        pending = undefined;
        notice = m.message;
      }
    };
    worker.addEventListener("message", fromWorker);
    window.addEventListener("message", fromFigma);
    return () => {
      close();
      worker.removeEventListener("message", fromWorker);
      window.removeEventListener("message", fromFigma);
    };
  });
</script>

<section>
  <h2>Review updates</h2>
  <p>
    Nothing changes until you confirm a decision. Review one tracked page at a
    time; tokens belong to the whole source file.
  </p>
  <label
    >Revised source page <select
      bind:value={page}
      disabled={busy}
      onchange={() => {
        close();
        total = 0;
        ready = false;
        notice = "";
        message = "Compare this page to review its changes.";
      }}
      >{#each names as name, i}<option value={i + 1}>{name}</option
        >{/each}</select
    ></label
  >
  <div class="tools">
    <button type="button" disabled={busy} onclick={scan}>Compare page</button
    >{#if busy && !pending && !ready}<button
        type="button"
        onclick={() => {
          close();
          ready = false;
          message = "Comparison stopped.";
        }}>Stop comparison</button
      >{/if}
  </div>
  <p aria-live="polite">{message}</p>
  {#if notice}<p role="status">{notice}</p>{/if}
  {#each rows as row (row.id)}
    <article>
      <header><strong>{row.name}</strong><span>{row.kind}</span></header>
      {#if row.fields.length}<small>{row.fields.join(" · ")}</small
        >{/if}{#if row.note}<p>{row.note}</p>{/if}
      <div class="tools">
        {#if row.node}<button
            disabled={busy}
            onclick={() =>
              parent.postMessage(
                {
                  pluginMessage: { type: "workspace:focus", nodeId: row.node },
                },
                "*",
              )}>Locate</button
          >{/if}
        {#if row.node && row.actions.includes("duplicate")}
          <button disabled={busy} onclick={() => compareLayer(row.id)}>Compare visually</button>
        {/if}
        {#each row.actions as action}<button
            disabled={busy}
            onclick={() => (pending = { id: row.id, decision: action })}
            >{labels[action]}</button
          >{/each}
      </div>
      {#if preview === row.id}
        {#if source && target}
          <div class="renders">
            <div>Penpot (approximate)<img src={source} alt="Penpot source" /></div>
            <div>Figma<img src={target} alt="Current Figma layer" /></div>
          </div>
        {:else}<p role="status">Rendering previews…</p>{/if}
      {/if}
      {#if pending?.id === row.id}<div class="confirm">
          <span>{labels[pending.decision]} for <b>{row.name}</b>?</span>
          {#if pending.decision === "apply" && (row.kind === "Conflict" || row.kind === "Locally modified")}
            <strong>This replaces local edits with the Penpot version.</strong>
          {:else if pending.decision === "delete"}
            <strong>This removes the layer from Figma.</strong>
          {/if}
          <button
            disabled={busy}
            onclick={confirm}>Confirm</button
          ><button disabled={busy} onclick={() => (pending = undefined)}
            >Cancel</button
          >
        </div>{/if}
    </article>
  {/each}
  {#if ready && total > 40}<div class="tools">
      <button disabled={busy || offset === 0} onclick={() => list(offset - 40)}
        >Previous</button
      ><span>{offset + 1}–{Math.min(total, offset + 40)} of {total}</span
      ><button
        disabled={busy || offset + 40 >= total}
        onclick={() => list(offset + 40)}>Next</button
      >
    </div>{/if}
</section>

<style>
  section {
    display: grid;
    gap: 12px;
    padding: 12px;
  }
  h2,
  p {
    margin: 0;
  }
  label,
  .tools,
  .confirm,
  article header {
    display: flex;
    align-items: center;
    gap: 8px;
    flex-wrap: wrap;
  }
  select {
    max-width: 100%;
  }
  article {
    display: grid;
    gap: 8px;
    padding: 12px;
    border: 1px solid var(--figma-color-border, #999);
    border-radius: 8px;
  }
  article header {
    justify-content: space-between;
  }
  article strong {
    overflow-wrap: anywhere;
  }
  article span,
  small {
    color: var(--muted);
  }
  .renders {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 8px;
  }
  .renders img {
    display: block;
    width: 100%;
    height: 150px;
    object-fit: contain;
  }
  .confirm {
    padding-top: 8px;
    border-top: 1px solid var(--figma-color-border, #999);
  }
  button {
    cursor: pointer;
  }
</style>
