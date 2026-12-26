import { afterEach, describe, expect, it, vi } from 'vitest';
import { bindDesignTokens, ComponentMigration, createStyles, createVariables, reuseComponent } from '../src/sandbox/libraries';
import { planVariables } from '../src/shared/convert/tokens';
import { WarningCollector } from '../src/shared/convert/warnings';
import type { PenpotFileData } from '../src/shared/penpot';

function library(): PenpotFileData {
  return {
    meta: { id: 'lib', name: 'Library' }, pages: [], shapes: new Map(), pageRootIds: new Map(),
    components: new Map(), colors: new Map(), typographies: new Map(), media: new Map()
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('Penpot token libraries', () => {
  it('resolves local, qualified and active-theme references without leaking wrapper fields into names', () => {
    const { variables, resolved } = planVariables({
      sets: {
        semantic: { name: 'Semantic', tokens: { action: { value: '{color.primary}' }, outline: { value: '{core.color.primary}' } } },
        core: { name: 'Core', tokens: {
          color: { primary: { name: 'primary', value: '#fff', type: 'color', description: 'Default' } },
          local: { value: '{color.primary}' }
        } },
        dark: { name: 'Dark', tokens: { 'color.primary': { value: '#000', type: 'color' } } }
      },
      themes: { night: { sets: ['dark'] } }, activeThemes: ['night']
    });
    expect(variables.find(v => v.path === 'core.color.primary')).toMatchObject({
      collectionName: 'Core', name: 'color.primary', description: 'Default', type: 'COLOR'
    });
    expect(resolved.get('semantic.action')).toBe('#000');
    expect(resolved.get('semantic.outline')).toBe('#fff');
    expect(resolved.get('core.local')).toBe('#fff');
  });

  it('keeps DTCG set names intact and converts numeric strings, structured colors and dimensions', () => {
    const { variables } = planVariables({
      'core.v1': {
        weight: { $type: 'number', $value: '400' },
        space: { $type: 'dimension', $value: { value: 12, unit: 'px' } },
        brand: { $type: 'color', $value: { colorSpace: 'srgb', components: [0.2, 0.4, 1], alpha: 0.8 } },
        code: { $type: 'string', $value: '001' }
      }
    });
    expect(variables).toMatchObject([
      { collectionName: 'core.v1', type: 'FLOAT', value: 400 },
      { type: 'FLOAT', value: 12 },
      { type: 'COLOR', value: { r: 0.2, g: 0.4, b: 1, a: 0.8 } },
      { type: 'STRING', value: '001' }
    ]);
  });

  it('links aliases to existing prefixed variables without overwriting local values', async () => {
    const file = library();
    file.tokens = { core: { 'space.base': { $value: 12 }, gap: { $value: '{space.base}' } } };
    const base = { id: 'local', name: 'space/base', variableCollectionId: 'core', resolvedType: 'FLOAT' };
    const write = vi.fn();
    const create = vi.fn(() => ({ setValueForMode: write }));
    vi.stubGlobal('figma', { variables: {
      getLocalVariableCollectionsAsync: async () => [{ id: 'core', name: 'UI/core', defaultModeId: 'light' }],
      getLocalVariablesAsync: async () => [base], createVariable: create,
      createVariableAlias: (v: Variable) => ({ type: 'VARIABLE_ALIAS', id: v.id })
    } });
    const result = await createVariables(file, new WarningCollector(), { prefix: 'UI/' });
    expect(result.get('core.space.base')).toBe(base);
    expect(create).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledWith('light', { type: 'VARIABLE_ALIAS', id: 'local' });
  });

  it('binds gap variables on the correct grid and vertical flex axes', async () => {
    const setBoundVariable = vi.fn();
    const node = { gridRowGap: 0, itemSpacing: 0, setBoundVariable } as unknown as FrameNode;
    const variable = { id: 'gap' } as Variable;
    for (const layout of ['grid', 'flex'] as const) {
      await bindDesignTokens(node, { id: 'a', name: 'List', type: 'frame', layout,
        layoutFlexDir: 'column', appliedTokens: { rowGap: 'spacing' } },
        new Map([['spacing', variable]]), new Map(), new WarningCollector());
    }
    expect(setBoundVariable.mock.calls).toEqual([['gridRowGap', variable], ['itemSpacing', variable]]);
  });

  it('creates editable forward aliases and warns instead of inserting zero for broken or cyclic references', async () => {
    const file = library();
    file.tokens = {
      semantic: { gap: { $value: '{space.base}' }, missing: { $value: '{no.such.token}' } },
      base: { 'space.base': { $value: '8px' } },
      broken: { first: { $value: '{second}' }, second: { $value: '{first}' } }
    };
    const collections: string[] = [];
    const values = new Map<string, unknown>();
    vi.stubGlobal('figma', { variables: {
      getLocalVariableCollectionsAsync: async () => [],
      createVariableCollection(name: string) {
        collections.push(name);
        return { name, defaultModeId: 'default' };
      },
      createVariable: (name: string) => ({
        id: name,
        setValueForMode: (_mode: string, value: unknown) => values.set(name, value)
      }),
      createVariableAlias: (variable: Variable) => ({ type: 'VARIABLE_ALIAS', id: variable.id })
    } });
    const warnings = new WarningCollector();
    await createVariables(file, warnings);
    expect(Object.fromEntries(values)).toEqual({
      'space/base': 8, gap: { type: 'VARIABLE_ALIAS', id: 'space/base' }
    });
    expect(collections.sort()).toEqual(['base', 'semantic']);
    expect(warnings.warnings.map(w => w.message)).toEqual(expect.arrayContaining([
      expect.stringContaining('no.such.token'), expect.stringContaining('broken.first'), expect.stringContaining('broken.second')
    ]));
  });
});

describe('library styles', () => {
  it('can reuse image styles without decoding the missing source asset', async () => {
    const file = library();
    file.colors.set('img', { id: 'img', name: 'Photo', image: { id: 'missing' } });
    const style = { name: 'Shared/Photo' };
    vi.stubGlobal('figma', { getLocalPaintStylesAsync: async () => [style] });
    const result = await createStyles(file, new WarningCollector(), undefined, { prefix: 'Shared/', reuseStyles: true });
    expect(result.color.get('img')).toBe(style);
  });

  it('indexes styles once and preserves paint transforms, transparency, image references and typography', async () => {
    const file = library();
    file.colors.set('a', { id: 'a', name: 'Brand', path: 'Palette', color: '#ff000080', opacity: 0.5 });
    file.colors.set('b', { id: 'b', name: 'Brand', path: 'Fades', opacity: 0.75, gradient: {
      type: 'linear', startX: 0, startY: 0.5, endX: 1, endY: 0.5, width: 1,
      stops: [{ color: '#ff000080', offset: 0, opacity: 0.5 }, { color: '#fff', offset: 1 }]
    } });
    file.colors.set('c', { id: 'c', name: 'Photo', image: { id: 'photo' } });
    file.colors.set('d', { id: 'd', name: 'Missing', image: { id: 'missing' } });
    file.typographies.set('body', { id: 'body', name: 'Body', fontFamily: 'Inter', fontWeight: '700', fontStyle: 'italic', lineHeight: '1.5' });
    file.typographies.set('label', { id: 'label', name: 'Label', fontFamily: 'Inter', letterSpacing: '2%' });
    const existing = { name: 'Palette/Brand' };
    const getLocalPaintStylesAsync = vi.fn(async () => [existing]);
    const getLocalTextStylesAsync = vi.fn(async () => []);
    vi.stubGlobal('figma', {
      getLocalPaintStylesAsync, getLocalTextStylesAsync,
      createPaintStyle: () => ({}), createTextStyle: () => ({}), loadFontAsync: async () => undefined
    });
    const warnings = new WarningCollector();
    const { color, text } = await createStyles(file, warnings, id => id === 'photo' ? 'hash' : null);
    expect(getLocalPaintStylesAsync).toHaveBeenCalledTimes(1);
    expect(getLocalTextStylesAsync).toHaveBeenCalledTimes(1);
    expect(color.get('a')).toBe(existing);
    expect(color.get('a')?.paints[0]).toMatchObject({ type: 'SOLID', opacity: 64 / 255 });
    expect(color.get('b')).toMatchObject({ name: 'Fades/Brand', paints: [{
      type: 'GRADIENT_LINEAR', opacity: 0.75,
      gradientTransform: [[1, 0, 0], [expect.closeTo(0), 1, 0]],
      gradientStops: [{ position: 0, color: { a: 64 / 255 } }, { position: 1, color: { a: 1 } }]
    }] });
    expect(color.get('c')?.paints[0]).toMatchObject({ type: 'IMAGE', imageHash: 'hash' });
    expect(color.has('d')).toBe(false);
    expect(warnings.warnings[0]?.message).toContain('Missing');
    expect(text.get('body')).toMatchObject({ fontName: { family: 'Inter', style: 'Bold Italic' }, lineHeight: { unit: 'PERCENT', value: 150 } });
    expect(text.get('label')?.letterSpacing).toEqual({ unit: 'PERCENT', value: 2 });
  });
});

describe('component migration', () => {
  it('rejects type changes between inspection and import even if the counts still match', async () => {
    vi.stubGlobal('figma', { getNodeByIdAsync: async () => ({ type: 'COMPONENT', children: [{ type: 'VECTOR' }] }) });
    const warnings = new WarningCollector();
    expect(await reuseComponent('source', { components: { source: {
      id: 'local', signature: '1,0', types: ['COMPONENT', 'TEXT']
    } } }, warnings)).toBeUndefined();
    expect(warnings.warnings[0]?.message).toContain('changed');
  });

  it('uses asset properties to group identically named variants and restores names on failure', async () => {
    const parent = { id: 'p', type: 'FRAME', name: 'Button', appendChild: vi.fn() };
    const migration = new ComponentMigration(new WarningCollector());
    const nodes = ['On', 'Off'].map(value => {
      const node = { name: 'Button', parent } as unknown as ComponentNode;
      migration.record({ id: value, type: 'frame', name: 'Button', variantId: 'set',
        variantProperties: [{ name: 'State', value }] }, node);
      return node;
    });
    let names: string[] = [];
    vi.stubGlobal('figma', { combineAsVariants(group: ComponentNode[]) {
      names = group.map(n => n.name);
      throw new Error('Cannot group');
    } });
    await migration.finish(async () => {});
    expect(names).toEqual(['State=On', 'State=Off']);
    expect(nodes.map(n => n.name)).toEqual(['Button', 'Button']);
  });
});
