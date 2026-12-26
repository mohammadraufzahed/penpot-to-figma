import type { PenpotShape } from "./penpot";

export const groups = ["shape", "text", "svg", "component"] as const;
export function groupIndex(shape: PenpotShape): number {
  if (shape.type === "text") return 1;
  if (shape.type === "svg-raw") return 2;
  return shape.componentId ||
    shape.mainInstance ||
    shape.type === "instance" ||
    shape.type === "component"
    ? 3
    : 0;
}

export function newProfile() {
  return {
    native: {
      creations: 0,
      reads: 0,
      writes: 0,
      avoided: 0,
      clones: 0,
      textStyles: 0,
      reparentings: 0,
      checkpointWrites: 0,
      nativeMs: 0,
    },
    layerMs: groups.map(() => 0),
    completed: groups.map(() => 0),
    fontMs: 0,
    layoutMs: 0,
    checkpointMs: 0,
    checkpointWrites: 0,
    batches: 0,
    slices: 0,
  };
}
export type Profile = ReturnType<typeof newProfile>;

// Scale the measured throughput by the remaining mix. Unseen categories use the observed mean.
export function estimateSeconds(
  remaining: number,
  rate: number,
  counts?: number[],
  profile?: Profile,
): number {
  if (!rate || remaining <= 0) return 0;
  const fallback = remaining / rate;
  if (!counts || !profile) return fallback;
  const done = profile.completed.reduce((a, b) => a + b, 0);
  const ms = profile.layerMs.reduce((a, b) => a + b, 0);
  if (done < 8 || !ms) return fallback;
  const mean = ms / done;
  let cost = 0;
  for (let i = 0; i < groups.length; i++) {
    // Smooth sparse measurements with four average layers.
    const unit = (profile.layerMs[i] + 4 * mean) / (profile.completed[i] + 4);
    cost += Math.max(0, counts[i] - profile.completed[i]) * unit;
  }
  return Math.max(
    0,
    cost / 1000 + remaining * Math.max(0, 1 / rate - mean / 1000),
  );
}

export class RollingRate {
  private samples: { time: number; count: number }[] = [];
  sample(seconds: number, count: number) {
    const samples = this.samples;
    if (!samples.length || seconds - samples[samples.length - 1].time >= 1)
      samples.push({ time: seconds, count });
    while (samples.length > 1 && samples[1].time <= seconds - 10)
      samples.shift();
    const first = samples[0];
    return seconds > first.time
      ? (count - first.count) / (seconds - first.time)
      : 0;
  }
}
