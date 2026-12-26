import type {
  ImportChunk,
  ImportProgress,
  ImportResult,
  ImportStats,
  LayerRecord,
} from "../shared/messages";
import type { PenpotCell, PenpotShape } from "../shared/penpot";
import { restoreLibrary } from "../shared/transfer";
import { parseHexColor } from "../shared/convert/color";
import { IDENTITY, invert, type Mat3 } from "../shared/convert/matrix";
import { shapeGeometry } from "../shared/convert/transform";
import { WarningCollector } from "../shared/convert/warnings";
import {
  bindDesignTokens,
  ComponentMigration,
  createStyles,
  createVariables,
  reuseComponent,
} from "./libraries";
import { ChangeTracker } from "./changes";
import { createNodeForShape, finishLayout, restoreLayout } from "./shapes";
import { preloadFonts } from "./text";
import { applyInteractions } from "./prototype";
import { Checkpoint } from "./checkpoint";
import { startMeasurement } from "./native";
import { candidate, Subtrees } from "./subtrees";
import { groupIndex, newProfile } from "../shared/performance";

type Parent = BaseNode & ChildrenMixin;
type Start = Extract<ImportChunk, { kind: "start" }>;
interface OpenLayer {
  node: SceneNode;
  parent: Parent;
  inverse: Mat3;
  layout?: PenpotShape;
  mask: boolean;
  cells?: Map<string, PenpotCell>;
  overrides?: readonly SceneNode[];
  child: number;
  expected: number;
}
interface Destination {
  page: PageNode;
  container: PageNode | SectionNode;
  origin?: Mat3;
  early: { index: number; node: SceneNode }[];
  roots: number;
}

export class ImportSession {
  private readonly original = figma.currentPage;
  private readonly checkpoint: Checkpoint;
  private readonly warnings = new WarningCollector();
  private readonly migration = new ComponentMigration(this.warnings);
  private readonly effects = new Map<string, EffectStyle>();
  private readonly changes?: ChangeTracker;
  private trackingPage?: string;
  private focusId?: string;
  private readonly warnedIds = new Map<string, string>();
  private readonly images = new Map<string, string>();
  private readonly components = new Map<string, ComponentNode>();
  private readonly colors = new Map<string, PaintStyle | string>();
  private readonly variables = new Map<string, Variable>();
  private readonly colorVariables = new Map<string, Variable>();
  private readonly templates?: Subtrees;
  private readonly destinations = new Map<string, Destination>();
  private readonly stack: OpenLayer[] = [];
  private readonly targets = new Map<string, string>();
  private readonly reactions: { nodeId: string; shape: PenpotShape }[] = [];
  private readonly ctx;
  private readonly stats: ImportStats = {
    pages: 0,
    nodes: 0,
    textNodes: 0,
    images: 0,
    components: 0,
    variables: 0,
    warnings: 0,
    instances: 0,
    failed: 0,
    restored: 0,
  };
  private phase = "libraries";
  private step?: { current: number; total: number; message: string };
  private page?: PageNode;
  private sourcePage?: string;
  private layerName?: string;
  private base = 0;
  private nextSectionX = 0;
  private createdPages = 0;
  private deadline = Date.now() + 12;
  private readonly metrics = newProfile();
  private sliceStart = Date.now();
  private sliceNodes = 0;
  private lastSave = 0;
  private savedNodes = 0;
  private lastProgress = 0;
  private wake?: () => void;
  private paused = false;
  cancelled = false;

  constructor(
    private readonly start: Start,
    private readonly report: (p: ImportProgress) => void,
  ) {
    startMeasurement(this.metrics.native);
    this.ctx = {
      warnings: this.warnings,
      resolveImage: (id: string) => this.images.get(id) ?? null,
      native: this.metrics.native,
      performanceMode: start.options.performanceMode,
      inspection: start.options.inspection,
      textStyles: new Map<string, TextStyle>(),
      colorStyles: this.colors,
    };
    if (start.options.trackChanges)
      this.changes = new ChangeTracker(start.options);
    this.checkpoint = new Checkpoint(start.key, start.options);
    if (start.options.performanceMode && !this.checkpoint.recovering)
      this.templates = new Subtrees();
  }

