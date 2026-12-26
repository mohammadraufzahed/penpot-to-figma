import type { ImportOptions, LayerRecord } from "../shared/messages";
import { partSize, readData, writeData } from "./pluginData";
import type { PenpotMediaEntry } from "../shared/penpot";
import type { Library } from "../shared/transfer";
import {
  fingerprint,
  differentFields,
  shapeSource,
  tokenSource,
  tokenId,
  mediaDigest,
  type Source,
  type Detail,
  type ReviewRow,
  type Decision,
  type Policy,
} from "../shared/changes";
import { planVariables } from "../shared/convert/tokens";
import { shapeGeometry } from "../shared/convert/transform";
import type { Mat3 } from "../shared/convert/matrix";
import { WarningCollector } from "../shared/convert/warnings";
import { createNodeForShape, finishLayout } from "./shapes";
import { applyInteractions } from "./prototype";
import { variableIdentity } from "./libraries";

type Parent = BaseNode & ChildrenMixin;
type Target = SceneNode | Variable;
interface Baseline {
  source: Source;
  node: string;
  native: string;
  divergent?: boolean;
}
interface Header {
  run: string;
  parts: number;
  destination: string;
  origin?: Mat3;
  policy: Policy;
  inspection?: ImportOptions["inspection"];
}
const store = (namespace: string) => `pp-update-v1:${fingerprint(namespace)}`;
const part = (prefix: string, run: string, index: number) =>
  `${prefix}:${run}:${index}`;
const fields =
  `type name visible locked opacity blendMode relativeTransform x y width height constraints fills strokes strokeWeight strokeAlign strokeJoin strokeCap strokeMiterLimit dashPattern strokeTopWeight strokeRightWeight strokeBottomWeight strokeLeftWeight effects fillStyleId strokeStyleId effectStyleId textStyleId cornerRadius cornerSmoothing topLeftRadius topRightRadius bottomLeftRadius bottomRightRadius clipsContent isMask maskType layoutMode layoutWrap itemSpacing counterAxisSpacing paddingTop paddingRight paddingBottom paddingLeft primaryAxisAlignItems counterAxisAlignItems primaryAxisSizingMode counterAxisSizingMode layoutPositioning layoutGrow layoutAlign layoutSizingHorizontal layoutSizingVertical layoutGrids gridRowCount gridColumnCount gridRowGap gridColumnGap gridRowSizes gridColumnSizes gridRowSpan gridColumnSpan minWidth maxWidth minHeight maxHeight exportSettings reactions vectorPaths vectorNetwork booleanOperation arcData fontName fontSize characters textAlignHorizontal textAlignVertical textAutoResize textTruncation paragraphSpacing letterSpacing lineHeight textCase textDecoration componentProperties componentPropertyDefinitions componentPropertyReferences boundVariables explicitVariableModes variantProperties description`.split(
    " ",
  );
