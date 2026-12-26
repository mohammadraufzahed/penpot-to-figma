import type { PenpotFileData, PenpotShape } from "../shared/penpot";
import type { InspectionOptions, VariableIdentity } from "../shared/inspection";
import { planVariables } from "../shared/convert/tokens";
import { fillToPaint } from "../shared/convert/paint";
import {
  normalizeTextCase,
  normalizeTextDecoration,
  parseFontSize,
  parseLetterSpacing,
  parseLineHeight,
} from "../shared/convert/text";
import type { WarningCollector } from "../shared/convert/warnings";
import type { ImageResolver } from "./paints";
import { mappedFamily, resolveFont } from "./text";

function sanitizeName(name: string): string {
  return name.replace(/[{}\[\]<>:"|?*]/g, "_").trim() || "Unnamed";
}

export function styleName(asset: {
  id: string;
  name?: string;
  path?: string;
}): string {
  const name = asset.name ?? asset.id;
  return sanitizeName(asset.path ? `${asset.path}/${name}` : name);
}

function byName<T extends { name: string }>(
  items: readonly T[],
): Map<string, T> {
  const index = new Map<string, T>();
  for (const item of items) index.set(item.name, item);
  return index;
}

export function variableIdentity({ collection, name, type }: VariableIdentity): VariableIdentity {
  return {
    collection: sanitizeName(collection),
    name: sanitizeName(name.replace(/\./g, "/")),
    type,
  };
}

/** Create Figma variables in dependency order so aliases stay editable. */
export async function createVariables(
  fileData: PenpotFileData,
  warnings: WarningCollector,
  options?: InspectionOptions,
): Promise<Map<string, Variable>> {
  const { variables } = planVariables(fileData.tokens);
  const result = new Map<string, Variable>();
  let collections: Map<string, VariableCollection> | undefined;
  const existing = new Map<string, Variable>();
  if (variables.length && figma.variables.getLocalVariablesAsync) {
    for (const item of await figma.variables.getLocalVariablesAsync()) {
      existing.set(
        `${item.variableCollectionId}:${item.name}:${item.resolvedType}`,
        item,
      );
    }
  }
  for (const plan of variables) {
    if (plan.unresolved !== undefined) {
      warnings.add(`Skipped variable "${plan.path}": ${plan.unresolved}`);
      continue;
    }
    collections ??= byName(
      await figma.variables.getLocalVariableCollectionsAsync(),
    );
    const identity = variableIdentity({ collection: plan.collectionName, name: plan.name, type: plan.type });
    const name = sanitizeName((options?.prefix ?? "") + identity.collection);
    let variable: Variable | undefined;
    try {
      let collection = collections.get(name);
      if (!collection) {
        collection = figma.variables.createVariableCollection(name);
        collections.set(name, collection);
      }
      const modeId = collection.defaultModeId ?? collection.modes[0]?.modeId;
      if (!modeId) {
        warnings.add(`Variable collection "${name}" has no writable mode`);
        continue;
      }
      const variableName = identity.name;
      const key = `${collection.id}:${variableName}:${plan.type}`;
      const match = existing.get(key);
      if (match) {
        result.set(plan.path, match);
        continue;
      }
      variable = figma.variables.createVariable(
        variableName,
        collection,
        plan.type,
      );
      const target = plan.alias && result.get(plan.alias);
      if (plan.alias && !target)
        warnings.add(
          `Variable "${plan.path}" lost alias to "${plan.alias}"; using resolved value`,
        );
      if (target) {
        try {
          variable.setValueForMode(
            modeId,
            figma.variables.createVariableAlias(target),
          );
        } catch (err) {
          warnings.add(
            `Could not link "${plan.path}" to "${plan.alias}"; using resolved value: ${String(err)}`,
          );
          variable.setValueForMode(modeId, plan.value);
        }
      } else {
        variable.setValueForMode(modeId, plan.value);
      }
      if (plan.description) variable.description = plan.description;
      existing.set(key, variable);
      result.set(plan.path, variable);
    } catch (err) {
      variable?.remove();
      warnings.add(`Failed to create variable "${plan.path}": ${String(err)}`);
    }
  }
  return result;
}

/** Create paint/text styles from Penpot color/typography libraries. */
export async function createStyles(
  fileData: PenpotFileData,
  warnings: WarningCollector,
  resolveImage?: ImageResolver,
  options?: InspectionOptions,
) {
  const colorStyles = new Map<string, PaintStyle>();
  const textStyles = new Map<string, TextStyle>();
  const [paints, texts] = await Promise.all([
    fileData.colors.size
      ? figma.getLocalPaintStylesAsync().catch((err) => {
          warnings.add(`Could not look up paint styles: ${String(err)}`);
          return [];
        })
      : [],
    fileData.typographies.size
      ? figma.getLocalTextStylesAsync().catch((err) => {
          warnings.add(`Could not look up text styles: ${String(err)}`);
          return [];
        })
      : [],
  ]);
  const paintsByName = byName(paints);
  const textsByName = byName(texts);

  for (const color of fileData.colors.values()) {
    try {
      const name = (options?.prefix ?? "") + styleName(color);
      let style = paintsByName.get(name);
      if (style && options?.reuseStyles) {
        colorStyles.set(color.id, style);
        continue;
      }
      const paint = fillToPaint(
        {
          fillColor: color.color,
          fillColorGradient: color.gradient,
          fillImage: color.image,
          fillOpacity: color.opacity,
        },
        1,
        color.image && resolveImage?.(color.image.id),
      );
      if (!paint) {
        warnings.add(
          `Skipped color style "${name}": ${color.image ? "missing image" : "invalid paint"}`,
        );
        continue;
      }
      if (!style) {
        style = figma.createPaintStyle();
        style.name = name;
        paintsByName.set(name, style);
      }
      style.paints = [paint];
      colorStyles.set(color.id, style);
    } catch (err) {
      warnings.add(
        `Failed to create color style "${color.name ?? color.id}": ${String(err)}`,
      );
    }
  }

  for (const typo of fileData.typographies.values()) {
    try {
      const name = (options?.prefix ?? "") + styleName(typo);
      let style = textsByName.get(name);
      if (style && options?.reuseStyles) {
        textStyles.set(typo.id, style);
        continue;
      }
      const font = await resolveFont(
        mappedFamily(typo.fontFamily, options?.fonts),
        typo.fontWeight,
        typo.fontStyle,
        warnings,
        typo,
      );
      if (!style) {
        style = figma.createTextStyle();
        style.name = name;
        textsByName.set(name, style);
      }
      style.fontName = font;
      const size = parseFontSize(typo.fontSize);
      const height = parseLineHeight(typo.lineHeight);
      const spacing = parseLetterSpacing(typo.letterSpacing);
      if (size !== null) style.fontSize = size;
      if (height) style.lineHeight = height;
      if (spacing) style.letterSpacing = spacing;
      style.textCase = normalizeTextCase(typo.textTransform);
      style.textDecoration = normalizeTextDecoration(typo.textDecoration);
      textStyles.set(typo.id, style);
    } catch (err) {
      warnings.add(
        `Failed to create text style "${typo.name ?? typo.id}": ${String(err)}`,
      );
    }
  }
  const effect = new Map<string, EffectStyle>();
  if (fileData.tokens && figma.getLocalEffectStylesAsync) {
    const prefix = options?.prefix ?? "";
    const styles = await figma.getLocalEffectStylesAsync().catch((error) => {
      warnings.add(`Could not look up effect styles: ${String(error)}`);
      return [];
    });
    for (const style of styles)
      if (style.name.startsWith(prefix))
        effect.set(style.name.slice(prefix.length).replace(/\//g, "."), style);
  }
  return { color: colorStyles, text: textStyles, effect };
}

export function compatibleComponent(root: ComponentNode, signature: string, types?: string[]): boolean {
  const stack: SceneNode[] = [root];
  const counts = signature.split(",");
  let index = 0;
  while (stack.length) {
    const node = stack.pop()!;
    const children = "children" in node ? node.children : undefined;
    if ((types && node.type !== types[index]) || counts[index] !== String(children?.length ?? 0))
      return false;
    index++;
    if (children)
      for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]);
  }
  return index === counts.length && (!types || index === types.length);
}

export async function reuseComponent(
  key: string,
  options: InspectionOptions,
  warnings: WarningCollector,
) {
  const match = options.components?.[key];
  if (!match?.id || !match.signature) return;
  const master = await figma.getNodeByIdAsync(match.id);
  if (master?.type === "COMPONENT" && !master.remote &&
      compatibleComponent(master, match.signature, match.types)) return master;
  warnings.add(
    `Component ${key} changed or was removed. Created a local definition instead.`,
  );
}

const fields: Record<string, VariableBindableNodeField> = {
  opacity: "opacity",
  width: "width",
  height: "height",
  gap: "itemSpacing",
  minWidth: "minWidth",
  minHeight: "minHeight",
  maxWidth: "maxWidth",
  maxHeight: "maxHeight",
  borderRadius: "cornerRadius",
  cornerRadius: "cornerRadius",
  visible: "visible",
  paddingTop: "paddingTop",
  paddingBottom: "paddingBottom",
  paddingLeft: "paddingLeft",
  paddingRight: "paddingRight",
  strokeWidth: "strokeWeight",
  r1: "topLeftRadius",
  r2: "topRightRadius",
  r3: "bottomRightRadius",
  r4: "bottomLeftRadius",
};
const textFields: Record<VariableBindableTextField, true> = {
  fontFamily: true,
  fontSize: true,
  fontStyle: true,
  fontWeight: true,
  letterSpacing: true,
  lineHeight: true,
  paragraphSpacing: true,
  paragraphIndent: true,
};

function bindingField(field: string, shape: PenpotShape): VariableBindableNodeField | undefined {
  if (field === "rowGap" || field === "columnGap") {
    if (shape.layout === "grid") return field === "rowGap" ? "gridRowGap" : "gridColumnGap";
    const horizontal = !!shape.layoutFlexDir?.startsWith("row");
    return horizontal === (field === "columnGap") ? "itemSpacing" : "counterAxisSpacing";
  }
  return fields[field];
}

export async function bindDesignTokens(
  node: SceneNode,
  shape: PenpotShape,
  variables: Map<string, Variable>,
  effects: Map<string, EffectStyle>,
  warnings: WarningCollector,
) {
  for (const [field, path] of Object.entries(shape.appliedTokens ?? {})) {
    if (field === "fill") continue;
    try {
      const effect = effects.get(path);
      if (
        effect &&
        (field === "shadow" || field === "boxShadow") &&
        "setEffectStyleIdAsync" in node
      ) {
        await node.setEffectStyleIdAsync(effect.id);
        continue;
      }
      const variable = variables.get(path),
        target = bindingField(field, shape);
      if (variable && node.type === "TEXT" && Object.prototype.hasOwnProperty.call(textFields, field) && node.characters.length)
        node.setRangeBoundVariable(0, node.characters.length, field as VariableBindableTextField, variable);
      else if (variable && target && target in node && "setBoundVariable" in node)
        node.setBoundVariable(target, variable);
      else if (
        variable &&
        field === "strokeColor" &&
        "strokes" in node &&
        node.strokes.length === 1 &&
        node.strokes[0].type === "SOLID"
      )
        node.strokes = [
          figma.variables.setBoundVariableForPaint(
            node.strokes[0],
            "color",
            variable,
          ),
        ];
      else
        warnings.add(
          `Kept literal ${field}; no compatible binding for ${path}`,
          shape,
        );
    } catch (error) {
      warnings.add(`Could not bind ${path}: ${String(error)}`, shape);
    }
  }
}

// Penpot stores variant properties on the asset, independently of its layer name.
function variantName(properties: unknown): string | undefined {
  if (!Array.isArray(properties) || !properties.length) return;
  const pairs = new Map<string, string>();
  for (const property of properties) {
    if (typeof property?.name !== "string" || typeof property.value !== "string") return;
    const name = property.name.trim(), value = property.value.trim();
    if (!name || !value || /[,=]/.test(name + value) || pairs.has(name)) return;
    pairs.set(name, value);
  }
  return Array.from(pairs, ([name, value]) => `${name}=${value}`).join(", ");
}

export class ComponentMigration {
  private readonly groups = new Map<string, { node: ComponentNode; name: string }[]>();
  constructor(private readonly warnings: WarningCollector) {}
  record(shape: PenpotShape, node: ComponentNode) {
    if (!shape.variantId || node.parent?.type === "COMPONENT_SET") return;
    const key = `${node.parent?.id}:${shape.variantId}`;
    const group = this.groups.get(key);
    const entry = { node, name: variantName(shape.variantProperties) ?? node.name };
    if (group) group.push(entry);
    else this.groups.set(key, [entry]);
  }
  async finish(checkpoint: () => Promise<void>) {
    for (const group of this.groups.values()) {
      await checkpoint();
      const parent = group[0].node.parent;
      if (
        group.length < 2 ||
        !parent ||
        !("appendChild" in parent) ||
        parent.type === "DOCUMENT" ||
        new Set(group.map((c) => c.name)).size !== group.length ||
        group.some((c) => !c.name.includes("="))
      ) {
        this.warnings.add(
          `Kept ${group[0].name} as an independent component: incompatible variant names or parent`,
        );
        continue;
      }
      const nodes = group.map(({ node }) => node);
      const original = nodes.map((node) => node.name);
      let set: ComponentSetNode | undefined;
      try {
        for (const { node, name } of group) if (node.name !== name) node.name = name;
        set = figma.combineAsVariants(nodes, parent);
        set.setPluginData("penpot:variants", "1");
        set.name = parent.name;
      } catch (error) {
        if (!set) nodes.forEach((node, i) => { if (node.name !== original[i]) node.name = original[i]; });
        this.warnings.add(`Variant conversion: ${String(error)}`);
      }
    }
  }
}
