import type { ImportChunk, ImportProgress, ImportResult, ImportStats, LayerRecord } from '../shared/messages';
import type { PenpotCell, PenpotShape } from '../shared/penpot';
import { restoreLibrary } from '../shared/transfer';
import { parseHexColor } from '../shared/convert/color';
import { IDENTITY, invert, type Mat3 } from '../shared/convert/matrix';
import { shapeGeometry } from '../shared/convert/transform';
import { WarningCollector } from '../shared/convert/warnings';
import { createStyles, createVariables } from './libraries';
import { createNodeForShape, finishLayout, restoreLayout } from './shapes';
import { preloadFonts } from './text';
import { applyInteractions } from './prototype';
import { Checkpoint } from './checkpoint';

type Parent = BaseNode & ChildrenMixin;
type Start = Extract<ImportChunk, { kind: 'start' }>;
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
  private readonly images = new Map<string, string>();
  private readonly components = new Map<string, ComponentNode>();
  private readonly colors = new Map<string, PaintStyle>();
  private readonly variables = new Map<string, Variable>();
  private readonly destinations = new Map<string, Destination>();
  private readonly stack: OpenLayer[] = [];
  private readonly targets = new Map<string, string>();
  private readonly reactions: { nodeId: string; shape: PenpotShape }[] = [];
  private readonly ctx = { warnings: this.warnings, resolveImage: (id: string) => this.images.get(id) ?? null };
  private readonly stats: ImportStats = { pages: 0, nodes: 0, textNodes: 0, images: 0, components: 0, variables: 0, warnings: 0, instances: 0, failed: 0, restored: 0 };
  private phase = 'libraries';
  private step?: { current: number; total: number; message: string };
  private page?: PageNode;
  private sourcePage?: string;
  private layerName?: string;
  private base = 0;
  private nextSectionX = 0;
  private createdPages = 0;
  private deadline = Date.now() + 12;
  private lastProgress = 0;
  private wake?: () => void;
  private paused = false;
  cancelled = false;

  constructor(private readonly start: Start, private readonly report: (p: ImportProgress) => void) {
    this.checkpoint = new Checkpoint(start.key, start.options);
  }

  control(action: 'pause' | 'resume' | 'cancel') {
    this.paused = action === 'pause';
    if (action === 'cancel') this.cancelled = true;
    if (!this.paused) this.wake?.();
  }

  progress(): ImportProgress {
    return { ...this.stats, phase: this.phase, page: this.sourcePage ?? this.page?.name, layer: this.phase === 'layers' ? this.layerName : undefined,
      warnings: this.warnings.size, current: this.stats.nodes, total: this.start.total, ...this.step };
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
      this.checkpoint.flush();
      if (now - this.lastProgress > 150) { this.report(this.progress()); this.lastProgress = now; }
      await new Promise<void>(r => setTimeout(r, 0));
      while (this.paused) await new Promise<void>(r => { this.wake = r; });
      this.wake = undefined;
      this.deadline = Date.now() + 12;
    }
    if (this.cancelled) throw new Error('Cancelled');
  }

  private async close(depth: number) {
    while (this.stack.length > depth) {
      if (this.step && this.phase === 'layout') this.step.current = this.step.total - this.stack.length;
      await this.yieldIfNeeded();
      const layer = this.stack.pop()!;
      if (layer.child !== layer.expected) throw new Error(`Incomplete subtree: ${layer.node.name}`);
      if (layer.layout) {
        try { finishLayout(layer.node, layer.layout); }
        catch (error) { this.warnings.add(`Layout: ${String(error)}`, layer.layout); }
      }
    }
    if (this.stack.length !== depth) throw new Error('Invalid traversal depth');
  }

  private async bind(node: SceneNode, shape: PenpotShape) {
    const ref = shape.fills?.length === 1 && shape.fills[0].fillColorRefId;
    const token = shape.appliedTokens?.fill;
    try {
      if (token && 'fills' in node && node.fills !== figma.mixed && node.fills.length === 1 && node.fills[0].type === 'SOLID') {
        const variable = this.variables.get(token);
        if (variable?.resolvedType === 'COLOR') {
          node.fills = [figma.variables.setBoundVariableForPaint(node.fills[0], 'color', variable)];
          return;
        }
        this.warnings.add(`Unresolved fill token ${token}; kept paint`, shape);
      }
      if (ref && 'setFillStyleIdAsync' in node && node.type !== 'TEXT') {
        const style = this.colors.get(ref);
        if (style) await node.setFillStyleIdAsync(style.id);
        else this.warnings.add(`Unresolved fill style ${ref}; kept paint`, shape);
      }
    } catch (error) { this.warnings.add(`Style binding: ${String(error)}`, shape); }
  }

  private async layer(dest: Destination, item: LayerRecord, offset: number) {
    const { shape, depth, children } = item;
    if (this.stack.length !== depth) await this.close(depth);
    const outer = this.stack[depth - 1];
    const parent = outer?.parent ?? dest.container;
    const index = outer ? outer.child++ : dest.roots++;
    const geo = shapeGeometry(shape, outer ? outer.inverse : dest.origin);
    const restored = await this.checkpoint.lookup(offset, parent);
    const inherited = outer?.overrides?.[index];
    if (outer?.overrides && !inherited) throw new Error(`Native instance structure changed at ${shape.name}`);
    let node: SceneNode;
    let failed = !!shape.importError || this.checkpoint.failed(offset);
    if (shape.importError) this.warnings.add(shape.importError, shape);
    if (restored) {
      this.stats.restored++;
      node = restored;
      if (failed && !shape.importError) this.warnings.add('Recovered a previously failed layer', shape);
    } else {
      let existing = inherited;
      try {
        if (!existing && item.main) existing = figma.createComponent();
        if (!existing && item.instance) {
          const main = this.components.get(item.instance);
          if (main && !this.stack.some(s => s.node.id === main.id)) existing = main.createInstance();
          else this.warnings.add('Missing or recursive component; kept editable layers', shape);
        }
        node = await createNodeForShape(shape, this.ctx, parent, geo, !!children, existing);
      } catch (error) {
        failed = true;
        this.warnings.add(`Failed to import "${shape.name}": ${String(error)}`, shape);
        if (inherited) node = inherited;
        else {
          existing?.remove();
          node = await createNodeForShape({ ...shape, type: 'group' }, this.ctx, parent, geo, !!children);
        }
      }
      this.checkpoint.record(node, failed);
      if (!this.start.options.skipLibraries && (shape.appliedTokens?.fill || shape.fills?.[0]?.fillColorRefId)) await this.bind(node, shape);
    }
    const defer = restored ? restoreLayout(node, parent, shape, geo) : shape.layout === 'flex';
    if (failed) this.stats.failed++;
    if (item.early !== undefined) dest.early.push({ index: item.early, node });
    if (node.type === 'COMPONENT') {
      this.stats.components++;
      this.components.set(shape.id, node);
      if (item.main) this.components.set(item.main, node);
    }
    if (node.type === 'INSTANCE') this.stats.instances++;
    if (node.type === 'TEXT') this.stats.textNodes++;
    if (item.target) this.targets.set(shape.id, node.id);
    if (!this.start.options.skipPrototype && shape.interactions?.length) {
      this.reactions.push({ nodeId: node.id, shape: { id: shape.id, name: shape.name, type: shape.type, interactions: shape.interactions } });
    }
    if (outer) {
      const cell = outer.cells?.get(shape.id);
      try {
        if (outer.mask && index === 0 && 'isMask' in node) node.isMask = true;
        if (cell && 'setGridChildPosition' in node) {
          node.setGridChildPosition(cell.row - 1, cell.column - 1);
          node.gridRowSpan = cell.rowSpan;
          node.gridColumnSpan = cell.columnSpan;
        }
      } catch (error) { this.warnings.add(`Child layout: ${String(error)}`, shape); }
    }
    if (children || shape.layout === 'flex') {
      let cells: Map<string, PenpotCell> | undefined;
      if (shape.layoutGridCells && 'layoutMode' in node && node.layoutMode === 'GRID') {
        cells = new Map();
        for (const cell of Object.values(shape.layoutGridCells)) cells.set(cell.shapes[0], cell);
      }
      if (children && !('appendChild' in node)) this.warnings.add('Non-container children moved to nearest container', shape);
      this.stack.push({ node, parent: 'appendChild' in node ? node : parent, inverse: 'appendChild' in node ? invert(geo.world) ?? IDENTITY : outer?.inverse ?? IDENTITY,
        layout: defer ? shape : undefined, mask: !!shape.maskedGroup, cells, child: 0, expected: children,
        overrides: (inherited || node.type === 'INSTANCE') && 'children' in node ? node.children : undefined });
    }
    this.stats.nodes++;
  }

  async consume(chunk: Exclude<ImportChunk, Start>) {
    await this.yieldIfNeeded();
    switch (chunk.kind) {
      case 'library': {
        const file = restoreLibrary(chunk.library);
        const vars = await createVariables(file, this.warnings);
        this.stats.variables += vars.size;
        for (const [path, variable] of vars) {
          this.variables.set(path, variable);
          this.variables.set(variable.name.replace(/\//g, '.'), variable);
        }
        const styles = await createStyles(file, this.warnings, this.ctx.resolveImage);
        for (const [id, style] of styles.color) this.colors.set(id, style);
        break;
      }
      case 'page': {
        const meta = chunk.page;
        const mode = this.start.options.destination ?? 'pages';
        const page = await this.checkpoint.page(meta.id, () => {
          if (mode !== 'pages') return this.original;
          let created: PageNode;
          try { created = figma.createPage(); }
          catch (err) {
            if (!/starter plan|page limit|limited to .*pages/i.test(String(err))) throw err;
            throw new Error(`Figma page limit: ${this.createdPages} new pages created in this run; ${this.stats.nodes} layers processed and ${this.stats.variables} variables prepared. Partial work was kept. Use sections to import without creating pages. (${String(err)})`);
          }
          this.createdPages++;
          created.name = meta.name;
          const bg = parseHexColor(meta.background);
          if (bg) created.backgrounds = [{ type: 'SOLID', color: { r: bg.r, g: bg.g, b: bg.b }, opacity: bg.a }];
          return created;
        });
        if (!this.destinations.size && mode === 'current') this.base = this.checkpoint.base(page);
        let container: SectionNode | PageNode = page, origin: Mat3 | undefined;
        if (mode === 'sections') {
          const b = chunk.bounds ?? { left: 0, top: 0, right: 0, bottom: 0 };
          const padding = 64;
          origin = { ...IDENTITY, e: padding - b.left, f: padding - b.top };
          container = await this.checkpoint.section(meta.id, page, () => {
            if (!this.destinations.size) for (const child of page.children) {
              const box = child.absoluteBoundingBox;
              if (box) this.nextSectionX = Math.max(this.nextSectionX, box.x + box.width + padding);
            }
            const section = figma.createSection();
            section.name = meta.name;
            section.resizeWithoutConstraints(b.right - b.left + padding * 2, b.bottom - b.top + padding * 2);
            section.x = this.nextSectionX;
            section.y = 0;
            const bg = parseHexColor(meta.background);
            if (bg) section.fills = [{ type: 'SOLID', color: { r: bg.r, g: bg.g, b: bg.b }, opacity: bg.a }];
            return section;
          });
          this.nextSectionX = container.x + container.width + padding;
        }
        this.destinations.set(meta.id, { page, container, origin, early: [], roots: 0 });
        this.stats.pages++;
        break;
      }
      case 'warnings': this.warnings.merge(chunk.warnings, chunk.count); break;
      case 'media': {
        const entry = chunk.entry;
        try {
          const hash = figma.createImage(entry.bytes).hash;
          for (const id of entry.ids) this.images.set(id, hash);
          this.stats.images++;
        } catch (error) { this.warnings.add(`Failed to register image ${entry.name ?? entry.ids[0]}: ${String(error)}`); }
        break;
      }
      case 'layers': {
        this.phase = 'layers';
        const dest = this.destinations.get(chunk.pageId);
        if (!dest) throw new Error(`Unknown destination ${chunk.pageId}`);
        this.sourcePage = dest.container.name;
        if (this.page !== dest.page) {
          await this.close(0);
          this.page = dest.page;
          if (figma.currentPage.id !== this.page.id) {
            await this.stage('page', 0, `Opening ${this.page.name}…`);
            await figma.setCurrentPageAsync(this.page);
          }
        }
        this.checkpoint.begin();
        if (chunk.records.some(r => r.shape.type === 'text')) {
          this.phase = 'fonts';
          this.step = { current: this.stats.nodes, total: this.start.total, message: `Loading fonts for ${dest.page.name}…` };
          this.report(this.progress());
          await preloadFonts(chunk.records.map(r => r.shape), this.ctx);
        }
        this.phase = 'layers';
        this.step = undefined;
        try {
          for (let i = 0; i < chunk.records.length; i++) {
            await this.yieldIfNeeded();
            this.layerName = chunk.records[i].shape.name;
            await this.layer(dest, chunk.records[i], i);
          }
        } finally { this.checkpoint.flush(); }
        break;
      }
      case 'finish': {
        await this.stage('layout', this.stack.length, 'Finishing open containers…');
        await this.close(0);
        this.sourcePage = undefined;
        let moves = 0;
        for (const dest of this.destinations.values()) moves += dest.early.length * 2;
        if (moves) await this.stage('order', moves, 'Restoring layer order…');
        let base = this.base;
        // Normalize even partially reordered pages before restoring source order.
        for (const dest of this.destinations.values()) if (dest.early.length) {
          this.page = dest.page;
          await dest.page.loadAsync();
          for (const { node } of dest.early) {
            await this.yieldIfNeeded();
            dest.container.appendChild(node);
            this.step!.current++;
          }
        }
        for (const dest of this.destinations.values()) {
          if (this.start.options.destination !== 'current') base = 0;
          for (const { index, node } of dest.early.sort((a, b) => a.index - b.index)) {
            await this.yieldIfNeeded();
            this.page = dest.page;
            dest.container.insertChild(base + index, node);
            this.step!.current++;
          }
          base += dest.roots;
        }
        this.page = undefined;
        if (this.reactions.length) await this.stage('prototype', this.reactions.length, 'Linking prototype interactions…');
        for (const { nodeId, shape } of this.reactions) {
          await this.yieldIfNeeded();
          const node = await figma.getNodeByIdAsync(nodeId);
          if (node && 'reactions' in node) await applyInteractions(node as SceneNode, shape, { warnings: this.warnings, nodeIdByShapeId: this.targets });
          else this.warnings.add('Prototype source unavailable', shape);
          this.step!.current++;
        }
        await this.stage('done', 0, 'Preparing import summary…');
      }
    }
  }

  result(): ImportResult {
    this.checkpoint.flush();
    const { stats, start } = this;
    stats.warnings = this.warnings.size;
    const success = !this.cancelled && stats.nodes === start.total && stats.pages === start.pages && !stats.failed;
    const message = `${this.cancelled ? 'Cancelled' : 'Imported'} ${stats.nodes}/${start.total} layers across ${stats.pages} pages · ${stats.instances} instances · ${stats.warnings} warnings` +
      (stats.failed ? `; ${stats.failed} failed` : '') + (stats.restored ? `; ${stats.restored} recovered` : '');
    return { type: 'result', success, message, warnings: this.warnings.warnings, stats };
  }
}
