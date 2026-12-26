import type { PenpotPageMeta, PenpotShape } from "./penpot";
import type { WarningCollector } from "./convert/warnings";
import { ROOT_FRAME_ID } from "./penpot";
import { groupIndex } from "./performance";
import { shapeGeometry } from "./convert/transform";

const kinds = [
  "frame",
  "group",
  "rect",
  "image",
  "circle",
  "text",
  "path",
  "bool",
  "instance",
  "component",
];

// Only numeric traversal columns and sparse dependencies survive the index pass.
export class PagePlan {
  readonly ids: string[] = [];
  readonly main = new Map<number, string>();
  readonly copies = new Map<number, string>();
  readonly order: Uint32Array;
  readonly depths: Uint32Array;
  readonly counts: Uint32Array;
  readonly kinds: Uint8Array;
  readonly groups: Uint8Array;
  readonly refs = new Map<number, string>();
  readonly roots: number[] = [];
  bounds?: { left: number; top: number; right: number; bottom: number };
  length = 0;
  constructor(
    readonly page: PenpotPageMeta,
    size: number,
    readonly embedded?: Record<string, PenpotShape>,
  ) {
    this.order = new Uint32Array(size);
    this.depths = new Uint32Array(size);
    this.counts = new Uint32Array(size);
    this.kinds = new Uint8Array(size);
    this.groups = new Uint8Array(size);
  }
}

export async function indexPage(
  plan: PagePlan,
  batches: AsyncIterable<PenpotShape[]>,
  mains: Map<string, string>,
  targets: Set<string>,
  warnings: WarningCollector,
  tick: (count: number) => Promise<void>,
) {
  const byId = new Map<string, number>();
  const parents: (string | undefined)[] = [];
  const links = new Map<number, string[]>();
  const reverse = new Set<number>();
  for await (const batch of batches) {
    for (const s of batch) {
      const n = plan.ids.length;
      if (plan.bounds && s.id !== ROOT_FRAME_ID) {
        const { world: m, width, height } = shapeGeometry(s);
        const ax = m.a * width,
          bx = m.c * height,
          ay = m.b * width,
          by = m.d * height;
        const b = plan.bounds;
        b.left = Math.min(b.left, m.e + Math.min(0, ax) + Math.min(0, bx));
        b.right = Math.max(b.right, m.e + Math.max(0, ax) + Math.max(0, bx));
        b.top = Math.min(b.top, m.f + Math.min(0, ay) + Math.min(0, by));
        b.bottom = Math.max(b.bottom, m.f + Math.max(0, ay) + Math.max(0, by));
      }
      if (s.id === ROOT_FRAME_ID && s.importError)
        warnings.add(s.importError, s);
      if (byId.has(s.id) || n >= plan.order.length)
        throw new Error(`Inconsistent shape index: ${s.id}`);
      byId.set(s.id, n);
      plan.ids.push(s.id);
      parents.push(s.parentId);
      if (s.shapes?.length) links.set(n, s.shapes);
      if (s.layoutFlexDir?.endsWith("-reverse")) reverse.add(n);
      const main =
        mains.get(s.id) ??
        (s.mainInstance || s.type === "component"
          ? (s.componentId ?? s.id)
          : undefined);
      if (main) plan.main.set(n, main);
      else if (s.componentId || s.type === "instance")
        plan.copies.set(n, s.componentId ?? s.shapeRef ?? "");
      if (s.shapeRef) plan.refs.set(n, s.shapeRef);
      plan.groups[n] = groupIndex(s);
      plan.kinds[n] =
        s.type === "path" && s.touched?.length ? 0 : kinds.indexOf(s.type) + 1;
      for (const action of s.interactions ?? [])
        if (action.destination) targets.add(action.destination);
    }
    await tick(batch.length);
  }
  const size = plan.ids.length;
  const first = new Int32Array(size).fill(-1),
    last = new Int32Array(size).fill(-1);
  const next = new Int32Array(size).fill(-1),
    linked = new Uint8Array(size);
  const root = byId.get(ROOT_FRAME_ID);
  function add(parent: number, child: number) {
    if (child === root || child === parent || linked[child]) return;
    linked[child] = 1;
    if (first[parent] < 0) first[parent] = last[parent] = child;
    else if (reverse.has(parent)) {
      next[child] = first[parent];
      first[parent] = child;
    } else {
      next[last[parent]] = child;
      last[parent] = child;
    }
  }
  let ops = 0;
  for (const [parent, children] of links)
    for (const id of children) {
      const child = byId.get(id);
      if (child === undefined)
        warnings.add(`Missing child ${id}`, { id: plan.ids[parent] });
      else if (linked[child] || child === parent || child === root)
        warnings.add(`Duplicate or cyclic reference to ${id}`, {
          id: plan.ids[parent],
        });
      else add(parent, child);
      if (++ops % 8192 === 0) await tick(0);
    }
  for (let i = 0; i < size; i++) {
    const id = parents[i];
    if (id && !linked[i] && i !== root) {
      const p = byId.get(id);
      if (p !== undefined && p !== i) add(p, i);
      else if (id !== ROOT_FRAME_ID)
        warnings.add(`Recovered disconnected layer with invalid parent ${id}`, {
          id: plan.ids[i],
        });
    }
    if (i % 8192 === 0) await tick(0);
  }
  // Explicit stack: pathological depth must not depend on the JS call stack.
  const path: number[] = [];
  if (root !== undefined) linked[root] = 2;
  async function visit(start: number) {
    plan.roots.push(plan.length);
    let i = start;
    while (i >= 0) {
      if (++ops % 8192 === 0) await tick(0);
      if (linked[i] !== 2) {
        linked[i] = 2;
        if (path.length) plan.counts[path[path.length - 1]]++;
        plan.depths[plan.length] = path.length;
        plan.order[plan.length++] = i;
        if (first[i] >= 0) {
          path.push(i);
          i = first[i];
          continue;
        }
      }
      while (path.length && next[i] < 0) {
        i = path.pop()!;
        if (++ops % 8192 === 0) await tick(0);
      }
      i = path.length ? next[i] : -1;
    }
  }
  if (root !== undefined)
    for (let i = first[root]; i >= 0; i = next[i]) await visit(i);
  for (let i = 0; i < size; i++) if (!linked[i]) await visit(i);
  for (let i = 0; i < size; i++)
    if (linked[i] !== 2) {
      warnings.add("Recovered disconnected cycle at page level", {
        id: plan.ids[i],
      });
      await visit(i);
    }
}

export interface Location {
  plan: PagePlan;
  pos: number;
}

// Compare preorder and child arity before committing to immutable instance children.
export function compatible(
  plan: PagePlan,
  pos: number,
  definition: Location,
): boolean {
  const main = definition.plan,
    at = definition.pos;
  if (!plan.counts[plan.order[pos]]) return true; // A reference-only copy inherits all children.
  for (let offset = 0; pos + offset < plan.length; offset++) {
    if (offset && plan.depths[pos + offset] <= plan.depths[pos]) break;
    const i = plan.order[pos + offset],
      j = main.order[at + offset];
    if (j === undefined || plan.counts[i] !== main.counts[j]) return false;
    if (!offset) continue;
    if (!plan.kinds[i] || plan.kinds[i] !== main.kinds[j]) return false;
    if (plan.refs.has(i) && plan.refs.get(i) !== main.ids[j]) return false;
    if (plan.copies.get(i) !== main.copies.get(j)) return false;
  }
  return true;
}
