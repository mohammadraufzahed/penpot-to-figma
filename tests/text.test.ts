import { afterEach, describe, expect, it, vi } from 'vitest';
import { createTextNode, resolveFont } from '../src/sandbox/text';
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
