import type { PenpotDocument, PenpotShape } from '../shared/penpot';
import type { ImportOptions, ImportProgress, ImportStats } from '../shared/messages';
import { WarningCollector, type ImportWarning } from '../shared/convert/warnings';
import { parseHexColor } from '../shared/convert/color';
import { IDENTITY, invert, type Mat3 } from '../shared/convert/matrix';
import { shapeGeometry, type Geometry } from '../shared/convert/transform';
import { registerImages } from './paints';
import { createNodeForShape, type ShapeContext } from './shapes';
import { createVariables, createStyles } from './libraries';
import { applyInteractions } from './prototype';

export interface ImportResult {
  success: boolean;
  message?: string;
  warnings: ImportWarning[];
  stats: ImportStats;
}

type Parent = BaseNode & ChildrenMixin;
type ProgressFn = (progress: ImportProgress) => void;
interface Layer {
  shape: PenpotShape;
  node: SceneNode;
  geo: Geometry;
  children: Layer[];
}

// Explicit lists determine stacking order. Parent-only links supplement them.
function indexChildren(shapes: Map<string, PenpotShape>, root: string | undefined, warnings: WarningCollector) {
  const children = new Map<string, PenpotShape[]>();
  const linked = new Set<string>();
  function link(parent: string, child: PenpotShape) {
    if (linked.has(child.id) || child.id === root || parent === child.id) return;
    linked.add(child.id);
    const list = children.get(parent);
    if (list) list.push(child);
    else children.set(parent, [child]);
  }
  for (const shape of shapes.values()) {
    for (const id of shape.shapes ?? []) {
      const child = shapes.get(id);
      if (child) link(shape.id, child);
      else warnings.add(`Missing child ${id} of "${shape.name}"`, shape);
    }
  }
  for (const shape of shapes.values()) {
    if (shape.parentId && shapes.has(shape.parentId)) link(shape.parentId, shape);
  }
  return { children, linked };
}

// Only replace a copy if the entire instance tree matches. Structural overrides
// cannot be applied inside Figma instances; retain the editable copy instead.
async function linkCopy(copy: Layer, main: ComponentNode, ctx: ShapeContext, indices: Map<string, Map<string, number>>) {
  const parent = copy.node.parent;
  if (!parent || !('insertChild' in parent)) throw new Error('no instance container');
  let order = indices.get(parent.id);
  if (!order) {
    order = new Map(parent.children.map((node, index) => [node.id, index]));
    indices.set(parent.id, order);
  }
  const index = order.get(copy.node.id);
  if (index === undefined) throw new Error('copy moved during import');
  const instance = main.createInstance();
  const matches = new Map<Layer, SceneNode>();
  function match(layer: Layer, node: SceneNode): boolean {
    if (layer !== copy && layer.node.type !== node.type) return false;
    if (layer.shape.type === 'svg-raw' || layer.shape.type === 'path' && layer.shape.touched?.length) return false;
    matches.set(layer, node);
    if (layer === copy && !layer.children.length) return true;
    const children = 'children' in node ? node.children : [];
    return children.length === layer.children.length && layer.children.every((child, i) => match(child, children[i]));
  }
  try {
    if (!match(copy, instance)) throw new Error('different child structure');
    parent.insertChild(index, instance);
    const before = ctx.warnings.size;
    for (const [layer, node] of matches) {
      await createNodeForShape(layer.shape, ctx, node.parent as Parent, layer.geo, layer.children.length > 0, node);
    }
    if (ctx.warnings.size !== before) throw new Error('unsupported instance overrides');
    copy.node.remove();
    for (const [layer, node] of matches) layer.node = node;
  } catch (error) {
    instance.remove();
    throw error;
  }
}