  control(action: "pause" | "resume" | "cancel") {
    this.paused = action === "pause";
    if (action === "cancel") this.cancelled = true;
    if (!this.paused) this.wake?.();
  }

  private profile() {
    this.metrics.checkpointWrites = this.checkpoint.writes;
    this.metrics.native.checkpointWrites = this.checkpoint.writes;
    this.metrics.checkpointMs = this.checkpoint.writeMs;
    return this.metrics;
  }

  progress(): ImportProgress {
    return {
      ...this.stats,
      phase: this.phase,
      page: this.sourcePage ?? this.page?.name,
      layer: this.phase === "layers" ? this.layerName : undefined,
      profile: this.profile(),
      warnings: this.warnings.size,
      current: this.stats.nodes,
      total: this.start.total,
      ...this.step,
    };
  }

  private async stage(phase: string, total: number, message: string) {
    this.phase = phase;
    this.step = { current: 0, total, message };
    this.deadline = this.lastProgress = 0;
    await this.yieldIfNeeded();
  }

  private async yieldIfNeeded() {
    const now = Date.now();
    if (now >= this.deadline || this.paused) {
      const fast = this.start.options.performanceMode;
      const nodes = this.stats.nodes;
      // Adjust the work per native turn, never the packet boundaries used for recovery.
      const cost =
        (now - this.sliceStart) / Math.max(1, nodes - this.sliceNodes);
      const budget =
        fast && this.phase === "layers"
          ? Math.min(32, Math.max(12, Math.round(4 * cost)))
          : 12;
      if (
        !fast ||
        this.paused ||
        this.cancelled ||
        now - this.lastSave >= 100 ||
        nodes - this.savedNodes >= 32
      ) {
        this.checkpoint.flush();
        this.lastSave = now;
        this.savedNodes = nodes;
      }
      if (now - this.lastProgress > (fast ? 300 : 150)) {
        this.report(this.progress());
        this.lastProgress = now;
      }
      await new Promise<void>((r) => setTimeout(r, 0));
      while (this.paused)
        await new Promise<void>((r) => {
          this.wake = r;
        });
      this.wake = undefined;
      this.metrics.slices++;
      this.sliceStart = Date.now();
      this.sliceNodes = nodes;
      this.deadline = this.sliceStart + budget;
    }
    if (this.cancelled) throw new Error("Cancelled");
  }

  private async close(depth: number) {
    while (this.stack.length > depth) {
      if (this.step && this.phase === "layout")
        this.step.current = this.step.total - this.stack.length;
      await this.yieldIfNeeded();
      const layer = this.stack.pop()!;
      if (layer.child !== layer.expected)
        throw new Error(`Incomplete subtree: ${layer.node.name}`);
      if (layer.layout) {
        const before = Date.now();
        try {
          finishLayout(layer.node, layer.layout);
          if (layer.layout.appliedTokens && !this.start.options.skipLibraries)
            await bindDesignTokens(
              layer.node,
              layer.layout,
              this.variables,
              this.effects,
              this.warnings,
            );
        } catch (error) {
          this.warnings.add(`Layout: ${String(error)}`, layer.layout);
        }
        this.metrics.layoutMs += Date.now() - before;
      }
    }
    if (this.stack.length !== depth) throw new Error("Invalid traversal depth");
  }

  private async bind(node: SceneNode, shape: PenpotShape) {
    const ref = shape.fills?.length === 1 && shape.fills[0].fillColorRefId;
    const token = shape.appliedTokens?.fill;
    try {
      const fills = token && "fills" in node ? node.fills : undefined;
      if (
        token &&
        fills &&
        fills !== figma.mixed &&
        fills.length === 1 &&
        fills[0].type === "SOLID"
      ) {
        const cached = this.colorVariables.get(token);
        const variable = cached ?? this.variables.get(token);
        if (variable && (cached || variable.resolvedType === "COLOR")) {
          if (this.ctx.performanceMode && !cached)
            this.colorVariables.set(token, variable);
          if ("fills" in node)
            node.fills = [
              figma.variables.setBoundVariableForPaint(
                fills[0],
                "color",
                variable,
              ),
            ];
          return;
        }
        this.warnings.add(`Unresolved fill token ${token}; kept paint`, shape);
      }
      if (ref && "setFillStyleIdAsync" in node && node.type !== "TEXT") {
        const style = this.colors.get(ref);
        if (style)
          await node.setFillStyleIdAsync(
            typeof style === "string" ? style : style.id,
          );
        else
          this.warnings.add(`Unresolved fill style ${ref}; kept paint`, shape);
      }
    } catch (error) {
      this.warnings.add(`Style binding: ${String(error)}`, shape);
    }
  }

