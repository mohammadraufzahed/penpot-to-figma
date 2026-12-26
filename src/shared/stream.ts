import type { Archive } from "./parser";
import { groups } from "./performance";
import type {
  ImportChunk,
  ImportOptions,
  ImportProgress,
  LayerRecord,
} from "./messages";
import type {
  PenpotComponentAsset,
  PenpotShape,
  PenpotTextContent,
} from "./penpot";
import { WarningCollector } from "./convert/warnings";
import { images, libraryData } from "./transfer";
import { scopeArchive } from "./scope";
import { fixedLayout } from "./inspection";
import { compatible, indexPage, PagePlan, type Location } from "./plan";

const BATCH = 128;
type Send = (chunk: ImportChunk) => Promise<void>;

interface Selection {
  plan: PagePlan;
  start: number;
  end: number;
  firstRoot: number;
}
interface Block extends Location {
  end: number;
  early?: number;
}

export async function streamArchive(
  archive: Archive,
  options: ImportOptions,
  send: Send,
  signal: AbortSignal,
  onProgress: (p: ImportProgress) => void | Promise<void>,
) {
  const visual = !!options.selection || options.scope === "components";
  const libraryOnly = options.scope === "tokens" || options.scope === "styles";
  const requested = options;
  let missing: string[] = [];
  if (visual && !libraryOnly) {
    let last = -Infinity;
    const scoped = await scopeArchive(
      archive,
      options,
      signal,
      async (current) => {
        if (performance.now() - last < 100) return;
        last = performance.now();
        await onProgress({
          phase: "index",
          current,
          total: 0,
          message: "Resolving selected layers and dependencies…",
        });
        await new Promise((resolve) => setTimeout(resolve, 0));
      },
    );
    archive = scoped.archive;
    missing = scoped.missing;
    options = {
      ...options,
      selection: undefined,
      pageNumbers: undefined,
      fromPage: undefined,
      toPage: undefined,
      fromRoot: undefined,
      toRoot: undefined,
      partialSelection: true,
    };
  }
  const files = archive.doc.files;
  const workload = groups.map(() => 0);
  const indexStart = performance.now();
  let waitingMs = 0;
  const warnings = new WarningCollector();
  for (const id of missing) warnings.add(`Selected reference not found: ${id}`);
  const assetsByMain = new Map<string, PenpotComponentAsset>();
  const mains = new Map<string, string>(),
    targets = new Set<string>();
  const definitions = new Map<string, Location>();
  const allPages = files.flatMap((file) =>
    file.pages.map((page) => ({
      ...page,
      name:
        file.meta.name === page.name
          ? page.name
          : `${file.meta.name} / ${page.name}`,
    })),
  );
  const included = options.pageNumbers && new Set(options.pageNumbers);
  const pages = included
    ? allPages.filter((_, index) => included.has(index + 1))
    : allPages.slice((options.fromPage ?? 1) - 1, options.toPage);
  if (!pages.length && !libraryOnly) throw new Error("No pages in the selected range");
  const entries = pages.reduce((sum, p) => sum + archive.count(p.id), 0);
  let scanned = 0,
    last = 0,
    roots = 0,
    total = 0;
  let pageName = pages[0]?.name ?? "";
  async function tick(count: number) {
    scanned += count;
    signal.throwIfAborted();
    if (
      Date.now() - last < (options.performanceMode ? 200 : 80) &&
      !(count && scanned === entries)
    )
      return;
    const before = performance.now();
    last = Date.now();
    await onProgress({
      phase: "index",
      page: pageName,
      current: scanned,
      total: entries,
      message: count
        ? "Reading layer entries…"
        : "Resolving the layer hierarchy…",
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    waitingMs += performance.now() - before;
    signal.throwIfAborted();
  }
  if (!options.skipLibraries)
    for (const file of files)
      for (const a of file.components.values()) {
        if (!a.deleted && a.mainInstanceId) {
          mains.set(a.mainInstanceId, a.id);
          assetsByMain.set(a.mainInstanceId, a);
        }
      }
  const usedColors = new Set<string>(),
    usedText = new Set<string>(),
    usedTokens = new Set<string>();
  async function* scan(id: string) {
    for await (const batch of archive.scan(id, signal)) {
      if (visual && !options.skipLibraries)
        for (const shape of batch) {
          for (const f of shape.fills ?? [])
            if (f.fillColorRefId) usedColors.add(f.fillColorRefId);
          for (const s of shape.strokes ?? [])
            if (s.strokeColorRefId) usedColors.add(s.strokeColorRefId);
          for (const token of Object.values(shape.appliedTokens ?? {}))
            if (typeof token === "string") usedTokens.add(token);
          if (shape.type === "text")
            for (const set of (shape.content as PenpotTextContent)?.children ??
              [])
              for (const para of set.children ?? []) {
                if (para.typographyRefId) usedText.add(para.typographyRefId);
                for (const t of para.children ?? []) {
                  if (t.typographyRefId) usedText.add(t.typographyRefId);
                  for (const f of t.fills ?? [])
                    if (f.fillColorRefId) usedColors.add(f.fillColorRefId);
                }
              }
        }
      yield batch;
    }
  }
  const selected: Selection[] = [];
  function select(plan: PagePlan, firstRoot: number, past: number) {
    const start = plan.roots[firstRoot] ?? plan.length,
      end = plan.roots[past] ?? plan.length;
    if (start >= end && (options.fromRoot || options.toRoot)) return;
    selected.push({ plan, start, end, firstRoot });
    total += end - start;
    for (let pos = start; pos < end; pos++) {
      const i = plan.order[pos];
      workload[plan.groups[i]]++;
      if (options.skipLibraries || !plan.main.size) continue;
      const key = plan.main.get(i);
      if (key) {
        definitions.set(key, { plan, pos });
        definitions.set(plan.ids[i], { plan, pos });
      }
    }
  }
  if (!libraryOnly)
    for (const page of pages) {
      pageName = page.name;
      const plan = new PagePlan(page, archive.count(page.id));
      if (
        options.destination === "sections" ||
        page.id.startsWith("dependencies:")
      )
        plan.bounds = {
          left: Infinity,
          top: Infinity,
          right: -Infinity,
          bottom: -Infinity,
        };
      await indexPage(plan, scan(page.id), mains, targets, warnings, tick);
      select(
        plan,
        Math.max(0, (options.fromRoot ?? 1) - 1 - roots),
        Math.max(0, (options.toRoot ?? Infinity) - roots),
      );
      roots += plan.roots.length;
    }
  if (!selected.length && !libraryOnly)
    throw new Error(
      `No boards in this range (${roots} top-level layers available)`,
    );
  const referenced = new Set<string>();
  if (visual)
    for (const { plan } of selected)
      for (const id of plan.copies.values()) referenced.add(id);
  if (!libraryOnly && !options.skipLibraries)
    for (const file of files)
      for (const a of file.components.values()) {
        if (
          visual &&
          (options.dependencies === "strict" ||
            options.dependencies === "independent" ||
            (!referenced.has(a.id) && requested.scope !== "components"))
        )
          continue;
        if (a.deleted || definitions.has(a.id)) continue;
        if (!a.objects) {
          warnings.add(`Missing definition for component "${a.name ?? a.id}"`);
          continue;
        }
        const objects = a.objects;
        const shapes = Object.values(objects);
        const root =
          objects[a.id] ??
          shapes.find((s) => !s.parentId || !objects[s.parentId]);
        if (!root) {
          warnings.add(`No root for component "${a.name ?? a.id}"`);
          continue;
        }
        mains.set(root.id, a.id);
        const plan = new PagePlan(
          selected[0].plan.page,
          shapes.length,
          objects,
        );
        plan.bounds = selected[0].plan.bounds;
        await indexPage(
          plan,
          (async function* () {
            yield shapes;
          })(),
          mains,
          targets,
          warnings,
          async () => tick(0),
        );
        select(plan, 0, plan.roots.length);
      }
  const loaded = new Set<string>();
  async function media(ids: Set<string>) {
    if (options.skipImages) return;
    for (const id of ids) if (loaded.has(id)) ids.delete(id);
    if (!ids.size) return;
    for await (const entry of archive.media(ids, signal)) {
      for (const id of entry.ids) loaded.add(id);
      if (entry.importError) warnings.add(entry.importError);
      else await send({ kind: "media", entry });
    }
    for (const id of ids)
      if (!loaded.has(id)) {
        warnings.add(`Missing image asset ${id}`);
        loaded.add(id);
      }
  }
  signal.throwIfAborted();
  const policy =
    options.inspection ||
    (options.scope && options.scope !== "design") ||
    (options.dependencies && options.dependencies !== "include") ||
    options.skipImages;
  const key = policy
    ? `${archive.key}:policy:${JSON.stringify([options.scope ?? "design", options.dependencies ?? "include", !!options.skipImages, options.inspection])}`
    : archive.key;
  await send({
    kind: "start",
    key,
    options,
    total,
    workload,
    indexMs: performance.now() - indexStart - waitingMs,
    pages: selected.filter((s) => !s.plan.embedded).length,
  });
  // Resolve page limits before mutating document-wide libraries or creating layers.
  for (const { plan } of selected)
    if (!plan.embedded) {
      await send({
        kind: "page",
        page: plan.page,
        dependency: plan.page.id.startsWith("dependencies:") || undefined,
        bounds: Number.isFinite(plan.bounds?.left) ? plan.bounds : undefined,
      });
    }
  if (!options.skipLibraries)
    for (const file of files) {
      const library = libraryData(file);
      if (visual && !libraryOnly) {
        library.colors = library.colors.filter((s) => usedColors.has(s.id));
        library.typographies = library.typographies.filter((s) =>
          usedText.has(s.id),
        );
        if (!usedTokens.size) library.tokens = undefined;
      }
      if (options.scope === "tokens") {
        library.colors = [];
        library.typographies = [];
      }
      if (options.scope === "styles") library.tokens = undefined;
      const ids = new Set<string>();
      for (const color of library.colors)
        if (color.image) ids.add(color.image.id);
      await media(ids);
      await send({ kind: "library", library });
    }
  // Build definition-bearing trees first. Keep other roots in contiguous runs so a
  // page with half a million siblings still uses full batches, not 500k messages.
  const early: Block[] = [],
    normal: Block[] = [];
  const owner = new Map<string, Block>();
  for (const { plan, start, end, firstRoot } of selected) {
    let from = start;
    if (!options.skipLibraries && plan.main.size) {
      let root = firstRoot,
        block: Block | undefined;
      for (let pos = start; pos < end; pos++) {
        if (!plan.depths[pos]) {
          if (pos !== start) root++;
          block = undefined;
        }
        const i = plan.order[pos],
          key = plan.main.get(i);
        if (!key) continue;
        if (!block) {
          const at = plan.roots[root];
          if (from < at) normal.push({ plan, pos: from, end: at });
          from = plan.roots[root + 1] ?? plan.length;
          block = {
            plan,
            pos: at,
            end: from,
            early: plan.embedded ? undefined : root - firstRoot,
          };
          early.push(block);
        }
        owner.set(key, block);
        owner.set(plan.ids[i], block);
      }
    }
    if (from < end) normal.push({ plan, pos: from, end });
  }
  const pending = new Set(early),
    ready: Block[] = [];
  for (const block of early) {
    const stack = [{ block, finish: false }];
    while (stack.length) {
      const { block: b, finish } = stack.pop()!;
      if (finish) {
        ready.push(b);
        continue;
      }
      if (!pending.delete(b)) continue;
      stack.push({ block: b, finish: true });
      for (let p = b.pos; p < b.end; p++) {
        const copy = b.plan.copies.get(b.plan.order[p]);
        const dep = copy && owner.get(copy);
        if (dep && pending.has(dep)) stack.push({ block: dep, finish: false });
      }
    }
  }
  const built = new Set<string>();
  async function emit({ plan, pos, end, early }: Block) {
    for (let base = pos; base < end;) {
      signal.throwIfAborted();
      const ids: string[] = [];
      let bytes = 0;
      for (let j = base; j < Math.min(end, base + BATCH); j++) {
        const id = plan.ids[plan.order[j]];
        const size = plan.embedded
          ? 0
          : (archive.size?.(plan.page.id, id) ?? 0);
        if (ids.length && bytes + size > 1024 * 1024) break;
        ids.push(id);
        bytes += size;
      }
      const readStart = performance.now();
      const shapes = plan.embedded
        ? ids.map((id) => plan.embedded![id])
        : await archive.read(plan.page.id, ids, signal);
      if (shapes.length !== ids.length)
        throw new Error(`Incomplete page batch: ${plan.page.name}`);
      const records: LayerRecord[] = [],
        assets = new Set<string>();
      for (let k = 0; k < shapes.length; k++) {
        const shape = shapes[k],
          p = base + k,
          i = plan.order[p];
        if (shape.id !== ids[k])
          throw new Error(`Archive order mismatch for ${ids[k]}`);
        if (!options.skipImages) images(shape, assets);
        // The traversal already expresses every child edge. Don't clone large ID arrays.
        const item: LayerRecord = {
          shape: shape.shapes ? { ...shape, shapes: undefined } : shape,
          depth: plan.depths[p],
          children: plan.counts[i],
        };
        const asset = assetsByMain.get(shape.id);
        if (asset?.variantId || asset?.variantProperties)
          item.shape = {
            ...item.shape,
            variantId: asset.variantId,
            variantProperties: asset.variantProperties,
          };
        if (
          options.inspection?.fixedLayout &&
          shape.layout &&
          fixedLayout(shape)
        )
          item.shape = { ...item.shape, layout: undefined };
        if (p === pos && early !== undefined) item.early = early;
        if (!options.skipPrototype && targets.has(shape.id)) item.target = true;
        if (!options.skipLibraries) {
          const main = plan.main.get(i),
            copy = plan.copies.get(i);
          if (main) {
            item.main = main;
            built.add(main);
            built.add(shape.id);
          }
          if (copy !== undefined && options.dependencies !== "independent") {
            const def = definitions.get(copy);
            if (def && built.has(copy) && compatible(plan, p, def))
              item.instance = copy;
            else
              warnings.add(
                `Kept editable layers: ${!def ? "missing component definition" : "incompatible or cyclic component reference"}`,
                shape,
              );
          }
        }
        records.push(item);
      }
      const readMs = performance.now() - readStart;
      await media(assets);
      await send({
        kind: "layers",
        pageId: plan.page.id,
        records,
        readMs,
        dependency: !!plan.embedded || undefined,
      });
      base += ids.length;
    }
  }
  for (const b of ready) await emit(b);
  for (const b of normal) await emit(b);
  if (warnings.size)
    await send({
      kind: "warnings",
      warnings: warnings.warnings,
      count: warnings.size,
    });
  await send({ kind: "finish" });
}
