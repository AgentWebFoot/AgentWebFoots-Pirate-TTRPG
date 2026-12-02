import { defaultGrid, snapBoardPosition } from "./campaign-board-grid.js";
import { drawingWallSegments, wallTypes } from "./campaign-board-lighting.js";
import { boardPieceLayers } from "./campaign-board-layers.js";

export const drawingPointLimit = 512;
export const drawingSceneLimit = 250;
export const drawingKinds = ["pen", "line", "square", "rectangle", "circle", "text", "door"];
const textLimit = 240;
const textLineLimit = 8;
const minFontSize = 12;
const maxFontSize = 80;
const wallStyles = {
  solid: ["#f3ae63", []],
  transparent: ["#7fcfec", [9, 4]],
  "one-way": ["#dcbbff", []],
  curtain: ["#ff8da3", [3, 5]],
  environmental: ["#a9de88", [12, 4, 3, 4]],
};

const clamp = value => Math.max(0, Math.min(1, value));
const doorSettings = ["secret", "locked", "open"];
const doorField = { secret: "doorSecret", locked: "doorLocked", open: "doorOpen" };
const isLine = kind => kind === "line" || kind === "door";

export function drawingBounds({ kind, points, stretched }, width, height) {
  const x = points.map(point => point.x);
  const y = points.map(point => point.y);
  let left = Math.min(...x), top = Math.min(...y), right = Math.max(...x), bottom = Math.max(...y);
  if (!stretched && points.length === 2 && (kind === "square" || kind === "circle")) {
    const side = Math.min((right - left) * width, (bottom - top) * height);
    if (points[0].x > points[1].x) left = right - side / width;
    else right = left + side / width;
    if (points[0].y > points[1].y) top = bottom - side / height;
    else bottom = top + side / height;
  }
  return { left, top, right, bottom };
}

export function moveDrawing(points, box, start, cursor, grid) {
  const width = box.right - box.left;
  const height = box.bottom - box.top;
  const center = { x: box.left + width / 2, y: box.top + height / 2 };
  const destination = snapBoardPosition(grid, {
    x: center.x + cursor.x - start.x, y: center.y + cursor.y - start.y, footprint: { width, height },
  });
  const dx = Math.max(-box.left, Math.min(1 - box.right, destination.x - center.x));
  const dy = Math.max(-box.top, Math.min(1 - box.bottom, destination.y - center.y));
  return points.map(({ x, y }) => ({ x: clamp(x + dx), y: clamp(y + dy) }));
}

function shapeCorner(start, point, width, height, lockedDirection) {
  const sx = lockedDirection ? (lockedDirection.includes("w") ? -1 : 1) : (point.x < start.x ? -1 : 1);
  const sy = lockedDirection ? (lockedDirection.includes("n") ? -1 : 1) : (point.y < start.y ? -1 : 1);
  const side = Math.min(
    Math.max(0, (point.x - start.x) * sx * width, (point.y - start.y) * sy * height),
    (sx < 0 ? start.x : 1 - start.x) * width, (sy < 0 ? start.y : 1 - start.y) * height,
  );
  return { x: clamp(start.x + sx * side / width), y: clamp(start.y + sy * side / height) };
}

