import type { ImportOptions } from "../shared/messages";
import { readData, shortKey, writeData } from "./pluginData";

// Separate keys keep every write well below Figma's 100 kB plugin-data limit.
// Store only native IDs, never paints, content, instance subtrees or binary data.
export class Checkpoint {
  private run = "";
  private batch = 0;
  private saved = 0;
  private ids: string[] = [];
  private dirty = false;
  writes = 0;
  writeMs = 0;
  private readonly root = figma.root;
  private readonly key: string;
  readonly recovering: boolean;

  constructor(source: string, options: ImportOptions) {
    const destination =
      options.destination === "sections"
        ? `sections:${figma.currentPage.id}`
        : options.destination !== "current";
    const identity = JSON.stringify([
      3,
      source,
      destination,
      !!options.skipLibraries,
      !!options.skipPrototype,
      options.pageNumbers ?? options.fromPage,
      options.toPage,
      options.fromRoot,
      options.toRoot,
    ]);
    const rawKey = `penpot:${identity}`;
    this.key = shortKey(rawKey);
    const saved = options.resume !== false && this.root?.getPluginData(this.key);
    const previous = saved && this.key !== rawKey && readData(this.root, `${this.key}:identity`) !== identity
      ? undefined : saved;
    this.recovering = !!previous;
    this.run =
      previous || `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    if (!previous && this.root) {
      if (this.key !== rawKey) writeData(this.root, `${this.key}:identity`, identity);
      this.root.setPluginData(this.key, this.run);
    }
  }

  private field(suffix: string) {
    return shortKey(`pp:${this.run}:${suffix}`);
  }

  async page(id: string, create: () => PageNode): Promise<PageNode> {
    const key = this.field(`page:${id}`);
    const previous = this.recovering && this.root.getPluginData(key);
    if (previous) {
      const page = await figma.getNodeByIdAsync(previous);
      if (page?.type !== "PAGE")
        throw new Error(
          "Checkpoint page was removed. Restore it or start a fresh import.",
        );
      return page;
    }
    const page = create();
    this.root?.setPluginData(key, page.id);
    return page;
  }

  async section(
    id: string,
    page: PageNode,
    create: () => SectionNode,
  ): Promise<SectionNode> {
    const key = this.field(`section:${id}`);
    const saved = this.recovering && this.root.getPluginData(key);
    if (saved) {
      const node = await figma.getNodeByIdAsync(saved);
      if (node?.type !== "SECTION" || node.parent?.id !== page.id)
        throw new Error(
          "Checkpoint section removed or moved. Restore it before resuming.",
        );
      return node;
    }
    const section = create();
    this.root.setPluginData(key, section.id);
    return section;
  }

  base(page: PageNode): number {
    const key = this.field(`base:${page.id}`);
    const saved = this.root?.getPluginData(key);
    if (saved) return Number(saved);
    const start = page.children.length;
    this.root?.setPluginData(key, String(start));
    return start;
  }

  begin() {
    this.flush();
    this.batch++;
    const data =
      this.recovering &&
      readData(this.root, this.field(String(this.batch)));
    this.ids = data ? JSON.parse(data) : [];
    this.saved = this.ids.length;
  }

  async lookup(
    offset: number,
    parent: BaseNode,
  ): Promise<SceneNode | undefined> {
    if (offset >= this.saved) return;
    const node = await figma.getNodeByIdAsync(
      this.ids[offset].replace(/^!/, ""),
    );
    const owner = node?.parent;
    const variant =
      node?.type === "COMPONENT" &&
      owner?.type === "COMPONENT_SET" &&
      owner.parent?.id === parent.id &&
      owner.getPluginData("penpot:variants") === "1";
    if (
      !node ||
      (!variant && owner?.id !== parent.id) ||
      node.type === "PAGE" ||
      node.type === "DOCUMENT"
    ) {
      throw new Error(
        "Checkpoint layer was removed or moved. Restore it or start a fresh import.",
      );
    }
    return node as SceneNode;
  }

  record(node: SceneNode, failed: boolean) {
    this.ids.push((failed ? "!" : "") + node.id);
    this.dirty = true;
  }

  failed(offset: number) {
    return this.ids[offset]?.startsWith("!");
  }

  flush() {
    if (!this.dirty) return;
    const start = Date.now();
    if (this.root) writeData(this.root, this.field(String(this.batch)), JSON.stringify(this.ids), !this.saved);
    this.writes++;
    this.writeMs += Date.now() - start;
    this.dirty = false;
  }
}
