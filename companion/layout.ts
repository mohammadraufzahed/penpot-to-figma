import type { Board, CommonLayout, GridLayout, Shape, Track } from "@penpot/plugin-types";
import type { PenpotCell, PenpotShape, PenpotTrack } from "../src/shared/penpot";

function track({ type, value }: Track): PenpotTrack {
  return { type, value: value ?? undefined };
}

export function readLayout(board: Board, s: PenpotShape, children: Shape[]) {
  const flex = board.flex, grid = board.grid;
  const layout = flex ?? grid;
  if (!layout) return;
  s.layout = flex ? "flex" : "grid";
  s.layoutGap = { rowGap: layout.rowGap, columnGap: layout.columnGap };
  s.layoutPadding = {
    p1: layout.topPadding, p2: layout.rightPadding,
    p3: layout.bottomPadding, p4: layout.leftPadding,
  };
  s.layoutPaddingType = layout.paddingType;
  s.layoutAlignItems = layout.alignItems;
  s.layoutAlignContent = layout.alignContent;
  s.layoutJustifyContent = layout.justifyContent;
  s.layoutItemHSizing = layout.horizontalSizing;
  s.layoutItemVSizing = layout.verticalSizing;
  if (flex) {
    s.layoutFlexDir = flex.dir;
    s.layoutWrapType = flex.wrap;
  } else if (grid) {
    s.layoutGridDir = grid.dir;
    s.layoutJustifyItems = grid.justifyItems;
    s.layoutGridRows = grid.rows.map(track);
    s.layoutGridColumns = grid.columns.map(track);
    const cells: Record<string, PenpotCell & { id: string }> = {};
    for (const child of children) {
      const cell = child.layoutCell;
      if (!cell?.row || !cell.column) continue;
      cells[child.id] = {
        id: child.id, row: cell.row, column: cell.column,
        rowSpan: cell.rowSpan ?? 1, columnSpan: cell.columnSpan ?? 1,
        shapes: [child.id],
      };
    }
    s.layoutGridCells = cells;
  }
}

export function readItem(node: Shape, s: PenpotShape) {
  const item = node.layoutChild;
  if (!item) return;
  s.layoutItemAbsolute = item.absolute;
  s.layoutItemZIndex = item.zIndex;
  s.layoutItemHSizing = item.horizontalSizing;
  s.layoutItemVSizing = item.verticalSizing;
  s.layoutItemMinW = item.minWidth ?? undefined;
  s.layoutItemMaxW = item.maxWidth ?? undefined;
  s.layoutItemMinH = item.minHeight ?? undefined;
  s.layoutItemMaxH = item.maxHeight ?? undefined;
  if (item.alignSelf !== "auto") s.layoutItemAlignSelf = item.alignSelf;
  s.layoutItemMargin = {
    m1: item.topMargin, m2: item.rightMargin,
    m3: item.bottomMargin, m4: item.leftMargin,
  };
  s.layoutItemMarginType = item.marginType;
}

function tracks(grid: GridLayout, row: boolean, source?: PenpotTrack[]) {
  if (!source?.length) return;
  const count = (row ? grid.rows : grid.columns).length;
  source.forEach(({ type, value }, i) => {
    if (row) {
      if (i < count) grid.setRow(i, type, value);
      else grid.addRow(type, value);
    } else if (i < count) grid.setColumn(i, type, value);
    else grid.addColumn(type, value);
  });
  for (let i = count - 1; i >= source.length; i--) {
    if (row) grid.removeRow(i);
    else grid.removeColumn(i);
  }
}