export function validateDrawing(body) {
  const { kind, color, width, points, text, fontSize, fill, strokeOpacity, fillOpacity, stretched, layer } = body ?? {};
  const { wallType, wallReversed, door } = body ?? {};
  const validColor = value => typeof value === "string" && /^#[0-9a-f]{6}$/i.test(value);
  if (!drawingKinds.includes(kind) || !validColor(color) ||
    (fill !== undefined && !validColor(fill)) ||
    [strokeOpacity, fillOpacity].some(value => value !== undefined && (!Number.isFinite(value) || value < 0 || value > 1)) ||
    (stretched !== undefined && (typeof stretched !== "boolean" || !["square", "circle"].includes(kind))) ||
    (layer !== undefined && !boardPieceLayers.includes(layer) && (layer !== "lighting" || kind === "text")) ||
    (wallType !== undefined && (layer !== "lighting" || !wallTypes.includes(wallType))) ||
    (wallReversed !== undefined && (layer !== "lighting" || typeof wallReversed !== "boolean")) ||
    (kind === "door" ? layer !== "lighting" || wallType !== undefined || wallReversed !== undefined ||
      !doorSettings.every(setting => typeof door?.[setting] === "boolean") : door !== undefined) ||
    !Array.isArray(points) || !points.length || points.length > drawingPointLimit ||
    !points.every(point => [point?.x, point?.y].every(value => Number.isFinite(value) && value >= 0 && value <= 1))) return;
  const normalized = points.map(({ x, y }) => ({ x: Number(x.toFixed(5)), y: Number(y.toFixed(5)) }));
  const drawing = { kind, color, points: normalized };
  if (layer !== undefined && layer !== "tokens") drawing.layer = layer;
  if (layer === "lighting") {
    if (!normalized.some(point => point.x !== normalized[0].x || point.y !== normalized[0].y)) return;
    if (kind === "door") drawing.door = Object.fromEntries(doorSettings.map(setting => [setting, door[setting]]));
    if (wallType !== undefined) drawing.wallType = wallType;
    if (wallType === "one-way" && wallReversed !== undefined) drawing.wallReversed = wallReversed;
  }
  for (const field of ["fill", "strokeOpacity", "fillOpacity", "stretched"]) {
    if (body[field] !== undefined) drawing[field] = body[field];
  }
  if (layer === "lighting" && ["square", "circle"].includes(kind)) drawing.stretched = true;
  const hasBox = normalized.length === 2 && normalized[0].x !== normalized[1].x && normalized[0].y !== normalized[1].y;
  if (kind === "text") {
    const value = typeof text === "string" && text.replace(/\r\n?/g, "\n").trim();
    if (!value || value.length > textLimit || value.split("\n").length > textLineLimit || (normalized.length !== 1 && !hasBox) ||
      !Number.isInteger(fontSize) || fontSize < minFontSize || fontSize > maxFontSize) return;
    return { ...drawing, text: value, fontSize };
  }
  if (!Number.isInteger(width) || width < 2 || width > 20) return;
  if (isLine(kind) && (normalized.length !== 2 ||
    (normalized[0].x === normalized[1].x && normalized[0].y === normalized[1].y))) return;
  if (kind !== "pen" && !isLine(kind) && !hasBox) return;
  return { ...drawing, width };
}

