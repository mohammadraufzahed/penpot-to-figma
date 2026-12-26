import { parseFontWeight, parseTextShape } from "./convert/text";
import { planVariables } from "./convert/tokens";
import { WarningCollector, type ImportWarning } from "./convert/warnings";
import type { ImportOptions, LayerRecord } from "./messages";
import type { Archive } from "./parser";
import type { PenpotShape, PenpotTextSpan } from "./penpot";
import type { LayerSelection } from "./selection";
import { streamArchive } from "./stream";
import { images } from "./transfer";

export interface InspectionOptions {
  fonts?: Record<string, string>;
  prefix?: string;
  fixedLayout?: boolean;
  components?: Record<
    string,
    { name?: string; id?: string; signature?: string; types?: string[] }
  >;
  reuseStyles?: boolean;
}

export interface SourceComponent {
  id: string;
  name: string;
  signature: string;
  types: string[];
}

export interface SourceStyle {
  kind: "paint" | "text";
  id: string;
  name?: string;
  path?: string;
}
export interface VariableIdentity {
  collection: string;
  name: string;
  type: VariableResolvedDataType;
}
export interface InspectionReport {
  layers: number;
  dependencies: number;
  layouts: number;
  variants: number;
  tokens: number;
  variables: VariableIdentity[];
  instances: number;
  images: number;
  targets: number;
  fonts: { family: string; faces: string[]; rtl: boolean }[];
  styles: SourceStyle[];
  components: SourceComponent[];
  warnings: ImportWarning[];
  warningCount: number;
}
export interface InspectionMatches {
  fonts: { family: string; faces: string[] }[];
  suggestions?: Record<string, string[]>;
  components: { source: string; id: string; compatible: boolean }[];
  styles: { kind: SourceStyle["kind"]; name: string }[];
  local: { paint: string[]; text: string[]; variables?: VariableIdentity[] };
  variables?: VariableIdentity[];
  settings?: InspectionOptions;
  storageError?: string;
}

export function fixedLayout(shape: PenpotShape): boolean {
  if (!shape.layout) return false;
  if (
    shape.layoutPadding &&
    Object.values(shape.layoutPadding).some((n) => n < 0)
  )
    return true;
  if (shape.layout === "grid") {
    return (
      !shape.layoutGridColumns?.length ||
      !shape.layoutGridRows?.length ||
      shape.layoutGridColumns.some((t) => t.type === "percent") ||
      shape.layoutGridRows.some((t) => t.type === "percent")
    );
  }
  return (
    (shape.layoutWrapType === "wrap" &&
      !shape.layoutFlexDir?.startsWith("row")) ||
    !!shape.layoutJustifyContent?.match(/^space[-_](around|evenly)$/)
  );
}

function nodeType({ shape, children, main, instance }: LayerRecord): string {
  if (main) return "COMPONENT";
  if (instance) return "INSTANCE";
  switch (shape.type) {
    case "rect":
    case "image":
      return "RECTANGLE";
    case "circle":
      return "ELLIPSE";
    case "text":
      return "TEXT";
    case "bool":
      return children ? "BOOLEAN_OPERATION" : "VECTOR";
    case "path":
      return "VECTOR";
    case "frame":
    case "group":
    case "instance":
    case "component":
      return "FRAME";
    default:
      return "UNSUPPORTED";
  }
}

