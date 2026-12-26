import { deflateSync, strToU8 } from "fflate";
import { crc32 } from "./crc32";
import { uuid } from "./uuid";
import { IDENTITY } from "./convert/matrix";

// Stage output in Blob chunks. Keep only the central directory, not file payloads
// or per-entry compression streams, live on the JS heap until the end.
export class BlobChunks {
  private readonly chunks: Blob[] = [];
  private readonly pending: BlobPart[] = [];
  private pendingBytes = 0;
  size = 0;

  append(part: Uint8Array | string): void {
    const data = typeof part === "string" ? strToU8(part) : part;
    this.pending.push(data as Uint8Array<ArrayBuffer>);
    this.size += data.length;
    this.pendingBytes += data.length;
    if (this.pendingBytes >= 2 ** 20 || this.pending.length >= 2048)
      this.flush();
  }

  private flush(): void {
    if (!this.pending.length) return;
    this.chunks.push(new Blob(this.pending));
    this.pending.length = this.pendingBytes = 0;
  }

  blob(type: string): Blob {
    this.flush();
    return new Blob(this.chunks, { type });
  }
}

const MAX32 = 0xffffffff;
function put64(view: DataView, offset: number, n: number): void {
  view.setUint32(offset, n, true);
  view.setUint32(offset + 4, Math.floor(n / 0x100000000), true);
}

/** ZIP64 directory/count/offsets, with known lengths in local headers for
 * Penpot's streaming readers. Each individual member must fit in 32 bits. */
export class ExportZip {
  private readonly data = new BlobChunks();
  private readonly index = new BlobChunks();
  private count = 0;

  add(path: string, data: string | Uint8Array): void {
    const name = strToU8(path);
    if (
      !path ||
      name.length > 65535 ||
      /(^|\/)\.\.(\/|$)|^[\/]|[\\\0]/.test(path)
    )
      throw new Error("Invalid ZIP member name");
    const bytes = typeof data === "string" ? strToU8(data) : data;
    if (bytes.length >= MAX32)
      throw new Error("Individual ZIP entries must be smaller than 4 GiB.");
    const packed =
      bytes.length > 512 && /\.(json|svg)$/.test(path)
        ? deflateSync(bytes, { level: 1, mem: 1 })
        : bytes;
    const offset = this.data.size;
    const local = new Uint8Array(30 + name.length);
    const header = new DataView(local.buffer);
    header.setUint32(0, 0x04034b50, true);
    header.setUint16(4, offset >= MAX32 ? 45 : 20, true);
    header.setUint16(6, 0x800, true); // UTF-8 names
    header.setUint16(8, packed === bytes ? 0 : 8, true);
    header.setUint16(12, 33, true); // DOS date: 1980-01-01
    header.setUint32(14, crc32(bytes), true);
    header.setUint32(18, packed.length, true);
    header.setUint32(22, bytes.length, true);
    header.setUint16(26, name.length, true);
    local.set(name, 30);
    this.data.append(local);
    this.data.append(packed);

    const extra = offset >= MAX32 ? 12 : 0;
    const record = new Uint8Array(46 + name.length + extra);
    const entry = new DataView(record.buffer);
    entry.setUint32(0, 0x02014b50, true);
    entry.setUint16(4, 45, true);
    record.set(local.subarray(4, 28), 6);
    entry.setUint16(30, extra, true);
    entry.setUint32(42, Math.min(offset, MAX32), true);
    record.set(name, 46);
    if (extra) {
      entry.setUint16(46 + name.length, 1, true);
      entry.setUint16(48 + name.length, 8, true);
      put64(entry, 50 + name.length, offset);
    }
    this.index.append(record);
    this.count++;
  }

  json(path: string, data: unknown): void {
    this.add(path, JSON.stringify(data));
  }

  finish(): Blob {
    const { count, index, data } = this;
    const zip64 = count >= 65535 || data.size >= MAX32 || index.size >= MAX32;
    const end = zip64 ? 76 : 0;
    const footer = new Uint8Array(end + 22);
    const view = new DataView(footer.buffer);
    if (zip64) {
      view.setUint32(0, 0x06064b50, true);
      put64(view, 4, 44);
      view.setUint16(12, 45, true);
      view.setUint16(14, 45, true);
      put64(view, 24, count);
      put64(view, 32, count);
      put64(view, 40, index.size);
      put64(view, 48, data.size);
      view.setUint32(56, 0x07064b50, true);
      put64(view, 64, data.size + index.size);
      view.setUint32(72, 1, true);
    }
    view.setUint32(end, 0x06054b50, true);
    view.setUint16(end + 8, Math.min(count, 65535), true);
    view.setUint16(end + 10, Math.min(count, 65535), true);
    view.setUint32(end + 12, Math.min(index.size, MAX32), true);
    view.setUint32(end + 16, Math.min(data.size, MAX32), true);
    return new Blob([data.blob(""), index.blob(""), footer], {
      type: "application/zip",
    });
  }
}