export function attachBoardDrawing({ viewport, stage, canvas, mapCanvas, seaMasterCanvas, wallCanvas,
  button, doorButton, panel, inspector, text, signal, onOpen, isSelecting, onModeChange, onSelectDrawing, save }) {
  const artworkContext = canvas.getContext("2d");
  const surfaces = [
    [canvas, artworkContext, undefined],
    [mapCanvas, mapCanvas.getContext("2d"), "map"],
    [seaMasterCanvas, seaMasterCanvas.getContext("2d"), "sea-master"],
    [wallCanvas, wallCanvas.getContext("2d"), "lighting"],
  ];
  let context = artworkContext;
  const hint = panel.querySelector("[data-drawing-hint]");
  const { kind, color, fontSize, wallType } = panel.elements;
  const styleFields = inspector.elements;
  const editText = inspector.querySelector("[data-edit-drawing-text]");
  const reverseWall = inspector.querySelector("[data-reverse-wall]");
  const readDoor = fields => Object.fromEntries(doorSettings.map(setting => [setting, fields[doorField[setting]].checked]));
  let scene;
  let activeLayer;
  let placingDoor = false;
  let gesture;
  let selectedId;
  let textDraft;
  let submittedTextClick;
  let styleKey;
  let styleDraft;
  const pending = new Set();
  const corners = ["nw", "ne", "sw", "se"];
  const edges = ["n", "e", "s", "w"];

  function textLayout(mark, width, height) {
    const lines = mark.text.split("\n");
    const size = Math.min(mark.fontSize * width / 1000, height / (lines.length * 1.2));
    const lineHeight = size * 1.2;
    const font = `600 ${size}px system-ui, sans-serif`;
    context.save();
    context.font = font;
    const across = Math.max(1, Math.min(width, Math.max(...lines.map(line => context.measureText(line).width))));
    context.restore();
    const down = lines.length * lineHeight;
    const left = Math.min(mark.points[0].x, Math.max(0, 1 - across / width));
    const top = Math.min(mark.points[0].y, Math.max(0, 1 - down / height));
    const box = mark.points.length === 2 ? drawingBounds(mark, width, height)
      : { left, top, right: left + across / width, bottom: top + down / height };
    return { lines, font, size, lineHeight, across, down, box };
  }

  function markBounds(mark, width, height) {
    return mark.kind === "text" ? textLayout(mark, width, height).box : drawingBounds(mark, width, height);
  }

  function shapePath(mark, width, height) {
    const { kind, points } = mark;
    const path = new Path2D();
    const x = points[0].x * width;
    const y = points[0].y * height;
    if (kind === "pen" || isLine(kind)) {
      path.moveTo(x, y);
      if (points.length === 1) path.lineTo(x + 0.01, y);
      else for (const point of points.slice(1)) path.lineTo(point.x * width, point.y * height);
    } else {
      const box = markBounds(mark, width, height);
      const left = box.left * width, top = box.top * height;
      const across = box.right * width - left, down = box.bottom * height - top;
      if (kind === "circle") path.ellipse(left + across / 2, top + down / 2, across / 2, down / 2, 0, 0, Math.PI * 2);
      else path.rect(left, top, across, down);
    }
    return path;
  }

  function strokeWidth(mark, width) {
    return Math.max(0.5, (mark.width ?? 0) * width / 1000);
  }

  function handles(mark, box) {
    if (mark.kind === "door") return mark.points.map(({ x, y }, point) => ({ x, y, point }));
    if (mark.kind === "pen" || mark.kind === "line") return [];
    return [...corners, ...edges].map(direction => ({
      direction,
      x: direction.includes("w") ? box.left : direction.includes("e") ? box.right : (box.left + box.right) / 2,
      y: direction.includes("n") ? box.top : direction.includes("s") ? box.bottom : (box.top + box.bottom) / 2,
    }));
  }

  function paintSelection(mark, width, height) {
    const box = markBounds(mark, width, height);
    context.save();
    context.shadowColor = "#513116";
    context.shadowBlur = 2;
    context.strokeStyle = "#edbc69";
    context.lineWidth = 1;
    context.setLineDash([4, 4]);
    const padding = mark.kind === "pen" || isLine(mark.kind) ? 4 : 0;
    context.strokeRect(box.left * width - padding, box.top * height - padding,
      (box.right - box.left) * width + 2 * padding, (box.bottom - box.top) * height + 2 * padding);
    context.setLineDash([]);
    context.fillStyle = "#edbc69";
    for (const { x, y } of handles(mark, box)) {
      if (mark.kind === "door") {
        context.beginPath();
        context.arc(x * width, y * height, 6, 0, 2 * Math.PI);
        context.fill();
      } else context.fillRect(x * width - 4, y * height - 4, 8, 8);
    }
    context.restore();
  }

  function paintText(mark, width, height) {
    const { lines, font, size, lineHeight, across, down, box } = textLayout(mark, width, height);
    context.save();
    context.translate(box.left * width, box.top * height);
    context.scale((box.right - box.left) * width / across, (box.bottom - box.top) * height / down);
    context.font = font;
    context.textBaseline = "top";
    context.fillStyle = mark.color;
    context.strokeStyle = "#142527";
    context.lineWidth = size * 0.09;
    context.globalAlpha = mark.strokeOpacity ?? 1;
    for (const [index, line] of lines.entries()) {
      context.strokeText(line, 0, lineHeight * index, across);
      context.fillText(line, 0, lineHeight * index, across);
    }
    context.restore();
  }

  function paintWallDirection(mark, width, height) {
    if (mark.wallType !== "one-way" || mark.points.length < 2) return;
    context.beginPath();
    let traveled = 0;
    for (const [index, { a, b, reversed }] of drawingWallSegments(mark).entries()) {
      const dx = (b.x - a.x) * width, dy = (b.y - a.y) * height;
      const length = Math.hypot(dx, dy);
      traveled += length;
      if ((mark.kind === "pen" && index > 0 && traveled < 35) || (mark.kind === "circle" && index % 6 !== 0)) continue;
      traveled = 0;
      const direction = reversed ? -1 : 1;
      const nx = direction * -dy / length, ny = direction * dx / length;
      const x = (a.x + b.x) * width / 2, y = (a.y + b.y) * height / 2;
      const tipX = x + 8 * nx, tipY = y + 8 * ny;
      context.moveTo(x - 4 * nx, y - 4 * ny);
      context.lineTo(tipX, tipY);
      context.moveTo(x + 3 * nx - 4 * ny, y + 3 * ny + 4 * nx);
      context.lineTo(tipX, tipY);
      context.lineTo(x + 3 * nx + 4 * ny, y + 3 * ny - 4 * nx);
    }
    context.lineWidth = 2;
    context.stroke();
  }

  function paint() {
    syncInspector();
    const { clientWidth: width, clientHeight: height } = stage;
    if (!width || !height) return;
    wallCanvas.hidden = activeLayer !== "lighting";
    for (const [surface, drawingContext, layer] of surfaces) {
      if (surface.hidden) continue;
      context = drawingContext;
      paintLayer(surface, width, height, layer);
    }
    context = artworkContext;
    if (textDraft) positionTextEditor(width, height);
  }

  function paintLayer(surface, width, height, layer) {
    const lighting = layer === "lighting";
    const scale = Math.min(window.devicePixelRatio || 1, 4096 / Math.max(width, height));
    const canvasWidth = Math.max(1, Math.round(width * scale));
    const canvasHeight = Math.max(1, Math.round(height * scale));
    if (surface.width !== canvasWidth) surface.width = canvasWidth;
    if (surface.height !== canvasHeight) surface.height = canvasHeight;
    context.setTransform(canvasWidth / width, 0, 0, canvasHeight / height, 0, 0);
    context.clearRect(0, 0, width, height);
    context.lineCap = context.lineJoin = "round";
    const edits = [...pending].filter(edit => edit.sceneId === scene?.id);
    if (styleDraft) edits.push({ mark: styleDraft });
    if (gesture) edits.push(gesture);
    const erased = new Set(edits.flatMap(edit => [...(edit.erased ?? [])]));
    const changed = new Map(edits.filter(edit => edit.mark?.id).map(edit => [edit.mark.id, edit.mark]));
    let selection;
    for (const saved of [...(scene?.drawings ?? []), ...edits.map(edit => edit.mark).filter(mark => mark && !mark.id)]) {
      const mark = changed.get(saved.id) ?? saved;
      if (mark.layer !== layer || erased.has(mark.id) || (textDraft?.id && textDraft.id === mark.id)) continue;
      const path = shapePath(mark, width, height);
      if (!lighting && mark.kind !== "pen" && mark.kind !== "line" && mark.fillOpacity) {
        context.globalAlpha = mark.fillOpacity;
        context.fillStyle = mark.fill ?? "#000000";
        context.fill(path);
      }
      context.globalAlpha = 1;
      if (mark.kind === "text") paintText(mark, width, height);
      else {
        context.globalAlpha = lighting ? 1 : mark.strokeOpacity ?? 1;
        const [wallColor, dash] = mark.kind === "door"
          ? [mark.door.secret ? "#c5b3da" : "#e4aaed", mark.door.open ? [6, 5] : []]
          : wallStyles[mark.wallType] ?? wallStyles.solid;
        context.strokeStyle = lighting ? wallColor : mark.color;
        context.lineWidth = lighting ? 3 : strokeWidth(mark, width);
        if (lighting) context.setLineDash(dash);
        context.stroke(path);
        if (lighting) {
          context.setLineDash([]);
          paintWallDirection(mark, width, height);
        }
        context.globalAlpha = 1;
      }
      if (selectedId && mark.id === selectedId) selection = mark;
    }
    if (selection && layer === activeLayer && panel.hidden && isSelecting()) paintSelection(selection, width, height);
  }

  function snap(point, alignment) {
    if (!panel.elements.snap.checked) return point;
    return snapBoardPosition({ ...(scene.grid ?? defaultGrid), enabled: true, alignment }, point);
  }

  function pointAt(event, bounds) {
    return { x: clamp((event.clientX - bounds.left) / bounds.width), y: clamp((event.clientY - bounds.top) / bounds.height) };
  }

  function hitMark(mark, path, x, y, width) {
    context.lineWidth = strokeWidth(mark, width) + 16;
    return context.isPointInStroke(path, x, y) || (mark.kind !== "pen" && !isLine(mark.kind) && context.isPointInPath(path, x, y));
  }

  function findMark(marks, point, { width, height }) {
    context.save();
    context.setTransform(1, 0, 0, 1, 0, 0);
    const mark = marks.findLast(item =>
      hitMark(item, shapePath(item, width, height), point.x * width, point.y * height, width));
    context.restore();
    return mark;
  }

  function editableMarks() {
    const busy = new Set([...pending].flatMap(edit => [edit.mark?.id, ...(edit.erased ?? [])]));
    return (scene.drawings ?? []).filter(mark => mark.layer === activeLayer && mark.canErase && !busy.has(mark.id));
  }

  function beginEdit(point, { width, height }) {
    const marks = editableMarks();
    const selected = marks.find(mark => mark.id === selectedId && !mark.locked);
    const selectedBox = selected && markBounds(selected, width, height);
    const handle = selected && handles(selected, selectedBox).find(item =>
      Math.hypot((item.x - point.x) * width, (item.y - point.y) * height) <= 10);
    const mark = handle ? selected : findMark(marks, point, { width, height });
    selectedId = mark?.locked ? undefined : mark?.id;
    if (!mark) return;
    if (mark.locked) return { mark };
    const box = markBounds(mark, width, height);
    const first = { x: box.left, y: box.top };
    const points = mark.kind === "pen" || isLine(mark.kind) ? mark.points
      : mark.kind === "text" && mark.points.length === 1 ? [first] : [first, { x: box.right, y: box.bottom }];
    return { mark, box, points, start: point, handle };
  }

  function resizeDrawing({ box, handle, mark }, point, width, height) {
    const { direction } = handle;
    const cursor = snap(point, "edge");
    if (mark.kind === "door") return mark.points.map((endpoint, index) => index === handle.point ? cursor : endpoint);
    if ((mark.kind === "square" || mark.kind === "circle") && !mark.stretched && direction.length === 2) {
      const fixed = { x: direction.includes("w") ? box.right : box.left, y: direction.includes("n") ? box.bottom : box.top };
      return [fixed, shapeCorner(fixed, cursor, width, height, direction)];
    }
    return [
      {
        x: direction.includes("w") ? Math.min(cursor.x, Math.max(0, box.right - 1 / width)) : box.left,
        y: direction.includes("n") ? Math.min(cursor.y, Math.max(0, box.bottom - 1 / height)) : box.top,
      },
      {
        x: direction.includes("e") ? Math.max(cursor.x, Math.min(1, box.left + 1 / width)) : box.right,
        y: direction.includes("s") ? Math.max(cursor.y, Math.min(1, box.top + 1 / height)) : box.bottom,
      },
    ];
  }

  function erase(to, bounds) {
    const { width, height } = bounds;
    const from = gesture.last ?? to;
    const dx = (to.x - from.x) * width;
    const dy = (to.y - from.y) * height;
    const steps = Math.ceil(Math.hypot(dx, dy) / 8);
    if (gesture.last && !steps) return;
    const marks = editableMarks().filter(mark => mark.kind !== "door" && !gesture.erased.has(mark.id)).reverse()
      .map(mark => ({ mark, path: shapePath(mark, width, height) }));
    context.save();
    context.setTransform(1, 0, 0, 1, 0, 0);
    context.lineCap = context.lineJoin = "round";
    for (let index = gesture.last ? 1 : 0; index <= steps; index += 1) {
      const x = from.x * width + dx * index / (steps || 1);
      const y = from.y * height + dy * index / (steps || 1);
      const hit = marks.find(({ mark, path }) => !gesture.erased.has(mark.id) && hitMark(mark, path, x, y, width));
      if (hit) gesture.erased.add(hit.mark.id);
    }
    context.restore();
    gesture.last = to;
  }

  function update(event, bounds = stage.getBoundingClientRect()) {
    const raw = pointAt(event, bounds);
    const mark = gesture.mark;
    const { width, height } = bounds;
    const point = snap(raw, "edge");
    if (!mark) erase(raw, bounds);
    else if (gesture.edit) {
      const edit = gesture.edit;
      if (!gesture.moved && Math.hypot((raw.x - edit.start.x) * width, (raw.y - edit.start.y) * height) < 2) return;
      gesture.moved = true;
      const grid = { ...defaultGrid, ...scene.grid, enabled: panel.elements.snap.checked };
      const adjusted = edit.handle ? {
        x: clamp(raw.x + edit.handle.x - edit.start.x), y: clamp(raw.y + edit.handle.y - edit.start.y),
      } : raw;
      mark.points = edit.handle ? resizeDrawing(edit, adjusted, width, height)
        : moveDrawing(edit.points, edit.box, edit.start, adjusted, grid);
      if (edit.handle?.direction?.length === 1 && (mark.kind === "square" || mark.kind === "circle")) mark.stretched = true;
    } else if (mark.kind === "pen") {
      const last = mark.points.at(-1);
      if (Math.hypot((point.x - last.x) * bounds.width, (point.y - last.y) * bounds.height) >= 2) {
        if (mark.points.length === drawingPointLimit) mark.points = mark.points.filter((_, index) => index % 2 === 0);
        mark.points.push(point);
      }
    } else {
      const start = mark.points[0];
      mark.points[1] = mark.kind === "rectangle" || isLine(mark.kind) ? point : shapeCorner(start, point, width, height);
    }
    paint();
  }

  function release() {
    const edit = gesture;
    gesture = undefined;
    if (edit && viewport.hasPointerCapture(edit.pointerId)) viewport.releasePointerCapture(edit.pointerId);
    return edit;
  }

  function selectedMark() {
    return scene?.drawings?.find(mark => mark.id === selectedId && mark.canErase && !mark.locked);
  }

  function syncInspector() {
    const mark = panel.hidden && isSelecting() && selectedMark();
    inspector.hidden = !mark;
    if (inspector.hidden) {
      styleKey = undefined;
      styleDraft = undefined;
      return;
    }
    const editingWall = mark.layer === "lighting";
    const editingDoor = mark.kind === "door";
    inspector.setAttribute("aria-label", editingDoor ? "Selected door" : editingWall ? "Selected wall" : "Selected drawing");
    inspector.querySelector("[data-drawing-style-fields]").hidden = editingWall;
    inspector.querySelector("[data-wall-style]").hidden = !editingWall || editingDoor;
    inspector.querySelector("[data-door-settings]").hidden = !editingDoor;
    const editingText = mark.kind === "text";
    editText.hidden = !editingText;
    for (const field of inspector.querySelectorAll("[data-drawing-fill]")) field.hidden = ["pen", "line"].includes(mark.kind);
    const busy = [...pending].some(edit => edit.mark?.id === mark.id) || textDraft?.id === mark.id;
    for (const field of styleFields) field.disabled = busy;
    if (editingDoor) {
      for (const setting of doorSettings) styleFields[doorField[setting]].checked = mark.door[setting];
      return;
    }
    if (editingWall) {
      styleFields.wallType.value = mark.wallType ?? "solid";
      reverseWall.hidden = mark.wallType !== "one-way";
      reverseWall.setAttribute("aria-pressed", String(Boolean(mark.wallReversed)));
      return;
    }
    const key = `${mark.id}:${mark.revision}`;
    if (key === styleKey) return;
    styleKey = key;
    styleDraft = undefined;
    inspector.querySelector("[data-drawing-color-label]").textContent = editingText ? "Text color" : "Outline color";
    inspector.querySelector("[data-drawing-opacity-label]").textContent = editingText ? "Text opacity" : "Outline opacity";
    styleFields.color.value = mark.color;
    styleFields.fill.value = mark.fill ?? "#000000";
    styleFields.strokeOpacity.value = (mark.strokeOpacity ?? 1) * 100;
    styleFields.fillOpacity.value = (mark.fillOpacity ?? 0) * 100;
  }

  function styledMark(mark) {
    return {
      ...mark,
      color: styleFields.color.value,
      strokeOpacity: styleFields.strokeOpacity.valueAsNumber / 100,
      ...(!["pen", "line"].includes(mark.kind) && {
        fill: styleFields.fill.value,
        fillOpacity: styleFields.fillOpacity.valueAsNumber / 100,
      }),
    };
  }

  function closeText() {
    textDraft = undefined;
    text.hidden = true;
    text.value = "";
    if (kind.value === "text") hint.textContent = "Click the board to place text, or click existing text to edit it.";
  }

  function positionTextEditor(width, height) {
    const draftText = text.value || " ";
    const { font, lineHeight, across, down, box } = textLayout({ ...textDraft, text: draftText }, width, height);
    text.style.left = `${box.left * 100}%`;
    text.style.top = `${box.top * 100}%`;
    text.style.font = font;
    text.style.lineHeight = `${lineHeight}px`;
    text.style.color = textDraft.color;
    text.style.width = `${Math.min(width, Math.max(across + lineHeight / 2, 26))}px`;
    text.style.height = `${down + 1}px`;
    text.style.transform = textDraft.points.length === 2
      ? `scale(${(box.right - box.left) * width / across}, ${(box.bottom - box.top) * height / down})` : "";
  }

  function openText(mark) {
    textDraft = mark;
    text.value = mark.text ?? "";
    text.hidden = false;
    if (!panel.hidden) hint.textContent = "Click away to save your text. Press Esc to cancel.";
    paint();
    text.focus({ preventScroll: true });
    text.setSelectionRange(text.value.length, text.value.length);
  }

  function finishText() {
    if (!textDraft) return;
    const draft = textDraft;
    const { clientWidth: width, clientHeight: height } = stage;
    const mark = validateDrawing({ ...draft, text: text.value });
    closeText();
    if (!mark || !width || !height || mark.text === draft.text) return paint();
    if (mark.points.length === 1) {
      const { left: x, top: y } = markBounds(mark, width, height);
      mark.points = [{ x, y }];
    }
    void commit({ sceneId: scene.id, mark: { ...draft, ...mark } }, mark);
  }

  async function commit(edit, mark, erased = []) {
    if (!mark && !erased.length) return paint();
    pending.add(edit);
    paint();
    try {
      await save(scene, mark && (edit.mark.id ? { ...mark, id: edit.mark.id, revision: edit.mark.revision } : mark), erased);
    } finally {
      pending.delete(edit);
      paint();
    }
  }

  function close() {
    finishText();
    placingDoor = false;
    panel.hidden = true;
    button.setAttribute("aria-expanded", "false");
    doorButton.setAttribute("aria-expanded", "false");
    viewport.classList.remove("is-drawing");
    selectedId = undefined;
    release();
    paint();
    onModeChange();
  }

  const selecting = () => panel.hidden && isSelecting();
  document.addEventListener("pointerdown", event => {
    submittedTextClick = undefined;
    if (!textDraft || event.target === text) return;
    submittedTextClick = event;
    finishText();
  }, { capture: true, signal });

  const capture = { capture: true, signal };
  const intercept = event => {
    event.preventDefault();
    event.stopImmediatePropagation();
  };
  viewport.addEventListener("pointerdown", event => {
    const select = selecting();
    if ((!select && panel.hidden) || gesture || !scene || event.button !== 0 || !event.isPrimary ||
      event.target.closest("[data-measure-controls], [data-board-inline-text], .board-image-handle, .board-indicator-badge, [data-scene-light-control], [data-board-door]")) return;
    if (select && event.target.closest("[data-piece]")) {
      selectedId = undefined;
      return paint();
    }
    const bounds = stage.getBoundingClientRect();
    if (event.clientX < bounds.left || event.clientX > bounds.right || event.clientY < bounds.top || event.clientY > bounds.bottom) {
      if (select) {
        selectedId = undefined;
        paint();
      }
      return;
    }
    const { width } = panel.elements;
    const point = pointAt(event, bounds);
    const tool = placingDoor ? "door" : kind.value;
    if (!select && tool === "text") {
      intercept(event);
      if (event === submittedTextClick) return;
      const mark = findMark(editableMarks().filter(item => item.kind === "text"), point, bounds);
      if (mark?.locked) hint.textContent = "Unlock this text to edit it.";
      else openText(mark ?? { kind: "text", color: color.value, fontSize: fontSize.valueAsNumber || 28,
        points: [snap(point, "edge")], layer: activeLayer });
      return;
    }
    const edit = select ? beginEdit(point, bounds) : undefined;
    if (select && !edit) return paint();
    intercept(event);
    if (edit) onSelectDrawing();
    if (edit?.mark.locked) return paint();
    gesture = { pointerId: event.pointerId, sceneId: scene.id };
    if (!select && tool === "eraser") gesture.erased = new Set();
    else if (edit) Object.assign(gesture, { edit, mark: { ...edit.mark } });
    else gesture.mark = {
      kind: tool, color: color.value, width: width.valueAsNumber, points: [snap(point, "edge")],
      ...(activeLayer && { layer: activeLayer }),
      ...(placingDoor ? { door: readDoor(panel.elements) } : activeLayer === "lighting" && { wallType: wallType.value }),
      ...(activeLayer === "lighting" && ["square", "circle"].includes(tool) && { stretched: true }),
    };
    viewport.focus({ preventScroll: true });
    viewport.setPointerCapture(event.pointerId);
    if (edit) paint();
    else update(event, bounds);
  }, capture);
  viewport.addEventListener("pointermove", event => {
    if (event.pointerId !== gesture?.pointerId) return;
    intercept(event);
    update(event);
  }, capture);
  viewport.addEventListener("pointerup", event => {
    if (event.pointerId !== gesture?.pointerId) return;
    intercept(event);
    update(event);
    const edit = release();
    const mark = edit.mark && (!edit.edit || edit.moved) && validateDrawing(edit.mark);
    void commit(edit, mark, [...(edit.erased ?? [])]);
  }, capture);
  for (const type of ["pointercancel", "lostpointercapture"]) {
    viewport.addEventListener(type, event => {
      if (event.pointerId !== gesture?.pointerId) return;
      release();
      paint();
    }, capture);
  }
  stage.addEventListener("click", event => {
    if (!panel.hidden && event.pointerType !== "" && !event.target.closest("[data-measure-controls], [data-board-inline-text]")) intercept(event);
  }, capture);

  function openPanel() {
    onOpen();
    panel.hidden = false;
    refreshTool();
    viewport.classList.add("is-drawing");
    viewport.focus({ preventScroll: true });
    onModeChange();
  }

  function openTool(door) {
    if (!panel.hidden && placingDoor === door) return close();
    finishText();
    placingDoor = door;
    selectedId = undefined;
    if (panel.hidden) openPanel();
    else {
      refreshTool();
      paint();
    }
  }

  button.addEventListener("click", () => openTool(false), { signal });
  doorButton.addEventListener("click", () => {
    if (activeLayer === "lighting") openTool(true);
  }, { signal });
  panel.addEventListener("submit", event => event.preventDefault(), { signal });
  inspector.addEventListener("submit", event => event.preventDefault(), { signal });
  inspector.addEventListener("input", () => {
    const mark = selectedMark();
    if (!mark || mark.layer === "lighting") return;
    styleDraft = styledMark(mark);
    paint();
  }, { signal });
  inspector.addEventListener("change", event => {
    const mark = selectedMark();
    if (!mark) return;
    if (mark.kind === "door") {
      if (!event.target.closest("[data-door-settings]")) return;
      const changed = { ...mark, door: readDoor(styleFields) };
      void commit({ sceneId: scene.id, mark: changed }, validateDrawing(changed));
      return;
    }
    if (mark.layer === "lighting") {
      if (event.target !== styleFields.wallType) return;
      const changed = { ...mark, wallType: styleFields.wallType.value, wallReversed: false };
      void commit({ sceneId: scene.id, mark: changed }, validateDrawing(changed));
      return;
    }
    const styled = styledMark(mark);
    styleDraft = undefined;
    void commit({ sceneId: scene.id, mark: styled }, validateDrawing(styled));
  }, { signal });
  reverseWall.addEventListener("click", () => {
    const mark = selectedMark();
    if (mark?.wallType !== "one-way") return;
    const changed = { ...mark, wallReversed: !mark.wallReversed };
    void commit({ sceneId: scene.id, mark: changed }, validateDrawing(changed));
  }, { signal });
  editText.addEventListener("click", () => {
    const mark = selectedMark();
    if (mark?.kind === "text") openText(mark);
  }, { signal });
  text.addEventListener("input", () => {
    const lines = text.value.split("\n");
    if (lines.length > textLineLimit) text.value = lines.slice(0, textLineLimit).join("\n");
    paint();
  }, { signal });
  text.addEventListener("blur", finishText, { signal });
  function refreshTool() {
    const lighting = activeLayer === "lighting";
    const erasing = !placingDoor && kind.value === "eraser";
    const typing = !placingDoor && kind.value === "text";
    panel.setAttribute("aria-label", placingDoor ? "Door placement" : "Drawing tools");
    kind.closest("label").hidden = placingDoor;
    wallType.closest("label").hidden = wallType.disabled = !lighting || placingDoor || erasing;
    panel.querySelector("[data-door-settings]").hidden = !placingDoor;
    panel.querySelector("[data-drawing-color-controls]").hidden = placingDoor;
    button.setAttribute("aria-expanded", String(!panel.hidden && !placingDoor));
    doorButton.setAttribute("aria-expanded", String(!panel.hidden && placingDoor));
    color.disabled = erasing;
    panel.elements.width.disabled = erasing || typing;
    panel.querySelector("[data-drawing-stroke]").hidden = typing;
    panel.querySelector("[data-drawing-font]").hidden = fontSize.disabled = !typing;
    panel.elements.snap.disabled = erasing;
    hint.textContent = erasing ? "Click or drag across a drawing to erase it. Press Esc to stop."
      : typing ? "Click the board to place text, or click existing text to edit it."
      : placingDoor ? "Drag from one endpoint to the other. Select a door and press Delete to remove it."
      : "Drag on the scene to draw. Press Esc to stop.";
  }
  kind.addEventListener("change", () => {
    finishText();
    selectedId = undefined;
    refreshTool();
    paint();
  }, { signal });
  document.addEventListener("keydown", event => {
    if (event.key !== "Escape" || event.defaultPrevented) return;
    if (event.target === text && textDraft) {
      event.preventDefault();
      closeText();
      viewport.focus({ preventScroll: true });
      return paint();
    }
    if (panel.hidden ||
      (event.target !== viewport && event.target !== button && event.target !== doorButton && !panel.contains(event.target))) return;
    event.preventDefault();
    const opener = placingDoor ? doorButton : button;
    close();
    opener.focus();
  }, { signal });
  const observer = new ResizeObserver(paint);
  observer.observe(stage);
  signal.addEventListener("abort", () => {
    release();
    observer.disconnect();
  }, { once: true });

  return {
    close,
    selectedDoor() {
      const mark = selecting() && !gesture && selectedMark();
      if (mark?.kind === "door") return mark;
    },
    select(id) {
      if (!selecting() || !editableMarks().some(mark => mark.id === id && !mark.locked)) return;
      selectedId = id;
      onSelectDrawing();
      paint();
    },
    clearSelection() {
      selectedId = undefined;
      paint();
    },
    at(event, hasPiece) {
      if (!scene || (hasPiece && panel.hidden)) return;
      const bounds = stage.getBoundingClientRect();
      if (!bounds.width || !bounds.height || event.clientX < bounds.left || event.clientX > bounds.right ||
        event.clientY < bounds.top || event.clientY > bounds.bottom) return;
    return findMark((scene.drawings ?? []).filter(mark => mark.layer === activeLayer), pointAt(event, bounds), bounds);
    },
    refresh(nextScene, nextLayer) {
      const layerChanged = activeLayer !== nextLayer;
      if (scene?.id !== nextScene?.id || layerChanged) {
        selectedId = undefined;
        release();
        if (textDraft) closeText();
      }
      activeLayer = nextLayer;
      if (layerChanged) {
        kind.querySelector('[value="text"]').hidden = activeLayer === "lighting";
        if (activeLayer === "lighting" && kind.value === "text") kind.value = "pen";
        if (activeLayer !== "lighting") placingDoor = false;
        refreshTool();
      }
      if (textDraft?.id && !nextScene?.drawings?.some(mark => mark.id === textDraft.id && !mark.locked && mark.revision === textDraft.revision)) {
        closeText();
      }
      const selected = nextScene?.drawings?.find(mark => mark.id === selectedId);
      if (selectedId && (!selected || selected.locked || selected.layer !== activeLayer)) {
        selectedId = undefined;
        if (gesture?.edit) release();
      }
      scene = nextScene;
      button.disabled = !scene;
      if (!scene) close();
      else paint();
    },
  };
}

