import { inflateSync } from "fflate";
import { crc32 } from "./crc32";
import type {
  PenpotDocument,
  PenpotFileData,
  PenpotFileMeta,
  PenpotManifest,
  PenpotMediaEntry,
  PenpotPageMeta,
  PenpotShape,
  PenpotTokensFile,
  Uuid,
} from "./penpot";

import { ROOT_FRAME_ID } from "./penpot";
export { ROOT_FRAME_ID };

export interface Archive {
  doc: PenpotDocument;
  key: string;
  readonly imageCount: number;
  hasImage?(id: string): boolean;
  count(pageId: string): number;
  size?(pageId: string, id: string): number;
  scan(pageId: string, signal?: AbortSignal): AsyncIterable<PenpotShape[]>;
  read(
    pageId: string,
    ids: string[],
    signal?: AbortSignal,
  ): Promise<PenpotShape[]>;
  media(
    ids?: Iterable<string>,
    signal?: AbortSignal,
  ): AsyncIterable<PenpotMediaEntry>;
  close(): Promise<void>;
}

type Input = Blob | Uint8Array | ArrayBuffer;
const decoder = new TextDecoder();
const IMAGE_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
};

interface Entry {
  dir: string;
  name: string;
  offset: number;
  packed: number;
  size: number;
  method: number;
  crc: number;
}

