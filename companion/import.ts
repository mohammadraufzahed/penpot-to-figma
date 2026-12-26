import type { Board, Fill, ImageData, Shape, Text } from "@penpot/plugin-types";
import {
  normalizePathSegments,
  segmentsToSvgPath,
} from "../src/shared/convert/path";
import { parseTextShape, type ParsedText } from "../src/shared/convert/text";
import { blendModeToFigma, shapeGeometry } from "../src/shared/convert/transform";
import { appendItem, createLayout } from "./layout";
import type {
  PenpotCell,
  PenpotFill,
  PenpotImageRef,
  PenpotShape,
} from "../src/shared/penpot";
import {
  checkImage,
  limit,
  type Image,
  type Layer,
  type Reply,
} from "./bridge";

interface Container {
  source: PenpotShape;
  depth: number;
  cells?: Map<string, PenpotCell>;
  board?: Board;
  children: Shape[];
}

export class ImportPage {
  private readonly page = penpot.currentPage?.id;
  private readonly media = new Map<string, ImageData>();
  private readonly warnings = new Set<string>();
  private readonly stack: Container[] = [];
  private readonly roots: Shape[] = [];
  private bytes = 0;
  private count = 0;
  private runs = 0;
  private undo?: Symbol;

  private checkPage() {
    if (!this.page || this.page !== penpot.currentPage?.id)
      throw new Error("Destination page changed. Start the import again.");
  }

  async upload({ ids, name, bytes, contentType }: Image) {
    this.checkPage();
    this.bytes = checkImage(bytes, this.bytes);
    const data = await penpot.uploadMediaData(name, bytes, contentType);
    for (const id of ids) this.media.set(id, data);
  }

  private image(ref?: PenpotImageRef) {
    if (!ref) return;
    const data = this.media.get(ref.id);
    if (!data)
      this.warnings.add("Missing or unsupported image paints were omitted.");
    return data;
  }

  private fills(fills: PenpotFill[]): Fill[] {
    const result: Fill[] = [];
    for (const {
      fillColor,
      fillColorGradient,
      fillImage,
      fillOpacity,
    } of fills) {
      const data = this.image(fillImage);
      if (fillColor || fillColorGradient || data)
        result.push({
          fillColor,
          fillColorGradient,
          fillImage: data,
          fillOpacity: fillOpacity ?? 1,
        });
    }
    return result;
  }

  private text(node: Text, parsed: ParsedText, source: PenpotShape) {
    if (parsed.verticalAlign) node.verticalAlign = parsed.verticalAlign;
    if (source.textAlign) node.align = source.textAlign;
    if (source.fontSize) node.fontSize = String(source.fontSize);
    for (const { start, end, span } of parsed.runs) {
      if (end <= start) continue;
      if (++this.runs > limit.textRuns)
        throw new Error("Too many text runs. Split this page.");
      const range = node.getRange(start, end);
      if (span.fontFamily) {
        const font = penpot.fonts.findByName(span.fontFamily);
        if (
          font &&
          [font.name, font.fontFamily].some(
            (name) => name.toLowerCase() === span.fontFamily!.toLowerCase(),
          )
        ) {
          const variant = font.variants.find(
            (v) =>
              v.fontWeight === String(span.fontWeight ?? "400") &&
              (v.fontStyle ?? "normal") === (span.fontStyle ?? "normal"),
          );
          font.applyToRange(range, variant);
          if (!variant)
            this.warnings.add(
              "Unavailable font variants use the family default.",
            );
        } else this.warnings.add("Missing fonts use the Penpot default.");
      }
      if (span.fontSize) range.fontSize = String(span.fontSize);
      if (
        span.letterSpacing != null &&
        Number.isFinite(Number(span.letterSpacing))
      )
        range.letterSpacing = String(span.letterSpacing);
      if (span.lineHeight && Number.isFinite(Number(span.lineHeight)))
        range.lineHeight = String(span.lineHeight);
      const dir = span.textDirection ?? span.direction;
      if (dir === "rtl" || dir === "ltr") range.direction = dir;
      if (span.textAlign) range.align = span.textAlign;
      if (
        span.textTransform === "uppercase" ||
        span.textTransform === "lowercase" ||
        span.textTransform === "capitalize"
      )
        range.textTransform = span.textTransform;
      if (
        span.textDecoration === "underline" ||
        span.textDecoration === "line-through"
      )
        range.textDecoration = span.textDecoration;
      if (span.fills?.length) range.fills = this.fills(span.fills);
    }
    if (source.growType) node.growType = source.growType;
  }