export function createLayout(board: Board, s: PenpotShape, warnings: Set<string>) {
  if (!s.layout) return;
  let layout: CommonLayout;
  let cells: Map<string, PenpotCell> | undefined;
  if (s.layout === "flex") {
    const flex = board.addFlexLayout();
    const dir = s.layoutFlexDir;
    if (dir === "row" || dir === "column" || dir === "row-reverse" || dir === "column-reverse")
      flex.dir = dir;
    flex.wrap = s.layoutWrapType === "wrap" ? "wrap" : "nowrap";
    layout = flex;
  } else {
    const grid = board.addGridLayout();
    if (s.layoutGridDir) grid.dir = s.layoutGridDir;
    tracks(grid, true, s.layoutGridRows);
    tracks(grid, false, s.layoutGridColumns);
    cells = new Map();
    for (const cell of Object.values(s.layoutGridCells ?? {}))
      for (const id of cell.shapes) cells.set(id, cell);
    if (s.layoutJustifyItems) grid.justifyItems = s.layoutJustifyItems as GridLayout["justifyItems"];
    layout = grid;
  }
  if (s.layoutAlignItems === "baseline") {
    layout.alignItems = "start";
    warnings.add("Baseline alignment was changed to start for Penpot.");
  } else if (s.layoutAlignItems) layout.alignItems = s.layoutAlignItems as CommonLayout["alignItems"];
  if (s.layoutAlignContent) layout.alignContent = s.layoutAlignContent as CommonLayout["alignContent"];
  if (s.layoutJustifyContent) layout.justifyContent = s.layoutJustifyContent as CommonLayout["justifyContent"];
  const { rowGap = 0, columnGap = 0 } = s.layoutGap ?? {};
  const { p1 = 0, p2 = 0, p3 = 0, p4 = 0 } = s.layoutPadding ?? {};
  if (Math.min(rowGap, columnGap, p1, p2, p3, p4) < 0)
    warnings.add("Negative gaps and padding were set to zero for Penpot.");
  layout.rowGap = Math.max(0, rowGap);
  layout.columnGap = Math.max(0, columnGap);
  layout.topPadding = Math.max(0, p1);
  layout.rightPadding = Math.max(0, p2);
  layout.bottomPadding = Math.max(0, p3);
  layout.leftPadding = Math.max(0, p4);
  return cells;
}

export function appendItem(board: Board, node: Shape, s: PenpotShape, cell?: PenpotCell) {
  if (cell && board.grid) board.grid.appendChild(node, cell.row, cell.column);
  else board.appendChild(node);
  const item = node.layoutChild;
  if (!item) return;
  if (s.layoutItemAbsolute) {
    item.absolute = true;
    // Insertion can reflow the child before it is marked absolute.
    if (s.points?.length) {
      let x = Infinity, y = Infinity;
      for (const point of s.points) {
        x = Math.min(x, point.x);
        y = Math.min(y, point.y);
      }
      node.x = x;
      node.y = y;
    } else {
      node.x = s.x ?? s.selrect?.x ?? 0;
      node.y = s.y ?? s.selrect?.y ?? 0;
    }
  }
  if (s.layoutItemZIndex) item.zIndex = s.layoutItemZIndex;
  if (s.layoutItemHSizing) item.horizontalSizing = s.layoutItemHSizing;
  if (s.layoutItemVSizing) item.verticalSizing = s.layoutItemVSizing;
  if (s.layoutItemMinW != null) item.minWidth = s.layoutItemMinW;
  if (s.layoutItemMaxW != null) item.maxWidth = s.layoutItemMaxW;
  if (s.layoutItemMinH != null) item.minHeight = s.layoutItemMinH;
  if (s.layoutItemMaxH != null) item.maxHeight = s.layoutItemMaxH;
  if (s.layoutItemAlignSelf) item.alignSelf = s.layoutItemAlignSelf;
  const margin = s.layoutItemMargin;
  if (margin?.m1) item.topMargin = margin.m1;
  if (margin?.m2) item.rightMargin = margin.m2;
  if (margin?.m3) item.bottomMargin = margin.m3;
  if (margin?.m4) item.leftMargin = margin.m4;
  if (cell) {
    const target = node.layoutCell;
    if (target && cell.rowSpan > 1) target.rowSpan = cell.rowSpan;
    if (target && cell.columnSpan > 1) target.columnSpan = cell.columnSpan;
  }
}
