import { expect, it, vi } from "vitest";
import { compareGeometry, comparisonSize, diffPixels } from "../src/shared/comparison";
import { PenpotWriter } from "../src/shared/exportZip";
import { openArchive } from "../src/shared/parser";
import { handleCompare } from "../src/sandbox/compare";

it("keeps both image extents in the sample for normalized and pixel alignment", () => {
  const portrait = { width: 100, height: 800 };
  const landscape = { width: 400, height: 200 };
  expect(comparisonSize(portrait, landscape, false)).toEqual({
    width: 400, height: 800, left: portrait, right: landscape,
  });
  expect(comparisonSize(portrait, landscape, true)).toEqual({
    width: 256, height: 2048,
    left: { width: 256, height: 2048 }, right: { width: 256, height: 128 },
  });
});

it("handles exact premultiplied tolerance boundaries and highlights alpha-only changes", () => {
  const left = new Uint8ClampedArray([27, 0, 0, 85, 0, 0, 0, 0, 0, 0, 0, 255]);
  const right = new Uint8ClampedArray([24, 0, 0, 85, 0, 0, 0, 2, 255, 0, 0, 255]);
  expect(diffPixels(left, right, 1)).toBe(2);
  expect(right[5]).toBeGreaterThan(right[9]);
  expect(() => diffPixels(left, right, NaN)).toThrow(/tolerance/);
});

it("reports relative geometry, repeated sibling names, solid paint changes and destination extras", async () => {
  const writer = new PenpotWriter("design", "Demo");
  writer.page("page", "Screens", 0, ["root"]);
  writer.shape("page", {
    id: "root", name: "Card", type: "frame", x: -600, y: 300, width: 100, height: 100,
    shapes: ["a", "b", "c"],
  });
  for (const id of ["a", "b", "c"]) writer.shape("page", {
    id, parentId: "root", name: "A/B", type: "rect", x: -590, y: 320, width: 10, height: 10,
    fills: [{ fillColor: "#F00", fillOpacity: 0.5 }],
  });
  const archive = await openArchive(writer.finish());
  try {
    const child = { type: "RECTANGLE", width: 10, height: 10, x: 10, y: 20, color: "#ff0000", fillOpacity: 0.5 };
    const report = await compareGeometry(archive, "Card", [
      { path: "", type: "FRAME", width: 100, height: 100, x: 0, y: 0 },
      { ...child, path: "/A%2FB:0" },
      { ...child, path: "/A%2FB:1", x: 24, color: "#00ff00", fillOpacity: 1 },
      { ...child, path: "/New:0" },
    ], new AbortController().signal);
    expect(report).toContain("1 missing · 1 destination-only · 1 difference");
    expect(report).toContain("A/B [2]: position (10, 20) → (24, 20), paint #ff0000 → #00ff00, fill opacity");
    expect(report).toContain("Missing: A/B [3]");
    expect(report).toContain("Destination only: New");
  } finally {
    await archive.close();
  }
});

it("flags text that exceeds a line limit without reporting every truncation-enabled layer", async () => {
  const postMessage = vi.fn();
  const rect = { x: 0, y: 0, width: 120, height: 30 };
  const layer = {
    ...rect, type: "TEXT", name: "Label", absoluteTransform: [[1, 0, 0], [0, 1, 0]],
    absoluteBoundingBox: rect, textTruncation: "ENDING", textAutoResize: "HEIGHT", maxLines: 1,
  };
  const frame = { ...layer, type: "FRAME", exportAsync: async () => new Uint8Array(),
    children: [{ ...layer, characters: "fits" }, { ...layer, characters: "first\nsecond" }],
  };
  vi.stubGlobal("figma", { currentPage: { selection: [frame] }, ui: { postMessage } });
  try {
    await handleCompare({ type: "compare:render", session: "test", layer: true });
    const { layers } = postMessage.mock.calls[0][0];
    expect(layers.find((l: { path: string }) => l.path === "/Label:1").overflow).toMatch(/2 explicit lines/);
    expect(layers.find((l: { path: string }) => l.path === "/Label:0").overflow).toBeUndefined();
  } finally {
    vi.unstubAllGlobals();
  }
});