  private link(item: LayerRecord, node: SceneNode) {
    const { shape } = item;
    this.focusId ??= node.id;
    if (this.trackingPage) this.changes?.layer(item, node, this.trackingPage);
    if (item.target) this.targets.set(shape.id, node.id);
    if (!this.start.options.skipPrototype && shape.interactions?.length) {
      this.reactions.push({
        nodeId: node.id,
        shape: {
          id: shape.id,
          name: shape.name,
          type: shape.type,
          interactions: shape.interactions,
        },
      });
    }
  }

  private async layer(dest: Destination, item: LayerRecord, offset: number) {
    const { shape, depth, children } = item;
    if (this.stack.length !== depth) await this.close(depth);
    const before = Date.now();
    const outer = this.stack[depth - 1];
    const parent = outer?.parent ?? dest.container;
    const index = outer ? outer.child++ : dest.roots++;
    const geo = shapeGeometry(shape, outer ? outer.inverse : dest.origin);
    const restored = this.checkpoint.recovering
      ? await this.checkpoint.lookup(offset, parent)
      : undefined;
    const inherited = outer?.overrides?.[index];
    if (outer?.overrides && !inherited)
      throw new Error(`Native instance structure changed at ${shape.name}`);
    let node: SceneNode;
    const warnStart = this.warnings.warnings.length;
    const reused =
      !inherited && item.main && this.ctx.inspection?.components
        ? await reuseComponent(item.main, this.ctx.inspection, this.warnings)
        : undefined;
    if (reused && item.main) {
      this.components.set(item.main, reused);
      this.components.set(shape.id, reused);
    }
    let failed = !!shape.importError || this.checkpoint.failed(offset);
    if (shape.importError) this.warnings.add(shape.importError, shape);
    if (restored) {
      this.stats.restored++;
      node = restored;
      if (failed && !shape.importError)
        this.warnings.add("Recovered a previously failed layer", shape);
    } else {
      let existing = inherited;
      try {
        if (!existing && item.main)
          existing = reused ? reused.createInstance() : figma.createComponent();
        if (!existing && item.instance) {
          const main = this.components.get(item.instance);
          if (main && !this.stack.some((s) => s.node.id === main.id))
            existing = main.createInstance();
          else
            this.warnings.add(
              "Missing or recursive component; kept editable layers",
              shape,
            );
        }
        node = await createNodeForShape(
          shape,
          this.ctx,
          parent,
          geo,
          !!children,
          existing,
        );
      } catch (error) {
        failed = true;
        this.warnings.add(
          `Failed to import "${shape.name}": ${String(error)}`,
          shape,
        );
        if (inherited) node = inherited;
        else {
          existing?.remove();
          node = await createNodeForShape(
            { ...shape, type: "group" },
            this.ctx,
            parent,
            geo,
            !!children,
          );
        }
      }
      if (item.main && this.ctx.inspection?.components?.[item.main]?.name)
        node.name = this.ctx.inspection.components[item.main].name!;
      if (
        !this.start.options.skipLibraries &&
        shape.appliedTokens &&
        shape.layout !== "flex"
      )
        await bindDesignTokens(
          node,
          shape,
          this.variables,
          this.effects,
          this.warnings,
        );
      this.checkpoint.record(node, failed);
      if (!this.start.options.skipLibraries) {
        if (shape.appliedTokens?.fill || shape.fills?.[0]?.fillColorRefId)
          await this.bind(node, shape);
        const ref = shape.strokes?.length === 1 && shape.strokes[0].strokeColorRefId;
        if (ref && !shape.appliedTokens?.strokeColor && "setStrokeStyleIdAsync" in node) {
          const style = this.colors.get(ref);
          if (!style) this.warnings.add(`Unresolved stroke style ${ref}; kept paint`, shape);
          else try {
            await node.setStrokeStyleIdAsync(typeof style === "string" ? style : style.id);
          } catch (error) {
            this.warnings.add(`Stroke style binding: ${String(error)}`, shape);
          }
        }
      }
    }
    const defer = restored
      ? restoreLayout(node, parent, shape, geo)
      : shape.layout === "flex";
    if (failed) this.stats.failed++;
    if (
      item.early !== undefined &&
      (!restored || node.parent?.type !== "COMPONENT_SET")
    )
      dest.early.push({ index: item.early, node });
    if (this.warnings.warnings.length > warnStart)
      this.warnedIds.set(shape.id, node.id);
    const nodeType = node.type;
    if (nodeType === "COMPONENT") {
      this.migration.record(shape, node);
      this.stats.components++;
      this.components.set(shape.id, node);
      if (item.main) this.components.set(item.main, node);
    }
    if (nodeType === "INSTANCE") this.stats.instances++;
    if (nodeType === "TEXT") this.stats.textNodes++;
    this.link(item, node);
    if (outer) {
      const cell = outer.cells?.get(shape.id);
      try {
        if (outer.mask && index === 0 && "isMask" in node) node.isMask = true;
        if (cell && "setGridChildPosition" in node) {
          node.setGridChildPosition(cell.row - 1, cell.column - 1);
          node.gridRowSpan = cell.rowSpan;
          node.gridColumnSpan = cell.columnSpan;
        }
      } catch (error) {
        this.warnings.add(`Child layout: ${String(error)}`, shape);
      }
    }
    if (children || shape.layout === "flex") {
      let cells: Map<string, PenpotCell> | undefined;
      if (
        shape.layoutGridCells &&
        "layoutMode" in node &&
        node.layoutMode === "GRID"
      ) {
        cells = new Map();
        for (const cell of Object.values(shape.layoutGridCells))
          cells.set(cell.shapes[0], cell);
      }
      if (children && !("appendChild" in node))
        this.warnings.add(
          "Non-container children moved to nearest container",
          shape,
        );
      this.stack.push({
        node,
        parent: "appendChild" in node ? node : parent,
        inverse:
          "appendChild" in node
            ? (invert(geo.world) ?? IDENTITY)
            : (outer?.inverse ?? IDENTITY),
        layout: defer ? shape : undefined,
        mask: !!shape.maskedGroup,
        cells,
        child: 0,
        expected: children,
        overrides:
          (inherited || nodeType === "INSTANCE") && "children" in node
            ? node.children
            : undefined,
      });
    }
    this.stats.nodes++;
    const group = groupIndex(shape);
    this.metrics.completed[group]++;
    this.metrics.layerMs[group] += Date.now() - before;
    return node;
  }

