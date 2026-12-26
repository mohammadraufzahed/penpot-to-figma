import type { Archive } from "./parser";
import type { PenpotShape } from "./penpot";
import { ROOT_FRAME_ID } from "./penpot";

export type LayerSelection = Record<string, string[]>;
interface Ref {
  page: string;
  parent?: string;
  children?: string[];
  component?: string;
  targets?: string[];
}
export async function resolveSelection(
  archive: Archive,
  selection: LayerSelection,
  options: { components: boolean; prototypes: boolean },
  signal: AbortSignal,
  tick?: (scanned: number) => Promise<void>,
) {
  const pages = archive.doc.files.flatMap((f) => f.pages);
  const expand = options.components || options.prototypes;
  const refs = new Map<string, Ref>(),
    embedded = new Set<string>(),
    mains = new Map<string, string>(),
    children = new Map<string, string[]>();
  const selectedIds = new Set<string>(),
    missing = new Set<string>(),
    needed = new Set<string>();
  const orderedRoots = new Map<string, string[]>(),
    explicitParents = new Map<string, string>();
  let scanned = 0;
  if (options.components)
    for (const file of archive.doc.files)
      for (const a of file.components.values()) {
        if (a.deleted) continue;
        if (a.mainInstanceId) mains.set(a.id, a.mainInstanceId);
        if (a.objects) embedded.add(a.id);
      }
  for (let i = 0; i < pages.length; i++) {
    const page = String(i + 1),
      requested = selection[page];
    if (!expand && !requested?.length) continue;
    for await (const chunk of archive.scan(pages[i].id, signal)) {
      for (const s of chunk) {
        if (s.shapes)
          for (const child of s.shapes) explicitParents.set(child, s.id);
        if (s.id === ROOT_FRAME_ID) {
          if (s.shapes) orderedRoots.set(page, s.shapes);
          continue;
        }
        const parent = s.parentId ?? s.frameId;
        refs.set(s.id, {
          page,
          parent,
          component: options.components ? s.componentId : undefined,
          children: expand ? s.shapes : undefined,
          targets: options.prototypes
            ? s.interactions?.flatMap((a) =>
                a.destination ? [a.destination] : [],
              )
            : undefined,
        });
        if (expand && parent && parent !== ROOT_FRAME_ID) {
          const list = children.get(parent);
          if (list) list.push(s.id);
          else children.set(parent, [s.id]);
        }
        if (options.components && s.componentId && (s.mainInstance || s.type === "component"))
          mains.set(s.componentId, s.id);
        if (requested && !requested.length) selectedIds.add(s.id);
      }
      signal.throwIfAborted();
      await tick?.((scanned += chunk.length));
    }
    if (requested)
      for (const id of requested) {
        if (refs.get(id)?.page === page) selectedIds.add(id);
        else missing.add(id);
      }
  }
  const addParents = (start: string, set: Set<string>) => {
    let id = explicitParents.get(start) ?? refs.get(start)?.parent;
    while (id && refs.has(id) && !set.has(id)) {
      set.add(id);
      id = explicitParents.get(id) ?? refs.get(id)?.parent;
    }
  };
  for (const id of selectedIds) addParents(id, selectedIds);
  const queue = expand ? [...selectedIds] : [];
  const expanded = new Set<string>();
  for (let i = 0; i < queue.length; i++) {
    const id = queue[i],
      ref = refs.get(id)!;
    let targets = ref.targets;
    if (ref.component) {
      const main = mains.get(ref.component);
      if (main && main !== id && refs.has(main)) (targets ??= []).push(main);
      else if (main !== id && !embedded.has(ref.component))
        missing.add(main ?? ref.component);
    }
    if (targets) for (const target of targets) {
      if (!refs.has(target)) {
        missing.add(target);
        continue;
      }
      const stack = [target];
      while (stack.length) {
        const next = stack.pop()!;
        if (expanded.has(next) || !refs.has(next)) continue;
        expanded.add(next);
        if (!selectedIds.has(next) && !needed.has(next)) {
          needed.add(next);
          queue.push(next);
        }
        for (const child of refs.get(next)?.children ?? [])
          if (explicitParents.get(child) === next) stack.push(child);
        for (const child of children.get(next) ?? [])
          if (!explicitParents.has(child)) stack.push(child);
        if ((expanded.size & 4095) === 4095) {
          signal.throwIfAborted();
          await tick?.(scanned);
        }
      }
    }
    if ((i & 4095) === 4095) {
      signal.throwIfAborted();
      await tick?.(scanned);
    }
  }
  // Dependencies already included in a selected hierarchy stay in place; separate
  // dependency roots otherwise retain world geometry and their own descendants.
  const selected: LayerSelection = {},
    dependencies: LayerSelection = {};
  for (const [id, ref] of refs) {
    if (selection[ref.page]?.length === 0) continue;
    const out = selectedIds.has(id)
      ? selected
      : needed.has(id)
        ? dependencies
        : undefined;
    if (out) (out[ref.page] ??= []).push(id);
  }
  for (const [page, ids] of Object.entries(selection))
    if (!ids.length) selected[page] = [];
  for (const [page, roots] of orderedRoots)
    for (const set of [selected, dependencies]) {
      const ids = set[page];
      if (!ids?.length) continue;
      const remaining = new Set(ids);
      set[page] = roots
        .filter((id) => remaining.delete(id))
        .concat([...remaining]);
    }
  return { selected, dependencies, missing: [...missing] };
}

// Restore only selected edges. Detached roots retain their Penpot world geometry.
export function selectedShape(s: PenpotShape, ids: Set<string>) {
  return {
    ...s,
    shapes: s.shapes?.filter((id) => ids.has(id)),
    parentId: s.parentId && ids.has(s.parentId) ? s.parentId : undefined,
    frameId: s.frameId && ids.has(s.frameId) ? s.frameId : undefined,
  };
}
