import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTextNode, preloadFonts, resolveFont } from '../src/sandbox/text';
import { WarningCollector } from '../src/shared/convert/warnings';
import type { PenpotShape } from '../src/shared/penpot';

const shape: PenpotShape = { id: 't', type: 'text', name: 'Caption', width: 140, height: 40 };

function setup() {
  const rangeColors = new Map<number, Paint[]>();
  let base: Paint[] = [{ type: 'SOLID', color: { r: 0, g: 0, b: 0 } }];
  const node = {
    fontSize: 12,
    get fills() { return base; },
    set fills(value: Paint[]) { base = value; rangeColors.clear(); },
    resize: vi.fn(), setRangeFontName: vi.fn(), setRangeFontSize: vi.fn(), setRangeLineHeight: vi.fn(),
    setRangeLetterSpacing: vi.fn(), setRangeTextCase: vi.fn(), setRangeTextDecoration: vi.fn(),
    setRangeFills(start: number, end: number, paints: Paint[]) {
      for (let i = start; i < end; i++) rangeColors.set(i, paints);
    }
  };
  const loadFontAsync = vi.fn(async (_font: FontName) => undefined);
  const createText = vi.fn(() => node);
  vi.stubGlobal('figma', { loadFontAsync, createText });
  const ctx = { warnings: new WarningCollector(), resolveImage: () => null };
  return { node, rangeColors, loadFontAsync, createText, ctx };
}

afterEach(() => { vi.unstubAllGlobals(); });

