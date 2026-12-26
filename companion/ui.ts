import { PenpotWriter } from "../src/shared/exportZip";
import { uuid } from "../src/shared/uuid";
import { openArchive, type Archive } from "../src/shared/parser";
import { indexPage, PagePlan } from "../src/shared/plan";
import { WarningCollector } from "../src/shared/convert/warnings";
import { parseTextShape } from "../src/shared/convert/text";
import type { PenpotPageMeta, PenpotShape } from "../src/shared/penpot";
import {
  checkImage,
  limit,
  message,
  type Layer,
  type Reply,
  type Request,
} from "./bridge";

const save = document.querySelector<HTMLButtonElement>("#export")!;
const download = document.querySelector<HTMLAnchorElement>("#download")!;
const file = document.querySelector<HTMLInputElement>("#file")!;
const page = document.querySelector<HTMLSelectElement>("#page")!;
const add = document.querySelector<HTMLButtonElement>("#import")!;
const cancel = document.querySelector<HTMLButtonElement>("#cancel")!;
const status = document.querySelector<HTMLElement>("#status")!;
let archive: Archive | undefined;
let pages: PenpotPageMeta[] = [];
let active: AbortController | undefined;
let pending: ((reply: Reply) => void) | undefined;

// One outstanding request keeps both sides bounded, including during image transfer.
window.addEventListener("message", (event) => {
  if (event.source === parent && event.data?.type) pending?.(event.data);
});

async function send(request: Request, signal?: AbortSignal): Promise<Reply> {
  signal?.throwIfAborted();
  try {
    const reply = await new Promise<Reply>((resolve) => {
      pending = resolve;
      if (request.type === "upload")
        parent.postMessage(request, "*", [request.image.bytes.buffer]);
      else parent.postMessage(request, "*");
    });
    if (reply.type === "error") throw new Error(reply.message);
    return reply;
  } finally {
    pending = undefined;
  }
}

function report(text: string, error = false) {
  status.textContent = text;
  status.classList.toggle("error", error);
}

async function run(job: (signal: AbortSignal) => Promise<void>) {
  if (active) return;
  active = new AbortController();
  const { signal } = active;
  save.disabled = file.disabled = page.disabled = add.disabled = true;
  cancel.hidden = false;
  cancel.disabled = false;
  if (!download.hidden) {
    URL.revokeObjectURL(download.href);
    download.hidden = true;
  }
  try {
    await job(signal);
  } catch (error) {
    report(
      (signal.aborted ? "Stopped." : message(error)) +
        (job === importPage
          ? " If layers were added, use Undo to remove them. Uploaded images may remain."
          : ""),
      true,
    );
    if (job !== load) await send({ type: "reset" });
  } finally {
    active = undefined;
    cancel.hidden = true;
    save.disabled = file.disabled = false;
    page.disabled = add.disabled = !pages.length;
  }
}

async function saveSelection(signal: AbortSignal) {
  report("Reading selection…");
  const info = await send({ type: "export" }, signal);
  if (info.type !== "page") throw new Error("Missing selection details.");
  const writer = new PenpotWriter(uuid(), info.name);
  const pageId = uuid();
  writer.page(pageId, info.page, 0, info.roots);
  let count = 0;
  let bytes = 0;
  for (;;) {
    const reply = await send({ type: "pull" }, signal);
    signal.throwIfAborted();
    if (reply.type === "shapes") {
      for (const shape of reply.shapes) {
        const json = JSON.stringify({ ...shape, pageId });
        const size = new Blob([json]).size;
        bytes += size;
        if (size > limit.layer || bytes > limit.page)
          throw new Error(
            "Selection exceeds 2 MiB per layer or 16 MiB of layer data. Split it.",
          );
        writer.shape(pageId, shape);
      }
      count += reply.shapes.length;
      report(`Exporting ${count} layers…`);
    } else if (reply.type === "media") {
      const { ids, name, contentType, bytes } = reply.image;
      report(`Embedding ${name}…`);
      writer.image(ids[0], name, contentType, bytes, reply.width, reply.height);
    } else if (reply.type === "done") {
      const blob = writer.finish();
      if (blob.size > limit.file)
        throw new Error("Archive exceeds 64 MiB. Export a smaller selection.");
      download.href = URL.createObjectURL(blob);
      download.download = `${info.name.replace(/[\\/:*?"<>|]/g, "-")}-selection.penpot`;
      download.hidden = false;
      download.click();
      report([`Exported ${reply.count} layers.`, ...reply.warnings].join("\n"));
      return;
    } else throw new Error("Unexpected selection data.");
  }
}

async function load(signal: AbortSignal) {
  await archive?.close();
  archive = undefined;
  pages = [];
  page.replaceChildren(new Option("Choose a file first"));
  const input = file.files?.[0];
  if (!input) return;
  if (input.size > limit.file)
    throw new Error("Choose a .penpot archive up to 64 MiB.");
  report("Opening archive…");
  archive = await openArchive(input, signal);
  const options: HTMLOptionElement[] = [];
  for (const { meta, pages: list } of archive.doc.files) {
    for (const p of list) {
      if (options.length >= 1000)
        throw new Error("Too many pages. Split the archive.");
      options.push(new Option(`${meta.name} / ${p.name}`, p.id));
    }
  }
  if (!options.length) throw new Error("No pages in this archive.");
  pages = archive.doc.files.flatMap((f) => f.pages);
  page.replaceChildren(...options);
  report("Choose a page to add to the current canvas.");
}

