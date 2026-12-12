import type { PenpotFileData, PenpotColorAsset, PenpotTypographyAsset, PenpotTokensFile } from './penpot';

// Neither page trees nor component objects belong in a library message.
export interface Library {
  meta: PenpotFileData['meta'];
  colors: PenpotColorAsset[];
  typographies: PenpotTypographyAsset[];
  tokens?: PenpotTokensFile;
}

export function libraryData(file: PenpotFileData): Library {
  return { meta: file.meta, colors: Array.from(file.colors.values()), typographies: Array.from(file.typographies.values()), tokens: file.tokens };
}

export function restoreLibrary(data: Library): PenpotFileData {
  return { meta: data.meta, pages: [], components: new Map(), media: new Map(), shapes: new Map(), pageRootIds: new Map(),
    colors: new Map(data.colors.map(item => [item.id, item])), typographies: new Map(data.typographies.map(item => [item.id, item])), tokens: data.tokens };
}
