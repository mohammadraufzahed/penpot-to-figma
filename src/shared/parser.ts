import JSZip from 'jszip';
import type {
  PenpotDocument,
  PenpotFileData,
  PenpotFileMeta,
  PenpotManifest,
  PenpotMediaEntry,
  PenpotPageMeta,
  PenpotShape,
  PenpotTokensFile,
  Uuid
} from './penpot';

export const ROOT_FRAME_ID = '00000000-0000-0000-0000-000000000000';

const IMAGE_TYPES: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
  gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml'
};

type Entry = JSZip.JSZipObject;

async function readJson<T>(entry: Entry): Promise<T> {
  try {
    return JSON.parse(await entry.async('string')) as T;
  } catch (err) {
    throw new Error(`${entry.name}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

// Bound concurrent inflations and commit in ZIP order, not completion order.
async function readEach<T>(entries: Entry[], read: (entry: Entry) => Promise<T>,
  accept: (item: T) => void, signal?: AbortSignal): Promise<void> {
  const batchSize = 16;
  for (let i = 0; i < entries.length; i += batchSize) {
    signal?.throwIfAborted();
    const batch = entries.slice(i, i + batchSize);
    for (const item of await Promise.all(batch.map(read))) accept(item);
  }
}

interface ObjectMeta {
  contentType?: string;
  'content-type'?: string;
  bucket?: string;
}

/** Parse the v3 ZIP container (manifest version 1) in the UI or Node. */
export async function parsePenpotFile(data: ArrayBuffer | Uint8Array | Blob, signal?: AbortSignal): Promise<PenpotDocument> {
  const zip = await JSZip.loadAsync(data);
  signal?.throwIfAborted();
  const manifestEntry = zip.file('manifest.json');
  const manifest = manifestEntry && await readJson<PenpotManifest>(manifestEntry);
  if (manifest?.type !== 'penpot/export-files' || !Array.isArray(manifest.files) || !manifest.files.length ||
      manifest.files.some(file => typeof file?.id !== 'string' || !file.id)) {
    throw new Error('Not a Penpot .penpot file (missing or invalid manifest.json)');
  }
  if (manifest.version !== 1 && manifest.version !== 3) {
    throw new Error(`Unsupported Penpot manifest version: ${manifest.version}`);
  }

  const directories = new Map<string, Entry[]>();
  const objects: Entry[] = [];
  for (const path in zip.files) {
    const entry = zip.files[path];
    if (entry.dir) continue;
    const dir = path.slice(0, path.lastIndexOf('/'));
    if (dir === 'objects') {
      if (!path.endsWith('.json')) objects.push(entry);
    } else if (path.startsWith('files/') && path.endsWith('.json')) {
      const entries = directories.get(dir);
      if (entries) entries.push(entry);
      else directories.set(dir, [entry]);
    }
  }

  async function readAssets<T extends { id: Uuid }>(dir: string, target: Map<Uuid, T>): Promise<void> {
    await readEach(directories.get(dir) ?? [], readJson<T>, item => {
      if (item?.id) target.set(item.id, item);
    }, signal);
  }

  const files: PenpotFileData[] = [];
  for (const { id, name } of manifest.files) {
    signal?.throwIfAborted();
    const base = `files/${id}`;
    const meta = zip.file(`${base}.json`);
    const file: PenpotFileData = {
      meta: meta ? await readJson<PenpotFileMeta>(meta) : { id, name },
      pages: [], shapes: new Map(), pageRootIds: new Map(),
      components: new Map(), colors: new Map(), typographies: new Map(), media: new Map()
    };
    await readEach(directories.get(`${base}/pages`) ?? [], readJson<PenpotPageMeta>, page => file.pages.push(page), signal);
    file.pages.sort((a, b) => (a.index ?? 0) - (b.index ?? 0));
    for (const page of file.pages) {
      const shapes = new Map<Uuid, PenpotShape>();
      await readAssets(`${base}/pages/${page.id}`, shapes);
      file.shapes.set(page.id, shapes);
      if (shapes.has(ROOT_FRAME_ID)) file.pageRootIds.set(page.id, ROOT_FRAME_ID);
    }

    await readAssets(`${base}/components`, file.components);
    await readAssets(`${base}/colors`, file.colors);
    await readAssets(`${base}/typographies`, file.typographies);
    await readAssets(`${base}/media`, file.media);
    const tokens = zip.file(`${base}/tokens.json`);
    if (tokens) {
      file.tokens = await readJson<PenpotTokensFile>(tokens);
      const status = zip.file(`${base}/tokens-status.json`);
      if (status) {
        const active = await readJson<PenpotTokensFile['$metadata']>(status);
        file.tokens.$metadata = { ...file.tokens.$metadata, ...active };
      }
    }
    files.push(file);
  }

  const media = new Map<string, PenpotMediaEntry>();
  await readEach(objects, async entry => {
    const filename = entry.name.slice('objects/'.length);
    const dot = filename.lastIndexOf('.');
    const id = dot < 0 ? filename : filename.slice(0, dot);
    const metadata = zip.file(`objects/${id}.json`);
    const meta = metadata && await readJson<ObjectMeta>(metadata);
    if (meta?.bucket === 'file-object-thumbnail' || meta?.bucket === 'file-thumbnail') return;
    const mime = (meta?.contentType ?? meta?.['content-type'])?.split(';', 1)[0].trim().toLowerCase();
    const contentType = mime?.startsWith('image/') ? mime : IMAGE_TYPES[filename.slice(dot + 1).toLowerCase()];
    if (typeof contentType !== 'string') return;
    return { ids: [id], bytes: await entry.async('uint8array'), contentType, name: id };
  }, entry => {
    if (entry) media.set(entry.ids[0], entry);
  }, signal);

  // A storage object can back several media references, even across libraries.
  for (const file of files) {
    for (const ref of file.media.values()) {
      const storageId = ref.mediaId ?? ref['media-id'];
      const entry = typeof storageId === 'string' ? media.get(storageId) : undefined;
      if (!entry) continue;
      if (!media.has(ref.id)) {
        entry.ids.push(ref.id);
        media.set(ref.id, entry);
      }
      if (ref.name && entry.name === storageId) entry.name = ref.name;
      ref.type = String(ref.mtype ?? entry.contentType);
    }
  }
  return { manifest, files, media };
}
