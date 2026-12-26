import type { Archive } from "./parser";
import type { PenpotShape, PenpotMediaEntry } from "./penpot";
import { images } from "./transfer";
import { crc32 } from "./crc32";
import { indexPage, PagePlan } from "./plan";
import { WarningCollector } from "./convert/warnings";
import { planVariables, type VariablePlan } from "./convert/tokens";
import { invert, type Mat3 } from "./convert/matrix";
import { shapeGeometry } from "./convert/transform";
import { renderThumbnail, summarize, type Layer } from "./preview";
// Two independent 32-bit accumulators. Feed every value, including length and
// type, without serializing an entire shape or truncating text/path arrays.
export function fingerprint(value: unknown): string {
  let a = 0x811c9dc5,
    b = 5381;
  function feed(s: string) {
    for (let i = 0; i < s.length; i++) {
      const c = s.charCodeAt(i);
      a = Math.imul(a ^ c, 16777619);
      b = Math.imul(b, 33) ^ c;
    }
  }
  function visit(v: unknown) {
    if (v === null) {
      feed("N");
      return;
    }
    if (typeof v !== "object") {
      const s = String(v);
      feed(`${typeof v}:${s.length}:`);
      feed(s);
      return;
    }
    if (Array.isArray(v)) {
      feed(`A${v.length}:`);
      for (const x of v) visit(x);
      return;
    }
    const o = v as Record<string, unknown>;
    feed("{");
    for (const k of Object.keys(o).sort())
      if (o[k] !== undefined) {
        visit(k);
        visit(o[k]);
      }
    feed("}");
  }
  visit(value);
  return (a >>> 0).toString(36) + "." + (b >>> 0).toString(36);
}
export type Fields = Record<string, string>;
export interface Source {
  id: string;
  name: string;
  type: string;
  parent: string;
  order: number;
  fields: Fields;
  children: number;
  main?: string;
  instance?: string;
}
export interface Detail {
  shape?: PenpotShape;
  inverse?: Mat3;
  media?: PenpotMediaEntry[];
  token?: VariablePlan;
}
export interface Policy {
  partial: boolean;
  skipImages: boolean;
  skipLibraries: boolean;
  skipPrototype: boolean;
  fixed: boolean;
}
export type Decision = "keep" | "apply" | "duplicate" | "delete" | "name" | "geometry";
export interface ReviewRow {
  id: string;
  name: string;
  kind:
    "Added" | "Edited" | "Moved" | "Removed" | "Locally modified" | "Conflict";
  fields: string[];
  node?: string;
  actions: Decision[];
  note?: string;
}
export function tokenId(file: string, path: string) {
  return `token:${JSON.stringify([file, path])}`;
}
export function tokenSource(file: string, t: VariablePlan): Source {
  return {
    id: tokenId(file, t.path),
    name: t.path,
    type: "token",
    parent: "",
    order: 0,
    children: 0,
    fields: { Token: fingerprint(t) },
  };
}
export function mediaDigest(e: PenpotMediaEntry) {
  return `${e.bytes.length}:${crc32(e.bytes)}`;
}
export function shapeSource(
  shape: PenpotShape,
  position: Pick<Source, "parent" | "order" | "children" | "main" | "instance">,
  media: Map<string, string>,
  skipImages: boolean,
): Source {
  const groups: Record<string, Record<string, unknown>> = {};
  for (const [k, v] of Object.entries(shape)) {
    if (
      v === undefined ||
      ["id", "shapes", "parentId", "frameId", "pageId", "name"].includes(k)
    )
      continue;
    const g =
      /^(x|y|points|selrect|transform|transformInverse|rotation|flipX|flipY)$/.test(
        k,
      )
        ? "Geometry"
        : /^(fill|stroke|shadow|blur|backgroundBlur|opacity|blend|metadata)/.test(k)
          ? "Appearance"
          : k.startsWith("layout")
            ? "Layout"
            : /^(content|characters|font|text|lineHeight|letterSpacing)/.test(k)
              ? "Content"
              : /^(component|variant|mainInstance|shapeRef)/.test(k)
                ? "Component"
                : "Properties";
    (groups[g] ??= {})[k] = v;
  }
  const fields: Fields = { Name: fingerprint(shape.name) };
  for (const [k, v] of Object.entries(groups)) fields[k] = fingerprint(v);
  if (!skipImages) {
    const ids = new Set<string>();
    images(shape, ids);
    if (ids.size)
      fields.Images = fingerprint(
        [...ids].sort().map((id) => [id, media.get(id)]),
      );
  }
  if (position.main || position.instance)
    fields.Component = fingerprint([
      fields.Component,
      position.main,
      position.instance,
    ]);
  return {
    id: shape.id,
    name: shape.name,
    type: shape.type,
    ...position,
    fields,
  };
}
export function differentFields(a: Fields, b: Fields) {
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(
    (k) => a[k] !== b[k],
  );
}

