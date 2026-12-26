<script lang="ts">
  import { onMount, tick, untrack } from "svelte";
  import {
    extent,
    intersects,
    matchesLayer,
    matchingProperties,
    selectBranches,
    similarBoards,
    viewportIndex,
    type Box,
    type Layer,
  } from "../shared/preview";
  import type { LayerSelection } from "../shared/selection";
  import { drawLayer } from "./previewCanvas";
  let {
    worker,
    names,
    initial,
    onapply,
    ontokens,
  }: {
    worker: Worker;
    names: string[];
    initial?: LayerSelection;
    onapply: (v: LayerSelection) => void;
    ontokens?: () => void;
  } = $props();
  const session = `browse-${Date.now()}-${Math.random()}`,
    send = (type: string, data: object = {}) =>
      worker.postMessage({ type: "preview:" + type, session, page, ...data });
  let page = $state(1),
    layers = $state.raw<Layer[]>([]),
    chosen = $state.raw<LayerSelection>(untrack(() => initial ?? {})),
    canvas: HTMLCanvasElement,
    highlights: HTMLCanvasElement,
    tree: HTMLDivElement;
  let width = $state(0),
    height = $state(0),
    scale = $state(1),
    ox = $state(0),
    oy = $state(0),
    q = $state(""),
    pageQuery = $state(""),
    component = $state(""),
    layerW = $state<number>(),
    layerH = $state<number>(),
    kind = $state(""),
    visibility = $state(""),
    scope = $state(""),
    collapsed = $state.raw(new Set<string>()),
    scroll = $state(0),
    treeH = $state(220);
  let loading = $state(true),
    error = $state(""),
    resolved = $state(""),
    busy = $state(false),
    components = $state(true),
    prototypes = $state(false),
    tool = $state("select"),
    alive = false;
  let thumbs = $state.raw<Record<number, string>>({});
  const requested = new Set<number>(),
    images = new Map<string, ImageBitmap>(),
    pending = new Set<string>(),
    paths = new Map<string, Path2D>();
  let revision = $state(0), generation = 0, redraw = 0;
  const positions = $derived.by(() => {
    const index = new Map<string, number>();
    layers.forEach((n, i) => index.set(n.id, i));
    return index;
  });
  const byId = (id: string) => layers[positions.get(id) ?? -1];
  const pages = $derived(names.map((name, i) => ({ name, n: i + 1 }))
    .filter(({ name }) => name.toLowerCase().includes(pageQuery.trim().toLowerCase()))),
    whole = $derived(chosen[page]?.length === 0),
    ids = $derived(new Set(chosen[page] ?? [])),
    types = $derived.by(() => {
      const types = new Set<string>();
      for (const n of layers) types.add(n.type);
      return [...types];
    });
  const local = $derived.by(() => {
    if (!scope) return layers;
    const start = positions.get(scope) ?? -1;
    if (start < 0) return [];
    let end = start + 1;
    while (end < layers.length && layers[end].depth > layers[start].depth)
      end++;
    return layers.slice(start + 1, end);
  });
  const filtering = $derived(!!(q.trim() || kind || visibility || component || layerW != null || layerH != null));
  const matches = $derived.by(() => {
    if (!filtering) return local;
    const filter = { query: q.trim().toLowerCase(), kind, visibility, component, width: layerW, height: layerH };
    return local.filter(n => matchesLayer(n, filter));
  });
  function clearFilters() {
    q = kind = visibility = component = "";
    layerW = layerH = undefined;
  }
  const rows = $derived.by(() => {
    if (filtering || !collapsed.size) return matches;
    let skip = Infinity;
    return local.filter((n) => {
      if (n.depth > skip) return false;
      skip = collapsed.has(n.id) ? n.depth : Infinity;
      return true;
    });
  });
  const start = $derived(
      Math.max(0, Math.min(rows.length - 1, Math.floor(scroll / 24) - 2)),
    ),
    end = $derived(start + Math.ceil(treeH / 24) + 5);
  const hasChildren = (id: string) => layers[(positions.get(id) ?? -2) + 1]?.parent === id;
  const queryViewport = $derived(viewportIndex(local)),
    visible = $derived(
      queryViewport({
        x: -ox / scale,
        y: -oy / scale,
        width: width / scale,
        height: height / scale,
      }),
    );
  const selected = (id: string) => whole || ids.has(id);
  function put(values: Set<string> | string[]) {
    if (busy) return;
    resolved = "";
    const next = { ...chosen },
      a = Array.isArray(values) ? values : [...values];
    if (a.length) next[page] = a;
    else delete next[page];
    chosen = next;
  }
  function currentIds() {
    return whole ? new Set(positions.keys()) : new Set(ids);
  }
  const partial = $derived.by(() => {
    const mixed = new Set<string>();
    if (whole || !ids.size) return mixed;
    for (let i = layers.length - 1; i >= 0; i--) {
      const n = layers[i];
      if (n.parent && (mixed.has(n.id) || ids.has(n.id) !== ids.has(n.parent)))
        mixed.add(n.parent);
    }
    return mixed;
  });
  function toggle(id: string, add: boolean) {
    const index = positions.get(id);
    if (index === undefined) return;
    const set = add ? currentIds() : new Set<string>();
    const remove = add && set.has(id) && !partial.has(id);
    for (
      let i = index;
      i < layers.length &&
      (i === index || layers[i].depth > layers[index].depth);
      i++
    ) {
      if (remove) set.delete(layers[i].id);
      else set.add(layers[i].id);
    }
    put(set);
  }
  function fit() {
    frame(extent(local.filter((n) => !n.hidden)));
  }
  function frame(b: Box) {
    scale = Math.max(
      0.00001,
      Math.min(
        16,
        (width - 24) / Math.max(1, b.width),
        (height - 24) / Math.max(1, b.height),
      ),
    );
    ox = (width - b.width * scale) / 2 - b.x * scale;
    oy = (height - b.height * scale) / 2 - b.y * scale;
  }
  function zoom(f: number, x = width / 2, y = height / 2) {
    const z = Math.max(0.00001, Math.min(128, scale * f));
    ox = x - ((x - ox) * z) / scale;
    oy = y - ((y - oy) * z) / scale;
    scale = z;
  }
  function closeImages() {
    generation++;
    if (redraw) cancelAnimationFrame(redraw);
    redraw = 0;
    for (const img of new Set(images.values())) img.close();
    images.clear();
    pending.clear();
  }
  function load(n: number) {
    closeImages();
    cancelDrag();
    page = n;
    kind = "";
    scope = "";
    layers = [];
    paths.clear();
    collapsed = new Set();
    error = "";
    loading = true;
    send("page");
  }
  function drill(id: string) {
    if (hasChildren(id)) {
      scope = id;
      void tick().then(fit);
    }
  }
  function bulk(mode: "all" | "invert" | "similar") {
    const set = currentIds();
    const kinds = new Set<string>();
    if (mode === "similar") for (const id of set) {
      const n = byId(id);
      if (n) kinds.add(n.type);
    }
    for (const n of matches) {
      if (mode === "invert" && set.delete(n.id)) continue;
      if (mode !== "similar" || kinds.has(n.type)) set.add(n.id);
    }
    put(set);
  }
  function reveal(n: Layer) {
    if (filtering && !matches.includes(n)) clearFilters();
    if (collapsed.size) {
      const next = new Set(collapsed);
      for (let parent = n.parent; parent; parent = byId(parent)?.parent) next.delete(parent);
      collapsed = next;
    }
    void tick().then(() => {
      if (!alive) return;
      const i = rows === layers ? positions.get(n.id) ?? -1 : rows.indexOf(n);
      if (i >= 0 && (i * 24 < tree.scrollTop || (i + 1) * 24 > tree.scrollTop + treeH))
        tree.scrollTop = Math.max(0, i * 24 - treeH / 2);
    });
  }
  const icons: Record<Layer["type"], string> = {
    frame: "#", group: "⊞", rect: "▭", circle: "○", path: "⌁", text: "T",
    image: "▧", bool: "◩", "svg-raw": "<>", component: "◆", instance: "◇",
  };
  function mini(el: HTMLCanvasElement, n: Layer) {
    const c = el.getContext("2d");
    if (!c) return;
    const z = Math.min(40 / Math.max(1, n.width), 40 / Math.max(1, n.height));
    c.setTransform(z, 0, 0, z, 21 - (n.x + n.width / 2) * z, 21 - (n.y + n.height / 2) * z);
    const i = positions.get(n.id)!;
    // Keep scrolling independent of the size of a board's subtree.
    for (let j = i; j < Math.min(i + 128, layers.length); j++) {
      const child = layers[j];
      if (j !== i && child.depth <= n.depth) break;
      if (j !== i && child.hidden) continue;
      drawLayer(c, child, id => images.get(id), paths);
    }
  }
  function thumbnail(el: HTMLElement, n: number) {
    const obs = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting) && !requested.has(n)) {
        requested.add(n);
        send("thumb", { page: n });
        obs.disconnect();
      }
    });
    obs.observe(el);
    return { destroy: () => obs.disconnect() };
  }
  onMount(() => {
    alive = true;
    const receive = async (e: MessageEvent) => {
      const m = e.data;
      if (m.session !== session) return;
      if (m.type === "preview:thumbnail") {
        thumbs = { ...thumbs, [m.page]: URL.createObjectURL(m.blob) };
        return;
      }
      if (m.type === "preview:resolved") {
        const next: LayerSelection = { ...m.selected };
        let added = 0;
        for (const [p, a] of Object.entries(m.dependencies as LayerSelection)) {
          if (next[p]?.length === 0) continue;
          added += a.length;
          next[p] = next[p] ? next[p].concat(a) : a;
        }
        resolved = `${added} referenced layers added · ${Object.keys(next).length} pages selected`;
        chosen = next;
        busy = false;
        error = m.missing.length
          ? `${m.missing.length} unresolved references`
          : "";
        return;
      }
      if (m.type === "preview:image") {
        if (m.page !== page) return;
        const source = generation;
        try {
          const img = await createImageBitmap(m.blob, m.width ? { resizeWidth: m.width } : {});
          if (!alive || source !== generation) {
            img.close();
            return;
          }
          const old = images.get(m.ids[0]);
          if (old && old.width >= img.width) img.close();
          else {
            old?.close();
            for (const id of m.ids) images.set(id, img);
          }
          for (const id of m.ids) pending.delete(id);
          if (!redraw) redraw = requestAnimationFrame(() => {
            redraw = 0;
            revision++;
          });
        } catch {
          if (alive && source === generation) error = "An image could not be decoded.";
        }
        return;
      }
      if (m.type === "preview:error") {
        if (m.action === "preview:thumb" || (m.action !== "preview:resolve" && m.page !== page)) return;
        error = m.message;
        if (m.action === "preview:resolve") busy = false;
        if (m.action === "preview:page") loading = false;
        return;
      }
      if (m.page === page && m.type === "preview:layers") {
        layers = m.layers;
        loading = false;
        if (!width || !height) await tick();
        fit();
      }
    };
    worker.addEventListener("message", receive);
    load(1);
    return () => {
      alive = false;
      send("close");
      worker.removeEventListener("message", receive);
      closeImages();
      for (const url of Object.values(thumbs)) URL.revokeObjectURL(url);
    };
  });
  let marquee = $state<Box | null>(null),
    drag:
      | {
          x: number;
          y: number;
          ox: number;
          oy: number;
          pan: boolean;
          pointer: number;
          add: boolean;
        }
      | undefined;
  function pos(e: MouseEvent) {
    const r = canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  }
  function cancelDrag() {
    drag = undefined;
    marquee = null;
  }
  function down(e: PointerEvent) {
    if (drag || loading || (e.button !== 0 && e.button !== 1)) return;
    e.preventDefault();
    canvas.setPointerCapture(e.pointerId);
    drag = {
      ...pos(e),
      pointer: e.pointerId,
      ox,
      oy,
      pan: e.button === 1 || e.altKey || tool === "pan",
      add: e.shiftKey,
    };
  }
  function move(e: PointerEvent) {
    if (!drag || e.pointerId !== drag.pointer) return;
    const p = pos(e),
      dx = p.x - drag.x,
      dy = p.y - drag.y;
    if (drag.pan) {
      ox = drag.ox + dx;
      oy = drag.oy + dy;
    } else if (Math.hypot(dx, dy) > 3 || marquee)
      marquee = {
        x: (Math.min(drag.x, p.x) - ox) / scale,
        y: (Math.min(drag.y, p.y) - oy) / scale,
        width: Math.abs(dx) / scale,
        height: Math.abs(dy) / scale,
      };
  }
  function hit(p: { x: number; y: number }, deep = false) {
    const box = {
      x: (p.x - ox) / scale,
      y: (p.y - oy) / scale,
      width: 0,
      height: 0,
    };
    for (let i = visible.length - 1; i >= 0; i--) {
      let n = visible[i];
      if (!intersects(box, n)) continue;
      if (deep) return n;
      while (n.parent && n.parent !== scope) n = byId(n.parent);
      return n;
    }
  }
  function up(e: PointerEvent) {
    if (!drag || e.pointerId !== drag.pointer) return;
    move(e);
    if (!drag.pan && !busy) {
      if (marquee) {
        const box = marquee;
        const set = drag.add ? currentIds() : new Set<string>();
        for (const n of queryViewport(box)) set.add(n.id);
        put(set);
      } else {
        const n = hit(pos(e), e.ctrlKey || e.metaKey);
        if (n) {
          toggle(n.id, drag.add);
          reveal(n);
        } else if (!drag.add) put([]);
      }
    }
    cancelDrag();
  }
  function reset(target: HTMLCanvasElement) {
    if (!target || !width || !height) return;
    const dpr = devicePixelRatio || 1,
      w = Math.round(width * dpr),
      h = Math.round(height * dpr);
    if (target.width !== w) target.width = w;
    if (target.height !== h) target.height = h;
    const c = target.getContext("2d");
    if (!c) return;
    c.resetTransform();
    c.clearRect(0, 0, w, h);
    c.setTransform(scale * dpr, 0, 0, scale * dpr, ox * dpr, oy * dpr);
    return c;
  }
  $effect(() => {
    const c = reset(canvas);
    if (!c) return;
    void revision;
    const missing = new Map<string, number>();
    const density = Math.min(1, scale) * (devicePixelRatio || 1);
    let pixels = 0;
    const image = (id: string) => {
      const bitmap = images.get(id);
      if ((!bitmap || bitmap.width * 2 < pixels) && !pending.has(id) && (missing.get(id) ?? 0) < pixels)
        missing.set(id, pixels);
      return bitmap;
    };
    const cached = (id: string) => images.get(id);
    for (const n of visible) {
      if (n.width * scale < 0.5 && n.height * scale < 0.5) continue;
      pixels = Math.min(2048, Math.max(8, Math.ceil(n.width * density)));
      drawLayer(c, n, n.width * scale >= 1 && n.height * scale >= 1 ? image : cached, paths);
    }
    if (missing.size) {
      for (const id of missing.keys()) pending.add(id);
      send("media", { ids: [...missing.keys()], widths: Object.fromEntries(missing) });
    }
  });
  $effect(() => {
    const c = reset(highlights);
    if (!c || (!whole && !ids.size)) return;
    c.strokeStyle = "#397cf3";
    c.lineWidth = 1.5 / scale;
    for (const n of visible) {
      if (!selected(n.id)) continue;
      if (n.parent && n.parent !== scope && selected(n.parent) && !partial.has(n.parent)) continue;
      c.strokeRect(n.x, n.y, n.width, n.height);
    }
  });
  $effect(() => {
    void matches;
    void page;
    void scope;
    if (tree) tree.scrollTop = 0;
  });
