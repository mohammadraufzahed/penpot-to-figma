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
 * the UI → sandbox boundary, so transfer them as entry arrays.
 */
export interface TransferPenpotFileData {
  meta: PenpotFileMeta;
  pages: PenpotPageMeta[];
  shapes: Array<[Uuid, Array<[Uuid, PenpotShape]>]>;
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
  media: Array<[string, PenpotMediaEntry]>;
}

export function serializePenpotDocument(doc: PenpotDocument): TransferPenpotDocument {
  return {
    manifest: doc.manifest,
    files: doc.files.map(file => ({
      meta: file.meta,
      pages: file.pages,
      shapes: Array.from(file.shapes, ([pageId, shapes]) => [pageId, Array.from(shapes)] as [Uuid, Array<[Uuid, PenpotShape]>]),
      pageRootIds: Array.from(file.pageRootIds),
      components: Array.from(file.components),
      colors: Array.from(file.colors),
      typographies: Array.from(file.typographies),
      tokens: file.tokens,
      media: Array.from(file.media)
    })),
    media: Array.from(doc.media)
  };
}

export function deserializePenpotDocument(transfer: TransferPenpotDocument): PenpotDocument {
  return {
    manifest: transfer.manifest,
    files: transfer.files.map((file): PenpotFileData => ({
      meta: file.meta,
      pages: file.pages,
      shapes: new Map(file.shapes.map(([pageId, shapes]) => [pageId, new Map(shapes)])),
      pageRootIds: new Map(file.pageRootIds),
      components: new Map(file.components),
      colors: new Map(file.colors),
      typographies: new Map(file.typographies),
      tokens: file.tokens,
      media: new Map(file.media)
    })),
    media: new Map(transfer.media)
  };
}
