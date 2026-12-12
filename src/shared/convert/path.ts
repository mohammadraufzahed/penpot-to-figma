export type PathCommand = 'moveTo' | 'lineTo' | 'curveTo' | 'close';

export interface NormalizedSegment {
  command: PathCommand;
  x?: number;
  y?: number;
  c1x?: number;
  c1y?: number;
  c2x?: number;
  c2y?: number;
}

function normalizeCommand(command: string): PathCommand | null {
  switch (command) {
    case 'moveTo':
    case 'move-to':
      return 'moveTo';
    case 'lineTo':
    case 'line-to':
      return 'lineTo';
    case 'curveTo':
    case 'curve-to':
      return 'curveTo';
    case 'closePath':
    case 'close-path':
      return 'close';
    default:
      return null;
  }
}

const PATH_TOKEN = /[AaCcHhLlMmQqSsTtVvZz]|[-+]?(?:\d*\.\d+|\d+\.?)(?:[eE][-+]?\d+)?/g;

function isCommand(token: string | undefined): boolean {
  return token !== undefined && /^[AaCcHhLlMmQqSsTtVvZz]$/.test(token);
}

/**
 * Parse SVG path data. Penpot v3 exports path content as a canonical absolute
 * SVG string (M/L/C/Z), while older exports used segment objects. The extra
 * command support keeps hand-authored/legacy SVG-ish data usable; arcs are
 * approximated by their endpoint because Figma vector paths do not encode arcs.
 */
export function parseSvgPathString(data: string): NormalizedSegment[] {
  const tokens = data.match(PATH_TOKEN) ?? [];
  const result: NormalizedSegment[] = [];
  let index = 0;
  let command = '';
  let x = 0;
  let y = 0;
  let startX = 0;
  let startY = 0;
  let lastC2x: number | undefined;
  let lastC2y: number | undefined;
  let lastQx: number | undefined;
  let lastQy: number | undefined;

  const readNumber = (): number | null => {
    const token = tokens[index];
    if (token === undefined || isCommand(token)) return null;
    const value = Number(token);
    if (!Number.isFinite(value)) return null;
    index++;
    return value;
  };

  const resetControls = () => {
    lastC2x = undefined;
    lastC2y = undefined;
    lastQx = undefined;
    lastQy = undefined;
  };

  while (index < tokens.length) {
    if (isCommand(tokens[index])) {
      command = tokens[index++] ?? '';
    }
    if (!command) break;
    const relative = command === command.toLowerCase();
    const upper = command.toUpperCase();

    if (upper === 'Z') {
      result.push({ command: 'close' });
      x = startX;
      y = startY;
      resetControls();
      if (!isCommand(tokens[index])) break;
      continue;
    }

    if (upper === 'M') {
      const px = readNumber();
      const py = readNumber();
      if (px === null || py === null) break;
      x = relative ? x + px : px;
      y = relative ? y + py : py;
      startX = x;
      startY = y;
      result.push({ command: 'moveTo', x, y });
      resetControls();
      command = relative ? 'l' : 'L';
      continue;
    }

    if (upper === 'L') {
      const px = readNumber();
      const py = readNumber();
      if (px === null || py === null) break;
      x = relative ? x + px : px;
      y = relative ? y + py : py;
      result.push({ command: 'lineTo', x, y });
      resetControls();
      continue;
    }

    if (upper === 'H') {
      const px = readNumber();
      if (px === null) break;
      x = relative ? x + px : px;
      result.push({ command: 'lineTo', x, y });
      resetControls();
      continue;
    }

    if (upper === 'V') {
      const py = readNumber();
      if (py === null) break;
      y = relative ? y + py : py;
      result.push({ command: 'lineTo', x, y });
      resetControls();
      continue;
    }

    if (upper === 'C') {
      const c1x0 = readNumber();
      const c1y0 = readNumber();
      const c2x0 = readNumber();
      const c2y0 = readNumber();
      const x0 = readNumber();
      const y0 = readNumber();
      if (c1x0 === null || c1y0 === null || c2x0 === null || c2y0 === null || x0 === null || y0 === null) break;
      const c1x = relative ? x + c1x0 : c1x0;
      const c1y = relative ? y + c1y0 : c1y0;
      const c2x = relative ? x + c2x0 : c2x0;
      const c2y = relative ? y + c2y0 : c2y0;
      x = relative ? x + x0 : x0;
      y = relative ? y + y0 : y0;
      result.push({ command: 'curveTo', c1x, c1y, c2x, c2y, x, y });
      lastC2x = c2x;
      lastC2y = c2y;
      lastQx = undefined;
      lastQy = undefined;
      continue;
    }

    if (upper === 'S') {
      const c2x0 = readNumber();
      const c2y0 = readNumber();
      const x0 = readNumber();
      const y0 = readNumber();
      if (c2x0 === null || c2y0 === null || x0 === null || y0 === null) break;
      const c1x = lastC2x === undefined ? x : 2 * x - lastC2x;
      const c1y = lastC2y === undefined ? y : 2 * y - lastC2y;
      const c2x = relative ? x + c2x0 : c2x0;
      const c2y = relative ? y + c2y0 : c2y0;
      x = relative ? x + x0 : x0;
      y = relative ? y + y0 : y0;
      result.push({ command: 'curveTo', c1x, c1y, c2x, c2y, x, y });
      lastC2x = c2x;
      lastC2y = c2y;
      lastQx = undefined;
      lastQy = undefined;
      continue;
    }

    if (upper === 'Q' || upper === 'T') {
      let qx: number;
      let qy: number;
      let x0: number | null;
      let y0: number | null;
      if (upper === 'Q') {
        const qx0 = readNumber();
        const qy0 = readNumber();
        x0 = readNumber();
        y0 = readNumber();
        if (qx0 === null || qy0 === null) break;
        qx = relative ? x + qx0 : qx0;
        qy = relative ? y + qy0 : qy0;
      } else {
        qx = lastQx === undefined ? x : 2 * x - lastQx;
        qy = lastQy === undefined ? y : 2 * y - lastQy;
        x0 = readNumber();
        y0 = readNumber();
      }
      if (x0 === null || y0 === null) break;
      const endX = relative ? x + x0 : x0;
      const endY = relative ? y + y0 : y0;
      const c1x = x + (2 / 3) * (qx - x);
      const c1y = y + (2 / 3) * (qy - y);
      const c2x = endX + (2 / 3) * (qx - endX);
      const c2y = endY + (2 / 3) * (qy - endY);
      x = endX;
      y = endY;
      result.push({ command: 'curveTo', c1x, c1y, c2x, c2y, x, y });
      lastQx = qx;
      lastQy = qy;
      lastC2x = undefined;
      lastC2y = undefined;
      continue;
    }

    if (upper === 'A') {
      const values: number[] = [];
      for (let i = 0; i < 7; i++) {
        const value = readNumber();
        if (value === null) break;
        values.push(value);
      }
      if (values.length < 7) break;
      x = relative ? x + (values[5] ?? 0) : (values[5] ?? 0);
      y = relative ? y + (values[6] ?? 0) : (values[6] ?? 0);
      result.push({ command: 'lineTo', x, y });
      resetControls();
      continue;
    }

    break;
  }

  return result;
}

