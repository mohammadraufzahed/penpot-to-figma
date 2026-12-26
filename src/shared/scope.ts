import type { Archive } from "./parser";
import type { ImportOptions } from "./messages";
import type { PenpotShape } from "./penpot";
import {
  resolveSelection,
  selectedShape,
  type LayerSelection,
} from "./selection";

export async function scopeArchive(
  source: Archive,
  opts: ImportOptions,
  signal: AbortSignal,
  progress: (n: number) => Promise<void>,
) {
  const pages = source.doc.files.flatMap((f) => f.pages);
  const request: LayerSelection = {};
  const pageNumbers = opts.pageNumbers && new Set(opts.pageNumbers);
  for (let i = 0; i < pages.length; i++) {
    const n = i + 1;
    if (
      (pageNumbers && !pageNumbers.has(n)) ||
      n < (opts.fromPage ?? 1) ||
      n > (opts.toPage ?? Infinity)
    )
      continue;
    if (opts.scope === "components") {
      if (opts.selection && !opts.selection[n]) continue;
      const ids = new Set<string>();
      for (const f of source.doc.files)
        for (const c of f.components.values())
          if (
            !c.deleted &&
            c.mainInstancePage === pages[i].id &&
            c.mainInstanceId
          )
            ids.add(c.mainInstanceId);
      let scanned = 0;
      for await (const chunk of source.scan(pages[i].id, signal)) {
        for (const s of chunk)
          if (s.mainInstance || s.type === "component") ids.add(s.id);
        await progress((scanned += chunk.length));
      }
      // Component imports always need the complete main subtree.
      if (ids.size) {
        const visited = new Set<string>();
        let pending = [...ids];
        while (pending.length) {
          const next: string[] = [];
          for (let j = 0; j < pending.length; j += 128) {
            const layers = await source.read(
              pages[i].id,
              pending.slice(j, j + 128),
              signal,
            );
            for (const s of layers) {
              if (visited.has(s.id)) continue;
              visited.add(s.id);
              for (const child of s.shapes ?? [])
                if (!visited.has(child)) next.push(child);
            }
          }
          pending = next;
        }
        request[n] = [...visited];
      }
    } else if (!opts.selection || opts.selection[n])
      request[n] = opts.selection?.[n] ?? [];
  }
  if (!Object.keys(request).length)
    throw new Error("No matching layers or pages selected.");
  const coverage = await resolveSelection(
    source,
    request,
    {
      components:
        opts.dependencies !== "independent" &&
        opts.dependencies !== "strict" &&
        !opts.skipLibraries,
      prototypes:
        !!opts.includeTargets &&
        !opts.skipPrototype &&
        opts.dependencies !== "strict",
    },
    signal,
    progress,
  );
  const byPage = new Map<
    string,
    { source: string; ids?: Set<string>; dependency: boolean }
  >();
  const numbers = new Map(pages.map((p, i) => [p.id, i + 1]));
  const files = source.doc.files.map((f) => ({
    ...f,
    pages: f.pages.flatMap((p) => {
      const n = numbers.get(p.id)!,
        chosen = coverage.selected[n],
        extra = coverage.dependencies[n];
      const result = [];
      if (chosen) {
        byPage.set(p.id, {
          source: p.id,
          ids: chosen.length ? new Set(chosen) : undefined,
          dependency: false,
        });
        result.push(p);
      }
      if (extra?.length) {
        const id = "dependencies:" + p.id;
        byPage.set(id, { source: p.id, ids: new Set(extra), dependency: true });
        result.push({ ...p, id, name: "Dependencies · " + p.name });
      }
      return result;
    }),
  }));
  const signature = JSON.stringify([
    source.key,
    request,
    opts.dependencies ?? "include",
    !!opts.includeTargets,
    opts.scope ?? "design",
  ]);
  const digest = async () => {
    if (globalThis.crypto?.subtle)
      return Array.from(
        new Uint8Array(
          await crypto.subtle.digest(
            "SHA-256",
            new TextEncoder().encode(signature),
          ),
        ),
        (n) => n.toString(16).padStart(2, "0"),
      ).join("");
    // Opaque plugin iframes without WebCrypto retain the exact key, never a lossy fingerprint.
    return signature;
  };
  const archive: Archive = {
    doc: { ...source.doc, files },
    key: await digest(),
    imageCount: source.imageCount,
    hasImage: source.hasImage?.bind(source),
    count(id) {
      const p = byPage.get(id)!;
      return p.ids?.size ?? source.count(p.source);
    },
    size(id, shape) {
      return source.size?.(byPage.get(id)!.source, shape) ?? 0;
    },
    async *scan(id, sig) {
      const p = byPage.get(id)!;
      if (!p.ids) {
        yield* source.scan(p.source, sig);
        return;
      }
      let batch: string[] = [];
      for (const key of p.ids) {
        batch.push(key);
        if (batch.length === 128) {
          yield (await source.read(p.source, batch, sig)).map((s) =>
            selectedShape(s, p.ids!),
          );
          batch = [];
        }
      }
      if (batch.length)
        yield (await source.read(p.source, batch, sig)).map((s) =>
          selectedShape(s, p.ids!),
        );
    },
    async read(id, keys, sig): Promise<PenpotShape[]> {
      const p = byPage.get(id)!;
      const shapes = await source.read(p.source, keys, sig);
      return p.ids ? shapes.map((s) => selectedShape(s, p.ids!)) : shapes;
    },
    media(ids, sig) {
      return source.media(ids, sig);
    },
    async close() {},
  };
  return { archive, missing: coverage.missing };
}