</script>

<section aria-label="Visual selection workspace">
  <div class="tools">
    <input type="search" aria-label="Search pages" placeholder="Search pages" bind:value={pageQuery} />
    <strong>{names[page - 1]}</strong>
    <small>{whole ? layers.length : ids.size} / {layers.length} selected on page</small>
  </div>
  <div class="pages">
    {#each pages as { name, n } (n)}<button
        use:thumbnail={n}
        aria-pressed={page === n}
        title={name}
        onclick={() => load(n)}
        >{#if thumbs[n]}<img
            src={thumbs[n]}
            width="52"
            height="30"
            alt=""
          />{/if}{chosen[n] ? "✓ " : ""}{name}</button
      >{:else}<small>No pages found</small>{/each}
  </div>
  <div class="tools">
    <select aria-label="Canvas tool" bind:value={tool}
      ><option value="select">Select</option><option value="pan">Pan</option
      ></select
    ><button aria-label="Zoom out" onclick={() => zoom(0.8)}>−</button><button
      aria-label="Zoom in" onclick={() => zoom(1.25)}>+</button
    ><button onclick={fit}>Fit</button><button onclick={() => zoom(1 / scale)}>100%</button>
    <button disabled={!whole && !ids.size} onclick={() => frame(extent(layers.filter(n => selected(n.id))))}>Fit selection</button>
    <span>{Number((scale * 100).toPrecision(3))}%</span
    >{#if scope}<button
        onclick={() => {
          scope = byId(scope)?.parent ?? "";
          void tick().then(fit);
        }}>↑ {byId(scope)?.name}</button
      >{/if}
  </div>
  <div class="stage" bind:clientWidth={width} bind:clientHeight={height}>
    <canvas
      bind:this={canvas}
      aria-label="Page preview. Select layers using the hierarchy below."
      onpointerdown={down}
      onpointermove={move}
      onpointerup={up}
      style:cursor={tool === "pan" ? "grab" : "crosshair"}
      onpointercancel={cancelDrag}
      onlostpointercapture={cancelDrag}
      ondblclick={(e) => {
        if (tool !== "pan" && !e.altKey) {
          const n = hit(pos(e));
          if (n) drill(n.id);
        }
      }}
      onwheel={(e) => {
        e.preventDefault();
        if (drag) return;
        const p = pos(e);
        const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? height : 1;
        zoom(Math.exp(-e.deltaY * unit * 0.002), p.x, p.y);
      }}
    ></canvas>
    <canvas aria-hidden="true" class="highlights" bind:this={highlights}></canvas>
    {#if marquee}<div class="marquee"
      style:left={`${ox + marquee.x * scale}px`} style:top={`${oy + marquee.y * scale}px`}
      style:width={`${marquee.width * scale}px`} style:height={`${marquee.height * scale}px`}
    ></div>{/if}
    {#if loading}<small>Loading page…</small>{:else if !local.length}<small>No layers</small>{/if}
  </div>
  <div class="tools">
    <input
      type="search"
      aria-label="Search hierarchy"
      placeholder="Layer or component ID"
      bind:value={q}
    /><select aria-label="Layer type" bind:value={kind}
      ><option value="">All types</option>{#each types as type}<option
          value={type}>{type}</option
        >{/each}</select
    ><select aria-label="Visibility" bind:value={visibility}
      ><option value="">All visibility</option><option value="visible"
        >Visible</option
      ><option value="hidden">Hidden</option></select>
    <select aria-label="Component role" bind:value={component}>
      <option value="">Any role</option><option value="main">Main components</option><option value="copy">Instances</option>
    </select>
    <input type="number" min="0" placeholder="Width" aria-label="Rounded layer width" bind:value={layerW} />
    <input type="number" min="0" placeholder="Height" aria-label="Rounded layer height" bind:value={layerH} />
    {#if filtering}<button onclick={clearFilters}>Reset filters</button><small>{matches.length} matches</small>{/if}
  </div>
  <div
    class="tree"
    bind:this={tree}
    bind:clientHeight={treeH}
    onscroll={() => (scroll = tree.scrollTop)}
  >
    <div style:height={`${rows.length * 24}px`}>
      <div style:transform={`translateY(${start * 24}px)`}>
        {#each rows.slice(start, end) as n (n.id)}<div
            class="row"
            style:padding-left={`${Math.min(n.depth - (local[0]?.depth ?? 0), 16) * 10}px`}
          >
            {#if hasChildren(n.id) && !filtering}<button
                class="disclosure"
                aria-expanded={!collapsed.has(n.id)}
                aria-label={`Expand or collapse ${n.name}`}
                title="Expand or collapse"
                onclick={() => {
                  const s = new Set(collapsed);
                  if (s.has(n.id)) s.delete(n.id);
                  else s.add(n.id);
                  collapsed = s;
                }}>{collapsed.has(n.id) ? "▸" : "▾"}</button
              >{:else}<span class="disclosure"></span>{/if}
            <input type="checkbox" aria-label={`Include ${n.name}`} checked={selected(n.id)}
              indeterminate={partial.has(n.id)} disabled={busy} onchange={() => toggle(n.id, true)} />
            {#key revision}<canvas width="42" height="42" aria-hidden="true" use:mini={n}></canvas>{/key}
            <button class="name" title={`${n.name} · ${Math.round(n.geometry?.width ?? n.width)} × ${Math.round(n.geometry?.height ?? n.height)}${n.component ? ` · ${n.component}` : ""}`}
              aria-pressed={partial.has(n.id) ? "mixed" : selected(n.id)}
              onclick={(e) => toggle(n.id, e.shiftKey)}
              ondblclick={() => drill(n.id)}
              ><span aria-hidden="true">{n.component ? n.main ? "◆" : "◇" : icons[n.type]}</span> {n.name}
              <small
                >{n.type}{n.hidden ? " · hidden" : ""}{n.locked
                  ? " · locked"
                  : ""}</small
              ></button
            >
            <button title="Zoom to layer" aria-label={`Zoom to ${n.name}`} onclick={() => frame(n)}>Fit</button>
          </div>{/each}
      </div>
    </div>
  </div>
  <small>Shift-click to add or remove · Ctrl/Cmd-click for a nested layer · Double-click to enter · Alt-drag to pan</small>
  <fieldset class="tools" disabled={busy || loading} aria-label="Quick selection">
    <button onclick={() => { resolved = ""; chosen = { ...chosen, [page]: [] }; }}>Whole page</button>
    <button onclick={() => put(selectBranches(layers, n => !n.depth && n.type === "frame"))}>Boards</button>
    <button disabled={!ids.size || !layers.some(n => !n.depth && n.type === "frame" && ids.has(n.id))}
      title="Select boards with the same dimensions on this page" onclick={() => put(similarBoards(layers, ids))}>Similar boards</button>
    <button onclick={() => put(layers.filter(n => !n.hidden).map(n => n.id))}>Visible only</button>
    <button onclick={() => put(selectBranches(layers, n => !!n.main))}>Main components</button>
    <button onclick={() => bulk("all")}>Select filtered</button>
    <button onclick={() => bulk("invert")}>Invert filtered</button>
    <button disabled={!ids.size} onclick={() => bulk("similar")}>Similar types</button>
    <button disabled={!ids.size} title="Match the first selection by component, type and fill, text style, image or size"
      onclick={() => {
        const seed = byId(chosen[page][0]);
        if (seed) put(matchingProperties(matches, seed).map(n => n.id));
      }}>Matching properties</button>
    <button onclick={() => put([])}>Clear page</button>
    {#if ontokens}<button onclick={ontokens}>Design tokens only</button>{/if}
  </fieldset>
  <div class="tools">
    <label><input type="checkbox" bind:checked={components} /> Components</label
    ><label
      ><input type="checkbox" bind:checked={prototypes} /> Prototype targets</label
    ><button
      disabled={busy || !Object.keys(chosen).length}
      onclick={() => {
        busy = true;
        send("resolve", { selection: chosen, components, prototypes });
      }}>{busy ? "Resolving…" : "Select dependencies"}</button
    >
  </div>
  {#if resolved}<small role="status">{resolved}</small>{/if}
  {#if error}<p role="status">{error}</p>{/if}<button class="primary"
    disabled={busy || !Object.keys(chosen).length}
    onclick={() => onapply(chosen)}
    >Apply selection · {Object.keys(chosen).length} page(s)</button
  >
</section>

<style>
  section {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: 7px;
    padding-bottom: 14px;
    overflow-wrap: anywhere;
  }
  .tools,
  .pages,
  .row {
    display: flex;
    align-items: center;
    gap: 4px;
  }
  .tools {
    flex-wrap: wrap;
  }
  .pages {
    overflow: auto;
  }
  .pages button {
    flex: none;
    max-width: 145px;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .stage {
    position: relative;
    height: clamp(170px, 35vh, 480px);
    background: #e8e9eb;
    overflow: hidden;
  }
  .stage canvas {
    width: 100%;
    height: 100%;
    display: block;
    touch-action: none;
  }
  .highlights {
    position: absolute;
    inset: 0;
    pointer-events: none;
  }
  .marquee {
    position: absolute;
    pointer-events: none;
    border: 1px solid #397cf3;
    background: #387aff33;
  }
  .stage small {
    position: absolute;
    top: 8px;
    left: 8px;
  }
  .tree {
    height: clamp(100px, 20vh, 260px);
    overflow: auto;
    border: 1px solid #8885;
  }
  .row {
    height: 24px;
    box-sizing: border-box;
  }
  .row button {
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    min-height: 0;
  }
  button[aria-pressed="true"] {
    background: #3562a6;
    color: white;
  }
  small {
    opacity: 0.72;
  }
  .row .name { flex: 1; text-align: left; }
  .row .disclosure { width: 20px; flex: none; }
  .row canvas { width: 21px; height: 21px; }
  .tools input:not([type="checkbox"]), select {
    color: var(--fg);
    background: var(--bg);
    font: inherit;
    border: 1px solid var(--line);
    border-radius: 6px;
    padding: 6px;
  }
  input[type="number"] { width: 76px; }
  fieldset { min-width: 0; margin: 0; padding: 0; border: 0; }
</style>