/** Normalize Penpot path content (segments array or exported SVG string). */
export function normalizePathSegments(content: unknown): NormalizedSegment[] {
  if (typeof content === 'string') return parseSvgPathString(content);
  if (!Array.isArray(content)) return [];
  const result: NormalizedSegment[] = [];
  for (const raw of content) {
    if (!raw || typeof raw !== 'object') continue;
    const seg = raw as { command?: string; params?: Record<string, unknown> };
    const command = normalizeCommand(String(seg.command ?? ''));
    if (!command) continue;
    const p = seg.params ?? {};
    const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
    result.push({
      command,
      x: num(p.x),
      y: num(p.y),
      c1x: num(p.c1x),
      c1y: num(p.c1y),
      c2x: num(p.c2x),
      c2y: num(p.c2y)
    });
  }
  return result;
}

/** Translate path coordinates, used to make page-space Penpot paths node-local. */
export function translateSegments(segments: NormalizedSegment[], dx: number, dy: number): NormalizedSegment[] {
  if (dx === 0 && dy === 0) return segments;
  return segments.map(segment => ({
    ...segment,
    x: segment.x === undefined ? undefined : segment.x + dx,
    y: segment.y === undefined ? undefined : segment.y + dy,
    c1x: segment.c1x === undefined ? undefined : segment.c1x + dx,
    c1y: segment.c1y === undefined ? undefined : segment.c1y + dy,
    c2x: segment.c2x === undefined ? undefined : segment.c2x + dx,
    c2y: segment.c2y === undefined ? undefined : segment.c2y + dy
  }));
}

/** Convert normalized segments to an SVG path `d` string. */
export function segmentsToSvgPath(segments: NormalizedSegment[]): string {
  const parts: string[] = [];
  for (const seg of segments) {
    switch (seg.command) {
      case 'moveTo':
        parts.push(`M ${seg.x ?? 0} ${seg.y ?? 0}`);
        break;
      case 'lineTo':
        parts.push(`L ${seg.x ?? 0} ${seg.y ?? 0}`);
        break;
      case 'curveTo':
        parts.push(
          `C ${seg.c1x ?? 0} ${seg.c1y ?? 0} ${seg.c2x ?? 0} ${seg.c2y ?? 0} ${seg.x ?? 0} ${seg.y ?? 0}`
        );
        break;
      case 'close':
        parts.push('Z');
        break;
    }
  }
  return parts.join(' ');
}

/**
 * Figma VectorPath data is an SVG path string subset (M/L/C/Q/Z),
 * see https://developers.figma.com/docs/plugins/api/VectorPath
 */
export function segmentsToVectorPaths(
  segments: NormalizedSegment[],
  fillRule: 'evenodd' | 'nonzero' = 'nonzero'
): Array<{ windingRule: 'NONZERO' | 'EVENODD'; data: string }> {
  if (segments.length === 0) return [];
  return [
    {
      windingRule: fillRule === 'evenodd' ? 'EVENODD' : 'NONZERO',
      data: segmentsToSvgPath(segments)
    }
  ];
}
