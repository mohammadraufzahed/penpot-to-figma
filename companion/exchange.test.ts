import { afterEach, expect, it, vi } from "vitest";
import { parseTextShape } from "../src/shared/convert/text";
import type { PenpotShape } from "../src/shared/penpot";
import { exportSelection } from "./export";
import { ImportPage } from "./import";
import { appendItem, createLayout, readLayout } from "./layout";
import type { Board, Shape } from "@penpot/plugin-types";

const page = { id: "p", name: "Design" };
const geometry = { center: { x: 25, y: 20 }, width: 50, height: 40 };
const rect: PenpotShape = { type: "rect", name: "Item", id: "item", width: 50, height: 40 };

function destination() {
  const roots: unknown[] = [];
  const child = () => ({ type: "rectangle", resize(width: number, height: number) {
    Object.assign(this, { width, height });
  } });
  const board = () => ({
    ...child(), type: "board", children: [] as unknown[],
    flex: {}, addFlexLayout() { return this.flex; },
    appendChild(node: object) {
      Object.assign(node, { layoutChild: {} });
      this.children.push(node);
    },
  });
  const api = {
    currentPage: page, history: { undoBlockBegin: () => Symbol(), undoBlockFinish: vi.fn() },
    viewport: { zoomIntoView: vi.fn() }, selection: roots,
    createRectangle: child, createBoard: board,
  };
  vi.stubGlobal("penpot", api);
  return api;
}

afterEach(() => { vi.unstubAllGlobals(); });

it("updates existing grid tracks, appends missing tracks and restores one-based cells and spans", () => {
  const child = { id: "card", layoutCell: { row: 1, column: 2, columnSpan: 2 } };
  const grid = {
    rows: [{ type: "auto", value: null }],
    columns: [{ type: "fixed", value: 40 }, { type: "flex", value: 1 }, { type: "flex", value: 2 }],
  };
  const shape: PenpotShape = { id: "grid", type: "frame", name: "Grid" };
  readLayout({ grid } as unknown as Board, shape, [child as unknown as Shape]);
  const dest = {
    rows: [{}], columns: [{}], setRow: vi.fn(), setColumn: vi.fn(),
    addColumn: vi.fn(), appendChild: vi.fn(),
  };
  const board = { grid: dest, addGridLayout: () => dest } as unknown as Board;
  const cells = createLayout(board, shape, new Set());
  const target = { layoutChild: {}, layoutCell: {} };
  appendItem(board, target as unknown as Shape, rect, cells?.get(child.id));
  expect(dest.setRow).toHaveBeenCalledWith(0, "auto", undefined);
  expect(dest.setColumn).toHaveBeenCalledWith(0, "fixed", 40);
  expect(dest.addColumn.mock.calls).toEqual([["flex", 1], ["flex", 2]]);
  expect(dest.appendChild).toHaveBeenCalledWith(target, 1, 2);
  expect(target.layoutCell).toMatchObject({ columnSpan: 2 });
});

it("round-trips live flex, independent blurs, shadow paint and edge widths without serializing SDK proxies", async () => {
  const shadow = new Proxy({ style: "inner-shadow", color: { color: "#112233", opacity: 0.4 } }, {});
  const child = {
    ...geometry, id: "item", type: "rectangle", name: "Item",
    layoutChild: { horizontalSizing: "fill", minWidth: 22, topMargin: 7 },
    strokes: [{ strokeColor: "#ff0000", strokeWidthType: "multiple",
      strokeWidthTop: 1, strokeWidthRight: 2, strokeWidthBottom: 3, strokeWidthLeft: 0 }],
    blur: { value: 3 }, backgroundBlur: { value: 6 }, shadows: [shadow],
  };
  const board = {
    ...geometry, id: "b", type: "board", name: "Panel", children: [child],
    flex: { dir: "row-reverse", wrap: "wrap", columnGap: 12, rightPadding: 8 },
  };
  vi.stubGlobal("penpot", { currentPage: page, selection: [board] });
  const shapes: PenpotShape[] = [];
  for await (const reply of exportSelection())
    if (reply.type === "shapes") shapes.push(...structuredClone(reply.shapes));
  const api = destination();
  const job = new ImportPage();
  job.create([{ depth: 0, shape: shapes[0] }]);
  job.create([{ depth: 1, shape: shapes[1] }]);
  job.finish();
  job.close();
  expect(api.selection).toMatchObject([{
    flex: board.flex,
    children: [{
      layoutChild: child.layoutChild, blur: child.blur, backgroundBlur: child.backgroundBlur,
      shadows: [{ style: "inner-shadow", color: shadow.color }],
      strokes: [{ strokeWidthRight: 2, strokeWidthBottom: 3, strokeWidthLeft: 0 }],
    }],
  }]);
});

it("promotes siblings under a skipped SVG without trapping the second in the first board", () => {
  const api = destination();
  const job = new ImportPage();
  job.create([
    { depth: 0, shape: { ...rect, type: "svg-raw" } },
    { depth: 1, shape: { ...rect, type: "frame", name: "Board" } },
    { depth: 1, shape: { ...rect, transform: [-1, 0, 0, 1, 0, 0] } },
  ]);
  job.finish();
  job.close();
  expect(api.selection).toMatchObject([
    { name: "Board", children: [] },
    { name: "Item", flipY: true, rotation: 180, x: 0, y: 0 },
  ]);
});

it("rejects an export when the active page changes during layout reflow", async () => {
  const api = {
    currentPage: page,
    waitForLayoutUpdate: async () => { api.currentPage = { id: "other", name: "Other" }; },
  };
  vi.stubGlobal("penpot", api);
  await expect(exportSelection().next()).rejects.toThrow("Page changed");
});
it("does not split a supplementary character while resolving mixed text styles", async () => {
  const characters = "\u{1D11E}A";
  const text = {
    ...geometry, id: "t", name: "Label", type: "text", characters, fontSize: "mixed",
    getRange(start: number, end: number) {
      if (start === 1 || end === 1) throw new Error("Invalid UTF-16 boundary");
      return { fontSize: start === 2 ? "12" : end === 2 ? "24" : "mixed" };
    },
  };
  vi.stubGlobal("penpot", { currentPage: page, selection: [text] });
  const layers: PenpotShape[] = [];
  for await (const reply of exportSelection()) if (reply.type === "shapes") layers.push(...reply.shapes);
  const parsed = parseTextShape(layers[0]);
  expect(parsed.text).toBe(characters);
  expect(parsed.runs.map(({ start, end, span }) => [start, end, span.fontSize])).toEqual([
    [0, 2, "24"], [2, 3, "12"],
  ]);
});
