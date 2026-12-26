import type { PenpotShape } from "../src/shared/penpot";

export const MiB = 1024 * 1024;
export const limit = {
  file: 64 * MiB,
  page: 16 * MiB,
  layer: 2 * MiB,
  layers: 2500,
  depth: 64,
  image: 16 * MiB,
  media: 64 * MiB,
  images: 128,
  batch: 32,
  textRuns: 8000,
};

export type Layer = { shape: PenpotShape; depth: number };
export type Image = {
  ids: string[];
  name: string;
  contentType: string;
  bytes: Uint8Array;
};
export type Request =
  | { type: "export" | "pull" | "begin" | "finish" | "reset" }
  | { type: "upload"; image: Image }
  | { type: "create"; layers: Layer[] };
export type Reply =
  | { type: "page"; name: string; page: string; roots: string[] }
  | { type: "shapes"; shapes: PenpotShape[] }
  | { type: "media"; image: Image; width: number; height: number }
  | { type: "ready" }
  | { type: "progress"; count: number }
  | { type: "done"; count: number; warnings: string[] }
  | { type: "error"; message: string };

export function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function checkImage(bytes: Uint8Array, total: number) {
  if (
    bytes.byteLength > limit.image ||
    total + bytes.byteLength > limit.media
  ) {
    throw new Error(
      "Images exceed the 16 MiB each / 64 MiB total limit. Split the selection or reduce image sizes.",
    );
  }
  return total + bytes.byteLength;
}