const textFields = [
  "fontName",
  "fontSize",
  "textDecoration",
  "textCase",
  "lineHeight",
  "letterSpacing",
  "fills",
  "textStyleId",
  "fillStyleId",
  "hyperlink",
  "listOptions",
  "listSpacing",
  "indentation",
  "paragraphIndent",
  "paragraphSpacing",
  "openTypeFeatures",
  "boundVariables",
] as const;
async function native(
  target: Target,
  indices?: Map<string, Map<string, number>>,
): Promise<string> {
  if ("resolvedType" in target)
    return fingerprint([
      target.name,
      target.resolvedType,
      target.valuesByMode,
      target.description,
      target.scopes,
      target.hiddenFromPublishing,
      target.codeSyntax,
      target.variableCollectionId,
    ]);
  const data: Record<string, unknown> = {
      transform: target.relativeTransform,
      width: target.width,
      height: target.height,
    },
    n = target as unknown as Record<string, unknown>;
  // REST serialization covers native features (including rich text and vector data)
  // that a fixed property list could miss before deleting an imported leaf.
  if (
    "exportAsync" in target &&
    (!("children" in target) || !target.children.length)
  ) {
    const out = (await target.exportAsync({ format: "JSON_REST_V1" })) as {
      document?: Record<string, unknown>;
      nodes?: Record<string, { document?: Record<string, unknown> }>;
    };
    const doc = out.document ?? out.nodes?.[target.id]?.document;
    if (!doc) throw Error("Figma returned no native fingerprint");
    const {
      absoluteBoundingBox: _box,
      absoluteRenderBounds: _render,
      ...local
    } = doc;
    data.document = local;
  } else {
    for (const key of fields) if (key in target) data[key] = n[key];
    if (
      "getStyledTextSegments" in target &&
      typeof target.getStyledTextSegments === "function"
    )
      data.runs = target.getStyledTextSegments([...textFields]);
  }
  if ("children" in target) data.children = target.children.map((c) => c.id);
  const p = target.parent;
  if (p && "children" in p) {
    data.parent = p.id;
    let index = indices?.get(p.id);
    if (indices && !index) {
      index = new Map(p.children.map((c, i) => [c.id, i]));
      indices.set(p.id, index);
    }
    data.order = index
      ? index.get(target.id)
      : p.children.findIndex((c) => c.id === target.id);
  }
  return fingerprint(data);
}
function header(prefix: string): Header | undefined {
  const raw = readData(figma.root, prefix);
  return raw ? JSON.parse(raw) : undefined;
}
function writeInitial(prefix: string, h: Header, rows: Baseline[]) {
  const old = header(prefix);
  let lines: string[] = [],
    size = 0;
  const flush = () => {
    if (!lines.length) return;
    writeData(figma.root, part(prefix, h.run, h.parts++), "[" + lines.join(",") + "]", true);
    lines = [];
    size = 0;
  };
  for (const row of rows) {
    const line = JSON.stringify(row);
    if (size + line.length + 2 > partSize) flush();
    lines.push(line);
    size += line.length + 1;
  }
  flush();
  writeData(figma.root, prefix, JSON.stringify(h));
  if (old)
    for (let i = 0; i < old.parts; i++)
      writeData(figma.root, part(prefix, old.run, i), "");
}
interface TrackedPage {
  container: string;
  origin?: Mat3;
  rows: { source: Source; node: SceneNode; early?: number }[];
  stack: string[];
  counts: Map<string, number>;
}
export class ChangeTracker {
  private pages = new Map<string, TrackedPage>();
  private assets = new Map<string, string>();
  private libraries = new Map<
    string,
    { source: Source; variable: Variable }[]
  >();
  constructor(private options: ImportOptions) {}
  page(id: string, container: PageNode | SectionNode, origin?: Mat3) {
    this.pages.set(id, {
      container: container.id,
      origin,
      rows: [],
      stack: [],
      counts: new Map(),
    });
  }
  media(entry: PenpotMediaEntry) {
    const digest = mediaDigest(entry);
    for (const id of entry.ids) this.assets.set(id, digest);
  }
  library(lib: Library, vars: Map<string, Variable>) {
    const rows: { source: Source; variable: Variable }[] = [];
    for (const t of planVariables(lib.tokens).variables) {
      const v = vars.get(t.path);
      if (v) rows.push({ source: tokenSource(lib.meta.id, t), variable: v });
    }
    this.libraries.set(lib.meta.id, rows);
  }
  layer(item: LayerRecord, node: SceneNode, page: string) {
    const p = this.pages.get(page);
    if (!p) return;
    p.stack.length = item.depth;
    const parent = p.stack[item.depth - 1] ?? "",
      order = p.counts.get(parent) ?? 0;
    p.counts.set(parent, order + 1);
    p.stack.push(item.shape.id);
    const source = shapeSource(
      item.shape,
      {
        parent,
        order,
        children: item.children,
        main: item.main,
        instance: this.options.skipLibraries
          ? undefined
          : item.shape.mainInstance || item.main
            ? undefined
            : (item.shape.componentId ??
              (item.shape.type === "instance"
                ? (item.shape.shapeRef ?? "")
                : undefined)),
      },
      this.assets,
      !!this.options.skipImages,
    );
    p.rows.push({ source, node, early: item.early });
  }
  async finish(warnings: WarningCollector, tick: (n: number) => Promise<void>) {
    const policy: Policy = {
      partial: !!(
        this.options.partialSelection ||
        this.options.fromRoot ||
        this.options.toRoot
      ),
      skipLibraries: !!this.options.skipLibraries,
      skipImages: !!this.options.skipImages,
      skipPrototype: !!this.options.skipPrototype,
      fixed: !!this.options.inspection?.fixedLayout,
    };
    const run = Date.now().toString(36) + Math.random().toString(36).slice(2),
      indices = new Map<string, Map<string, number>>();
    let n = 0;
    for (const [id, p] of this.pages) {
      const rows: Baseline[] = [],
        early = new Set(
          p.rows.flatMap((r) => (r.early === undefined ? [] : [r.early])),
        );
      let root = 0;
      const ids = new Set<string>();
      for (const r of p.rows) {
        await tick(++n);
        if (ids.has(r.source.id))
          throw Error("Ambiguous source identity on tracked page");
        ids.add(r.source.id);
        if (!r.source.parent) {
          if (r.early !== undefined) r.source.order = r.early;
          else {
            while (early.has(root)) root++;
            r.source.order = root++;
          }
        }
        try {
          rows.push({
            source: r.source,
            node: r.node.id,
            native: await native(r.node, indices),
          });
        } catch (e) {
          warnings.add(`Cannot fingerprint ${r.source.name}: ${String(e)}`);
          return;
        }
      }
      writeInitial(
        store("page:" + id),
        { run, parts: 0, destination: p.container, origin: p.origin, policy,
          inspection: { fonts: this.options.inspection?.fonts, prefix: this.options.inspection?.prefix } },
        rows,
      );
    }
    for (const [id, tokens] of this.libraries) {
      const rows: Baseline[] = [];
      for (const { source, variable } of tokens)
        rows.push({
          source,
          node: variable.id,
          native: await native(variable),
        });
      writeInitial(
        store("file:" + id),
        { run, parts: 0, destination: "", policy },
        rows,
      );
    }
  }
}
interface Entry {
  base: Baseline;
  prefix: string;
  i: number;
}
interface Journal {
  prefix: string;
  h: Header;
  chunks: Baseline[][];
}
interface Proposal {
  row: ReviewRow;
  source?: Source;
  entry?: Entry;
  observed: string;
}
interface Review {
  session: string;
  page: string;
  file: string;
  journal: Journal;
  lib?: Journal;
  entries: Map<string, Entry>;
  sources: Map<string, Source>;
  proposals: Map<string, Proposal>;
  indices: Map<string, Map<string, number>>;
  complete: boolean;
}
let review: Review | undefined,
  busy = false;