export async function importDocument(doc: PenpotDocument, options: ImportOptions, onProgress: ProgressFn = () => undefined): Promise<ImportResult> {
  const warnings = new WarningCollector();
  const stats: ImportStats = { pages: 0, nodes: 0, textNodes: 0, images: 0, components: 0, variables: 0, warnings: 0 };
  const original = figma.currentPage;
  const total = doc.files.reduce((n, file) => n + file.pages.length, 0);
  onProgress({ phase: 'images', current: 0, total: 1, message: 'Registering images…' });
  let hashes: Map<string, string>;
  try {
    hashes = registerImages(doc, warnings);
  } catch (error) {
    throw new Error(`registering images: ${String(error)}`);
  }
  stats.images = new Set(hashes.values()).size;
  const ctx: ShapeContext = { resolveImage: id => hashes.get(id) ?? null, warnings };
  const components = new Map<string, ComponentNode>();
  const copies: Layer[] = [];
  const interactive: Layer[] = [];
  const targets = new Map<string, Layer>();
  const referenced = new Set<string>();
  if (!options.skipPrototype) {
    for (const file of doc.files) for (const shapes of file.shapes.values()) {
      for (const shape of shapes.values()) for (const interaction of shape.interactions ?? []) {
        if (interaction.destination) referenced.add(interaction.destination);
      }
    }
  }
  let failures = 0;

  async function importTree(shapes: Map<string, PenpotShape>, root: string | undefined, parent: Parent, mains: Map<string, string>) {
    const { children, linked } = indexChildren(shapes, root, warnings);
    const seen = new Set<string>();
    if (root) seen.add(root);
    async function visit(shape: PenpotShape, container: Parent, inverse: Mat3): Promise<Layer | undefined> {
      if (seen.has(shape.id)) return;
      seen.add(shape.id);
      const geo = shapeGeometry(shape, inverse);
      const list = children.get(shape.id) ?? [];
      const mainId = mains.get(shape.id) ?? (shape.mainInstance || shape.type === 'component' ? shape.componentId ?? shape.id : undefined);
      let node: SceneNode;
      try {
        const main = mainId && !options.skipLibraries ? figma.createComponent() : undefined;
        node = await createNodeForShape(shape, ctx, container, geo, list.length > 0, main);
      } catch (error) {
        failures++;
        warnings.add(`Failed to import "${shape.name}": ${String(error)}; preserved as frame`, shape);
        node = await createNodeForShape({ ...shape, type: 'group' }, ctx, container, geo, list.length > 0);
      }
      const layer: Layer = { shape, node, geo, children: [] };
      stats.nodes++;
      if (node.type === 'TEXT') stats.textNodes++;
      if (node.type === 'COMPONENT') {
        stats.components++;
        components.set(mainId ?? shape.id, node);
        components.set(shape.id, node);
      }
      if (!options.skipPrototype) {
        if (referenced.has(shape.id)) targets.set(shape.id, layer);
        if (shape.interactions?.length) interactive.push(layer);
      }
      if (stats.nodes % 500 === 0) {
        // Figma's ES2018 sandbox has no Promise.withResolvers or scheduler.yield.
        onProgress({ phase: 'pages', current: stats.pages, total, message: `Imported ${stats.nodes} layers…` });
        await new Promise<void>(resolve => setTimeout(resolve, 0));
      }
      if (list.length && 'appendChild' in node) {
        const local = invert(geo.world) ?? IDENTITY;
        if (shape.layoutFlexDir?.endsWith('-reverse')) list.reverse();
        for (const child of list) {
          const result = await visit(child, node, local);
          if (result) layer.children.push(result);
        }
        if ('layoutMode' in node && node.layoutMode === 'GRID' && shape.layoutGridCells) {
          const byId = new Map(layer.children.map(child => [child.shape.id, child.node]));
          for (const cell of Object.values(shape.layoutGridCells)) {
            const item = byId.get(cell.shapes[0]);
            if (!item || !('setGridChildPosition' in item)) continue;
            try {
              item.setGridChildPosition(cell.row - 1, cell.column - 1);
              item.gridRowSpan = cell.rowSpan;
              item.gridColumnSpan = cell.columnSpan;
            } catch (err) {
              warnings.add(`Grid position of "${item.name}": ${String(err)}`, shape);
            }
          }
        }
        const first = layer.children[0]?.node;
        if (shape.maskedGroup && first && 'isMask' in first) first.isMask = true;
        if (shape.layout === 'flex' && 'layoutSizingHorizontal' in node) {
          if (shape.layoutItemHSizing === 'auto') node.layoutSizingHorizontal = 'HUG';
          if (shape.layoutItemVSizing === 'auto') node.layoutSizingVertical = 'HUG';
        }
      }
      if (!mainId && !options.skipLibraries && (shape.componentId || shape.type === 'instance')) copies.push(layer);
      return layer;
    }
    // The zero-id Penpot frame represents the infinite canvas, not a clipping frame.
    if (root) for (const shape of children.get(root) ?? []) await visit(shape, parent, IDENTITY);
    for (const shape of shapes.values()) if (!linked.has(shape.id) && shape.id !== root) await visit(shape, parent, IDENTITY);
    for (const shape of shapes.values()) {
      if (seen.has(shape.id)) continue;
      warnings.add(`Recovered disconnected layer "${shape.name}" at page level`, shape);
      await visit(shape, parent, IDENTITY);
    }
  }

  try {
    for (const file of doc.files) {
      const mains = new Map<string, string>();
      if (!options.skipLibraries) {
        onProgress({ phase: 'libraries', current: stats.pages, total, message: `Importing libraries for "${file.meta.name}"…` });
        stats.variables += (await createVariables(file, warnings)).size;
        await createStyles(file, warnings, ctx.resolveImage);
        for (const asset of file.components.values()) if (!asset.deleted && asset.mainInstanceId) mains.set(asset.mainInstanceId, asset.id);
      }
      for (const page of file.pages) {
        onProgress({ phase: 'pages', current: stats.pages, total, message: `Importing page "${page.name}"…` });
        let target = original;
        if (options.createPages !== false) {
          try {
            const created = figma.createPage();
            created.name = file.meta.name === page.name ? page.name : `${file.meta.name} / ${page.name}`;
            await figma.setCurrentPageAsync(created);
            target = created;
          } catch (err) {
            warnings.add(`Could not create page "${page.name}"; using original page: ${String(err)}`);
          }
        }
        const bg = parseHexColor(page.background);
        if (bg && target !== original) target.backgrounds = [{ type: 'SOLID', color: { r: bg.r, g: bg.g, b: bg.b }, opacity: bg.a }];
        const shapes = file.shapes.get(page.id);
        if (shapes) await importTree(shapes, file.pageRootIds.get(page.id), target, mains);
        stats.pages++;
      }
      if (!options.skipLibraries) for (const asset of file.components.values()) {
        if (asset.deleted || components.has(asset.id)) continue;
        if (!asset.objects) {
          warnings.add(`Missing definition for component "${asset.name ?? asset.id}"`);
          continue;
        }
        const shapes = new Map(Object.entries(asset.objects));
        const main = shapes.get(asset.id) ?? Array.from(shapes.values()).find(s => !s.parentId || !shapes.has(s.parentId));
        if (main) await importTree(shapes, undefined, figma.currentPage, new Map([[main.id, asset.id]]));
        else warnings.add(`No root for component "${asset.name ?? asset.id}"`);
      }
    }
    const indices = new Map<string, Map<string, number>>();
    for (const copy of copies) {
      const main = components.get(copy.shape.componentId ?? copy.shape.shapeRef ?? '');
      try {
        if (!main) throw new Error('missing component definition');
        await linkCopy(copy, main, ctx, indices);
      } catch (err) {
        warnings.add(`Kept "${copy.shape.name}" as editable layers: ${String(err)}`, copy.shape);
      }
    }
    if (interactive.length) {
      onProgress({ phase: 'prototype', current: 0, total: 1, message: 'Applying interactions…' });
      const nodeIdByShapeId = new Map<string, string>();
      for (const [id, layer] of targets) nodeIdByShapeId.set(id, layer.node.id);
      for (const layer of interactive) await applyInteractions(layer.node, layer.shape, { warnings, nodeIdByShapeId });
    }
  } finally {
    if (figma.currentPage !== original) await figma.setCurrentPageAsync(original);
  }
  stats.warnings = warnings.size;
  const message = `Imported ${stats.nodes} nodes across ${stats.pages} pages with ${stats.warnings} warnings` + (failures ? `; ${failures} failed` : '');
  onProgress({ phase: 'done', current: 1, total: 1, message });
  return { success: !failures, message, warnings: warnings.warnings, stats };
}
