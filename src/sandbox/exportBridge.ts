import { uuid } from "../shared/uuid";
import {
  geometry,
  hex,
  paint,
  pathContent,
  textContent,
  typography,
} from "./exportGeometry";

const ROOT = "00000000-0000-0000-0000-000000000000";
type Request = {
  type: string;
  session: string;
  scope?: string;
  pages?: string[];
  layers?: string[];
  pageId?: string;
  parentId?: string;
  offset?: number;
  format?: string;
  libraries?: boolean;
  tokens?: boolean;
};
type Row = { kind: string; [k: string]: unknown };
function libraryName(name: string) {
  const parts = name.split("/").map((s) => s.trim());
  return { name: parts.pop() || name || "Untitled", path: parts.join(" / ") };
}

async function pageLayer(id: string, page: PageNode): Promise<SceneNode> {
  const node = await figma.getNodeByIdAsync(id);
  if (node && node.type !== "DOCUMENT" && node.type !== "PAGE") {
    for (let parent = node.parent; parent; parent = parent.parent)
      if (parent.id === page.id) return node;
  }
  throw Error("A layer was removed or moved to another page. Refresh layers and choose again.");
}

function outermost(nodes: readonly SceneNode[]) {
  const selected = new Set(nodes.map((n) => n.id));
  return nodes.filter((n) => {
    for (let p = n.parent; p && p.type !== "PAGE" && p.type !== "DOCUMENT"; p = p.parent)
      if (selected.has(p.id)) return false;
    return true;
  });
}

function* walk(roots: readonly SceneNode[], id: (s: string) => string) {
  const stack: Array<{
    nodes: readonly SceneNode[]; i: number; parent: string; frame: string;
    originals?: readonly SceneNode[]; inComponent: boolean;
  }> = [{ nodes: roots, i: 0, parent: ROOT, frame: ROOT, inComponent: false }];
  while (stack.length) {
    const top = stack[stack.length - 1];
    if (top.i === top.nodes.length) {
      stack.pop();
      continue;
    }
    const original = top.originals?.[top.i];
    const node = top.nodes[top.i++];
    const entry = { node, parent: top.parent, frame: top.frame, inComponent: top.inComponent,
      original: original?.type === node.type ? original : undefined };
    yield entry;
    if ("children" in node) {
      const key = id(node.id);
      const source = entry.original;
      stack.push({
        nodes: node.children,
        originals: source && "children" in source ? source.children : undefined,
        inComponent: top.inComponent || node.type === "INSTANCE" || node.type === "COMPONENT",
        i: 0,
        parent: key,
        frame: node.type !== "GROUP" && node.type !== "BOOLEAN_OPERATION"
          ? key
          : top.frame,
      });
    }
  }
}
function interactions(n: SceneNode, id: (s: string) => string, destinations: ReadonlySet<string>) {
  if (!("reactions" in n)) return;
  const events: Record<string, string> = {
    ON_CLICK: "click",
    ON_PRESS: "mouse-press",
    ON_HOVER: "mouse-over",
    MOUSE_ENTER: "mouse-enter",
    MOUSE_LEAVE: "mouse-leave",
    AFTER_TIMEOUT: "after-delay",
  };
  return n.reactions.flatMap((r) =>
    (r.actions ?? (r.action ? [r.action] : []))
      .map((a) => {
        const t = "transition" in a ? a.transition : null;
        return {
          eventType: r.trigger && events[r.trigger.type],
          delay:
            r.trigger?.type === "AFTER_TIMEOUT"
              ? Math.round(r.trigger.timeout * 1000)
              : undefined,
          actionType:
            a.type === "NODE"
              ? (
                  {
                    NAVIGATE: "navigate",
                    OVERLAY: "open-overlay",
                    SWAP: "toggle-overlay",
                  } as Record<string, string>
                )[a.navigation]
              : a.type === "BACK"
                ? "prev-screen"
                : a.type === "CLOSE"
                  ? "close-overlay"
                  : a.type === "URL"
                    ? "open-url"
                    : undefined,
          destination:
            a.type === "NODE" && a.destinationId && destinations.has(a.destinationId)
              ? id(a.destinationId)
              : undefined,
          url: a.type === "URL" ? a.url : undefined,
          animation: t
            ? {
                animationType:
                  !("direction" in t)
                    ? "dissolve"
                    : t.type === "PUSH"
                      ? "push"
                      : "slide",
                duration: Math.round(t.duration * 1000),
                easing: ["LINEAR", "EASE_IN", "EASE_OUT", "EASE_IN_AND_OUT"].includes(t.easing.type)
                  ? t.easing.type.toLowerCase().replace("_and_", "_").replace(/_/g, "-") : "ease",
                direction: "direction" in t ? ({ TOP: "up", BOTTOM: "down", LEFT: "left", RIGHT: "right" })[t.direction] : undefined,
                way: t.type.endsWith("_OUT") ? "out" : "in",
                offsetEffect: t.type.startsWith("SLIDE"),
              }
            : undefined,
        };
      })
      .filter((a) => a.eventType && a.actionType &&
        (a.destination || !["navigate", "open-overlay", "toggle-overlay"].includes(a.actionType))),
  );
}
const caps: Partial<Record<StrokeCap, string>> = {
  ROUND: "round", SQUARE: "square", ARROW_LINES: "line-arrow",
  ARROW_EQUILATERAL: "triangle-arrow", TRIANGLE_FILLED: "triangle-arrow",
  CIRCLE_FILLED: "circle-marker", DIAMOND_FILLED: "diamond-marker",
};
const sizing = (s: string) =>
  s === "FILL" ? "fill" : s === "HUG" ? "auto" : "fix";
