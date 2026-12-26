import type {
  PenpotFileData,
  PenpotColorAsset,
  PenpotTypographyAsset,
  PenpotTokensFile,
  PenpotShape,
  PenpotTextContent,
} from "./penpot";

export function images(shape: PenpotShape, ids: Set<string>) {
  if (shape.metadata?.id) ids.add(shape.metadata.id);
  for (const f of shape.fills ?? []) if (f.fillImage) ids.add(f.fillImage.id);
  for (const s of shape.strokes ?? [])
    if (s.strokeImage) ids.add(s.strokeImage.id);
  if (shape.type === "text") {
    for (const set of (shape.content as PenpotTextContent)?.children ?? [])
      for (const p of set.children ?? []) {
        for (const span of p.children ?? [])
          for (const f of span.fills ?? [])
            if (f.fillImage) ids.add(f.fillImage.id);
      }
  }
}

// Neither page trees nor component objects belong in a library message.
export interface Library {
  meta: PenpotFileData["meta"];
  colors: PenpotColorAsset[];
  typographies: PenpotTypographyAsset[];
  tokens?: PenpotTokensFile;
}

export function libraryData(file: PenpotFileData): Library {
  return {
    meta: file.meta,
    colors: Array.from(file.colors.values()),
    typographies: Array.from(file.typographies.values()),
    tokens: file.tokens,
  };
}

export function restoreLibrary(data: Library): PenpotFileData {
  return {
    meta: data.meta,
    pages: [],
    components: new Map(),
    media: new Map(),
    shapes: new Map(),
    pageRootIds: new Map(),
    colors: new Map(data.colors.map((item) => [item.id, item])),
    typographies: new Map(data.typographies.map((item) => [item.id, item])),
    tokens: data.tokens,
  };
}
