export const defaultGrid = { enabled: false, columns: 24, rows: 15, alignment: "center" };
export const maxGridCells = 120;
export const defaultSceneColors = { background: "#bc9e76", grid: "#806341" };
export const defaultSceneScale = { distance: 5, unit: "ft" };
export const maxMeasurementPoints = 256;
export const measurementShapes = ["square", "circle"];
export const measurementOrigins = ["center", "edge"];

export function distanceInSquares(from, to, grid = defaultGrid) {
  const across = Math.abs(to.x - from.x) * grid.columns;
  const down = Math.abs(to.y - from.y) * grid.rows;
  return Math.max(across, down);
}

export function measureShape(from, to, shape, origin, grid = defaultGrid) {
  const squares = distanceInSquares(from, to, grid);
  // Keep the circle's outline on the drag endpoints while reporting movement in grid squares.
  const span = shape === "circle" ? Math.hypot((to.x - from.x) * grid.columns, (to.y - from.y) * grid.rows) : squares;
  const fromCenter = origin === "center";
  const radius = fromCenter ? span : span / 2;
  const center = fromCenter ? from : { x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 };
  const width = radius * 2 / grid.columns;
  const height = radius * 2 / grid.rows;
  return { squares, x: center.x - width / 2, y: center.y - height / 2, width, height };
}

export function sameSnapGrid(first = defaultGrid, second = defaultGrid) {
  return first.enabled === second.enabled && (!first.enabled ||
    (first.columns === second.columns && first.rows === second.rows &&
      (first.alignment ?? "center") === (second.alignment ?? "center")));
}

function cellCenter(value, cells) {
  const index = Math.min(cells - 1, Math.max(0, Math.floor(value * cells)));
  return (index + 0.5) / cells;
}

function nearestEdge(value, cells, extent) {
  const half = Number.isFinite(extent) ? Math.max(0, Math.min(2, extent)) / 2 : 0;
  let nearest = value;
  let distance = Infinity;
  for (const offset of [half, -half]) {
    const first = Math.max(0, Math.ceil(-offset * cells));
    const last = Math.min(cells, Math.floor((1 - offset) * cells));
    const line = Math.max(first, Math.min(last, Math.round((value - offset) * cells)));
    const center = line / cells + offset;
    if (Math.abs(center - value) < distance) {
      nearest = center;
      distance = Math.abs(center - value);
    }
  }
  return nearest;
}

export function snapBoardPosition(grid, { x, y, footprint }) {
  if (!grid?.enabled) return { x, y };
  if (grid.alignment === "edge") {
    return { x: nearestEdge(x, grid.columns, footprint?.width), y: nearestEdge(y, grid.rows, footprint?.height) };
  }
  return { x: cellCenter(x, grid.columns), y: cellCenter(y, grid.rows) };
}

function snapBoardExtent(grid, extent, cells) {
  if (!grid?.enabled) return extent;
  return Math.max(1, Math.min(cells, Math.round(extent * cells))) / cells;
}

export const snapBoardWidth = (grid, width) => snapBoardExtent(grid, width, grid?.columns);
export const snapBoardHeight = (grid, height) => snapBoardExtent(grid, height, grid?.rows);
