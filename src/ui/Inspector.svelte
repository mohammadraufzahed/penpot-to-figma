<script lang="ts">
  import { onMount } from "svelte";
  import type {
    InspectionMatches,
    InspectionOptions,
    InspectionReport,
  } from "../shared/inspection";
  import type { ImportOptions } from "../shared/messages";
  import type { LayerSelection } from "../shared/selection";

  let {
    worker,
    names,
    selection,
    options,
    onchange,
  }: {
    worker: Worker;
    names: string[];
    selection: LayerSelection;
    options: Partial<ImportOptions>;
    onchange: (options: Partial<ImportOptions>) => void;
  } = $props();
  let session = "";
  let report = $state.raw<InspectionReport>();
  let matches = $state.raw<InspectionMatches>();
  let busy = $state(false),
    saving = $state(false),
    status = $state(""),
    error = $state("");
  let prefix = $state(""),
    fixedLayout = $state(false),
    reuseStyles = $state(false);
  let fonts = $state<Record<string, string>>({});
  let components = $state<NonNullable<InspectionOptions["components"]>>({});
  let limit = $state(30);
  const pages = $derived(Object.keys(selection));
  const libraryOnly = $derived(options.scope === "tokens" || options.scope === "styles");
  const canScan = $derived(libraryOnly || pages.length > 0);
  const inventory = $derived(
    new Map(matches?.fonts.map((f) => [f.family, f.faces])),
  );
  const candidates = $derived.by(() => {
    const map = new Map<string, InspectionMatches["components"]>();
    for (const match of matches?.components ?? []) {
      const list = map.get(match.source);
      if (list) list.push(match);
      else map.set(match.source, [match]);
    }
    return map;
  });
  const local = $derived({
    paint: new Set(matches?.local.paint),
    text: new Set(matches?.local.text),
  });
  const conflicts = $derived(
    matches?.styles.filter((s) => local[s.kind].has(prefix + s.name)) ?? [],
  );
  const localVariables = $derived(
    new Map(matches?.local.variables?.map((v) => [`${v.collection}\0${v.name}`, v.type])),
  );
  const variableMatches = $derived.by(() => {
    const reused: string[] = [], incompatible: string[] = [];
    for (const v of matches?.variables ?? []) {
      const collection = prefix + v.collection;
      const type = localVariables.get(`${collection}\0${v.name}`);
      if (type === v.type) reused.push(`${collection} / ${v.name}`);
      else if (type) incompatible.push(`${collection} / ${v.name}: ${type} ≠ ${v.type}`);
    }
    return { reused, incompatible };
  });
  const invalidPrefix = $derived(/^[\s]|[{}\[\]<>:"|?*]/.test(prefix));
  const invalid = $derived(
    invalidPrefix || report?.fonts.some(
      ({ family }) => fonts[family] && !inventory.has(fonts[family]),
    ),
  );

  function sandbox(type: string, data: object) {
    parent.postMessage(
      { pluginMessage: { type: `inspection:${type}`, session, ...data } },
      "*",
    );
  }
  function stop() {
    if (busy) worker.postMessage({ type: "inspection:cancel", session });
    session = "";
    busy = false;
    status = "Inspection stopped.";
  }
  function scan() {
    report = matches = undefined;
    session = `inspect-${Date.now()}-${Math.random()}`;
    error = "";
    limit = 30;
    busy = true;
    status = "Reading selected layers…";
    const scope = $state.snapshot({ ...options, inspection: undefined });
    worker.postMessage({
      type: "inspection:scan", session, options: scope,
      selection: scope.selection ?? $state.snapshot(selection),
    });
  }
  function configure(result: InspectionMatches) {
    matches = result;
    const current = options.inspection ?? result.settings;
    prefix = current?.prefix ?? "";
    fixedLayout = current?.fixedLayout ?? false;
    reuseStyles = current?.reuseStyles ?? false;
    fonts = { ...result.settings?.fonts, ...current?.fonts };
    for (const { family } of report!.fonts) {
      const mapping = options.inspection ? options.inspection.fonts?.[family] : fonts[family];
      fonts[family] = typeof mapping === "string" ? mapping : "";
    }
    components = {};
    for (const source of report!.components) {
      const previous = current?.components?.[source.id];
      if (!previous) continue;
      if (previous.name) components[source.id] = { name: previous.name };
      if (
        previous.signature === source.signature &&
        candidates
          .get(source.id)
          ?.some((m) => m.id === previous.id && m.compatible)
      ) {
        components[source.id] = { ...previous };
      }
    }
    busy = false;
    error = result.storageError ?? "";
    status = options.inspection
      ? "Showing applied settings."
      : result.settings
        ? "Saved settings loaded. Apply to use them for this import."
        : "Review before importing.";
  }
  function apply(save: boolean) {
    const mappings = Object.fromEntries(
      Object.entries(fonts).filter(
        ([source, target]) => target && source !== target,
      ),
    );
    const choices: NonNullable<InspectionOptions["components"]> = {};
    for (const source of report!.components) {
      const choice = components[source.id];
      if (choice?.id)
        choices[source.id] = { id: choice.id, signature: source.signature, types: source.types };
      else if (choice?.name?.trim())
        choices[source.id] = { name: choice.name.trim() };
    }
    const settings = { prefix, fixedLayout, reuseStyles, fonts: mappings };
    const selectedFonts = Object.fromEntries(
      report!.fonts
        .filter(({ family }) => mappings[family])
        .map(({ family }) => [family, mappings[family]]),
    );
    onchange({
      inspection: { ...settings, fonts: selectedFonts, components: choices },
    });
    status = "Applied. Return to Import to start.";
    error = "";
    if (save) {
      saving = true;
      sandbox("save", { settings });
    }
  }
  onMount(() => {
    function receive(m: {
      session: string;
      type: string;
      message: string;
      report: InspectionReport;
      matches: InspectionMatches;
    }) {
      if (!session || m?.session !== session) return;
      if (m.type === "inspection:progress") status = m.message;
      if (m.type === "inspection:report") {
        report = m.report;
        status = "Checking fonts, styles and current-page components in Figma…";
        sandbox("match", {
          styles: report.styles,
          components: report.components,
          variables: report.variables,
          fonts: report.fonts,
        });
      }
      if (m.type === "inspection:matches") configure(m.matches);
      if (m.type === "inspection:saved") {
        saving = false;
        status =
          "Applied and saved on this device. Component choices apply to this import only.";
      }
      if (m.type === "inspection:error") {
        error = m.message;
        if (!saving) status = "Inspection incomplete.";
        busy = saving = false;
      }
    }
    const background = (e: MessageEvent) => receive(e.data);
    const sandboxMessage = (e: MessageEvent) => {
      if (e.source === parent) receive(e.data?.pluginMessage);
    };
    worker.addEventListener("message", background);
    window.addEventListener("message", sandboxMessage);
    if (canScan) scan();
    return () => {
      stop();
      worker.removeEventListener("message", background);
      window.removeEventListener("message", sandboxMessage);
    };
  });
</script>

<section>
  <header>
    <div>
      <h2>Import preflight</h2>
      <small
        >{libraryOnly ? `All ${options.scope}` : pages.length === 1
          ? names[Number(pages[0]) - 1]
          : `${pages.length} selected pages`} · Local only</small
      >
    </div>
    {#if busy}<button onclick={stop}>Stop</button>
    {:else}<button disabled={!canScan || saving} onclick={scan}
        >Scan again</button
      >{/if}
  </header>
  {#if !canScan}<p>
      Select pages in Import or choose layers in Browse.
    </p>{/if}
  <p role="status">{status}</p>
  {#if error}<p role="alert">{error}</p>{/if}
  {#if report}
    <div class="summary">
      <strong>{report.layers.toLocaleString()} layers</strong><span
        >{report.images} image references</span
      >
      <span>{report.instances} linked copies</span><span
        >{report.dependencies} dependency pages</span
      >
      <span>{report.tokens} tokens</span><span
        >{report.targets} prototype targets</span
      >
    </div>
    <small
      >Checks the current {options.scope ?? "design"} scope, page and board ranges, and dependency settings. Image references are checked without decoding.</small
    >
    {#if report.warningCount}
      <details open>
        <summary
          >{report.warningCount.toLocaleString()} compatibility warnings</summary
        >
        <ul>
          {#each report.warnings as warning}
            <li>
              <b>{warning.shapeName ?? warning.shapeId ?? ""}</b>
              {warning.message}
            </li>
          {/each}
        </ul>
        {#if report.warningCount > report.warnings.length}<small
            >Showing the first {report.warnings.length} warnings.</small
          >{/if}
      </details>
    {/if}
    {#if report.variants}<p>
        {report.variants} variant layers. Check properties and grouping after import.
      </p>{/if}
    {#if matches}
      <details open>
        <summary>Fonts · {report.fonts.length} families</summary>
        <p>
          Leave blank to use the original family and automatic fallback.
          Availability checks use Figma’s font list, not glyph coverage.
        </p>
        <datalist id="families"
          >{#each matches.fonts as f}<option value={f.family}
            ></option>{/each}</datalist
        >
        {#each report.fonts as font (font.family)}
          {@const faces = inventory.get(fonts[font.family] || font.family)}
          {@const missing = font.faces.filter((face) => !faces?.includes(face))}
          <div class="row">
            <div>
              <b dir="auto">{font.family}</b>
              {#if font.rtl}<small>RTL · check shaping</small>{/if}
              <small>{font.faces.join(" · ")}</small>
              {#if !faces}<span class="warning">Family not listed</span>
              {:else if missing.length}<span class="warning"
                  >Faces not listed: {missing.join(", ")}</span
                >
              {:else}<span class="ok">Available</span>{/if}
            </div>
            <div>
              <input
                list="families"
                aria-label={`Replacement for ${font.family}`}
                placeholder="Automatic"
                bind:value={fonts[font.family]}
              />
              {#if !faces || missing.length}
                {#each matches.suggestions?.[font.family] ?? [] as choice}
                  <button onclick={() => (fonts[font.family] = choice)}>Use {choice}</button>
                {/each}
              {/if}
            </div>
          </div>
        {/each}
        {#if invalid && !invalidPrefix}<p role="alert">
            Choose a listed replacement family or clear the field.
          </p>{/if}
      </details>
      <details open>
        <summary>Styles and layout</summary>
        <label
          >Style and collection prefix <input
            placeholder="Imported/"
            bind:value={prefix}
          /></label
        >
        {#if invalidPrefix}<p role="alert">Use a prefix without leading spaces or reserved characters.</p>{/if}
        <label
          ><input type="checkbox" bind:checked={reuseStyles} />Keep existing
          styles with matching names instead of updating them</label
        >
        <p>
          {conflicts.length} of {matches.styles.length} imported styles match local
          names.
        </p>
        {#if conflicts.length}<ul>
            {#each conflicts as style}<li>
                {style.kind} · {prefix}{style.name}
              </li>{/each}
          </ul>{/if}
        {#if matches.variables?.length}
          <details>
            <summary>{variableMatches.reused.length} of {matches.variables.length} variables will reuse local values</summary>
            <small>Variables match by collection, name and type. Existing values and aliases are not overwritten.</small>
            {#if variableMatches.reused.length}
              <ul>{#each variableMatches.reused as name}<li>{name}</li>{/each}</ul>
            {/if}
          </details>
          {#if variableMatches.incompatible.length}
            <p class="warning">Variable types differ. Use a prefix to avoid name conflicts.</p>
            <ul>{#each variableMatches.incompatible as name}<li>{name}</li>{/each}</ul>
          {/if}
        {/if}
        <label
          ><input type="checkbox" bind:checked={fixedLayout} />Use fixed
          positions for {report.layouts} at-risk layouts</label
        >
        <small
          >Includes negative padding, missing or percentage grid tracks,
          vertical wrapping and unsupported spacing.</small
        >
      </details>
      {#if report.components.length}
        <details open>
          <summary>Components · {report.components.length} definitions</summary>
          <p>
            Reuse requires a same-name component on the current page with
            matching layer types and child counts. Check the design before
            linking.
          </p>
          {#each report.components.slice(0, limit) as source}
            {@const matchesForSource = candidates.get(source.id) ?? []}
            <div class="row">
              <div>
                <b>{source.name}</b><small
                  >{matchesForSource.length} same-name components</small
                >
              </div>
              <div>
                <select
                  aria-label={`Action for ${source.name}`}
                  value={components[source.id]?.id ?? ""}
                  onchange={(e) => {
                    components[source.id] = { id: e.currentTarget.value };
                  }}
                >
                  <option value="">Create new</option>
                  {#each matchesForSource as match}
                    <option disabled={!match.compatible} value={match.id}
                      >{match.compatible ? "Reuse" : "Incompatible"} · {match.id}</option
                    >
                  {/each}
                </select>
                {#if !components[source.id]?.id}
                  <input
                    aria-label={`New name for ${source.name}`}
                    placeholder={source.name}
                    value={components[source.id]?.name ?? ""}
                    oninput={(e) => {
                      components[source.id] = { name: e.currentTarget.value };
                    }}
                  />
                {/if}
              </div>
            </div>
          {/each}
          {#if limit < report.components.length}<button
              onclick={() => (limit += 30)}>Show more definitions</button
            >{/if}
        </details>
      {/if}
      <div class="actions">
        <button disabled={saving || invalid} onclick={() => apply(false)}
          >Apply once</button
        >
        <button
          class="primary"
          disabled={saving || invalid}
          onclick={() => apply(true)}>Apply & save settings</button
        >
      </div>
    {/if}
  {/if}
</section>

<style>
  section,
  .row > div,
  details[open] {
    display: grid;
    gap: 8px;
    min-width: 0;
    overflow-wrap: anywhere;
  }
  header,
  label,
  .summary {
    display: flex;
    align-items: center;
    gap: 8px;
  }
  header {
    justify-content: space-between;
  }
  h2,
  p,
  ul {
    margin: 0;
  }
  h2 {
    font-size: 16px;
  }
  small,
  p {
    color: var(--muted);
  }
  small {
    display: block;
  }
  .summary {
    padding: 12px;
    flex-wrap: wrap;
    background: var(--surface);
    border-radius: 8px;
  }
  details {
    border: 1px solid var(--line);
    border-radius: 8px;
    padding: 12px;
  }
  details > :not(summary) {
    margin-top: 9px;
  }
  .row {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 12px;
    align-items: center;
    border-top: 1px solid var(--line);
    padding-top: 8px;
  }
  .row > div {
    gap: 3px;
  }
  ul {
    padding-left: 18px;
    max-height: 156px;
    overflow: auto;
  }
  li + li {
    margin-top: 5px;
  }
  select,
  input:not([type="checkbox"]) {
    min-width: 0;
    padding: 7px;
    border: 1px solid var(--line);
    border-radius: 6px;
    background: var(--bg);
    color: var(--fg);
    font: inherit;
  }
  [role="alert"],
  .warning {
    color: var(--danger);
  }
  .ok {
    color: var(--success);
  }
</style>