  private appearance(node: Shape, s: PenpotShape) {
    if (s.name?.trim()) node.name = s.name;
    if (s.proportionLock) node.proportionLock = true;
    if (s.shadow?.length)
      node.shadows = s.shadow.map(({ color, id, ...shadow }) => ({
        ...shadow,
        color: typeof color === "string"
          ? { color, opacity: 1 }
          : color && { color: color.color, opacity: color.opacity ?? 1 },
      }));
    if (s.blur && s.blur.type !== "background-blur")
      node.blur = { value: s.blur.value, hidden: s.blur.hidden };
    const background = s.backgroundBlur ?? (s.blur?.type === "background-blur" ? s.blur : undefined);
    if (background) node.backgroundBlur = { value: background.value, hidden: background.hidden };
    if (s.exports?.length)
      node.exports = s.exports.flatMap(({ type, scale, suffix }) => {
        if (type === "png" || type === "jpeg" || type === "webp" || type === "svg" || type === "pdf")
          return [{ type, scale, suffix }];
        this.warnings.add("Unsupported export presets were skipped.");
        return [];
      });
    if (s.opacity != null && s.opacity !== 1) node.opacity = s.opacity;
    if (s.blendMode && s.blendMode !== "normal" && s.blendMode !== "pass-through") {
      const mode = blendModeToFigma(s.blendMode);
      if (mode === "NORMAL" || mode === "PASS_THROUGH")
        this.warnings.add("Unsupported blend modes use normal blending.");
      else node.blendMode = mode.toLowerCase().replace(/_/g, "-") as Shape["blendMode"];
    }
    if (node.type !== "group") {
      const fills =
        s.type === "image" && s.metadata?.id && !s.fills?.length
          ? [{ fillImage: { id: s.metadata.id } }]
          : s.fills;
      if (fills && (fills.length || node.type !== "text"))
        node.fills = this.fills(fills);
      node.strokes = (s.strokes ?? []).flatMap((stroke) => {
        const {
          strokeImage,
          strokeColor,
          strokeColorGradient,
          strokeOpacity,
          strokeStyle,
          strokeWidth,
          strokeAlignment,
          strokeCapStart,
          strokeCapEnd,
        } = stroke;
        const data = this.image(strokeImage);
        if (!strokeColor && !strokeColorGradient && !data) return [];
        return [
          {
            strokeImage: data,
            strokeColor,
            strokeColorGradient,
            strokeOpacity: strokeOpacity ?? 1,
            strokeStyle: strokeStyle ?? "solid",
            strokeWidth: strokeWidth ?? 1,
            ...((node.type === "board" || node.type === "rectangle") && {
              strokeWidthTop: stroke.strokeWidthTop,
              strokeWidthRight: stroke.strokeWidthRight,
              strokeWidthBottom: stroke.strokeWidthBottom,
              strokeWidthLeft: stroke.strokeWidthLeft,
            }),
            strokeAlignment: strokeAlignment ?? "center",
            strokeCapStart,
            strokeCapEnd,
          },
        ];
      });
    }
    if (node.type === "rectangle" || node.type === "board") {
      if (s.r1) node.borderRadiusTopLeft = s.r1;
      if (s.r2) node.borderRadiusTopRight = s.r2;
      if (s.r3) node.borderRadiusBottomRight = s.r3;
      if (s.r4) node.borderRadiusBottomLeft = s.r4;
    }
  }

  private attach(node: Shape, source: PenpotShape) {
    const parent = this.stack[this.stack.length - 1];
    if (!parent) this.roots.push(node);
    else if (parent.board) {
      if (parent.source.layout)
        appendItem(parent.board, node, source, parent.cells?.get(source.id));
      else parent.board.appendChild(node);
    } else parent.children.push(node);
    if (source.constraintsH) node.constraintsHorizontal = source.constraintsH as Shape["constraintsHorizontal"];
    if (source.constraintsV) node.constraintsVertical = source.constraintsV as Shape["constraintsVertical"];
    if (source.hidden) node.hidden = true;
    if (source.blocked || source.locked) node.blocked = true;
  }

