import { BlobChunks, ExportZip, PenpotWriter } from "../shared/exportZip";

type Item = { id: string; name: string; [key: string]: unknown };
type Row =
  | { kind: "warning"; message: string }
  | { kind: "file"; id: string; name: string }
  | {
      kind: "page";
      id: string;
      name: string;
      index: number;
      roots: string[];
      background?: string;
      flows: unknown;
    }
  | {
      kind: "image";
      id: string;
      name: string;
      mime: string;
      bytes: Uint8Array;
      width: number;
      height: number;
    }
  | { kind: "svg"; name: string; pageId: string; id: string; bytes: Uint8Array }
  | {
      kind: "asset";
      group: "components" | "colors" | "typographies";
      item: Item;
    }
  | { kind: "shape"; pageId: string; item: Item }
  | {
      kind: "token";
      set: string;
      theme?: { id: string; name: string; group: string };
      active: boolean;
      name: string;
      token: unknown;
    };
let warning = "";
let writer: PenpotWriter | undefined,
  zip: ExportZip | undefined,
  stream: BlobChunks | undefined,
  first = true,
  name = "Design",
  format = "",
  count = 0;
const tokens: Record<string, Record<string, unknown>> = Object.create(null),
  active = new Set<string>();
const themes = new Map<string, { id: string; name: string; group: string }>();
const safe = (s: string) =>
  s
    .replace(/[^\p{L}\p{N}._ -]/gu, "_")
    .replace(/^\.+/, "")
    .slice(0, 100) || "untitled";
self.onmessage = (
  event: MessageEvent<{ format: string; rows: Row[]; done: boolean }>,
) => {
  try {
    format = event.data.format;
    for (const r of event.data.rows) {
      if (r.kind === "warning") {
        warning = r.message;
        continue;
      }
      if (r.kind === "file") {
        name = safe(r.name);
        if (format === "penpot") writer = new PenpotWriter(r.id, r.name);
        else if (format === "json") {
          stream = new BlobChunks();
          stream.append('{"version":1,"records":[');
        } else if (format !== "tokens") zip = new ExportZip();
      }
      if (stream) {
        if (!first) stream.append(",");
        first = false;
        if ("bytes" in r) {
          const { bytes, ...meta } = r;
          stream.append(JSON.stringify(meta).slice(0, -1) + ',"base64":"');
          for (let i = 0; i < bytes.length; i += 24576)
            stream.append(
              btoa(String.fromCharCode(...bytes.subarray(i, i + 24576))),
            );
          stream.append('"}');
        } else stream.append(JSON.stringify(r));
      }
      switch (r.kind) {
        case "token": {
          if (stream) break;
          if (r.set.startsWith("$")) throw Error(`Reserved token set name: ${r.set}`);
          let group = tokens[r.set] ?? (tokens[r.set] = Object.create(null));
          const path = r.name.split(".");
          for (let i = 0; i < path.length; i++) {
            const key = path[i];
            if (!key || key.startsWith("$")) throw Error(`Invalid token name: ${r.name}`);
            const previous = group[key] as Record<string, unknown> | undefined;
            if (i === path.length - 1) {
              if (previous) throw Error(`Duplicate token or group: ${r.set}/${r.name}`);
              group[key] = r.token;
            } else {
              if (previous && "$value" in previous) throw Error(`Token shadows group: ${r.set}/${r.name}`);
              group = previous ?? (group[key] = Object.create(null));
            }
          }
          if (r.theme) themes.set(r.set, r.theme);
          if (r.active) active.add(r.set);
          break;
        }
        case "page":
          writer?.page(r.id, r.name, r.index, r.roots, r.background, r.flows);
          zip?.json(`pages/${r.id}/page.json`, r);
          break;
        case "shape":
          writer?.shape(r.pageId, r.item);
          count++;
          break;
        case "asset":
          writer?.asset(r.group, r.item);
          if (zip && format === "assets")
            zip.json(`library/${r.group}/${r.item.id}.json`, r.item);
          break;
        case "image":
          writer?.image(r.id, r.name, r.mime, r.bytes, r.width, r.height);
          zip?.add(`images/${r.id}.${r.mime.split("/")[1]}`, r.bytes);
          if (zip) {
            const { bytes, ...image } = r;
            zip.json(`images/${r.id}.json`, image);
          }
          break;
        case "svg":
          zip?.add(`pages/${r.pageId}/${safe(r.name)}-${r.id}.svg`, r.bytes);
          count++;
          break;
      }
    }
    if (!event.data.done) {
      self.postMessage({ type: "next", count });
      return;
    }
    const status = { activeSets: [...active], activeThemes: [...active].filter((s) => themes.has(s)) },
      metadata = { tokenSetOrder: Object.keys(tokens), ...status },
      tokenFile = {
        ...tokens,
        $themes: Array.from(themes, ([set, theme]) => ({
          ...theme, selectedTokenSets: { [set]: "enabled" }, description: "", isSource: false,
        })),
        $metadata: metadata,
      };
    if (format === "tokens" && !metadata.tokenSetOrder.length) throw Error("No local variables to export.");
    if (format === "svg" && !count) throw Error("No layers to export as SVG.");
    if (metadata.tokenSetOrder.length) {
      writer?.tokens(tokenFile, status);
      if (format === "assets") zip?.json("tokens.json", tokenFile);
    }
    stream?.append("]}");
    const blob =
      writer?.finish() ??
      zip?.finish() ??
      stream?.blob("application/json") ??
      new Blob([JSON.stringify(tokenFile, null, 2)], {
        type: "application/json",
      });
    self.postMessage({
      type: "done",
      count,
      blob,
      warning,
      name:
        format === "tokens"
          ? "tokens.json"
          : `${name}.${format === "penpot" ? "penpot" : format === "json" ? "json" : format + ".zip"}`,
    });
  } catch (e) {
    self.postMessage({ type: "error", message: String(e) });
  }
};
