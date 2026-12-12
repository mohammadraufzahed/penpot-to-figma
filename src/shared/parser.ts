import JSZip from 'jszip';
import type {
  PenpotColorAsset,
  PenpotComponentAsset,
  PenpotDocument,
  PenpotFileData,
  PenpotFileMedia,
  PenpotFileMeta,
  PenpotManifest,
  PenpotMediaEntry,
  PenpotPageMeta,
  PenpotShape,
  PenpotTokensFile,
  PenpotTypographyAsset,
  Uuid
} from './penpot';

export const ROOT_FRAME_ID = '00000000-0000-0000-0000-000000000000';

const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'svg']);

function isImageExtension(ext: string): boolean {
  return IMAGE_EXTENSIONS.has(ext.toLowerCase());
}

function contentTypeFromExtension(ext: string): string {
  switch (ext.toLowerCase()) {
    case 'png':
      return 'image/png';
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg';
    case 'gif':
      return 'image/gif';
    case 'webp':
      return 'image/webp';
    case 'svg':
      return 'image/svg+xml';
    default:
      return 'application/octet-stream';
  }
}

async function readJson<T>(zip: JSZip, path: string): Promise<T | null> {
  const file = zip.file(path);
  if (!file) return null;
  const text = await file.async('string');
  return JSON.parse(text) as T;
}

async function readBytes(zip: JSZip, path: string): Promise<Uint8Array | null> {
  const file = zip.file(path);
  if (!file) return null;
  return file.async('uint8array');
}

async function mapConcurrent<T, R>(items: T[], concurrency: number, mapper: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await mapper(items[index] as T, index);
    }
  });
  await Promise.all(workers);
  return results;
}

/**
 * Parse a `.penpot` (v3 ZIP) file into a PenpotDocument.
 * Works in the browser (UI iframe) and in Node (tests).
 */