const align = (s: string) =>
  s === "MIN"
    ? "start"
    : s === "MAX"
      ? "end"
      : s.toLowerCase().replace(/_/g, "-");
async function* records(req: Request): AsyncGenerator<Row> {
  const ids = new Map<string, string>();
  const id = (s: string) => {
    let v = ids.get(s);
    if (!v) {
      v = uuid();
      ids.set(s, v);
    }
    return v;
  };
  const file = id(figma.root.id),
    images = new Map<string, { width: number; height: number; mtype: string }>(),
    styles = new Set<string>();
  const editable = req.format === "penpot" || req.format === "json";
  let omitted = 0, approximate = 0;
  async function* embed(paints: readonly Paint[], name: string): AsyncGenerator<Row> {
    for (const p of paints) {
      if (p.type !== "IMAGE") continue;
      if (!p.imageHash) throw Error(`Missing image on ${name}`);
      if (images.has(p.imageHash)) continue;
      const im = figma.getImageByHash(p.imageHash);
      if (!im) throw Error(`Missing image on ${name}`);
      const bytes = await im.getBytesAsync(), size = await im.getSizeAsync();
      const mime = bytes[0] === 0xff ? "image/jpeg" : bytes[0] === 0x47 ? "image/gif"
        : bytes[0] === 0x52 ? "image/webp" : bytes[0] === 0x89 ? "image/png" : null;
      if (!mime) throw Error(`Unsupported image encoding on ${name}`);
      images.set(p.imageHash, { ...size, mtype: mime });
      yield { kind: "image", id: id(p.imageHash), name: p.imageHash, bytes, mime, ...size };
    }
  }
  yield { kind: "file", id: file, name: figma.root.name };
  if ((req.tokens && req.format !== "svg") || req.format === "tokens") {
    const collections =
        await figma.variables.getLocalVariableCollectionsAsync(),
      vars = await figma.variables.getLocalVariablesAsync(),
      byId = new Map(vars.map((v) => [v.id, v]));
    const names = new Map(vars.map((v) => [v.id, v.name.replace(/\//g, ".")]));
    for (const c of collections)
      for (const mode of c.modes) {
        const set = c.modes.length > 1 ? `${c.name}/${mode.name}` : c.name;
        const theme = c.modes.length > 1 ? { id: uuid(), name: mode.name, group: c.name } : undefined;
        for (const vid of c.variableIds) {
          const v = byId.get(vid);
          if (!v) continue;
          const raw = v.valuesByMode[mode.modeId];
          if (raw === undefined) continue;
          const value =
            typeof raw !== "object"
              ? raw
              : "id" in raw
                ? `{${names.get(raw.id) ?? (await figma.variables.getVariableByIdAsync(raw.id))?.name ?? raw.id}}`
                : "r" in raw
                  ? hex(raw) +
                    ("a" in raw && typeof raw.a === "number" && raw.a < 1
                      ? Math.round(raw.a * 255)
                          .toString(16)
                          .padStart(2, "0")
                      : "")
                  : raw;
          yield {
            kind: "token",
            set,
            theme,
            active: mode.modeId === c.defaultModeId,
            name: names.get(vid),
            token: {
              $type:
                v.resolvedType === "FLOAT"
                  ? "number"
                  : v.resolvedType.toLowerCase(),
              $value: value,
              $description: v.description || undefined,
            },
          };
        }
      }
  }
  if (req.format === "tokens") return;
  if (req.libraries && req.format !== "svg") {
    for (const s of await figma.getLocalPaintStylesAsync()) {
      yield* embed(s.paints, s.name);
      const p = s.paints.find((p) => p.visible !== false) ?? s.paints[0];
      if (!p) {
        approximate++;
        continue;
      }
      const converted = paint(p, "fill", id, images);
      if (!converted.fillColor && !converted.fillColorGradient && !converted.fillImage) {
        approximate++;
        continue;
      }
      if (s.paints.length > 1 || p.type === "GRADIENT_DIAMOND" ||
          p.type === "GRADIENT_ANGULAR" || (p.type === "IMAGE" && p.scaleMode !== "FILL")) approximate++;
      if (s.paints.length === 1) styles.add(s.id);
      yield {
        kind: "asset",
        group: "colors",
        item: {
          id: id(s.id),
          ...libraryName(s.name),
          color: converted.fillColor,
          opacity: converted.fillOpacity,
          gradient: converted.fillColorGradient,
          image: converted.fillImage,
          figmaPaints: req.format === "penpot" ? undefined : s.paints,
        },
      };
    }
    for (const s of await figma.getLocalTextStylesAsync()) {
      styles.add(s.id);
      yield {
        kind: "asset",
        group: "typographies",
        item: { id: id(s.id), ...libraryName(s.name), ...typography(s) },
      };
    }
  }
  const pages =
    req.scope === "all" || req.scope === "library"
      ? figma.root.children
      : req.scope === "pages"
        ? figma.root.children.filter((p) => req.pages?.includes(p.id))
        : [figma.currentPage];
  if (!pages.length) throw Error("Choose at least one page.");
  const masters = new Map<string, ComponentNode>(),
    written = new Set<string>(),
    emitted = new Set<string>();
  let pageIndex = 0, outputIndex = 0;
  while (pageIndex < pages.length || masters.size) {
    const dependency = pageIndex >= pages.length;
    const page = pages[pageIndex] ?? figma.currentPage;
    if (!dependency) await page.loadAsync();
    const pageId = dependency ? uuid() : id(page.id);
    let roots: readonly SceneNode[];
    if (dependency) {
      roots = [...masters.values()].filter((n) => !written.has(n.id));
      masters.clear();
      if (!roots.length) break;
    } else if (req.scope === "selection" || req.scope === "layers") {
      if (req.scope === "layers") {
        if (req.pageId !== page.id) throw Error("Page changed. Refresh layers and choose again.");
        const picked: SceneNode[] = [];
        for (const key of new Set(req.layers)) picked.push(await pageLayer(key, page));
        roots = outermost(picked);
      } else roots = outermost(page.selection);
      if (!roots.length) throw Error("Select at least one Figma layer.");
      if (roots.length > 1) {
        const order = new Map<string, number>();
        const paths = roots.map((root) => {
          const path: number[] = [];
          let node: BaseNode = root;
          while (node.type !== "PAGE" && node.parent) {
            if (!order.has(node.id)) node.parent.children.forEach((c, i) => order.set(c.id, i));
            path.push(order.get(node.id)!);
            node = node.parent;
          }
          return { root, path: path.reverse() };
        });
        roots = paths.sort((a, b) => {
          for (let i = 0; i < a.path.length; i++)
            if (a.path[i] !== b.path[i]) return a.path[i] - b.path[i];
          return 0;
        }).map(({ root }) => root);
      }
    } else if (req.scope === "library") {
      roots = outermost(page.findAllWithCriteria({ types: ["COMPONENT", "COMPONENT_SET"] }));
      if (!roots.length && (outputIndex || pageIndex < pages.length - 1)) {
        pageIndex++;
        continue;
      }
    } else roots = page.children;
    pageIndex++;
    const bg = page.backgrounds[0];
    const destinations = new Set<string>();
    if (editable) {
      for (const root of roots) {
        if ("children" in root && root.type !== "GROUP" && root.type !== "BOOLEAN_OPERATION") destinations.add(root.id);
        if ("findAllWithCriteria" in root) {
          for (const frame of root.findAllWithCriteria({ types: ["FRAME", "INSTANCE", "COMPONENT"] }))
            destinations.add(frame.id);
        }
      }
    }
    const flows = dependency || req.scope === "library" || !editable ? [] : page.flowStartingPoints.filter((f) => destinations.has(f.nodeId));
    yield {
      kind: "page",
      id: pageId,
      name: dependency ? "Component dependencies" : page.name,
      index: outputIndex++,
      roots: roots.map((r) => id(r.id)),
      background: bg?.type === "SOLID" ? hex(bg.color) : undefined,
      flows: flows.map((f) => ({ id: uuid(), name: f.name, startingFrame: id(f.nodeId) })),
    };
    if (req.format === "svg" || req.format === "assets") {
      for (const n of roots)
        yield {
          kind: "svg",
          name: n.name,
          id: id(n.id),
          pageId,
          bytes: await n.exportAsync({ format: "SVG", svgOutlineText: false }),
        };
      if (req.format === "svg") continue;
    }
    for (const entry of walk(roots, id)) {
      const { node: n, parent, frame } = entry;
      const key = id(n.id),
        fills =
          "fills" in n && Array.isArray(n.fills) ? (n.fills as Paint[]) : [],
        strokes = "strokes" in n ? n.strokes : [];
      const inline =
        n.type === "TEXT" && n.fills === figma.mixed
          ? n.getStyledTextSegments(["fills"]).flatMap((s) => s.fills)
          : [];
      const paints = strokes.length || inline.length ? [...fills, ...strokes, ...inline] : fills;
      if (paints.length) yield* embed(paints, n.name);
      if (req.format === "assets") {
        if (n.type === "COMPONENT" && parent !== ROOT) yield {
          kind: "svg", name: n.name, id: key, pageId,
          bytes: await n.exportAsync({ format: "SVG", svgOutlineText: false }),
        };
        if (n.type === "COMPONENT") yield {
          kind: "asset", group: "components",
          item: { id: id("component/" + n.id), ...libraryName(n.name), mainInstanceId: key, mainInstancePage: pageId, description: n.description },
        };
        continue;
      }
      const text = n.type === "TEXT" ? textContent(n, id, file, images, styles) : undefined;
      const type =
        n.type === "TEXT"
          ? "text"
          : n.type === "ELLIPSE" &&
              n.arcData.innerRadius === 0 &&
              Math.abs(n.arcData.endingAngle - n.arcData.startingAngle) >=
                Math.PI * 2 - 0.00001
            ? "circle"
            : n.type === "RECTANGLE"
              ? "rect"
              : n.type === "BOOLEAN_OPERATION"
                ? "bool"
                : n.type === "GROUP"
                  ? "group"
                  : "children" in n
                    ? "frame"
                    : "fillGeometry" in n
                      ? "path"
                      : "rect";
      const item: Record<string, unknown> = {
        ...geometry(n),
        id: key,
        shapeRef: entry.original ? id(entry.original.id) : undefined,
        name: n.name,
        type,
        parentId: parent,
        frameId: frame,
        hidden: !n.visible,
        blocked: n.locked,
        shapes: "children" in n ? n.children.map((c) => id(c.id)) : undefined,
        opacity: "opacity" in n ? n.opacity : 1,
        blendMode:
          "blendMode" in n && n.blendMode !== "PASS_THROUGH"
            ? n.blendMode.toLowerCase().replace(/^linear_/, "color_").replace(/_/g, "-")
            : undefined,
        fills: fills.map((p) => {
          const fill = paint(p, "fill", id, images);
          if ("fillStyleId" in n && typeof n.fillStyleId === "string" && styles.has(n.fillStyleId)) {
            fill.fillColorRefId = id(n.fillStyleId);
            fill.fillColorRefFile = file;
          }
          return fill;
        }).filter((p) => p.fillColor || p.fillImage || p.fillColorGradient),
        strokes: strokes.map((p) => paint(p, "stroke", id, images))
          .filter((p) => p.strokeColor || p.strokeImage || p.strokeColorGradient)
          .map((p) => ({
          ...p,
          ...("strokeStyleId" in n && styles.has(n.strokeStyleId)
            ? { strokeColorRefId: id(n.strokeStyleId), strokeColorRefFile: file } : {}),
          strokeWidth:
            "strokeWeight" in n && typeof n.strokeWeight === "number"
              ? n.strokeWeight
              : 1,
          ...("strokeTopWeight" in n && n.strokeWeight === figma.mixed ? {
            strokeWidthTop: n.strokeTopWeight, strokeWidthRight: n.strokeRightWeight,
            strokeWidthBottom: n.strokeBottomWeight, strokeWidthLeft: n.strokeLeftWeight,
          } : {}),
          strokeCapStart: "strokeCap" in n && typeof n.strokeCap === "string" ? caps[n.strokeCap] : undefined,
          strokeCapEnd: "strokeCap" in n && typeof n.strokeCap === "string" ? caps[n.strokeCap] : undefined,
          strokeDash: "dashPattern" in n ? n.dashPattern[0] : undefined,
          strokeGap: "dashPattern" in n ? n.dashPattern[1] : undefined,
          strokeAlignment:
            "strokeAlign" in n
              ? { INSIDE: "inner", OUTSIDE: "outer", CENTER: "center" }[
                  n.strokeAlign
                ]
              : "center",
          strokeStyle:
            "dashPattern" in n && n.dashPattern.length ? "dashed" : "solid",
        })),
        interactions: interactions(n, id, destinations),
        content: text,
        figmaType: req.format === "json" ? n.type : undefined,
        figmaPaints: req.format === "json" ? { fills, strokes } : undefined,
        figmaBoundVariables:
          req.format === "json" && "boundVariables" in n ? n.boundVariables : undefined,
        figmaReactions: req.format === "json" && "reactions" in n ? n.reactions : undefined,
      };
      if (n.type === "TEXT")
        item.growType = n.textAutoResize === "WIDTH_AND_HEIGHT" ? "auto-width" : n.textAutoResize === "HEIGHT" ? "auto-height" : "fixed";
      if (type === "path" || type === "bool") {
        const paths =
          n.type === "VECTOR"
            ? n.vectorPaths
            : n.type === "LINE"
              ? [{ windingRule: "NONE" as const, data: `M0 0 L${n.width} 0` }]
              : "fillGeometry" in n
                ? n.fillGeometry
                : [];
        item.content = pathContent(paths, n.absoluteTransform);
        if (paths[0]?.windingRule === "EVENODD")
          item.svgAttrs = { fillRule: "evenodd" };
      }
      if (n.type === "BOOLEAN_OPERATION")
        item.boolType = { UNION: "union", SUBTRACT: "difference", INTERSECT: "intersection", EXCLUDE: "exclude" }[n.booleanOperation];
      if ("topLeftRadius" in n)
        Object.assign(item, {
          r1: n.topLeftRadius,
          r2: n.topRightRadius,
          r3: n.bottomRightRadius,
          r4: n.bottomLeftRadius,
        });
      if ("clipsContent" in n) item.showContent = !n.clipsContent;
      if ("constraints" in n) {
        item.constraintsH = { MIN: "left", MAX: "right", CENTER: "center", SCALE: "scale", STRETCH: "leftright" }[n.constraints.horizontal];
        item.constraintsV = { MIN: "top", MAX: "bottom", CENTER: "center", SCALE: "scale", STRETCH: "topbottom" }[n.constraints.vertical];
      }
      if ("effects" in n) {
        item.shadow = n.effects
          .filter((e) => e.type === "DROP_SHADOW" || e.type === "INNER_SHADOW")
          .map((e) => ({
            id: uuid(),
            style: e.type === "DROP_SHADOW" ? "drop-shadow" : "inner-shadow",
            color: { color: hex(e.color), opacity: e.color.a },
            offsetX: e.offset.x,
            offsetY: e.offset.y,
            blur: e.radius,
            spread: e.spread,
            hidden: !e.visible,
          }));
        for (const b of n.effects) {
          if (b.type !== "BACKGROUND_BLUR" && b.type !== "LAYER_BLUR") continue;
          const field = b.type === "BACKGROUND_BLUR" ? "backgroundBlur" : "blur";
          if (item[field]) { approximate++; continue; }
          item[field] = {
            id: uuid(),
            type:
              b.type === "BACKGROUND_BLUR" ? "background-blur" : "layer-blur",
            value: "radius" in b ? b.radius : 0,
            hidden: !b.visible,
          };
        }
      }
      if ("layoutMode" in n && n.layoutMode !== "NONE")
        Object.assign(item, {
          layout: n.layoutMode === "GRID" ? "grid" : "flex",
          layoutFlexDir: n.layoutMode === "VERTICAL" ? "column" : "row",
          layoutGap: {
            rowGap:
              n.layoutMode === "HORIZONTAL"
                ? (n.counterAxisSpacing ?? n.itemSpacing)
                : n.itemSpacing,
            columnGap:
              n.layoutMode === "VERTICAL"
                ? (n.counterAxisSpacing ?? n.itemSpacing)
                : n.itemSpacing,
          },
          layoutPadding: {
            p1: n.paddingTop,
            p2: n.paddingRight,
            p3: n.paddingBottom,
            p4: n.paddingLeft,
          },
          layoutWrapType: n.layoutWrap === "WRAP" ? "wrap" : "nowrap",
          layoutJustifyContent: align(n.primaryAxisAlignItems),
          layoutAlignItems: n.counterAxisAlignItems === "BASELINE" ? "start" : align(n.counterAxisAlignItems),
        });
      if ("gridRowSizes" in n && n.layoutMode === "GRID") {
        const track = (t: GridTrackSize) => ({
          type: t.type === "HUG" ? "auto" : t.type.toLowerCase(),
          value: t.value,
        });
        Object.assign(item, {
          layoutGridRows: n.gridRowSizes.map(track),
          layoutGridColumns: n.gridColumnSizes.map(track),
          layoutGap: { rowGap: n.gridRowGap, columnGap: n.gridColumnGap },
          layoutGridCells: Object.fromEntries(
            n.children
              .filter((c) => "gridRowAnchorIndex" in c)
              .map((c) => {
                const cell = c as SceneNode & GridChildrenMixin;
                const key = uuid();
                return [
                  key,
                  {
                    id: key,
                    row: cell.gridRowAnchorIndex + 1,
                    column: cell.gridColumnAnchorIndex + 1,
                    rowSpan: cell.gridRowSpan,
                    columnSpan: cell.gridColumnSpan,
                    shapes: [id(c.id)],
                  },
                ];
              }),
          ),
        });
      }
      if ("layoutSizingHorizontal" in n)
        Object.assign(item, {
          layoutItemHSizing: sizing(n.layoutSizingHorizontal),
          layoutItemVSizing: sizing(n.layoutSizingVertical),
          layoutItemAbsolute: n.layoutPositioning === "ABSOLUTE",
          layoutItemMinW: n.minWidth ?? undefined,
          layoutItemMinH: n.minHeight ?? undefined,
          layoutItemMaxW: n.maxWidth ?? undefined,
          layoutItemMaxH: n.maxHeight ?? undefined,
        });
      if (editable) {
        if (emitted.has(key)) throw Error(`Duplicate layer in component hierarchy: ${n.name}`);
        emitted.add(key);
        const links = item.interactions as unknown[] | undefined;
        if (
          (type === "rect" && n.type !== "RECTANGLE") ||
          ("isMask" in n && n.isMask) ||
          ("blendMode" in n && n.blendMode.startsWith("LINEAR_")) ||
          ("layoutMode" in n && n.layoutMode !== "NONE" && n.counterAxisAlignItems === "BASELINE") ||
          ("reactions" in n && n.reactions.reduce((total, r) => total + (r.actions?.length ?? (r.action ? 1 : 0)), 0) > (links?.length ?? 0)) ||
          paints.some(
            (p) => p.type === "GRADIENT_ANGULAR" || p.type === "GRADIENT_DIAMOND" ||
              (p.type === "IMAGE" && p.scaleMode !== "FILL") ||
              (p.type !== "IMAGE" && p.type !== "SOLID" && !("gradientStops" in p)),
          )
        )
          approximate++;
      }
      if (n.type === "COMPONENT" || n.type === "INSTANCE") {
        const main =
          n.type === "COMPONENT" ? n : await n.getMainComponentAsync();
        if (main) {
          const componentId = id("component/" + main.id);
          Object.assign(item, {
            componentId,
            componentFile: file,
            componentRoot: !entry.inComponent || undefined,
            mainInstance: n === main || undefined,
            shapeRef: n === main ? undefined : id(entry.original?.id ?? main.id),
          });
          if (n === main) {
            written.add(main.id);
            masters.delete(main.id);
            yield {
              kind: "asset",
              group: "components",
              item: {
                id: componentId,
                ...libraryName(n.parent?.type === "COMPONENT_SET" ? `${n.parent.name}/${n.name}` : n.name),
                mainInstanceId: key,
                mainInstancePage: pageId,
              },
            };
          } else {
            // Descendants of a copy reference the corresponding member of the nearest main.
            entry.original ??= main;
            if (!written.has(main.id)) masters.set(main.id, main);
          }
        } else omitted++;
      }
      yield { kind: "shape", pageId, item };
    }
  }
  if (omitted || approximate)
    yield {
      kind: "warning",
      message: `${omitted} unresolved components; ${approximate} approximations or omissions (layers, paints, masks, effects, interactions or styles).`,
    };
}
let active:
  | { session: string; iterator: AsyncGenerator<Row>; pulling: boolean }
  | undefined;
export async function handleExportBridge(msg: Request) {
  const post = (type: string, data: object = {}) =>
    figma.ui.postMessage({
      type: "export:" + type,
      session: msg.session,
      ...data,
    });
  const action = msg.type.split(":")[1];
  if (action === "layers") {
    const page = figma.currentPage;
    if (msg.pageId && msg.pageId !== page.id) throw Error("Page changed. Refresh layers and choose again.");
    const parent = msg.parentId ? await pageLayer(msg.parentId, page) : page;
    if (!("children" in parent)) throw Error("This layer has no children.");
    const children = parent.children, offset = msg.offset ?? 0;
    const describe = (n: SceneNode) => ({ id: n.id, name: n.name, type: n.type, branch: "children" in n });
    post("layers", {
      pageId: page.id, pageName: page.name, offset, total: children.length,
      rows: children.slice(offset, offset + 100).map(describe),
      selection: msg.pageId ? undefined : page.selection.map(describe),
    });
    return;
  }
  if (action === "list") {
    post("pages", {
      pages: figma.root.children.map((p) => ({ id: p.id, name: p.name })),
      current: figma.currentPage.id,
    });
    return;
  }
  if (action === "start") {
    if (active) throw Error("An export is already running.");
    active = { session: msg.session, iterator: records(msg), pulling: false };
  }
  const run = active;
  if (!run || msg.session !== run.session) return;
  if (action === "cancel") {
    active = undefined;
    await run.iterator.return(undefined);
    return;
  }
  if (run.pulling || !["start", "next"].includes(action)) return;
  run.pulling = true;
  try {
    const rows: Row[] = [];
    let size = 0;
    while (rows.length < 48 && size < 256 * 1024) {
      const r = await run.iterator.next();
      if (active !== run) return;
      if (r.done) {
        active = undefined;
        post("batch", { rows, done: true });
        return;
      }
      rows.push(r.value);
      size +=
        r.value.bytes instanceof Uint8Array
          ? r.value.bytes.byteLength
          : JSON.stringify(r.value).length * 2;
    }
    post("batch", { rows });
  } catch (e) {
    if (active === run) {
      active = undefined;
      throw e;
    }
  } finally {
    run.pulling = false;
  }
}