interface WorkerRequest {
  type: string;
  session: string;
  page?: number;
  id?: string;
  policy?: Policy;
}
interface WorkerPage {
  session: string;
  archive: Archive;
  plan: PagePlan;
  file: string;
  policy: Policy;
  pos: number;
  stack: string[];
  counts: Map<string, number>;
  media: Map<string, string>;
  tokens: VariablePlan[];
  tokenPos: number;
  positions: Map<
    string,
    Pick<Source, "parent" | "order" | "children" | "main" | "instance">
  >;
  variants: Map<string, { variantId?: string; variantProperties?: unknown }>;
  signal: AbortSignal;
}
let current: WorkerPage | undefined,
  controller: AbortController | undefined,
  owner = "";
import { fixedLayout } from "./inspection";
function normalized(w: WorkerPage, s: PenpotShape) {
  const v = w.variants.get(s.id);
  if (v) s = { ...s, ...v };
  return w.policy.fixed && s.layout && fixedLayout(s)
    ? { ...s, layout: undefined }
    : s;
}
async function next(w: WorkerPage) {
  const { plan, archive, signal } = w;
  const records: Source[] = [];
  if (w.pos < plan.length) {
    const ids: string[] = [];
    let bytes = 0;
    for (let i = w.pos; i < plan.length && ids.length < 64; i++) {
      const id = plan.ids[plan.order[i]],
        size = archive.size?.(plan.page.id, id) ?? 0;
      if (ids.length && size + bytes > 1024 * 1024) break;
      ids.push(id);
      bytes += size;
    }
    const shapes = await archive.read(plan.page.id, ids, signal),
      needed = new Set<string>();
    if (shapes.length !== ids.length || shapes.some((s, i) => s.id !== ids[i]))
      throw Error("Incomplete or out-of-order page batch; comparison stopped");
    if (!w.policy.skipImages) for (const s of shapes) images(s, needed);
    for (const id of needed) if (w.media.has(id)) needed.delete(id);
    for await (const e of archive.media(needed, signal)) {
      if (e.importError) throw Error(e.importError);
      const digest = mediaDigest(e);
      for (const id of e.ids) w.media.set(id, digest);
    }
    for (const raw of shapes) {
      if (raw.importError) throw Error(raw.importError);
      const s = normalized(w, raw),
        pos = w.pos++,
        index = plan.order[pos],
        d = plan.depths[pos];
      w.stack.length = d;
      const parent = w.stack[d - 1] ?? "",
        order = w.counts.get(parent) ?? 0;
      w.counts.set(parent, order + 1);
      w.stack.push(s.id);
      const p = {
        parent,
        order,
        children: plan.counts[index],
        main: w.policy.skipLibraries ? undefined : plan.main.get(index),
        instance: w.policy.skipLibraries ? undefined : plan.copies.get(index),
      };
      w.positions.set(s.id, p);
      records.push(shapeSource(s, p, w.media, w.policy.skipImages));
    }
  } else {
    for (let n = 0; n < 64 && w.tokenPos < w.tokens.length; n++) {
      const token = w.tokens[w.tokenPos++];
      records.push(tokenSource(w.file, token));
    }
  }
  signal.throwIfAborted();
  self.postMessage({
    type: "changes:batch",
    session: w.session,
    records,
    done: w.pos === plan.length && w.tokenPos === w.tokens.length,
  });
}
export async function handleChangesPreview(archive: Archive, m: WorkerRequest) {
  if (m.type === "changes:open") {
    controller?.abort();
    current = undefined;
    owner = m.session;
    controller = new AbortController();
    const entry = archive.doc.files.flatMap((file) =>
      file.pages.map((page) => ({ file, page })),
    )[(m.page ?? 1) - 1];
    if (!entry) throw Error("Page unavailable");
    self.postMessage({
      type: "changes:identity",
      session: m.session,
      pageId: entry.page.id,
      fileId: entry.file.meta.id,
    });
    return;
  }
  if (m.session !== owner) return;
  if (m.type === "changes:close") {
    controller?.abort();
    current = undefined;
    owner = "";
    return;
  }
  if (m.type === "changes:index" && m.policy) {
    const signal = controller!.signal;
    const { file, page } = archive.doc.files.flatMap((file) =>
      file.pages.map((page) => ({ file, page })),
    )[(m.page ?? 1) - 1];
    const plan = new PagePlan(page, archive.count(page.id)),
      mains = new Map<string, string>(),
      variants: WorkerPage["variants"] = new Map();
    if (!m.policy.skipLibraries)
      for (const f of archive.doc.files)
        for (const c of f.components.values())
          if (c.mainInstanceId && !c.deleted) {
            mains.set(c.mainInstanceId, c.id);
            if (c.variantId || c.variantProperties)
              variants.set(c.mainInstanceId, {
                variantId: c.variantId,
                variantProperties: c.variantProperties,
              });
          }
    const warnings = new WarningCollector();
    await indexPage(
      plan,
      archive.scan(page.id, signal),
      mains,
      new Set(),
      warnings,
      async () => signal.throwIfAborted(),
    );
    if (warnings.size)
      throw Error(
        `Cannot safely compare this page: ${warnings.warnings[0]?.message}`,
      );
    signal.throwIfAborted();
    current = {
      session: m.session,
      archive,
      plan,
      file: file.meta.id,
      policy: m.policy,
      pos: 0,
      stack: [],
      counts: new Map(),
      media: new Map(),
      tokens: m.policy.skipLibraries
        ? []
        : planVariables(file.tokens).variables,
      tokenPos: 0,
      positions: new Map(),
      variants,
      signal,
    };
    await next(current);
    return;
  }
  const w = current;
  if (!w || w.session !== m.session) return;
  if (m.type === "changes:next") {
    await next(w);
    return;
  }
  if (m.type === "changes:preview" && m.id) {
    const { plan, signal } = w;
    const index = plan.ids.indexOf(m.id), start = plan.order.indexOf(index);
    if (index < 0 || start < 0 || start >= plan.length) throw Error("Unknown layer");
    const layers: Layer[] = [], stack: Layer[] = [];
    let end = start + 1;
    while (end < plan.length && plan.depths[end] > plan.depths[start]) end++;
    for (let pos = start; pos < end;) {
      const ids: string[] = [];
      while (pos < end && ids.length < 64) ids.push(plan.ids[plan.order[pos++]]);
      const batch = await archive.read(plan.page.id, ids, signal);
      for (let i = 0; i < batch.length; i++) {
        const layer = summarize(batch[i]);
        stack.length = plan.depths[pos - ids.length + i] - plan.depths[start];
        const parent = stack[stack.length - 1];
        if (parent) {
          layer.opacity *= parent.opacity;
          layer.hidden ||= parent.hidden;
        }
        stack.push(layer);
        if (!layer.hidden) layers.push(layer);
      }
    }
    if (!layers.length) throw Error("This source layer is hidden.");
    const blob = await renderThumbnail(archive, layers, signal, 384, 300);
    signal.throwIfAborted();
    self.postMessage({ type: "changes:previewReady", session: m.session, id: m.id, blob });
    return;
  }
  if (m.type === "changes:detail" && m.id) {
    const token = w.tokens.find((t) => tokenId(w.file, t.path) === m.id);
    let detail: Detail;
    if (token) detail = { token };
    else {
      const p = w.positions.get(m.id);
      if (!p) throw Error("Layer was not reviewed");
      const [raw, parent] = await archive.read(
          w.plan.page.id,
          p.parent ? [m.id, p.parent] : [m.id],
          w.signal,
        ),
        shape = normalized(w, raw);
      const media: PenpotMediaEntry[] = [],
        ids = new Set<string>();
      if (!w.policy.skipImages) images(shape, ids);
      for await (const e of archive.media(ids, w.signal)) {
        if (e.importError) throw Error(e.importError);
        media.push(e);
        for (const id of e.ids) ids.delete(id);
      }
      if (ids.size) throw Error("Missing source image; no changes applied");
      detail = {
        shape: { ...shape, shapes: undefined },
        inverse: parent
          ? (invert(shapeGeometry(parent).world) ?? undefined)
          : undefined,
        media,
      };
    }
    w.signal.throwIfAborted();
    self.postMessage({
      type: "changes:detailReady",
      session: m.session,
      id: m.id,
      detail,
    });
  }
}