  async consume(chunk: Exclude<ImportChunk, Start>) {
    await this.yieldIfNeeded();
    switch (chunk.kind) {
      case "library": {
        const file = restoreLibrary(chunk.library);
        this.colorVariables.clear();
        const vars = await createVariables(
          file,
          this.warnings,
          this.ctx.inspection,
        );
        this.changes?.library(chunk.library, vars);
        this.stats.variables += vars.size;
        for (const [path, variable] of vars) {
          this.variables.set(path, variable);
          this.variables.set(path.slice(path.indexOf(".") + 1), variable);
          this.variables.set(variable.name.replace(/\//g, "."), variable);
        }
        const styles = await createStyles(
          file,
          this.warnings,
          this.ctx.resolveImage,
          this.ctx.inspection,
        );
        for (const [id, style] of styles.text)
          this.ctx.textStyles.set(id, style);
        for (const [id, style] of styles.effect) this.effects.set(id, style);
        for (const [id, style] of styles.color)
          this.colors.set(id, this.ctx.performanceMode ? style.id : style);
        break;
      }
      case "page": {
        const meta = chunk.page;
        const mode = chunk.dependency
          ? "sections"
          : (this.start.options.destination ?? "pages");
        const page = await this.checkpoint.page(meta.id, () => {
          if (mode !== "pages") return this.original;
          let created: PageNode;
          try {
            created = figma.createPage();
          } catch (err) {
            if (
              !/starter plan|page limit|limited to .*pages/i.test(String(err))
            )
              throw err;
            throw new Error(
              `Figma page limit: ${this.createdPages} new pages created in this run; ${this.stats.nodes} layers processed and ${this.stats.variables} variables prepared. Partial work was kept. Use sections to import without creating pages. (${String(err)})`,
            );
          }
          this.createdPages++;
          created.name = meta.name;
          const bg = parseHexColor(meta.background);
          if (bg)
            created.backgrounds = [
              {
                type: "SOLID",
                color: { r: bg.r, g: bg.g, b: bg.b },
                opacity: bg.a,
              },
            ];
          return created;
        });
        if (!this.destinations.size && mode === "current")
          this.base = this.checkpoint.base(page);
        let container: SectionNode | PageNode = page,
          origin: Mat3 | undefined;
        if (mode === "sections") {
          const b = chunk.bounds ?? { left: 0, top: 0, right: 0, bottom: 0 };
          const padding = 64;
          origin = { ...IDENTITY, e: padding - b.left, f: padding - b.top };
          container = await this.checkpoint.section(meta.id, page, () => {
            if (!this.destinations.size || chunk.dependency)
              for (const child of page.children) {
                const box = child.absoluteBoundingBox;
                if (box)
                  this.nextSectionX = Math.max(
                    this.nextSectionX,
                    box.x + box.width + padding,
                  );
              }
            const section = figma.createSection();
            section.name = meta.name;
            section.resizeWithoutConstraints(
              b.right - b.left + padding * 2,
              b.bottom - b.top + padding * 2,
            );
            section.x = this.nextSectionX;
            section.y = 0;
            const bg = parseHexColor(meta.background);
            if (bg)
              section.fills = [
                {
                  type: "SOLID",
                  color: { r: bg.r, g: bg.g, b: bg.b },
                  opacity: bg.a,
                },
              ];
            return section;
          });
          this.nextSectionX = container.x + container.width + padding;
        }
        this.destinations.set(meta.id, {
          page,
          container,
          origin,
          early: [],
          roots: 0,
        });
        if (!chunk.dependency) this.changes?.page(meta.id, container, origin);
        this.stats.pages++;
        break;
      }
      case "warnings":
        this.warnings.merge(chunk.warnings, chunk.count);
        break;
      case "media": {
        const entry = chunk.entry;
        try {
          const hash = figma.createImage(entry.bytes).hash;
          this.changes?.media(entry);
          for (const id of entry.ids) this.images.set(id, hash);
          this.stats.images++;
        } catch (error) {
          this.warnings.add(
            `Failed to register image ${entry.name ?? entry.ids[0]}: ${String(error)}`,
          );
        }
        break;
      }
      case "layers": {
        this.phase = "layers";
        const dest = this.destinations.get(chunk.pageId);
        if (!dest) throw new Error(`Unknown destination ${chunk.pageId}`);
        this.sourcePage = dest.container.name;
        this.trackingPage =
          chunk.dependency || chunk.pageId.startsWith("dependencies:")
            ? undefined
            : chunk.pageId;
        if (this.page !== dest.page) {
          await this.close(0);
          this.page = dest.page;
          if (figma.currentPage.id !== this.page.id) {
            await this.stage("page", 0, `Opening ${this.page.name}…`);
            await figma.setCurrentPageAsync(this.page);
          }
        }
        this.checkpoint.begin();
        this.metrics.batches++;
        if (chunk.records.some((r) => r.shape.type === "text")) {
          this.phase = "fonts";
          this.step = {
            current: this.stats.nodes,
            total: this.start.total,
            message: `Loading fonts for ${dest.page.name}…`,
          };
          const before = Date.now();
          if (
            !this.start.options.performanceMode ||
            before - this.lastProgress >= 300
          ) {
            this.report(this.progress());
            this.lastProgress = before;
          }
          await preloadFonts(
            chunk.records.map((r) => r.shape),
            this.ctx,
          );
          this.metrics.fontMs += Date.now() - before;
        }
        this.phase = "layers";
        this.step = undefined;
        try {
          const records = chunk.records;
          for (let i = 0; i < records.length; i++) {
            await this.yieldIfNeeded();
            this.layerName = records[i].shape.name;
            const tree = this.templates && candidate(records, i);
            if (!tree) {
              await this.layer(dest, records[i], i);
              continue;
            }
            await this.close(0);
            const before = Date.now();
            const nodes = this.templates!.clone(
              tree,
              records,
              i,
              dest.container,
              dest.origin,
            );
            if (nodes) {
              // A clone appears atomically. Record every descendant before yielding.
              dest.roots++;
              for (let j = 0; j < nodes.length; j++) {
                this.checkpoint.record(nodes[j], false);
                this.link(records[i + j], nodes[j]);
              }
              this.stats.nodes += nodes.length;
              this.metrics.completed[0] += nodes.length;
              this.metrics.layerMs[0] += Date.now() - before;
            } else {
              const warnings = this.warnings.size;
              const root = await this.layer(dest, records[i], i);
              for (let j = 1; j < tree.count; j++) {
                await this.yieldIfNeeded();
                this.layerName = records[i + j].shape.name;
                await this.layer(dest, records[i + j], i + j);
              }
              if (this.warnings.size === warnings)
                this.templates!.remember(tree, root);
            }
            i += tree.count - 1;
            this.layerName = records[i].shape.name;
          }
        } finally {
          this.checkpoint.flush();
        }
        break;
      }
      case "finish": {
        await this.stage(
          "layout",
          this.stack.length,
          "Finishing open containers…",
        );
        await this.close(0);
        this.sourcePage = undefined;
        let moves = 0;
        for (const dest of this.destinations.values())
          moves += dest.early.length * 2;
        if (moves) await this.stage("order", moves, "Restoring layer order…");
        let base = this.base;
        // Normalize even partially reordered pages before restoring source order.
        for (const dest of this.destinations.values())
          if (dest.early.length) {
            this.page = dest.page;
            await dest.page.loadAsync();
            for (const { node } of dest.early) {
              await this.yieldIfNeeded();
              dest.container.appendChild(node);
              this.step!.current++;
            }
          }
        for (const dest of this.destinations.values()) {
          if (
            this.start.options.destination !== "current" ||
            dest.container.type === "SECTION"
          )
            base = 0;
          for (const { index, node } of dest.early.sort(
            (a, b) => a.index - b.index,
          )) {
            await this.yieldIfNeeded();
            this.page = dest.page;
            dest.container.insertChild(base + index, node);
            this.step!.current++;
          }
          base += dest.roots;
        }
        this.page = undefined;
        await this.migration.finish(() => this.yieldIfNeeded());
        if (this.reactions.length)
          await this.stage(
            "prototype",
            this.reactions.length,
            "Linking prototype interactions…",
          );
        for (const { nodeId, shape } of this.reactions) {
          await this.yieldIfNeeded();
          const node = await figma.getNodeByIdAsync(nodeId);
          if (node && "reactions" in node)
            await applyInteractions(node as SceneNode, shape, {
              warnings: this.warnings,
              nodeIdByShapeId: this.targets,
            });
          else this.warnings.add("Prototype source unavailable", shape);
          this.step!.current++;
        }
        if (this.changes && !this.stats.failed) {
          await this.stage(
            "tracking",
            this.stats.nodes,
            "Saving update fingerprints…",
          );
          await this.changes.finish(this.warnings, async (current) => {
            this.step!.current = current;
            await this.yieldIfNeeded();
          });
        }
        await this.stage("done", 0, "Preparing import summary…");
      }
    }
  }

  result(): ImportResult {
    this.checkpoint.flush();
    const { stats, start } = this;
    stats.warnings = this.warnings.size;
    const success =
      !this.cancelled &&
      stats.nodes === start.total &&
      stats.pages === start.pages &&
      !stats.failed;
    const message =
      `${this.cancelled ? "Cancelled" : "Imported"} ${stats.nodes}/${start.total} layers across ${stats.pages} ${stats.pages === 1 ? "page" : "pages"} · ${stats.instances} ${stats.instances === 1 ? "instance" : "instances"} · ${stats.warnings} ${stats.warnings === 1 ? "warning" : "warnings"}` +
      (stats.failed ? `; ${stats.failed} failed` : "") +
      (stats.restored ? `; ${stats.restored} recovered` : "");
    return {
      type: "result",
      success,
      message,
      focusId: this.focusId,
      warnings: this.warnings.warnings.map((w) => ({
        ...w,
        nodeId:
          w.nodeId ?? (w.shapeId ? this.warnedIds.get(w.shapeId) : undefined),
      })),
      stats,
      profile: this.profile(),
    };
  }
}
