import type { Profile } from "../shared/performance";

// The sandbox admits one writer at a time. The build instruments direct Figma
// member accesses, leaving native object identity and method receivers intact.
let counters: Profile["native"];
export function startMeasurement(metrics: Profile["native"]) {
  counters = metrics;
}

type Host = Record<string, unknown>;
export function read(host: Host, key: string) {
  if (!counters) return host[key];
  counters.reads++;
  const start = Date.now();
  try {
    return host[key];
  } finally {
    counters.nativeMs += Date.now() - start;
  }
}

export function write(host: Host, key: string, value: unknown) {
  if (!counters) return (host[key] = value);
  counters.writes++;
  const start = Date.now();
  try {
    return (host[key] = value);
  } finally {
    counters.nativeMs += Date.now() - start;
  }
}

export function invoke(host: Host, key: string, ...args: unknown[]) {
  const method = host[key] as (...args: unknown[]) => unknown;
  if (!counters) return method.apply(host, args);
  if (key === "clone") counters.clones++;
  else if (key.startsWith("create") && key !== "createVariableAlias")
    counters.creations++;
  else if (key.startsWith("setRange")) counters.textStyles++;
  else if (key === "appendChild" || key === "insertChild")
    counters.reparentings++;
  const start = Date.now();
  try {
    return method.apply(host, args);
  } finally {
    counters.nativeMs += Date.now() - start;
  }
}