export async function parsePenpotFile(data: ArrayBuffer | Uint8Array | Blob): Promise<PenpotDocument> {
  const zip = await JSZip.loadAsync(data);

  const manifest = await readJson<PenpotManifest>(zip, 'manifest.json');
  if (!manifest || manifest.type !== 'penpot/export-files') {
    throw new Error('Not a Penpot .penpot file (missing or invalid manifest.json)');
  }

  const entryPaths = Object.keys(zip.files).filter(path => !zip.files[path]?.dir);
  const media = new Map<string, PenpotMediaEntry>();

  // --- objects/ : binary storage objects + metadata ---
  const objectMeta = new Map<string, { contentType?: string }>();
  const objectMetaPaths = entryPaths.filter(path => /^objects\/([^/]+)\.json$/.test(path));
  await mapConcurrent(objectMetaPaths, 16, async path => {
    const match = /^objects\/([^/]+)\.json$/.exec(path);
    const meta = await readJson<{ contentType?: string; 'content-type'?: string }>(zip, path);
    if (match && meta) {
      objectMeta.set(match[1] as string, {
        contentType: meta.contentType ?? meta['content-type']
      });
    }
  });

  const objectBinaryPaths = entryPaths.filter(path => {
    const match = /^objects\/([^/]+)\.([A-Za-z0-9]+)$/.exec(path);
    return Boolean(match && match[2]?.toLowerCase() !== 'json' && isImageExtension(match[2] ?? ''));
  });
  await mapConcurrent(objectBinaryPaths, 4, async path => {
    const match = /^objects\/([^/]+)\.([A-Za-z0-9]+)$/.exec(path);
    if (!match) return;
    const uuid = match[1] as string;
    const ext = (match[2] as string).toLowerCase();
    const bytes = await readBytes(zip, path);
    if (!bytes) return;
    const meta = objectMeta.get(uuid);
    const contentType = meta?.contentType ?? contentTypeFromExtension(ext);
    media.set(uuid, {
      ids: [uuid],
      bytes,
      contentType,
      name: uuid
    });
  });

  const files: PenpotFileData[] = [];

  for (const manifestFile of manifest.files ?? []) {
    const fileId = manifestFile.id;
    const base = `files/${fileId}`;
    const fileEntryPaths = entryPaths.filter(path => path.startsWith(`${base}/`));
    const meta = (await readJson<PenpotFileMeta>(zip, `${base}.json`)) ?? {
      id: fileId,
      name: manifestFile.name
    };

    // --- pages & shapes ---
    const pages: PenpotPageMeta[] = [];
    const shapes = new Map<Uuid, Map<Uuid, PenpotShape>>();
    const pageRootIds = new Map<Uuid, Uuid>();

    const pageIds: string[] = [];
    const shapePathsByPage = new Map<string, string[]>();
    const componentPaths: string[] = [];
    const colorPaths: string[] = [];
    const typographyPaths: string[] = [];
    const mediaPaths: string[] = [];
    const pageRe = new RegExp(`^${base}/pages/([^/]+)\\.json$`);
    const shapeRe = new RegExp(`^${base}/pages/([^/]+)/([^/]+)\\.json$`);
    const componentRe = new RegExp(`^${base}/components/([^/]+)\\.json$`);
    const colorRe = new RegExp(`^${base}/colors/([^/]+)\\.json$`);
    const typographyRe = new RegExp(`^${base}/typographies/([^/]+)\\.json$`);
    const mediaRe = new RegExp(`^${base}/media/([^/]+)\\.json$`);
    for (const path of fileEntryPaths) {
      const pageMatch = pageRe.exec(path);
      if (pageMatch) {
        pageIds.push(pageMatch[1] as string);
        continue;
      }
      const shapeMatch = shapeRe.exec(path);
      if (shapeMatch) {
        const pageId = shapeMatch[1] as string;
        const paths = shapePathsByPage.get(pageId) ?? [];
        paths.push(path);
        shapePathsByPage.set(pageId, paths);
        continue;
      }
      if (componentRe.test(path)) componentPaths.push(path);
      else if (colorRe.test(path)) colorPaths.push(path);
      else if (typographyRe.test(path)) typographyPaths.push(path);
      else if (mediaRe.test(path)) mediaPaths.push(path);
    }

    for (const pageId of pageIds) {
      const pageMeta = await readJson<PenpotPageMeta>(zip, `${base}/pages/${pageId}.json`);
      if (pageMeta) pages.push(pageMeta);

      const shapeMap = new Map<Uuid, PenpotShape>();
      const shapePaths = shapePathsByPage.get(pageId) ?? [];
      const pageShapes = await mapConcurrent(shapePaths, 16, path => readJson<PenpotShape>(zip, path));
      for (const shape of pageShapes) {
        if (shape?.id) shapeMap.set(shape.id, shape);
      }
      shapes.set(pageId, shapeMap);
      if (shapeMap.has(ROOT_FRAME_ID)) {
        pageRootIds.set(pageId, ROOT_FRAME_ID);
      } else {
        // Fall back to the first frame-type shape as root.
        for (const [id, shape] of shapeMap) {
          if (shape.type === 'frame') {
            pageRootIds.set(pageId, id);
            break;
          }
        }
      }
    }

    pages.sort((a, b) => (a.index ?? 0) - (b.index ?? 0));

    // --- libraries ---
    const components = new Map<Uuid, PenpotComponentAsset>();
    const componentObjects = await mapConcurrent(componentPaths, 16, path => readJson<PenpotComponentAsset>(zip, path));
    for (const component of componentObjects) {
      if (component?.id) components.set(component.id, component);
    }

    const colors = new Map<Uuid, PenpotColorAsset>();
    const colorObjects = await mapConcurrent(colorPaths, 16, path => readJson<PenpotColorAsset>(zip, path));
    for (const color of colorObjects) {
      if (color?.id) colors.set(color.id, color);
    }

    const typographies = new Map<Uuid, PenpotTypographyAsset>();
    const typographyObjects = await mapConcurrent(typographyPaths, 16, path => readJson<PenpotTypographyAsset>(zip, path));
    for (const typography of typographyObjects) {
      if (typography?.id) typographies.set(typography.id, typography);
    }

    const tokens = await readJson<PenpotTokensFile>(zip, `${base}/tokens.json`);

    // --- file media ---
    const fileMedia = new Map<string, PenpotFileMedia>();
    const mediaObjects = await mapConcurrent(mediaPaths, 16, path => readJson<PenpotFileMedia>(zip, path));
    for (const mediaRef of mediaObjects) {
      if (mediaRef?.id) fileMedia.set(mediaRef.id, mediaRef);
    }

    // Link file-media entries to storage objects and index bytes under both ids.
    for (const fileMediaEntry of fileMedia.values()) {
      const storageId = fileMediaEntry.mediaId;
      const storageEntry = storageId ? media.get(storageId) : undefined;
      if (storageEntry) {
        // Index the bytes under the file-media id too, so fillImage.id resolves
        // regardless of which id Penpot stored in the fill.
        media.set(fileMediaEntry.id, {
          ...storageEntry,
          ids: [...storageEntry.ids, fileMediaEntry.id],
          name: fileMediaEntry.name ?? storageEntry.name
        });
        fileMediaEntry.type = String(fileMediaEntry.mtype ?? storageEntry.contentType);
      }
    }

    files.push({
      meta,
      pages,
      shapes,
      pageRootIds,
      components,
      colors,
      typographies,
      tokens: tokens ?? undefined,
      media: fileMedia
    });
  }

  return { manifest, files, media };
}