// Dry-run the actual traversal: selected ancestors, linked masters, reversed flex
// order and repaired edges all affect which instance overrides are safe.
async function inspect(
  archive: Archive,
  selection: LayerSelection,
  session: string,
  signal: AbortSignal,
  options?: ImportOptions,
): Promise<InspectionReport> {
  const warnings = new WarningCollector();
  const components: SourceComponent[] = [],
    styles: SourceStyle[] = [],
    variables: VariableIdentity[] = [];
  const open: {
    depth: number;
    component: SourceComponent;
    counts: number[];
  }[] = [];
  const families = new Map<string, { faces: Set<string>; rtl: boolean }>();
  const media = new Set<string>(),
    targets = new Set<string>(),
    included = new Set<string>();
  let layers = 0,
    dependencies = 0,
    layouts = 0,
    variants = 0,
    tokens = 0,
    instances = 0;
  let last = -Infinity;
  function progress(message: string) {
    if (performance.now() - last < 120) return;
    last = performance.now();
    self.postMessage({ type: "inspection:progress", session, message });
  }
  function font(
    span: Partial<PenpotTextSpan>,
    defaults: Partial<PenpotTextSpan>,
    text?: string,
  ) {
    const family = (span.fontFamily ?? defaults.fontFamily)?.trim() || "Inter";
    let entry = families.get(family);
    if (!entry)
      families.set(family, (entry = { faces: new Set(), rtl: false }));
    const requested = parseFontWeight(span.fontWeight ?? defaults.fontWeight) ?? 400;
    const weight = Math.max(100, Math.min(900, Math.round(requested / 100) * 100));
    entry.faces.add(
      `${weight}${(span.fontStyle ?? defaults.fontStyle) === "italic" ? " italic" : ""}`,
    );
    if (
      (span.textDirection ??
        span.direction ??
        defaults.textDirection ??
        defaults.direction) === "rtl" ||
      (text && /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufeff]/.test(text))
    )
      entry.rtl = true;
  }
  function finishComponents(depth: number) {
    while (open.length && open[open.length - 1].depth >= depth) {
      const done = open.pop()!;
      done.component.signature = done.counts.join(",");
    }
  }
  function layer(item: LayerRecord) {
    const { shape, depth, main } = item;
    layers++;
    if (item.instance) instances++;
    if (item.target) included.add(shape.id);
    if (!options?.skipPrototype)
      for (const action of shape.interactions ?? [])
        if (action.destination) targets.add(action.destination);
    if (shape.importError) warnings.add(shape.importError, shape);
    if (shape.variantId || shape.isVariantContainer) variants++;
    if (fixedLayout(shape)) layouts++;
    if (!options?.skipImages) images(shape, media);
    if (
      !options?.skipImages &&
      shape.type === "image" &&
      !shape.metadata?.id &&
      !shape.fills?.some((f) => f.fillImage)
    )
      warnings.add("Missing image reference", shape);
    if (shape.type === "bool" && !item.children)
      warnings.add(
        "Boolean has no operands; only an outline may transfer",
        shape,
      );
    if (shape.type === "svg-raw")
      warnings.add("Check SVG rendering and baselines", shape);
    if (
      shape.fills?.some((f) => f.fillColorGradient?.type === "radial") ||
      shape.strokes?.some((s) => s.strokeColorGradient?.type === "radial")
    )
      warnings.add("Check radial gradient geometry", shape);
    if (shape.type === "text") {
      const parsed = parseTextShape(shape);
      if (parsed.paragraphs.some((p) => p.align !== parsed.paragraphs[0].align))
        warnings.add(
          "Mixed paragraph alignment uses the first paragraph",
          shape,
        );
      if (!parsed.runs.length) font(shape, shape, parsed.text);
      for (const { span } of parsed.runs) font(span, shape, span.text);
    }
    finishComponents(depth);
    if (main) {
      const component: SourceComponent = {
        id: main,
        name: shape.name,
        signature: "",
        types: [],
      };
      components.push(component);
      open.push({ depth, component, counts: [] });
    }
    for (const active of open) {
      active.counts.push(item.children);
      active.component.types.push(nodeType(item));
    }
  }
  const pages = Object.keys(selection);
  if (!pages.length && options?.scope !== "styles" && options?.scope !== "tokens")
    throw new Error("Select at least one page or layer to inspect.");
  const scope = options ?? (pages.some((n) => selection[n].length)
    ? { selection }
    : { pageNumbers: pages.map(Number) });
  await streamArchive(
    archive,
    { ...scope, inspection: undefined, skipImages: true },
    async (chunk) => {
      if (chunk.kind === "page" && chunk.dependency) dependencies++;
      if (chunk.kind === "warnings")
        warnings.merge(chunk.warnings, chunk.count);
      if (chunk.kind === "library") {
        for (const { id, name, path, image } of chunk.library.colors) {
          styles.push({ kind: "paint", id, name, path });
          if (image && !options?.skipImages) media.add(image.id);
        }
        for (const {
          id,
          name,
          path,
          fontFamily,
          fontWeight,
          fontStyle,
        } of chunk.library.typographies) {
          styles.push({ kind: "text", id, name, path });
          font(
            {
              fontFamily,
              fontWeight,
              fontStyle: fontStyle === "italic" ? "italic" : "normal",
            },
            {},
          );
        }
        for (const variable of planVariables(chunk.library.tokens).variables) {
          tokens++;
          if (variable.unresolved !== undefined)
            warnings.add(variable.unresolved, { name: variable.path });
          else variables.push({
            collection: variable.collectionName,
            name: variable.name,
            type: variable.type,
          });
        }
      }
      if (chunk.kind === "layers") {
        for (const item of chunk.records) layer(item);
        progress(`Inspecting layers · ${layers.toLocaleString()}`);
      }
    },
    signal,
    (p) => progress(`${p.message} ${p.current.toLocaleString()}`),
  );
  finishComponents(0);
  if (archive.hasImage)
    for (const id of media)
      if (!archive.hasImage(id)) warnings.add(`Missing image asset: ${id}`);
  for (const id of targets)
    if (!included.has(id))
      warnings.add(`Prototype destination outside the selection: ${id}`);
  const fonts = Array.from(families, ([family, entry]) => ({
    family,
    faces: [...entry.faces],
    rtl: entry.rtl,
  }));
  return {
    layers,
    dependencies,
    layouts,
    variants,
    tokens,
    variables,
    instances,
    images: media.size,
    targets: targets.size,
    fonts,
    styles,
    components,
    warnings: warnings.warnings,
    warningCount: warnings.size,
  };
}

let active: { session: string; abort: AbortController } | undefined;

export async function handleInspectionPreview(
  archive: Archive,
  message: { type: string; session: string; selection?: LayerSelection; options?: ImportOptions },
) {
  const { session } = message;
  if (message.type === "inspection:cancel") {
    if (active?.session === session) active.abort.abort();
    return;
  }
  if (message.type !== "inspection:scan" || !message.selection) return;
  active?.abort.abort();
  const abort = new AbortController();
  active = { session, abort };
  try {
    const report = await inspect(
      archive,
      message.selection,
      session,
      abort.signal,
      message.options,
    );
    if (!abort.signal.aborted)
      self.postMessage({ type: "inspection:report", session, report });
  } catch (error) {
    if (!abort.signal.aborted) throw error;
  } finally {
    if (active?.abort === abort) active = undefined;
  }
}