function view(bytes: Uint8Array): DataView {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

function uint64(data: DataView, offset: number): number {
  const n = Number(data.getBigUint64(offset, true));
  if (!Number.isSafeInteger(n))
    throw new Error("ZIP64 offset or size exceeds safe integer range");
  return n;
}

// ZIP64 extra fields contain only the values that overflowed their 32-bit slots.
function expandZip64(
  entry: Entry,
  data: DataView,
  pos: number,
  end: number,
): void {
  for (; pos + 4 <= end;) {
    const tag = data.getUint16(pos, true);
    const next = pos + 4 + data.getUint16(pos + 2, true);
    if (tag === 1 && next <= end) {
      pos += 4;
      for (const field of ["size", "packed", "offset"] as const) {
        if (entry[field] !== 0xffffffff) continue;
        if (pos + 8 > next) throw new Error("Truncated ZIP64 extra field");
        entry[field] = uint64(data, pos);
        pos += 8;
      }
      return;
    }
    pos = next;
  }
  throw new Error("Missing ZIP64 extra field");
}

/** Read the central directory in windows. No per-entry readers, workers or full File buffers. */
class Zip {
  private source: Blob | Uint8Array;
  private readonly length: number;
  private readonly cache = new Map<number, Uint8Array>();
  private deadline = performance.now() + 16;

  constructor(data: Input) {
    this.source = data instanceof ArrayBuffer ? new Uint8Array(data) : data;
    this.length =
      this.source instanceof Uint8Array ? this.source.length : this.source.size;
  }

  close(): void {
    this.source = new Uint8Array();
    this.cache.clear();
  }

  async checkpoint(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (performance.now() < this.deadline) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
    this.deadline = performance.now() + 16;
    signal?.throwIfAborted();
  }

  private async range(start: number, size: number): Promise<Uint8Array> {
    if (start < 0 || start + size > this.length)
      throw new Error("Truncated ZIP archive");
    if (this.source instanceof Uint8Array)
      return this.source.subarray(start, start + size);
    return new Uint8Array(
      await this.source.slice(start, start + size).arrayBuffer(),
    );
  }

  private async directory(): Promise<[number, number]> {
    const tail = await this.range(
      Math.max(0, this.length - 65557),
      Math.min(this.length, 65557),
    );
    const end = view(tail);
    let p = tail.length - 22;
    while (
      p >= 0 &&
      (end.getUint32(p, true) !== 0x06054b50 ||
        p + 22 + end.getUint16(p + 20, true) !== tail.length)
    )
      p--;
    if (p < 0)
      throw new Error("Not a ZIP archive (missing end of central directory)");
    if (end.getUint32(p + 4, true))
      throw new Error("Multi-disk ZIP archives are not supported");
    const offset = end.getUint32(p + 16, true);
    const size = end.getUint32(p + 12, true);
    if (
      offset === 0xffffffff ||
      size === 0xffffffff ||
      end.getUint16(p + 10, true) === 0xffff
    ) {
      const locator = view(
        await this.range(this.length - tail.length + p - 20, 20),
      );
      if (locator.getUint32(0, true) === 0x07064b50) {
        const record = view(await this.range(uint64(locator, 8), 56));
        if (record.getUint32(0, true) !== 0x06064b50)
          throw new Error("Invalid ZIP64 directory");
        return [uint64(record, 48), uint64(record, 40)];
      }
    }
    return [offset, size];
  }

  async index(
    add: (entry: Entry) => void,
    signal?: AbortSignal,
  ): Promise<string> {
    signal?.throwIfAborted();
    const [start, size] = await this.directory();
    const end = start + size;
    // Fingerprint the entire directory, including paths, offsets and content CRCs.
    let h1 = 0x811c9dc5,
      h2 = 0x9e3779b9;
    let dir = "";
    for (let pos = start; pos < end;) {
      await this.checkpoint(signal);
      const bytes = await this.range(pos, Math.min(512 * 1024, end - pos));
      const data = view(bytes);
      let i = 0;
      while (i + 46 <= bytes.length) {
        if (data.getUint32(i, true) !== 0x02014b50)
          throw new Error("Invalid ZIP directory entry");
        const nameEnd = i + 46 + data.getUint16(i + 28, true);
        const extraEnd = nameEnd + data.getUint16(i + 30, true);
        const next = extraEnd + data.getUint16(i + 32, true);
        if (next > bytes.length) break;
        const path = bytes.subarray(i + 46, nameEnd);
        const slash = path.lastIndexOf(47);
        if (slash + 1 < path.length) {
          // Decode the basename separately: sliced strings would retain 500k full paths.
          const parent =
            slash < 0 ? "" : decoder.decode(path.subarray(0, slash));
          if (parent !== dir) dir = parent;
          const entry: Entry = {
            dir,
            name: decoder.decode(path.subarray(slash + 1)),
            offset: data.getUint32(i + 42, true),
            packed: data.getUint32(i + 20, true),
            size: data.getUint32(i + 24, true),
            method: data.getUint16(i + 10, true),
            crc: data.getUint32(i + 16, true),
          };
          if (
            entry.size === 0xffffffff ||
            entry.packed === 0xffffffff ||
            entry.offset === 0xffffffff
          ) {
            expandZip64(entry, data, nameEnd, extraEnd);
          }
          add(entry);
        }
        i = next;
      }
      if (!i) throw new Error("Truncated ZIP directory entry");
      for (let j = 0; j < i; j++) {
        h1 = Math.imul(h1 ^ bytes[j], 0x01000193);
        h2 = Math.imul(h2 ^ bytes[j], 0x85ebca6b);
      }
      pos += i;
    }
    signal?.throwIfAborted();
    return `${this.length}-${(h1 >>> 0).toString(36)}-${(h2 >>> 0).toString(36)}`;
  }

  // Coalesce adjacent shape reads; keep a small working set for hierarchy-order rereads.
  private async header(offset: number): Promise<Uint8Array> {
    if (this.source instanceof Uint8Array) return this.source.subarray(offset);
    const block = 64 * 1024;
    const start = Math.floor(offset / block) * block;
    let bytes = this.cache.get(start);
    if (!bytes) {
      bytes = await this.range(
        start,
        Math.min(block + 4096, this.length - start),
      );
      if (this.cache.size >= 64)
        this.cache.delete(this.cache.keys().next().value!);
      this.cache.set(start, bytes);
    }
    return bytes.subarray(offset - start);
  }

  async extract(entry: Entry): Promise<Uint8Array> {
    const { offset, packed, size, method } = entry;
    // Bound individual allocations even for forged ZIP64 sizes and compression bombs.
    if (
      size > 256 * 1024 * 1024 ||
      packed > 256 * 1024 * 1024 ||
      size > packed * 1032
    ) {
      throw new Error(
        `${entry.name}: Invalid or oversized ZIP entry (256 MiB maximum)`,
      );
    }
    const bytes = await this.header(offset);
    const header = view(bytes);
    if (header.getUint32(0, true) !== 0x04034b50)
      throw new Error("Invalid local ZIP header");
    if (header.getUint16(6, true) & 1) throw new Error("Encrypted ZIP entry");
    if (method !== 0 && method !== 8)
      throw new Error(`Unsupported ZIP compression method ${method}`);
    const start = 30 + header.getUint16(26, true) + header.getUint16(28, true);
    const body =
      start + packed <= bytes.length
        ? bytes.subarray(start, start + packed)
        : await this.range(offset + start, packed);
    const result =
      method === 8 ? inflateSync(body, { out: new Uint8Array(size) }) : body;
    if (result.length !== size || crc32(result) !== entry.crc)
      throw new Error("Invalid ZIP size or checksum");
    return result;
  }

  async json<T>(entry: Entry): Promise<T> {
    try {
      return JSON.parse(decoder.decode(await this.extract(entry)));
    } catch (err) {
      if (err instanceof DOMException) throw err;
      throw new Error(
        `${entry.dir ? entry.dir + "/" : ""}${entry.name}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
}

interface ObjectMeta {
  contentType?: string;
  "content-type"?: string;
  bucket?: string;
}

interface Page {
  entries: Entry[];
  byId: Map<string, number>;
}

interface Image {
  entry: Entry;
  ids: string[];
  name: string;
  contentType: string;
}

class PenpotArchive implements Archive {
  constructor(
    private zip: Zip,
    readonly key: string,
    readonly doc: PenpotDocument,
    private pages: Map<string, Page>,
    private images: Map<string, Image>,
    readonly imageCount: number,
  ) {}

  hasImage(id: string): boolean {
    return this.images.has(id);
  }

  count(pageId: string): number {
    return this.pages.get(pageId)?.entries.length ?? 0;
  }

  size(pageId: string, id: string): number {
    const page = this.pages.get(pageId);
    return page?.entries[page.byId.get(id) ?? -1]?.size ?? 0;
  }

  private async shape(page: Page, index: number): Promise<PenpotShape> {
    const entry = page.entries[index];
    const id = entry.name.slice(0, -5);
    let shape: PenpotShape;
    try {
      shape = await this.zip.json<PenpotShape>(entry);
      if (!shape || typeof shape !== "object" || Array.isArray(shape))
        throw new Error(`${entry.dir}/${entry.name}: Invalid shape`);
      if (!shape.id || typeof shape.id !== "string") {
        shape.id = id;
        shape.importError = `${entry.dir}/${entry.name}: Missing shape ID; using filename`;
      } else if (shape.id === id) {
        shape.id = id; // Share filename storage with the traversal index.
      }
    } catch (err) {
      if (err instanceof DOMException) throw err; // A revoked File is not a corrupt layer.
      shape = {
        id,
        name: `Unreadable shape ${id}`,
        type: "frame",
        importError: String(err),
      };
    }
    // Index parsed IDs, not filenames. Never overwrite a different entry.
    const { byId } = page;
    const original = shape.id;
    if (byId.has(original) && byId.get(original) !== index) {
      shape.id = `${original}~${index}`;
      while (byId.has(shape.id) && byId.get(shape.id) !== index)
        shape.id += "~";
      shape.importError = `Duplicate shape ID ${original}; imported as ${shape.id}`;
    }
    byId.set(shape.id, index);
    // Penpot serializes flex children back-to-front; both plugins use natural order.
    if (shape.id !== ROOT_FRAME_ID && shape.layout === "flex" && Array.isArray(shape.shapes))
      shape.shapes.reverse();
    return shape;
  }

  async *scan(
    pageId: string,
    signal?: AbortSignal,
  ): AsyncIterable<PenpotShape[]> {
    signal?.throwIfAborted();
    const page = this.pages.get(pageId);
    if (!page) return;
    const { entries } = page;
    let batch: PenpotShape[] = [];
    let bytes = 0;
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (
        batch.length &&
        (batch.length >= 128 || bytes + entry.size > 1024 * 1024)
      ) {
        signal?.throwIfAborted();
        yield batch;
        batch = [];
        bytes = 0;
      }
      await this.zip.checkpoint(signal);
      batch.push(await this.shape(page, i));
      bytes += entry.size;
    }
    signal?.throwIfAborted();
    if (batch.length) yield batch;
  }

  async read(
    pageId: string,
    ids: string[],
    signal?: AbortSignal,
  ): Promise<PenpotShape[]> {
    signal?.throwIfAborted();
    const page = this.pages.get(pageId);
    const result: PenpotShape[] = [];
    if (!page) throw new Error(`Missing page ${pageId}`);
    for (const id of ids) {
      await this.zip.checkpoint(signal);
      // A direct read before scan must also respect non-ID filenames and duplicates.
      while (page.byId.size < page.entries.length && !page.byId.has(id)) {
        await this.shape(page, page.byId.size);
        await this.zip.checkpoint(signal);
      }
      const index = page.byId.get(id);
      if (index === undefined)
        throw new Error(`Missing shape ${id} on page ${pageId}`);
      result.push(await this.shape(page, index));
    }
    signal?.throwIfAborted();
    return result;
  }

  async *media(
    ids: Iterable<string> = this.images.keys(),
    signal?: AbortSignal,
  ): AsyncIterable<PenpotMediaEntry> {
    signal?.throwIfAborted();
    const seen = new Set<Image>();
    for (const id of ids) {
      const image = this.images.get(id);
      if (!image || seen.has(image)) continue;
      seen.add(image);
      await this.zip.checkpoint(signal);
      const { entry, ids: aliases, contentType, name } = image;
      let bytes: Uint8Array;
      try {
        bytes = await this.zip.extract(entry);
      } catch (err) {
        signal?.throwIfAborted();
        if (err instanceof DOMException) throw err;
        yield {
          ids: aliases,
          contentType,
          name,
          bytes: new Uint8Array(),
          importError: `objects/${entry.name}: ${String(err)}`,
        };
        continue;
      }
      signal?.throwIfAborted();
      // Stored entries may be views of the whole input; never post that buffer to Figma.
      yield {
        ids: aliases,
        contentType,
        name,
        bytes:
          bytes.byteLength === bytes.buffer.byteLength
            ? bytes
            : new Uint8Array(bytes),
      };
    }
  }

  async close(): Promise<void> {
    this.pages.clear();
    this.images.clear();
    this.zip.close();
  }
}

/** Open a v3 Penpot ZIP without inflating page shapes or image payloads. */
export async function openArchive(
  data: Input,
  signal?: AbortSignal,
): Promise<Archive> {
  const zip = new Zip(data);
  const directories = new Map<string, Entry[]>();
  const metadata = new Map<string, Entry>();
  const objects: Entry[] = [];
  const key = await zip.index((entry) => {
    const { dir, name } = entry;
    if (dir === "objects") {
      if (name.endsWith(".json")) metadata.set(name.slice(0, -5), entry);
      else objects.push(entry);
    } else if (
      name.endsWith(".json") &&
      (!dir || dir === "files" || dir.startsWith("files/"))
    ) {
      const entries = directories.get(dir);
      if (entries) entries.push(entry);
      else directories.set(dir, [entry]);
    }
  }, signal);

  async function optional<T>(
    dir: string,
    name: string,
  ): Promise<T | undefined> {
    const entry = directories
      .get(dir)
      ?.find((entry) => entry.name === `${name}.json`);
    if (entry) return zip.json<T>(entry);
  }

  const manifest = await optional<PenpotManifest>("", "manifest");
  if (
    manifest?.type !== "penpot/export-files" ||
    !Array.isArray(manifest.files) ||
    !manifest.files.length ||
    manifest.files.some((file) => typeof file?.id !== "string" || !file.id)
  ) {
    throw new Error(
      "Not a Penpot .penpot file (missing or invalid manifest.json)",
    );
  }
  if (manifest.version !== 1 && manifest.version !== 3) {
    throw new Error(`Unsupported Penpot manifest version: ${manifest.version}`);
  }

  async function readAssets<T extends { id: Uuid }>(
    dir: string,
    target: Map<Uuid, T>,
  ): Promise<void> {
    for (const entry of directories.get(dir) ?? []) {
      await zip.checkpoint(signal);
      const item = await zip.json<T>(entry);
      if (item?.id) target.set(item.id, item);
    }
  }

  const files: PenpotFileData[] = [];
  const pages = new Map<string, Page>();
  for (const { id, name } of manifest.files) {
    await zip.checkpoint(signal);
    const base = `files/${id}`;
    const file: PenpotFileData = {
      meta: (await optional<PenpotFileMeta>("files", id)) ?? { id, name },
      pages: [],
      shapes: new Map(),
      pageRootIds: new Map(),
      components: new Map(),
      colors: new Map(),
      typographies: new Map(),
      media: new Map(),
    };
    for (const entry of directories.get(`${base}/pages`) ?? []) {
      await zip.checkpoint(signal);
      const page = await zip.json<PenpotPageMeta>(entry);
      file.pages.push(page);
      if (pages.has(page.id)) throw new Error(`Duplicate page ID: ${page.id}`);
      pages.set(page.id, {
        entries: directories.get(`${base}/pages/${page.id}`) ?? [],
        byId: new Map(),
      });
    }
    file.pages.sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    await readAssets(`${base}/components`, file.components);
    await readAssets(`${base}/colors`, file.colors);
    await readAssets(`${base}/typographies`, file.typographies);
    await readAssets(`${base}/media`, file.media);
    const tokens = await optional<PenpotTokensFile>(base, "tokens");
    if (tokens) {
      file.tokens = tokens;
      const active = await optional<PenpotTokensFile["$metadata"]>(
        base,
        "tokens-status",
      );
      if (active) tokens.$metadata = { ...tokens.$metadata, ...active };
    }
    files.push(file);
  }

  const images = new Map<string, Image>();
  for (const entry of objects) {
    await zip.checkpoint(signal);
    const dot = entry.name.lastIndexOf(".");
    const id = dot < 0 ? entry.name : entry.name.slice(0, dot);
    const info = metadata.get(id);
    const meta = info && (await zip.json<ObjectMeta>(info));
    if (
      meta?.bucket === "file-object-thumbnail" ||
      meta?.bucket === "file-thumbnail"
    )
      continue;
    const mime = (meta?.contentType ?? meta?.["content-type"])
      ?.split(";", 1)[0]
      .trim()
      .toLowerCase();
    const contentType = mime?.startsWith("image/")
      ? mime
      : IMAGE_TYPES[entry.name.slice(dot + 1).toLowerCase()];
    if (typeof contentType === "string")
      images.set(id, { entry, ids: [id], name: id, contentType });
  }
  const imageCount = images.size;
  for (const file of files) {
    for (const ref of file.media.values()) {
      const storageId = ref.mediaId ?? ref["media-id"];
      const image =
        typeof storageId === "string" ? images.get(storageId) : undefined;
      if (!image) continue;
      if (!images.has(ref.id)) {
        image.ids.push(ref.id);
        images.set(ref.id, image);
      }
      if (ref.name && image.name === storageId) image.name = ref.name;
      ref.type = String(ref.mtype ?? image.contentType);
    }
  }
  signal?.throwIfAborted();
  return new PenpotArchive(
    zip,
    key,
    { manifest, files, media: new Map() },
    pages,
    images,
    imageCount,
  );
}

/** Eager adapter for callers that explicitly need the complete document. */
export async function parsePenpotFile(
  data: Input,
  signal?: AbortSignal,
): Promise<PenpotDocument> {
  const archive = await openArchive(data, signal);
  try {
    const { doc } = archive;
    for (const file of doc.files) {
      for (const page of file.pages) {
        const shapes = new Map<string, PenpotShape>();
        for await (const batch of archive.scan(page.id, signal)) {
          for (const shape of batch) shapes.set(shape.id, shape);
        }
        file.shapes.set(page.id, shapes);
        if (shapes.has(ROOT_FRAME_ID))
          file.pageRootIds.set(page.id, ROOT_FRAME_ID);
      }
    }
    for await (const entry of archive.media(undefined, signal)) {
      for (const id of entry.ids) doc.media.set(id, entry);
    }
    return doc;
  } finally {
    await archive.close();
  }
}
