import { parseFontWeight } from "../shared/convert/text";
import type {
  InspectionMatches,
  InspectionOptions,
  InspectionReport,
  SourceComponent,
  SourceStyle,
  VariableIdentity,
} from "../shared/inspection";
import { compatibleComponent, styleName, variableIdentity } from "./libraries";
import { familyCandidates, familyKey } from "./text";

const storageKey = "penpot-bridge:inspection:v1";
interface Request {
  type: string;
  session: string;
  components?: SourceComponent[];
  fonts?: InspectionReport["fonts"];
  styles?: SourceStyle[];
  variables?: VariableIdentity[];
  settings?: InspectionOptions;
}

async function localVariables(): Promise<VariableIdentity[]> {
  const [collections, variables] = await Promise.all([
    figma.variables.getLocalVariableCollectionsAsync(),
    figma.variables.getLocalVariablesAsync(),
  ]);
  const names = new Map(collections.map((c) => [c.id, c.name]));
  return variables.map((v) => ({
    collection: names.get(v.variableCollectionId) ?? v.variableCollectionId,
    name: v.name,
    type: v.resolvedType,
  }));
}

function matchComponents(
  sources: SourceComponent[],
): InspectionMatches["components"] {
  if (!sources.length) return [];
  const byName = new Map<string, SourceComponent[]>();
  for (const source of sources) {
    const list = byName.get(source.name);
    if (list) list.push(source);
    else byName.set(source.name, [source]);
  }
  const matches: InspectionMatches["components"] = [];
  for (const node of figma.currentPage.findAllWithCriteria({
    types: ["COMPONENT"],
  })) {
    if (node.remote) continue;
    for (const source of byName.get(node.name) ?? []) {
      matches.push({
        source: source.id,
        id: node.id,
        compatible: compatibleComponent(node, source.signature, source.types),
      });
    }
  }
  return matches;
}

async function fontInventory(): Promise<InspectionMatches["fonts"]> {
  const families = new Map<string, Set<string>>();
  for (const {
    fontName: { family, style },
  } of await figma.listAvailableFontsAsync()) {
    let faces = families.get(family);
    if (!faces) families.set(family, (faces = new Set()));
    const face = style.replace(/italic|oblique/i, "").trim() || "Regular";
    const weight = parseFontWeight(face);
    if (weight)
      faces.add(`${weight}${/italic|oblique/i.test(style) ? " italic" : ""}`);
  }
  return Array.from(families, ([family, faces]) => ({
    family,
    faces: [...faces],
  })).sort((a, b) => a.family.localeCompare(b.family));
}

// Node IDs are document-local. Only carry portable settings across documents.
function portable({
  fonts,
  prefix,
  fixedLayout,
  reuseStyles,
}: InspectionOptions): InspectionOptions {
  return { fonts, prefix, fixedLayout, reuseStyles };
}

export async function handleInspection({
  type,
  session,
  settings,
  components = [],
  fonts: requested = [],
  styles = [],
  variables = [],
}: Request) {
  if (type === "inspection:save" && settings) {
    await figma.clientStorage.setAsync(storageKey, portable(settings));
    figma.ui.postMessage({ type: "inspection:saved", session });
    return;
  }
  if (type !== "inspection:match") return;
  const [fonts, paints, texts, local] = await Promise.all([
    fontInventory(),
    styles.some((s) => s.kind === "paint")
      ? figma.getLocalPaintStylesAsync()
      : [],
    styles.some((s) => s.kind === "text")
      ? figma.getLocalTextStylesAsync()
      : [],
    variables.length ? localVariables() : undefined,
  ]);
  const matches: InspectionMatches = {
    components: matchComponents(components),
    fonts,
    styles: styles.map((s) => ({ kind: s.kind, name: styleName(s) })),
    local: { paint: paints.map((s) => s.name), text: texts.map((s) => s.name) },
  };
  if (requested.length) {
    const installed = new Map(fonts.map((font) => [familyKey(font.family), font.family]));
    const suggestions: Record<string, string[]> = Object.create(null);
    for (const { family, rtl } of requested) {
      const choices: string[] = [];
      for (const key of familyCandidates(family, rtl)) {
        const match = installed.get(key);
        if (match && match !== family) choices.push(match);
      }
      if (choices.length) suggestions[family] = choices;
    }
    matches.suggestions = suggestions;
  }
  if (local) {
    matches.local.variables = local;
    matches.variables = variables.map(variableIdentity);
  }
  try {
    const saved = await figma.clientStorage.getAsync(storageKey);
    if (saved) matches.settings = portable(saved);
  } catch (error) {
    matches.storageError = `Could not read saved settings: ${String(error)}`;
  }
  figma.ui.postMessage({ type: "inspection:matches", session, matches });
}
