import type { PenpotFileData } from '../shared/penpot';
import { planVariables } from '../shared/convert/tokens';
import { fillToPaint } from '../shared/convert/paint';
import { normalizeTextCase, normalizeTextDecoration, parseFontSize, parseLetterSpacing, parseLineHeight } from '../shared/convert/text';
import type { WarningCollector } from '../shared/convert/warnings';
import type { ImageResolver } from './paints';
import { resolveFont } from './text';

function sanitizeName(name: string): string {
  return name.replace(/[{}\[\]<>:"|?*]/g, '_').trim() || 'Unnamed';
}

function styleName(asset: { id: string; name?: string; path?: string }): string {
  const name = asset.name ?? asset.id;
  return sanitizeName(asset.path ? `${asset.path}/${name}` : name);
}

function byName<T extends { name: string }>(items: readonly T[]): Map<string, T> {
  const index = new Map<string, T>();
  for (const item of items) index.set(item.name, item);
  return index;
}

/** Create Figma variables in dependency order so aliases stay editable. */
export async function createVariables(fileData: PenpotFileData, warnings: WarningCollector): Promise<Map<string, Variable>> {
  const { variables } = planVariables(fileData.tokens);
  const result = new Map<string, Variable>();
  let collections: Map<string, VariableCollection> | undefined;
  const existing = new Map<string, Variable>();
  if (variables.length && figma.variables.getLocalVariablesAsync) {
    for (const item of await figma.variables.getLocalVariablesAsync()) {
      existing.set(`${item.variableCollectionId}:${item.name}:${item.resolvedType}`, item);
    }
  }
  for (const plan of variables) {
    if (plan.unresolved !== undefined) {
      warnings.add(`Skipped variable "${plan.path}": ${plan.unresolved}`);
      continue;
    }
    collections ??= byName(await figma.variables.getLocalVariableCollectionsAsync());
    const name = sanitizeName(plan.collectionName);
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
      const variableName = sanitizeName(plan.name.replace(/\./g, '/'));
      const match = existing.get(`${collection.id}:${variableName}:${plan.type}`);
      if (match) {
        result.set(plan.path, match);
        continue;
      }
      variable = figma.variables.createVariable(variableName, collection, plan.type);
      const target = plan.alias && result.get(plan.alias);
      if (plan.alias && !target) warnings.add(`Variable "${plan.path}" lost alias to "${plan.alias}"; using resolved value`);
      if (target) {
        try {
          variable.setValueForMode(modeId, figma.variables.createVariableAlias(target));
        } catch (err) {
          warnings.add(`Could not link "${plan.path}" to "${plan.alias}"; using resolved value: ${String(err)}`);
          variable.setValueForMode(modeId, plan.value);
        }
      } else {
        variable.setValueForMode(modeId, plan.value);
      }
      if (plan.description) variable.description = plan.description;
      result.set(plan.path, variable);
    } catch (err) {
      variable?.remove();
      warnings.add(`Failed to create variable "${plan.path}": ${String(err)}`);
    }
  }
  return result;
}

/** Create paint/text styles from Penpot color/typography libraries. */
export async function createStyles(fileData: PenpotFileData, warnings: WarningCollector, resolveImage?: ImageResolver): Promise<{ color: Map<string, PaintStyle>; text: Map<string, TextStyle> }> {
  const colorStyles = new Map<string, PaintStyle>();
  const textStyles = new Map<string, TextStyle>();
  const [paints, texts] = await Promise.all([
    fileData.colors.size ? figma.getLocalPaintStylesAsync().catch(err => {
      warnings.add(`Could not look up paint styles: ${String(err)}`);
      return [];
    }) : [],
    fileData.typographies.size ? figma.getLocalTextStylesAsync().catch(err => {
      warnings.add(`Could not look up text styles: ${String(err)}`);
      return [];
    }) : []
  ]);
  const paintsByName = byName(paints);
  const textsByName = byName(texts);

  for (const color of fileData.colors.values()) {
    try {
      const name = styleName(color);
      const paint = fillToPaint(
        { fillColor: color.color, fillColorGradient: color.gradient, fillImage: color.image, fillOpacity: color.opacity },
        1,
        color.image && resolveImage?.(color.image.id)
      );
      if (!paint) {
        warnings.add(`Skipped color style "${name}": ${color.image ? 'missing image' : 'invalid paint'}`);
        continue;
      }
      let style = paintsByName.get(name);
      if (!style) {
        style = figma.createPaintStyle();
        style.name = name;
        paintsByName.set(name, style);
      }
      style.paints = [paint];
      colorStyles.set(color.id, style);
    } catch (err) {
      warnings.add(`Failed to create color style "${color.name ?? color.id}": ${String(err)}`);
    }
  }

  for (const typo of fileData.typographies.values()) {
    try {
      const name = styleName(typo);
      const font = await resolveFont(typo.fontFamily, typo.fontWeight, typo.fontStyle, warnings, typo);
      let style = textsByName.get(name);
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
      warnings.add(`Failed to create text style "${typo.name ?? typo.id}": ${String(err)}`);
    }
  }
  return { color: colorStyles, text: textStyles };
}