async function load(prefix: string, entries: Map<string, Entry>) {
  const h = header(prefix);
  if (!h) return;
  const chunks: Baseline[][] = [];
  for (let i = 0; i < h.parts; i++) {
    const rows: Baseline[] = JSON.parse(
      readData(figma.root, part(prefix, h.run, i)),
    );
    chunks.push(rows);
    for (const base of rows) {
      if (entries.has(base.source.id))
        throw Error("Duplicate tracked identity");
      entries.set(base.source.id, { base, prefix, i });
    }
    if (i % 32 === 31) await new Promise((r) => setTimeout(r, 0));
  }
  return { prefix, h, chunks };
}
async function target(b: Baseline | undefined): Promise<Target | null> {
  if (!b?.node) return null;
  if (b.source.type === "token")
    return figma.variables.getVariableByIdAsync(b.node);
  const n = await figma.getNodeByIdAsync(b.node);
  return n && "relativeTransform" in n ? n : null;
}
function protectedLayer(t: BaseNode) {
  for (let p: BaseNode | null = t; p; p = p.parent)
    if ((p !== t && p.type === "INSTANCE") || ("locked" in p && p.locked)) return true;
  return false;
}
function deleteSafe(t: Target | null, b: Baseline, observed: string) {
  if (
    !t ||
    "resolvedType" in t ||
    observed !== b.native ||
    b.divergent ||
    protectedLayer(t) ||
    (t.parent?.type === "GROUP" && t.parent.children.length === 1) ||
    ("children" in t && t.children.length) ||
    ["INSTANCE", "COMPONENT", "COMPONENT_SET"].includes(t.type)
  )
    return false;
  return true;
}
async function propose(
  r: Review,
  s: Source | undefined,
  e: Entry | undefined,
  t: Target | null,
  indices?: Map<string, Map<string, number>>,
): Promise<Proposal | undefined> {
  const b = e?.base,
    old = b?.source,
    v = s ?? old!;
  const observed = t ? await native(t, indices) : "";
  const fields = s && old ? differentFields(s.fields, old.fields) : [],
    moved =
      !!s &&
      !!old &&
      (s.parent !== old.parent ||
        (!r.journal.h.policy.partial && s.order !== old.order));
  const local = !!b && (b.native !== observed || !!b.divergent),
    changed = !!fields.length || moved;
  if ((b && s && !changed && !local) || (!s && !t)) return;
  if (b?.divergent && !changed && observed === b.native && s) return;
  const kind: ReviewRow["kind"] = !b
    ? "Added"
    : !s
      ? local
        ? "Conflict"
        : "Removed"
      : local
        ? changed
          ? "Conflict"
          : "Locally modified"
        : fields.some((f) => f !== "Geometry")
          ? "Edited"
          : "Moved";
  const actions: Decision[] = ["keep"];
  const protectedTarget = t && !("resolvedType" in t) && protectedLayer(t);
  const replace = !!t && !!s && !!old &&
    (old.type !== s.type || old.main !== s.main || old.instance !== s.instance ||
      (s.type === "svg-raw" && fields.some((f) => f !== "Name")));
  if (s && !protectedTarget) {
    if (!replace) actions.push("apply");
    if (t) actions.push("duplicate");
    if (t && !("resolvedType" in t) && !replace && !moved &&
        fields.includes("Geometry") && (local || fields.length > 1))
      actions.push("geometry");
    if (
      t &&
      fields.includes("Name") &&
      (local || fields.length + (moved ? 1 : 0) > 1)
    )
      actions.push("name");
  } else if (!s && b && deleteSafe(t, b, observed)) actions.push("delete");
  return {
    source: s,
    entry: e,
    observed,
    row: {
      id: v.id,
      name: v.name,
      kind,
      fields: [...fields, ...(moved ? ["Parent / order"] : [])],
      node: t && !("resolvedType" in t) ? t.id : undefined,
      actions,
      note:
        protectedTarget
          ? "Unlock the layer and its parents or edit the main component, then compare again."
          : replace
          ? "Keep both to create a replacement without deleting the existing artwork."
          : !s && !actions.includes("delete")
          ? "Deletion unavailable: changed, protected, or contains children."
          : b && !t
            ? "The Figma destination was deleted."
            : undefined,
    },
  };
}
async function addProposal(r: Review, s?: Source, e?: Entry) {
  const p = await propose(r, s, e, await target(e?.base), r.indices);
  if (p) r.proposals.set(p.row.id, p);
}
function persist(r: Review, p: Proposal, b?: Baseline) {
  const j = (p.source ?? p.entry!.base.source).type === "token" ? r.lib : r.journal;
  if (!j) throw Error("No matching tracked library");
  const { prefix, h, chunks } = j;
  if (header(prefix)?.run !== h.run)
    throw Error("A newer import replaced this review");
  const entry = p.entry;
  let i = entry?.i ?? chunks.length;
  let rows = chunks[i];
  if (!rows) {
    rows = [];
    chunks.push(rows);
    h.parts = chunks.length;
  }
  if (entry) {
    const idx = rows.indexOf(entry.base);
    if (idx < 0) throw Error("Stale baseline");
    if (b) rows[idx] = b;
    else rows.splice(idx, 1);
  } else if (b) rows.push(b);
  writeData(figma.root, part(prefix, h.run, i), JSON.stringify(rows));
  if (!entry) writeData(figma.root, prefix, JSON.stringify(h));
  if (b) r.entries.set(b.source.id, { base: b, prefix, i });
  else r.entries.delete(p.row.id);
}
async function destination(r: Review, s: Source) {
  const p = s.parent
    ? await target(r.entries.get(s.parent)?.base)
    : await figma.getNodeByIdAsync(r.journal.h.destination);
  if (!p || !("insertChild" in p) || p.type === "INSTANCE" || protectedLayer(p))
    throw Error(
      "Apply or unlock the parent first, or update the main component instead of instance children.",
    );
  return p as Parent;
}
async function place(r: Review, p: Parent, node: SceneNode, s: Source) {
  let next: SceneNode | undefined, prev: SceneNode | undefined;
  let hi = Infinity,
    lo = -Infinity;
  const lookup = new Map<string, Source>();
  for (const c of r.sources.values()) {
    const id = r.entries.get(c.id)?.base.node;
    if (id && c.parent === s.parent && c.id !== s.id) lookup.set(id, c);
  }
  const kids = p.children;
  for (const c of kids) {
    const a = lookup.get(c.id);
    if (!a) continue;
    if (a.order > s.order && a.order < hi) {
      hi = a.order;
      next = c;
    }
    if (a.order < s.order && a.order > lo) {
      lo = a.order;
      prev = c;
    }
  }
  if (!next && !prev) return;
  let i = next ? kids.indexOf(next) : kids.indexOf(prev!) + 1;
  const old = kids.indexOf(node);
  if (old >= 0 && old < i) i--;
  if (old !== i) p.insertChild(i, node);
}
async function apply(r: Review, p: Proposal, decision: Decision, d?: Detail) {
  const b = p.entry?.base,
    s = p.source,
    t = await target(b),
    now = t ? await native(t) : "";
  if (now !== p.observed)
    throw Error("Figma changed since review. Refresh before applying.");
  if (!p.row.actions.includes(decision))
    throw Error("Decision unavailable for this change");
  const j =
    s?.type === "token" || b?.source.type === "token" ? r.lib : r.journal;
  if (!j || header(j.prefix)?.run !== j.h.run)
    throw Error("Tracking baseline changed. Refresh first.");
  if (decision === "delete") {
    if (!b || !t || s || !deleteSafe(t, b, now))
      throw Error("Unsafe deletion refused");
    t.remove();
    persist(r, p);
    return;
  }
  if (decision === "keep") {
    if (s)
      persist(r, p, {
        source: s,
        node: t?.id ?? "",
        native: now,
        divergent: true,
      });
    else persist(r, p);
    return;
  }
  if (!s) throw Error("Penpot no longer contains this item");
  if (t && !("resolvedType" in t) && protectedLayer(t))
    throw Error("Layer protected since review. Refresh first.");
  if (decision === "name" && t && b) {
    t.name = s.name;
    persist(r, p, {
      ...b,
      source: {
        ...b.source,
        name: s.name,
        fields: { ...b.source.fields, Name: s.fields.Name },
      },
      native: await native(t),
      divergent: b.divergent || now !== b.native,
    });
    return;
  }
  if (s.type === "token") {
    const plan = d?.token;
    if (
      !plan ||
      plan.unresolved !== undefined ||
      fingerprint(plan) !== s.fields.Token
    )
      throw Error("Unresolved or changed token");
    const identity = variableIdentity({ collection: plan.collectionName, name: plan.name, type: plan.type });
    const collectionName = (r.journal.h.inspection?.prefix ?? "") + identity.collection;
    let v = t && "resolvedType" in t ? t : undefined;
    const previous = v;
    let coll = v
      ? await figma.variables.getVariableCollectionByIdAsync(
          v.variableCollectionId,
        )
      : (await figma.variables.getLocalVariableCollectionsAsync()).find(
          (c) => c.name === collectionName,
        );
    if (v && v.resolvedType !== plan.type && decision !== "duplicate")
      throw Error(
        "Variable type changed. Duplicate to preserve existing bindings.",
      );
    let value: VariableValue = plan.value;
    if (plan.alias) {
      const alias = await target(
        r.entries.get(tokenId(r.file, plan.alias))?.base,
      );
      if (!alias || !("resolvedType" in alias))
        throw Error("Apply the alias target first");
      value = figma.variables.createVariableAlias(alias);
    }
    if (previous && (await native(previous)) !== now)
      throw Error("Variable changed since review");
    coll ??= figma.variables.createVariableCollection(collectionName);
    if (!v || decision === "duplicate")
      v = figma.variables.createVariable(
        identity.name +
          (decision === "duplicate" ? " (Penpot)" : ""),
        coll,
        plan.type,
      );
    try {
      v.setValueForMode(coll.defaultModeId, value);
      v.description = plan.description ?? "";
    } catch (error) {
      if (v !== previous) v.remove();
      throw error;
    }
    persist(r, p, { source: s, node: v.id, native: await native(v) });
    return;
  }
  const shape = d?.shape;
  if (!shape || shape.id !== s.id) throw Error("Missing reviewed source layer");
  const media = new Map<string, string>(),
    hashes = new Map<string, string>();
  for (const e of d?.media ?? []) {
    const fp = mediaDigest(e);
    for (const id of e.ids) media.set(id, fp);
  }
  const actual = shapeSource(
    shape,
    {
      parent: s.parent,
      order: s.order,
      children: s.children,
      main: s.main,
      instance: s.instance,
    },
    media,
    r.journal.h.policy.skipImages,
  );
  if (differentFields(s.fields, actual.fields).length)
    throw Error("Source changed since review");
  const parent = await destination(r, s);
  let node = t && !("resolvedType" in t) ? t : undefined;
  const old = node;
  for (let n: BaseNode | null = parent; n; n = n.parent)
    if (n === node) throw Error("Cannot move a layer into its descendant");
  const fields = p.row.fields,
    warnings = new WarningCollector(),
    geo = shapeGeometry(shape, s.parent ? d?.inverse : r.journal.h.origin);
  if (node && ((await native(node)) !== now || protectedLayer(node)))
    throw Error("Figma changed since review");
  if (decision === "duplicate" && node) {
    if (!("children" in node) || !node.children.length || !p.row.actions.includes("apply") || shape.type === "svg-raw") {
      node = undefined;
    } else {
      // Keep tracked child IDs on the updated branch, with a snapshot beside the original.
      const copy = node.clone();
      if (node.parent && copy.parent?.id !== node.parent.id) node.parent.appendChild(copy);
      copy.relativeTransform = node.relativeTransform;
      copy.name = `${node.name} (Figma)`;
    }
  }
  if (
    node &&
    fields.length === 1 &&
    fields[0] === "Name" &&
    p.row.kind !== "Conflict"
  )
    node.name = s.name;
  else if (node && (p.row.kind === "Moved" || decision === "geometry")) {
    if (decision === "geometry" && node.parent?.id !== parent.id)
      throw Error("Position cannot be applied separately across different parents.");
    if (node.parent?.id !== parent.id || fields.includes("Geometry")) {
      if (node.parent?.id !== parent.id) parent.appendChild(node);
      if (fields.includes("Geometry") && "resize" in node && node.type !== "TEXT" &&
          node.type !== "BOOLEAN_OPERATION" && (geo.width || geo.height) &&
          (node.width !== geo.width || node.height !== geo.height))
        node.resize(Math.max(0.01, geo.width), Math.max(0.01, geo.height));
      const g = geo.local;
      node.relativeTransform = [
        [g.a, g.c, g.e],
        [g.b, g.d, g.f],
      ];
    }
    if (decision === "geometry" && b) {
      persist(r, p, {
        ...b,
        source: { ...b.source, fields: { ...b.source.fields, Geometry: s.fields.Geometry } },
        native: await native(node),
        divergent: b.divergent || now !== b.native,
      });
      return;
    }
  } else {
    for (const e of d?.media ?? []) {
      const hash = figma.createImage(e.bytes).hash;
      for (const id of e.ids) hashes.set(id, hash);
    }
    if (!node && s.main) node = figma.createComponent();
    else if (!node && s.instance) {
      const main = [...r.entries.values()].find(
        (e) =>
          e.base.source.main === s.instance || e.base.source.id === s.instance,
      );
      const def = await target(main?.base);
      if (!def || !("type" in def) || def.type !== "COMPONENT")
        throw Error("Apply the matching component definition first");
      node = def.createInstance();
    }
    if (node?.type === "VECTOR" && (fields.includes("Content") || p.row.kind === "Conflict" || p.row.kind === "Locally modified")) {
      const tmp = await createNodeForShape(
        shape,
        { warnings, resolveImage: (id) => hashes.get(id) ?? null },
        parent,
        geo,
        false,
      );
      try {
        if (tmp.type !== "VECTOR")
          throw Error("Cannot update this vector in place");
        node.vectorPaths = tmp.vectorPaths;
      } finally {
        tmp.remove();
      }
    }
    if (node && shape.type !== "svg-raw") {
      if (!shape.exports?.length && "exportSettings" in node && node.exportSettings.length)
        node.exportSettings = [];
      if (!shape.layout && (node.type === "FRAME" || node.type === "COMPONENT") && node.layoutMode !== "NONE")
        node.layoutMode = "NONE";
      if (!shape.blendMode && "blendMode" in node)
        node.blendMode = "children" in node ? "PASS_THROUGH" : "NORMAL";
      if (shape.r1 === undefined && "cornerSmoothing" in node) node.cornerRadius = 0;
    }
    node = await createNodeForShape(
      shape,
      {
        warnings,
        resolveImage: (id) => hashes.get(id) ?? null,
        inspection: r.journal.h.inspection,
      },
      parent,
      geo,
      !!s.children,
      node,
    );
    finishLayout(node, shape);
    if (!r.journal.h.policy.skipPrototype && "setReactionsAsync" in node) {
      if (shape.interactions?.length) {
        const targets = new Map(
          [...r.entries].map(([id, e]) => [id, e.base.node]),
        );
        await applyInteractions(node, shape, {
          warnings,
          nodeIdByShapeId: targets,
        });
      } else if (old && "reactions" in old && old.reactions?.length)
        await node.setReactionsAsync([]);
    }
  }
  if (!old || old !== node || fields.includes("Parent / order"))
    await place(r, parent, node, s);
  persist(r, p, {
    source: s,
    node: node.id,
    native: await native(node),
    divergent: !!warnings.size,
  });
  return warnings.warnings.map((x) => x.message).join("; ");
}
interface Request {
  session: string;
  type: string;
  pageId?: string;
  fileId?: string;
  records?: Source[];
  done?: boolean;
  id?: string | number;
  decision?: Decision;
  detail?: Detail;
  offset?: number;
}
export async function handleChanges(m: Request) {
  const post = (type: string, data: object = {}) =>
    figma.ui.postMessage({
      type: `changes:${type}`,
      session: m.session,
      ...data,
    });
  if (m.type === "changes:close") {
    if (review?.session === m.session) review = undefined;
    return;
  }
  if (busy) throw Error("An update request is still in progress");
  busy = true;
  try {
    if (m.type === "changes:begin" && m.pageId && m.fileId) {
      review = undefined;
      const entries = new Map<string, Entry>(),
        journal = await load(store("page:" + m.pageId), entries);
      if (!journal)
        throw Error(
          "No tracked import for this source page. Enable tracking on the initial import.",
        );
      const lib = journal.h.policy.skipLibraries
        ? undefined
        : await load(store("file:" + m.fileId), entries);
      review = {
        session: m.session,
        page: m.pageId,
        file: m.fileId,
        journal,
        lib,
        entries,
        sources: new Map(),
        proposals: new Map(),
        indices: new Map(),
        complete: false,
      };
      post("policy", { policy: journal.h.policy });
      return;
    }
    const r = review;
    if (!r || r.session !== m.session) return;
    if (m.type === "changes:compare" && !r.complete && m.records) {
      if (m.records.length > 64) throw Error("Oversized update packet");
      for (const input of m.records) {
        if (r.sources.has(input.id)) throw Error("Ambiguous source ID");
        if ((input.type === "token") !== input.id.startsWith("token:"))
          throw Error("Ambiguous source identity");
        const e = r.entries.get(input.id),
          s =
            r.journal.h.policy.partial &&
            e &&
            !e.base.source.parent &&
            input.parent &&
            !r.entries.has(input.parent)
              ? { ...input, parent: "" }
              : input;
        r.sources.set(s.id, s);
        if (
          (s.type === "token" && !r.lib) ||
          (!e &&
            r.journal.h.policy.partial &&
            (!s.parent ||
              (!r.entries.has(s.parent) && !r.proposals.has(s.parent))))
        )
          continue;
        await addProposal(r, s, e);
      }
      if (!m.done) {
        post("next");
        return;
      }
      let n = 0;
      for (const [id, e] of r.entries)
        if (!r.sources.has(id)) {
          await addProposal(r, undefined, e);
          if (++n % 64 === 0) await new Promise((res) => setTimeout(res, 0));
        }
      r.complete = true;
      r.indices.clear();
    }
    if (!r.complete || review !== r) return;
    if (m.type === "changes:preview" && typeof m.id === "string") {
      const p = r.proposals.get(m.id), node = await target(p?.entry?.base);
      if (!p?.source || !node || "resolvedType" in node || !("exportAsync" in node))
        throw Error("No matching Figma layer to preview.");
      if (await native(node) !== p.observed)
        throw Error("Figma changed since review. Refresh before comparing.");
      const bounds = ("absoluteRenderBounds" in node && node.absoluteRenderBounds) || node.absoluteBoundingBox;
      if (!bounds || !bounds.width || !bounds.height) throw Error("Layer has no visible bounds.");
      const bytes = await node.exportAsync({ format: "PNG", constraint: {
        type: "SCALE", value: Math.min(1, 384 / Math.max(bounds.width, bounds.height)),
      } });
      post("previewReady", { id: m.id, bytes });
      return;
    }
    if (m.type === "changes:apply" && typeof m.id === "string" && m.decision) {
      const p = r.proposals.get(m.id);
      if (!p) throw Error("No outstanding change");
      const warning = await apply(r, p, m.decision, m.detail);
      if (m.decision === "name" || m.decision === "geometry") {
        const entry = r.entries.get(m.id)!;
        const remaining = await propose(r, p.source, entry, await target(entry.base));
        if (remaining) r.proposals.set(m.id, remaining);
        else r.proposals.delete(m.id);
      } else r.proposals.delete(m.id);
      post("applied", { warning, remaining: r.proposals.has(m.id), total: r.proposals.size });
      return;
    }
    if (m.type === "changes:compare" || m.type === "changes:list") {
      const offset = Math.max(0, m.offset ?? 0),
        rows: ReviewRow[] = [];
      let i = 0;
      for (const p of r.proposals.values()) {
        if (i++ < offset) continue;
        rows.push(p.row);
        if (rows.length === 40) break;
      }
      post("result", { rows, total: r.proposals.size, offset });
    }
  } finally {
    busy = false;
  }
}