describe('text import', () => {
  it('keeps range colors over the base and inherits paragraph styles across UTF-16 ranges', async () => {
    const { node, rangeColors, loadFontAsync, ctx } = setup();
    const text = await createTextNode({ ...shape, fills: [{ fillColor: '#00f' }], fontSize: 14,
      content: { type: 'root', verticalAlign: 'bottom', children: [{ children: [
        { textAlign: 'center', fontFamily: 'Example', fontWeight: '700', fontStyle: 'italic', fontSize: 18,
          lineHeight: '1.25', children: [{ text: '𝄞' }, { text: 'B', fills: [{ fillColor: '#f00' }] }] },
        { textAlign: 'right', children: [{ text: 'C' }] }
      ] }] }
    }, ctx);
    expect(text).toMatchObject({ characters: '𝄞B\nC', fontName: { family: 'Example', style: 'Bold Italic' },
      textAlignHorizontal: 'CENTER', textAlignVertical: 'BOTTOM', fontSize: 18, lineHeight: { unit: 'PERCENT', value: 125 },
      textAutoResize: 'NONE' });
    expect(node.resize).toHaveBeenCalledWith(140, 40);
    expect(node.fills[0]).toMatchObject({ color: { b: 1 } });
    expect(rangeColors.get(2)?.[0]).toMatchObject({ color: { r: 1, b: 0 } });
    expect(node.setRangeFontSize).toHaveBeenCalledWith(4, 5, 14);
    expect(node.setRangeLineHeight).toHaveBeenCalledWith(4, 5, { unit: 'AUTO' });
    expect(loadFontAsync).toHaveBeenCalledTimes(2);
    expect(ctx.warnings.warnings[0]?.message).toContain('Mixed paragraph alignment');
  });

  it.each([false, true])('preserves editable styles and paragraph gaps with Performance mode %s', async performanceMode => {
    const { node, rangeColors, ctx } = setup();
    const fill = vi.spyOn(node, 'setRangeFills');
    const emphasis = { fontWeight: 700, fontSize: 18, textDecoration: 'underline', fills: [{ fillColor: '#f00' }] };
    const text = await createTextNode({ ...shape, fontSize: 14, fills: [{ fillColor: '#00f' }],
      content: { type: 'root', children: [{ children: [
        { lineHeight: '125%', letterSpacing: '1px', children: [
          { text: 'A', fills: [{ fillColor: '#0000ff' }] },
          { text: '𝄞', ...emphasis },
          { text: 'B', ...emphasis, lineHeight: 1.25, letterSpacing: 1, fills: [{ fillColor: '#ff0000' }] }
        ] },
        { lineHeight: '125%', letterSpacing: '1px', children: [
          { text: 'C', ...emphasis }, { text: 'D', ...emphasis, fills: [{ fillColor: '#0f0' }] }
        ] }
      ] }] }
    }, { ...ctx, performanceMode });
    expect(text.characters).toBe('A𝄞B\nCD');
    expect(node.fills[0]).toMatchObject({ color: { r: 0, b: 1 } });
    expect(rangeColors.get(4)).toBeUndefined();
    for (const i of [1, 2, 3, 5]) expect(rangeColors.get(i)?.[0]).toMatchObject({ color: { r: 1, g: 0 } });
    expect(rangeColors.get(6)?.[0]).toMatchObject({ color: { r: 0, g: 1 } });
    const ranges = performanceMode ? [[1, 4], [5, 6], [6, 7]] : [[1, 3], [3, 4], [5, 6], [6, 7]];
    expect(node.setRangeFontName.mock.calls).toEqual(ranges.map(([a, b]) => [a, b, { family: 'Inter', style: 'Bold' }]));
    expect(node.setRangeFontSize.mock.calls).toEqual(ranges.map(([a, b]) => [a, b, 18]));
    expect(node.setRangeTextDecoration.mock.calls).toEqual(ranges.map(([a, b]) => [a, b, 'UNDERLINE']));
    expect(node.setRangeLineHeight).toHaveBeenCalledTimes(performanceMode ? 0 : 1);
    expect(node.setRangeLetterSpacing).toHaveBeenCalledTimes(performanceMode ? 0 : 1);
    expect(fill).toHaveBeenCalledTimes(performanceMode ? 3 : 5);
  });

  it('resets nondefault instance styles even in Performance mode', async () => {
    const { node, ctx } = setup();
    const existing = Object.assign(node, { textCase: 'UPPER', textDecoration: 'UNDERLINE',
      textAlignHorizontal: 'RIGHT', textAlignVertical: 'BOTTOM', characters: 'Old' }) as unknown as TextNode;
    await createTextNode({ ...shape, characters: '' }, { ...ctx, performanceMode: true }, existing);
    expect(existing).toMatchObject({ textCase: 'ORIGINAL', textDecoration: 'NONE', textAlignHorizontal: 'LEFT',
      textAlignVertical: 'TOP', characters: '' });
  });

  it('keeps text visible without fills and preserves width on an auto-height instance override', async () => {
    const { node, createText, ctx } = setup();
    const existing = node as unknown as TextNode;
    await createTextNode({ ...shape, characters: 'New', growType: 'auto-height' }, ctx, existing);
    expect(createText).not.toHaveBeenCalled();
    expect(existing.characters).toBe('New');
    expect(node.fills[0]).toMatchObject({ type: 'SOLID' });
    expect(node.resize).toHaveBeenCalledWith(140, 40);
    expect(existing.textAutoResize).toBe('HEIGHT');
  });

  it('matches installed display families and named weights once across a batch', async () => {
    const { loadFontAsync, ctx } = setup();
    const installed = [
      { family: 'Source Sans Pro', style: 'Bold' },
      { family: 'IRAN Sans X', style: 'DemiBold' },
      { family: 'IRANYekan(FaNum)', style: 'Medium' }
    ];
    const list = vi.fn(async () => installed.map(fontName => ({ fontName })));
    figma.listAvailableFontsAsync = list;
    loadFontAsync.mockImplementation(async ({ family, style }) => {
      if (!installed.some(f => f.family === family && f.style === style)) throw new Error('missing');
      return undefined;
    });
    const batch = ['sourcesanspro', 'IRANSansX', 'IRANYekanFN'].map((fontFamily, i) => ({
      ...shape, id: String(i), fontFamily, fontWeight: [700, 600, 500][i], characters: 'text'
    }));
    await preloadFonts(batch, ctx);
    const attempts = loadFontAsync.mock.calls.length;
    for (const [i, item] of batch.entries()) {
      expect((await createTextNode(item, ctx)).fontName).toEqual(installed[i]);
    }
    expect(loadFontAsync).toHaveBeenCalledTimes(attempts);
    expect(list).toHaveBeenCalledTimes(1);
    expect(ctx.warnings.warnings).toEqual([]);
  });

  it('uses the nearest available weight instead of silently losing emphasis', async () => {
    const { loadFontAsync, ctx } = setup();
    const family = 'IRANSansX';
    figma.listAvailableFontsAsync = async () => ['Regular', 'Bold'].map(style => ({ fontName: { family, style } }));
    loadFontAsync.mockImplementation(async font => {
      if (!['Regular', 'Bold'].includes(font.style)) throw new Error('missing');
      return undefined;
    });
    expect(await resolveFont(family, 600, 'normal', ctx.warnings)).toEqual({ family, style: 'Bold' });
    expect(ctx.warnings.warnings[0]?.message).toContain('using IRANSansX Bold');
  });

  it('maps trimmed and implicit families consistently and uses the first strong letter for bidi', async () => {
    const { ctx } = setup();
    const options = { ...ctx, inspection: { fonts: { Inter: 'Default', Old: 'New' } } };
    expect(await createTextNode({ ...shape, characters: '۱۲۳ – Français متن' }, options)).toMatchObject({
      fontName: { family: 'Default' }, textAlignHorizontal: 'LEFT'
    });
    expect(await createTextNode({ ...shape, fontFamily: ' Old ', characters: '… ﺳﻼﻡ' }, options)).toMatchObject({
      fontName: { family: 'New' }, textAlignHorizontal: 'RIGHT'
    });
  });

  it('keeps typography and paint style links on noninitial UTF-16 ranges', async () => {
    const { ctx, node } = setup();
    const typography = vi.fn(), paint = vi.fn();
    Object.assign(node, { setRangeTextStyleIdAsync: typography, setRangeFillStyleIdAsync: paint });
    const content = { type: 'root', children: [{ children: [{ children: [
      { text: '𝄞' }, { text: 'سلام', typographyRefId: 'body', fontSize: 24, fontWeight: 700,
        fills: [{ fillColorRefId: 'ink', fillColor: '#111111' }] }
    ] }] }] };
    await createTextNode({ ...shape, content }, { ...ctx, performanceMode: true,
      textStyles: new Map([['body', { id: 'localText' } as TextStyle]]), colorStyles: new Map([['ink', 'localInk']]) });
    expect(typography).toHaveBeenCalledWith(2, 6, 'localText');
    expect(paint).toHaveBeenCalledWith(2, 6, 'localInk');
    expect(node.setRangeFontSize).not.toHaveBeenCalled();
    expect(node.setRangeFontName).not.toHaveBeenCalled();
  });

  it('respects RTL while preserving source text and explicit alignment', async () => {
    const { ctx } = setup();
    const text = '123 - متن';
    const content = { type: 'root', children: [{ children: [{ textDirection: 'rtl', children: [{ text }] }] }] };
    expect(await createTextNode({ ...shape, content }, ctx)).toMatchObject({ characters: text, textAlignHorizontal: 'RIGHT' });
    expect((await createTextNode({ ...shape, content, textAlign: 'left' }, ctx)).textAlignHorizontal).toBe('LEFT');
    expect((await createTextNode({ ...shape, characters: 'متن' }, ctx)).textAlignHorizontal).toBe('RIGHT');
  });

  it('warns once per substitution and shares in-flight and fallback loads', async () => {
    const { loadFontAsync, ctx } = setup();
    loadFontAsync.mockImplementation(async font => {
      if (font.family !== 'Inter') throw new Error('missing');
      return undefined;
    });
    const fonts = await Promise.all(['bold', '700', 'regular'].map(weight =>
      resolveFont('Absent', weight, 'normal', ctx.warnings, shape)));
    expect(fonts[0]).toEqual({ family: 'Inter', style: 'Regular' });
    expect(loadFontAsync).toHaveBeenCalledTimes(3);
    expect(ctx.warnings.warnings).toHaveLength(2);
    expect(ctx.warnings.warnings[0]?.message).toMatch(/Absent.*Inter Regular/);
  });
});
