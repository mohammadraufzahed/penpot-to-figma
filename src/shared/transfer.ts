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

/**
 * Figma plugin messages preserve plain objects and Uint8Array values, but not
 * class instances or prototype behavior. Map objects therefore do not survive
 * the UI → sandbox boundary. Shapes and media already contain their keys.
 */
export interface TransferPenpotFileData {
  meta: PenpotFileMeta;
  pages: PenpotPageMeta[];
  shapes: Array<[Uuid, PenpotShape[]]>;
  pageRootIds: Array<[Uuid, Uuid]>;
  components: Array<[Uuid, PenpotComponentAsset]>;
  colors: Array<[Uuid, PenpotColorAsset]>;
  typographies: Array<[Uuid, PenpotTypographyAsset]>;
  tokens?: PenpotTokensFile;
  media: Array<[string, PenpotFileMedia]>;
}

export interface TransferPenpotDocument {
  manifest: PenpotManifest;
  files: TransferPenpotFileData[];
  media: PenpotMediaEntry[];
}

export function serializePenpotDocument(doc: PenpotDocument): TransferPenpotDocument {
  return {
    manifest: doc.manifest,
    files: doc.files.map(file => ({
      meta: file.meta,
      pages: file.pages,
      shapes: Array.from(file.shapes, ([pageId, shapes]): [Uuid, PenpotShape[]] => [pageId, Array.from(shapes.values())]),
      pageRootIds: Array.from(file.pageRootIds),
      components: Array.from(file.components),
      colors: Array.from(file.colors),
      typographies: Array.from(file.typographies),
      tokens: file.tokens,
      media: Array.from(file.media)
    })),
    media: Array.from(new Set(doc.media.values()))
  };
}

export function deserializePenpotDocument(transfer: TransferPenpotDocument): PenpotDocument {
  const media = new Map<string, PenpotMediaEntry>();
  for (const entry of transfer.media) {
    for (const id of entry.ids) media.set(id, entry);
  }
  return {
    manifest: transfer.manifest,
    files: transfer.files.map((file): PenpotFileData => ({
      meta: file.meta,
      pages: file.pages,
      shapes: new Map(file.shapes.map(([pageId, shapes]) => {
        const byId = new Map<Uuid, PenpotShape>();
        for (const shape of shapes) byId.set(shape.id, shape);
        return [pageId, byId];
      })),
      pageRootIds: new Map(file.pageRootIds),
      components: new Map(file.components),
      colors: new Map(file.colors),
      typographies: new Map(file.typographies),
      tokens: file.tokens,
      media: new Map(file.media)
    })),
    media
  };
}