// Version 67 and migration labels from Penpot's v3 svg-attrs-camel-case.penpot
// fixture. Omitting them runs legacy conversions against modern shape records.
const migrations = [
  ..."2 3 5 6 7 8 9 10 11 12 13 14 16 17 18 19 25 26 27 28 29 31 32 33 34 36 37 38 39 40 41 42 43 44 45 46 47 48 49 50 51 52 53 54 55 56 57 59 62 65 66 67"
    .split(" ")
    .map((n) => `legacy-${n}`),
  "0001-remove-tokens-from-groups",
  "0002-normalize-bool-content-v2",
  "0002-clean-shape-interactions",
  "0003-fix-root-shape",
  "0003-convert-path-content-v2",
  "0005-deprecate-image-type",
  "0006-fix-old-texts-fills",
  "0008-fix-library-colors-v4",
  "0009-clean-library-colors",
  "0009-add-partial-text-touched-flags",
  "0010-fix-swap-slots-pointing-non-existent-shapes",
  "0011-fix-invalid-text-touched-flags",
  "0012-fix-position-data",
  "0013-fix-component-path",
  "0013-clear-invalid-strokes-and-fills",
  "0014-fix-tokens-lib-duplicate-ids",
  "0014-clear-components-nil-objects",
  "0015-fix-text-attrs-blank-strings",
  "0015-clean-shadow-color",
  "0016-copy-fills-from-position-data-to-text-node",
  "0017-fix-layout-flex-dir",
  "0018-remove-unneeded-objects-from-components",
  "0019-fix-missing-swap-slots",
  "0020-sync-component-id-with-near-main",
  "0021-fix-shape-svg-attrs",
  "0022-normalize-component-root-and-resync",
  "0023-repair-token-themes-with-inexistent-sets",
  "0024b-fix-stroke-cap-placement",
  "0025-repair-empty-text-content",
  "0026-fix-svg-raw-shapes-uuids",
  "0027-separate-tokens-status",
  "0028-normalize-constrained-values",
  "0029-move-background-blur-out-of-blur",
];
const features = [
  "fdata/path-data",
  "design-tokens/v1",
  "variants/v1",
  "layout/grid",
  "components/v2",
  "fdata/shape-data-type",
];
const imageExtensions: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
  "image/svg+xml": "svg",
  "image/avif": "avif",
  "image/apng": "apng",
};

export class PenpotWriter extends ExportZip {
  private readonly base: string;

  constructor(id: string, name: string) {
    super();
    this.base = `files/${id}`;
    const file = { id, name, features };
    const now = new Date().toISOString();
    this.json("manifest.json", {
      type: "penpot/export-files",
      version: 1,
      generatedBy: "Penpot Bridge",
      files: [file],
      relations: [],
    });
    this.json(`${this.base}.json`, {
      ...file,
      revn: 0,
      vern: 0,
      createdAt: now,
      modifiedAt: now,
      version: 67,
      isShared: false,
      migrations,
      options: { componentsV2: true, baseFontSize: "16px" },
    });
  }

  page(
    id: string,
    name: string,
    index: number,
    roots: string[],
    background?: string,
    flows?: unknown,
  ): void {
    this.json(`${this.base}/pages/${id}.json`, {
      id,
      name,
      index,
      background,
      flows: Array.isArray(flows) ? Object.fromEntries(flows.map((flow) => [flow.id, flow])) : flows,
    });
    const root = "00000000-0000-0000-0000-000000000000";
    const box = { x: 0, y: 0, width: 0.01, height: 0.01 };
    this.shape(id, {
      id: root,
      name: "Root Frame",
      type: "frame",
      ...box,
      rotation: 0,
      selrect: { ...box, x1: 0, y1: 0, x2: 0.01, y2: 0.01 },
      points: [
        { x: 0, y: 0 },
        { x: 0.01, y: 0 },
        { x: 0.01, y: 0.01 },
        { x: 0, y: 0.01 },
      ],
      transform: IDENTITY,
      transformInverse: IDENTITY,
      frameId: root,
      parentId: root,
      fills: [{ fillColor: "#FFFFFF", fillOpacity: 1 }],
      strokes: [],
      shapes: roots,
    });
  }

  shape<T extends { id: string }>(pageId: string, shape: T): void {
    const record = { ...shape, pageId } as Record<string, unknown>;
    // Native flex order is the inverse of the SDK's logical child order.
    if (record.layout === "flex" && Array.isArray(record.shapes))
      record.shapes = record.shapes.slice().reverse();
    this.json(`${this.base}/pages/${pageId}/${shape.id}.json`, record);
  }

  asset<T extends { id: string }>(
    kind: "components" | "colors" | "typographies" | "media",
    item: T,
  ): void {
    this.json(`${this.base}/${kind}/${item.id}.json`, item);
  }

  tokens(tokens: unknown, status: unknown): void {
    this.json(`${this.base}/tokens.json`, tokens);
    this.json(`${this.base}/tokens-status.json`, status);
  }

  image(
    id: string,
    name: string,
    contentType: string,
    bytes: Uint8Array,
    width = 0,
    height = 0,
  ): void {
    const ext = imageExtensions[contentType];
    if (!ext) throw new Error(`Unsupported Penpot image: ${contentType}`);
    const mediaId = uuid();
    this.add(`objects/${mediaId}.${ext}`, bytes);
    this.json(`objects/${mediaId}.json`, {
      id: mediaId,
      size: bytes.length,
      bucket: "file-media-object",
      contentType,
    });
    this.asset("media", {
      id,
      mediaId,
      name,
      mtype: contentType,
      width,
      height,
      isLocal: true,
    });
  }
}
