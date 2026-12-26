import { fingerprint } from "../shared/changes";

// Leave room for the plugin ID, key and JSON escaping (up to six bytes per unit).
export const partSize = 15000;

export function shortKey(key: string) {
  return key.length <= 512 ? key : `pp:long:${fingerprint(key)}`;
}

export function* parts(data: string) {
  for (let start = 0; start < data.length;) {
    let end = start + partSize;
    if (/[\ud800-\udbff]/.test(data.charAt(end - 1))) end--;
    yield data.slice(start, end);
    start = end;
  }
}

// Existing single-entry JSON stays readable. Only oversized records use a marker.
export function readData(root: PluginDataMixin, key: string) {
  const value = root.getPluginData(key);
  if (!value.startsWith("@")) return value;
  const count = Number(value.slice(1));
  let data = "";
  for (let i = 0; i < count; i++) data += root.getPluginData(`${key}:part:${i}`);
  return data;
}

export function writeData(root: PluginDataMixin, key: string, data: string, fresh = false) {
  const old = fresh ? "" : root.getPluginData(key);
  let count = 0;
  if (data.length > partSize) {
    for (const chunk of parts(data)) root.setPluginData(`${key}:part:${count++}`, chunk);
  }
  root.setPluginData(key, count ? `@${count}` : data);
  if (old.startsWith("@")) {
    const previous = Number(old.slice(1));
    for (let i = count; i < previous; i++) root.setPluginData(`${key}:part:${i}`, "");
  }
}