async function importPage(signal: AbortSignal) {
  const source = archive!;
  const p = pages[page.selectedIndex];
  const size = source.count(p.id);
  if (size > limit.layers + 1)
    throw new Error(
      "This page has more than 2,500 layers. Split the page first.",
    );
  const plan = new PagePlan(p, size);
  const warnings = new WarningCollector();
  const images = new Set<string>();
  let bytes = 0,
    runs = 0;
  function inspect(s: PenpotShape) {
    if (s.importError) throw new Error(s.importError);
    const length = source.size?.(p.id, s.id) ?? 0;
    bytes += length;
    if (length > limit.layer || bytes > limit.page)
      throw new Error("Page exceeds 2 MiB per layer or 16 MiB of layer data.");
    if (s.type === "image" && s.metadata?.id) images.add(s.metadata.id);
    for (const f of s.fills ?? []) if (f.fillImage) images.add(f.fillImage.id);
    for (const f of s.strokes ?? [])
      if (f.strokeImage) images.add(f.strokeImage.id);
    if (s.type === "text") {
      const parsed = parseTextShape(s);
      runs += parsed.runs.length;
      if (runs > limit.textRuns || parsed.text.length > 100000)
        throw new Error(
          "Too many text runs or a text layer longer than 100,000 characters.",
        );
      for (const { span } of parsed.runs)
        for (const f of span.fills ?? [])
          if (f.fillImage) images.add(f.fillImage.id);
    }
    if (
      (s.type === "path" || s.type === "bool") &&
      Array.isArray(s.content) &&
      s.content.length > 20000
    )
      throw new Error("A path exceeds 20,000 segments.");
    if (s.layout === "grid") {
      const rows = s.layoutGridRows?.length ?? 0;
      const columns = s.layoutGridColumns?.length ?? 0;
      if (Math.max(rows, 1) * Math.max(columns, 1) > limit.layers)
        throw new Error("Split grids larger than 2,500 cells.");
      for (const cell of Object.values(s.layoutGridCells ?? {})) {
        if (![cell.row, cell.column, cell.rowSpan, cell.columnSpan].every(
          (n) => Number.isSafeInteger(n) && n > 0) ||
          cell.row + cell.rowSpan - 1 > rows || cell.column + cell.columnSpan - 1 > columns)
          throw new Error(`Invalid grid cell in ${s.name}.`);
      }
    }
    if (images.size > limit.images)
      throw new Error("Page references more than 128 images.");
  }
  async function* scan() {
    for await (const batch of source.scan(p.id, signal)) {
      for (const shape of batch) {
        inspect(shape);
        // PagePlan reverses these for Figma. The SDK applies direction itself.
        if (shape.layoutFlexDir?.endsWith("-reverse")) shape.layoutFlexDir = undefined;
      }
      yield batch;
    }
  }
  report("Checking page and image references…");
  await indexPage(plan, scan(), new Map(), new Set(), warnings, async () =>
    signal.throwIfAborted(),
  );
  if (!plan.length) throw new Error("This page is empty.");
  if (plan.length > limit.layers || plan.depths.some((d) => d >= limit.depth))
    throw new Error("Page exceeds 2,500 layers or 64 levels.");
  await send({ type: "begin" }, signal);
  let mediaBytes = 0;
  for await (const item of source.media(images, signal)) {
    if (item.importError) throw new Error(item.importError);
    if (!/^image\/(png|jpeg|webp|gif|avif|apng)$/.test(item.contentType))
      continue;
    mediaBytes = checkImage(item.bytes, mediaBytes);
    const name = item.name || "Imported image";
    report(`Adding ${name} to Penpot…`);
    await send({ type: "upload", image: { ...item, name } }, signal);
  }
  for (let start = 0; start < plan.length;) {
    const ids: string[] = [];
    let size = 0;
    while (start + ids.length < plan.length && ids.length < limit.batch) {
      const id = plan.ids[plan.order[start + ids.length]];
      const next = source.size?.(p.id, id) ?? 0;
      if (ids.length && size + next > limit.layer) break;
      size += next;
      ids.push(id);
    }
    const batch = await source.read(p.id, ids, signal);
    const layers: Layer[] = batch.map((shape, i) => ({
      shape,
      depth: plan.depths[start + i],
    }));
    await send({ type: "create", layers }, signal);
    start += layers.length;
    report(`Adding layers: ${start} / ${plan.length}…`);
  }
  const done = await send({ type: "finish" }, signal);
  if (done.type !== "done") throw new Error("Import did not complete.");
  if (warnings.size)
    done.warnings.push(
      `${warnings.size} hierarchy warnings: ${warnings.warnings[0].message}`,
    );
  report([`Added ${done.count} editable layers.`, ...done.warnings].join("\n"));
}

save.onclick = () => run(saveSelection);
file.onchange = () => run(load);
add.onclick = () => run(importPage);
cancel.onclick = () => {
  active?.abort();
  cancel.disabled = true;
};