  // A Penpot group or boolean only comes into existence once its children exist.
  private closeTo(depth: number) {
    while (this.stack.length && this.stack[this.stack.length - 1].depth >= depth) {
      const { source, board, children } = this.stack.pop()!;
      if (board) {
        if (source.layoutItemHSizing === "auto") board.horizontalSizing = "auto";
        if (source.layoutItemVSizing === "auto") board.verticalSizing = "auto";
        this.attach(board, source);
        continue;
      }
      if (!children.length) {
        this.warnings.add("Empty groups were skipped.");
        continue;
      }
      // Older Bridge archives used the Figma operation names.
      const operation: string | undefined = source.boolType;
      const group =
        source.type === "bool" && source.boolType
          ? penpot.createBoolean(operation === "subtract" ? "difference" :
              operation === "intersect" ? "intersection" : source.boolType, children)
          : penpot.group(children);
      if (!group) throw new Error(`Unable to group ${source.name}.`);
      this.appearance(group, source);
      if (source.maskedGroup && group.type === "group") group.makeMask();
      this.attach(group, source);
      this.count++;
    }
  }

  create(layers: Layer[]): Reply {
    this.checkPage();
    this.undo ??= penpot.history.undoBlockBegin();
    for (const { shape: s, depth } of layers) {
      this.closeTo(depth);
      if (depth > this.stack.length)
        this.warnings.add("Children of unsupported parents were promoted.");
      if (s.type === "group" || (s.type === "bool" && s.shapes?.length)) {
        this.stack.push({ source: s, depth, children: [] });
        continue;
      }
      let node: Shape;
      let text: ParsedText | undefined;
      if (
        s.type === "frame" ||
        s.type === "component" ||
        s.type === "instance"
      ) {
        node = penpot.createBoard();
        node.clipContent = !s.showContent;
        if (s.hideInViewer) node.showInViewMode = false;
      } else if (s.type === "rect" || s.type === "image")
        node = penpot.createRectangle();
      else if (s.type === "circle") node = penpot.createEllipse();
      else if (s.type === "path" || s.type === "bool") {
        const d =
          typeof s.content === "string"
            ? s.content
            : segmentsToSvgPath(normalizePathSegments(s.content));
        if (!d) {
          this.warnings.add("Paths without usable geometry were skipped.");
          continue;
        }
        node = penpot.createPath();
        node.d = d; // Path commands are already in page coordinates, including rotation.
      } else if (s.type === "text") {
        text = parseTextShape(s);
        const created = penpot.createText(text.text);
        if (!created) {
          this.warnings.add("Empty text layers were skipped.");
          continue;
        }
        node = created;
        node.growType = "fixed";
      } else {
        this.warnings.add("Raw SVG and unknown shape types were skipped.");
        continue;
      }
      if (node.type !== "path") {
        const { width, height, world: m } = shapeGeometry(s);
        node.resize(Math.max(0.01, width), Math.max(0.01, height));
        node.x = m.e + ((m.a - 1) * width + m.c * height) / 2;
        node.y = m.f + (m.b * width + (m.d - 1) * height) / 2;
        // Figma can encode reflection in the transform rather than flip flags.
        const flipX = !!s.flipX;
        if (flipX) node.flipX = true;
        if (flipX !== (m.a * m.d < m.b * m.c)) node.flipY = true;
        const angle = Math.atan2(flipX ? -m.b : m.b, flipX ? -m.a : m.a) * 180 / Math.PI;
        if (angle) node.rotation = angle;
        if (Math.abs(m.a * m.c + m.b * m.d) > 1e-6)
          this.warnings.add("Skewed layers were approximated with rotation and scaling.");
      }
      this.appearance(node, s);
      if (node.type === "text" && text) {
        this.text(node, text, s);
        // Resize before enabling growth: an explicit resize fixes the text box.
        if (s.growType && s.growType !== "fixed") node.growType = s.growType;
      }
      if (node.type === "board")
        this.stack.push({ source: s, depth, board: node, children: [],
          cells: createLayout(node, s, this.warnings) });
      else this.attach(node, s);
      this.count++;
    }
    return { type: "progress", count: this.count };
  }

  finish(): Reply {
    this.checkPage();
    this.closeTo(0);
    if (this.roots.length) {
      penpot.selection = this.roots;
      penpot.viewport.zoomIntoView(this.roots);
    }
    return { type: "done", count: this.count, warnings: [...this.warnings] };
  }

  close() {
    if (this.undo) penpot.history.undoBlockFinish(this.undo);
    this.undo = undefined;
  }
}
