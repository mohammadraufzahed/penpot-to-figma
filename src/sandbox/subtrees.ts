import type { LayerRecord } from "../shared/messages";
import { shapeGeometry } from "../shared/convert/transform";
import type { Mat3 } from "../shared/convert/matrix";

interface Candidate {
  key: string;
  count: number;
  names: string[];
  x: number;
  y: number;
}

// Only whole, independent trees in one checkpoint packet. Ignore source identity,
// translations and names, but compare all other properties, not a lossy hash.
export function candidate(
  records: LayerRecord[],
  start: number,
): Candidate | undefined {
  const root = records[start];
  if (root.depth || !root.children || root.early !== undefined) return;
  const names: string[] = [];
  const parts: string[] = [];
  let pending = 1,
    x = 0,
    y = 0,
    bytes = 0;
  for (let i = start; pending; i++) {
    const item = records[i];
    if (!item || (i !== start && !item.depth) || item.main || item.instance)
      return;
    const s = item.shape;
    if (
      s.type !== "frame" &&
      s.type !== "group" &&
      s.type !== "rect" &&
      s.type !== "circle"
    )
      return;
    if (item.children && s.type !== "frame" && s.type !== "group") return;
    if (
      s.componentId ||
      s.mainInstance ||
      s.shapeRef ||
      s.importError ||
      s.svgAttrs ||
      "svgDefs" in s ||
      s.layout ||
      s.maskedGroup ||
      s.appliedTokens ||
      s.pluginData
    )
      return;
    const geo = shapeGeometry(s);
    const m = geo.world;
    if (
      m.a !== 1 ||
      m.d !== 1 ||
      m.b ||
      m.c ||
      !Number.isFinite(m.e) ||
      !Number.isFinite(m.f)
    )
      return;
    if (i === start) {
      x = m.e;
      y = m.f;
    }
    const {
      id,
      parentId,
      frameId,
      pageId,
      name,
      shapes,
      selrect,
      points,
      transform,
      transformInverse,
      interactions,
      x: sx,
      y: sy,
      ...style
    } = s;
    const part = JSON.stringify([
      item.depth,
      item.children,
      m.e - x,
      m.f - y,
      geo.width,
      geo.height,
      style,
    ]);
    bytes += part.length;
    if (bytes > 32768) return;
    parts.push(part);
    names.push(name ?? s.type);
    pending += item.children - 1;
  }
  return { key: parts.join("\n"), count: parts.length, names, x, y };
}

type Template = { root: FrameNode; names: string[] };
export class Subtrees {
  private readonly cache = new Map<string, Template>();

  remember(tree: Candidate, root: SceneNode) {
    if (root.type !== "FRAME") return;
    if (this.cache.size >= 64)
      this.cache.delete(this.cache.keys().next().value!);
    this.cache.set(tree.key, { root, names: tree.names });
  }

  clone(
    tree: Candidate,
    records: LayerRecord[],
    start: number,
    parent: PageNode | SectionNode,
    origin?: Mat3,
  ) {
    const template = this.cache.get(tree.key);
    if (!template || template.root.parent?.id !== parent.id) return;
    let copy: FrameNode | undefined;
    try {
      copy = template.root.clone();
      parent.appendChild(copy);
      const nodes: SceneNode[] = [];
      const stack: SceneNode[] = [copy];
      while (stack.length) {
        const node = stack.pop()!;
        const i = nodes.length;
        const record = records[start + i];
        const kind = record.shape.type;
        const expected =
          kind === "rect"
            ? "RECTANGLE"
            : kind === "circle"
              ? "ELLIPSE"
              : "FRAME";
        if (node.type !== expected) throw new Error("Unexpected cloned node");
        const children = "children" in node ? node.children : undefined;
        if ((children?.length ?? 0) !== record.children)
          throw new Error("Unexpected cloned structure");
        if (children)
          for (let j = children.length - 1; j >= 0; j--)
            stack.push(children[j]);
        if (tree.names[i] !== template.names[i]) node.name = tree.names[i];
        nodes.push(node);
      }
      if (nodes.length !== tree.count) throw new Error("Incomplete clone");
      copy.x = tree.x + (origin?.e ?? 0);
      copy.y = tree.y + (origin?.f ?? 0);
      return nodes;
    } catch {
      // Nothing has been checkpointed. Remove the speculative clone before falling back.
      copy?.remove();
      this.cache.delete(tree.key);
    }
  }
}
