import { defaultGrid, defaultSceneScale, snapBoardPosition } from "./campaign-board-grid.js";

export const maxLightingWalls = 200;
export const maxLightingSegments = 800;
export const maxTokenMoveWaypoints = 256;
export const maxSceneLights = 100;
export const maxVisionRange = 1_000_000_000;
export const defaultTokenVision = { normal: null, night: 0 };
export const wallTypes = ["solid", "transparent", "one-way", "curtain", "environmental"];
const epsilon = 1e-8;
const clamp = value => Math.max(0, Math.min(1, value));
const cross = (ax, ay, bx, by) => ax * by - ay * bx;
const boundary = [
  { a: { x: 0, y: 0 }, b: { x: 1, y: 0 } },
  { a: { x: 1, y: 0 }, b: { x: 1, y: 1 } },
  { a: { x: 1, y: 1 }, b: { x: 0, y: 1 } },
  { a: { x: 0, y: 1 }, b: { x: 0, y: 0 } },
];

export function legacyWallDrawing({ id, a, b }) {
  return { id, layer: "lighting", kind: "line", color: "#f3ae63", width: 3, points: [a, b] };
}

export function drawingWallSegments(mark) {
  let points = mark.points;
  if (mark.kind === "rectangle" || mark.kind === "square") {
    const [a, b] = points;
    const left = Math.min(a.x, b.x), right = Math.max(a.x, b.x);
    const top = Math.min(a.y, b.y), bottom = Math.max(a.y, b.y);
    points = [{ x: left, y: top }, { x: right, y: top }, { x: right, y: bottom }, { x: left, y: bottom }, { x: left, y: top }];
  } else if (mark.kind === "circle") {
    const [a, b] = points;
    const x = (a.x + b.x) / 2;
    const y = (a.y + b.y) / 2;
    const rx = Math.abs(a.x - b.x) / 2;
    const ry = Math.abs(a.y - b.y) / 2;
    points = Array.from({ length: 48 }, (_, index) => {
      const angle = 2 * Math.PI * index / 48;
      return { x: x + Math.cos(angle) * rx, y: y + Math.sin(angle) * ry };
    });
    points.push(points[0]);
  }
  const properties = mark.wallType && mark.wallType !== "solid" ? { type: mark.wallType } : {};
  if (mark.wallType === "one-way" && mark.wallReversed) properties.reversed = true;
  return points.slice(1).flatMap((b, index) => {
    const a = points[index];
    return a.x !== b.x || a.y !== b.y ? [{ a, b, ...properties }] : [];
  });
}

export const lightingDoors = scene => (scene.drawings ?? []).filter(mark => mark.kind === "door" && mark.layer === "lighting");
export const closedDoorSegments = doors => doors.flatMap(door => door.door.open ? [] : drawingWallSegments(door));

const along = (a, b, t) => ({ x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t });

function cutDoorOpening(wall, [first, second]) {
  const { a, b } = wall;
  const dx = b.x - a.x, dy = b.y - a.y;
  const length = Math.hypot(dx, dy);
  const onLine = point => Math.abs(cross(dx, dy, point.x - a.x, point.y - a.y)) <= length * 0.00002;
  if (!length || !onLine(first) || !onLine(second)) return [wall];
  const project = point => ((point.x - a.x) * dx + (point.y - a.y) * dy) / (length * length);
  const firstT = project(first), secondT = project(second);
  const start = Math.max(0, Math.min(firstT, secondT)), end = Math.min(1, Math.max(firstT, secondT));
  if (end - start <= epsilon) return [wall];
  const remaining = [];
  if (start > epsilon) remaining.push({ ...wall, b: along(a, b, start) });
  if (end < 1 - epsilon) remaining.push({ ...wall, a: along(a, b, end) });
  return remaining;
}

export function lightingWallSegments(scene) {
  let walls = [...(scene.lighting?.walls ?? []), ...(scene.drawings ?? []).flatMap(mark =>
    mark.layer === "lighting" && mark.kind !== "door" && mark.kind !== "text" ? drawingWallSegments(mark) : [])];
  const doors = lightingDoors(scene);
  for (const door of doors) {
    if (door.door.open) walls = walls.flatMap(wall => cutDoorOpening(wall, door.points));
  }
  return walls.concat(closedDoorSegments(doors));
}

function wallHit(origin, dx, dy, { a, b }) {
  const sx = b.x - a.x;
  const sy = b.y - a.y;
  const divisor = cross(dx, dy, sx, sy);
  if (Math.abs(divisor) < epsilon) return Infinity;
  const x = a.x - origin.x;
  const y = a.y - origin.y;
  const t = cross(x, y, sx, sy) / divisor;
  const u = cross(x, y, dx, dy) / divisor;
  return t > epsilon && u >= -epsilon && u <= 1 + epsilon ? t : Infinity;
}

function firstMovementHit(walls, from, dx, dy) {
  let hit = Infinity;
  for (const wall of walls) {
    if (wall.type !== "curtain" && wall.type !== "environmental") hit = Math.min(hit, wallHit(from, dx, dy, wall));
  }
  return hit;
}

function firstSightHit(walls, from, dx, dy) {
  let solid = Infinity;
  let firstEnvironmental = Infinity;
  let secondEnvironmental = Infinity;
  for (const wall of walls) {
    if (wall.type === "transparent") continue;
    if (wall.type === "one-way") {
      const direction = cross(wall.b.x - wall.a.x, wall.b.y - wall.a.y, dx, dy);
      if (wall.reversed ? direction < -epsilon : direction > epsilon) continue;
    }
    const hit = wallHit(from, dx, dy, wall);
    if (wall.type !== "environmental") {
      solid = Math.min(solid, hit);
    } else if (hit < firstEnvironmental - epsilon) {
      secondEnvironmental = firstEnvironmental;
      firstEnvironmental = hit;
    } else if (hit > firstEnvironmental + epsilon) {
      // Adjacent segments can meet at the same crossing, such as a corner of a rectangle.
      secondEnvironmental = Math.min(secondEnvironmental, hit);
    }
  }
  return Math.min(solid, secondEnvironmental);
}

export function canSeePoint(walls, from, to) {
  return firstSightHit(walls, from, to.x - from.x, to.y - from.y) >= 1 - epsilon;
}

export function insideVisionRange(from, to, range, { grid = defaultGrid, scale = defaultSceneScale } = {}) {
  return range === null || (range > 0 && Math.hypot(
    (from.x - to.x) * (grid.columns ?? defaultGrid.columns), (from.y - to.y) * (grid.rows ?? defaultGrid.rows),
  ) * (scale.distance ?? defaultSceneScale.distance) <= range + epsilon);
}

export function canSeeInLighting(walls, sources, lights, target, scene) {
  const darkness = scene.lighting?.darkness ?? 0;
  let illuminated;
  return sources.some(source => {
    const { normal, night } = source.vision ?? defaultTokenVision;
    const nightSight = insideVisionRange(source, target, night, scene);
    const normalSight = insideVisionRange(source, target, normal, scene);
    if ((!nightSight && !normalSight) || !canSeePoint(walls, source, target)) return false;
    if (nightSight || darkness < 100) return true;
    illuminated ??= lights.some(light =>
      insideVisionRange(light, target, light.radius, scene) && canSeePoint(walls, light, target));
    return illuminated;
  });
}

export function visibleDoorPoint(points, { enabled, walls, sources, lights, scene }) {
  const [a, b] = points;
  for (const fraction of [0.5, 0.25, 0.75, 0, 1]) {
    const point = along(a, b, fraction);
    if (!enabled || canSeeInLighting(walls, sources, lights, point, scene)) return point;
  }
}

export function crossesWall(walls, from, to) {
  return firstMovementHit(walls, from, to.x - from.x, to.y - from.y) <= 1 + epsilon;
}

export function stopAtWall(walls, from, to, grid, footprint) {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const hit = firstMovementHit(walls, from, dx, dy);
  if (hit > 1 + epsilon) return to;
  const before = Math.max(0, hit - 0.0001 / Math.hypot(dx, dy));
  const at = fraction => ({ x: clamp(from.x + dx * fraction), y: clamp(from.y + dy * fraction) });
  if (!grid?.enabled) return at(before);
  let low = 0;
  let high = before;
  let result = { x: from.x, y: from.y };
  for (let attempt = 0; attempt < 12; attempt += 1) {
    const fraction = (low + high) / 2;
    const next = snapBoardPosition(grid, { ...at(fraction), footprint });
    if (crossesWall(walls, from, next)) high = fraction;
    else {
      result = next;
      low = fraction;
    }
  }
  return result;
}

export function advanceTokenDrag(walls, route, target, grid, footprint) {
  const from = route.at(-1);
  const next = stopAtWall(walls, from, target, grid, footprint);
  if (from.x === next.x && from.y === next.y) return from;
  const previous = route.at(-2);
  // Keep a waypoint only if skipping it would cut across a wall.
  if (previous && !crossesWall(walls, previous, next)) {
    if (previous.x === next.x && previous.y === next.y) route.pop();
    else route[route.length - 1] = next;
  } else if (route.length < maxTokenMoveWaypoints + 2) route.push(next);
  return route.at(-1);
}

function visionVertices(walls) {
  walls = walls.filter(wall => wall.type !== "transparent");
  const vertices = [...walls, ...boundary].flatMap(({ a, b }) => [a, b]);
  for (const [index, { a, b }] of walls.entries()) {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    for (let other = index + 1; other < walls.length; other += 1) {
      const fraction = wallHit(a, dx, dy, walls[other]);
      if (fraction < 1 - epsilon) vertices.push({ x: a.x + dx * fraction, y: a.y + dy * fraction });
    }
  }
  return vertices;
}

export function visionPolygon(walls, point, vertices = visionVertices(walls)) {
  if (!walls.length) return boundary.map(({ a }) => a);
  const inset = value => Math.max(0.000001, Math.min(0.999999, value));
  const origin = { x: inset(point.x), y: inset(point.y) };
  const edges = [...walls, ...boundary];
  // Rays just to either side of each endpoint distinguish the near wall from the area behind it.
  const angles = vertices.flatMap(vertex => {
    const angle = Math.atan2(vertex.y - origin.y, vertex.x - origin.x);
    return [angle - 0.00001, angle, angle + 0.00001];
  }).sort((a, b) => a - b);
  return angles.map(angle => {
    const dx = Math.cos(angle);
    const dy = Math.sin(angle);
    const distance = Math.min(firstSightHit(edges, origin, dx, dy), 2);
    return { x: clamp(origin.x + dx * distance), y: clamp(origin.y + dy * distance) };
  });
}

export function attachBoardLighting({
  viewport, stage, canvas, guides, pieces, fadeControl, signal, getScene, isEditing, isInteractive,
  getPlacement, onPlaced, onSelect, saveLight, removeLight,
}) {
  const fog = canvas.getContext("2d");
  const ink = guides.getContext("2d");
  const normalMask = document.createElement("canvas");
  const lightMask = document.createElement("canvas");
  const normalInk = normalMask.getContext("2d");
  const lightInk = lightMask.getContext("2d");
  let view = { walls: [], sources: [] };
  let polygonCache = new Map();
  let previousWalls;
  let vertices;
  let selectedId;
  let sceneId;
  let gesture;
  let pending;
  let pendingPlacement;
  let fadeDraft;
  const fadeSlider = fadeControl.querySelector("input");
  const fadeValue = fadeControl.querySelector("output");
  const nodes = new Map();
  const handles = [
    ["east", 1, 0], ["west", -1, 0], ["north", 0, -1], ["south", 0, 1],
  ].map(([direction, dx, dy]) => {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "board-scene-light-handle";
    button.dataset.sceneLightControl = "";
    button.dataset.direction = direction;
    button.setAttribute("aria-label", `Resize light radius from the ${direction}`);
    button.tabIndex = -1;
    pieces.append(button);
    return { button, dx, dy };
  });

  const currentLights = () => getScene()?.lighting?.lights ?? [];
  const selectedLight = () => currentLights().find(light => light.id === selectedId);
  const canSelect = () => isEditing() && isInteractive() && !getPlacement();

  function currentPosition({ x, y }, element) {
    element.style.left = `${x * 100}%`;
    element.style.top = `${y * 100}%`;
  }

  function paintPieces(editing, width, height, preview) {
    pieces.hidden = !editing;
    pieces.inert = !canSelect();
    if (!editing) {
      fadeControl.hidden = true;
      return;
    }
    const lights = currentLights();
    const live = new Set(lights.map(light => light.id));
    for (const [id, button] of nodes) {
      if (live.has(id)) continue;
      button.remove();
      nodes.delete(id);
    }
    const unit = getScene()?.scale?.unit ?? defaultSceneScale.unit;
    for (const saved of lights) {
      const light = saved.id === preview?.id ? { ...saved, ...preview } : saved;
      let button = nodes.get(light.id);
      if (!button) {
        button = document.createElement("button");
        button.type = "button";
        button.className = "board-scene-light";
        button.dataset.sceneLightControl = light.id;
        nodes.set(light.id, button);
        pieces.append(button);
      }
      currentPosition(light, button);
      button.setAttribute("aria-pressed", String(light.id === selectedId));
      const name = `Light with ${Number(light.radius.toFixed(2))} ${unit} radius`;
      button.setAttribute("aria-label", name);
      button.title = name;
    }
    const saved = selectedLight();
    const selected = canSelect() && saved && (saved.id === preview?.id ? { ...saved, ...preview } : saved);
    for (const { button } of handles) button.hidden = !selected;
    fadeControl.hidden = !selected;
    if (!selected) return;
    fadeSlider.disabled = Boolean(gesture);
    fadeSlider.value = selected.fade ?? 0;
    fadeValue.value = fadeSlider.value + "%";
    const { grid = defaultGrid, scale = defaultSceneScale } = getScene();
    const range = selected.radius / scale.distance;
    const rx = range / grid.columns;
    const ry = range / grid.rows;
    if (rx < 4 && ry < 4) {
      ink.save();
      ink.beginPath();
      ink.ellipse(selected.x * width, selected.y * height, rx * width, ry * height, 0, 0, Math.PI * 2);
      ink.setLineDash([5, 4]);
      ink.shadowColor = "#513116";
      ink.shadowBlur = 2;
      ink.strokeStyle = "#edbc69";
      ink.lineWidth = 2;
      ink.stroke();
      ink.restore();
    }
    for (const { button, dx, dy } of handles) {
      const x = dx ? clamp(selected.x + dx * Math.max(17 / width, Math.min(2, rx))) : selected.x;
      const y = dy ? clamp(selected.y + dy * Math.max(17 / height, Math.min(2, ry))) : selected.y;
      currentPosition({ x, y }, button);
    }
  }

  function prepare(element, context, width, height) {
    const ratio = Math.min(window.devicePixelRatio || 1, 4096 / Math.max(width, height));
    const pixelsX = Math.max(1, Math.round(width * ratio));
    const pixelsY = Math.max(1, Math.round(height * ratio));
    if (element.width !== pixelsX) element.width = pixelsX;
    if (element.height !== pixelsY) element.height = pixelsY;
    context.setTransform(pixelsX / width, 0, 0, pixelsY / height, 0, 0);
    context.clearRect(0, 0, width, height);
  }

  function coverage(context, areas, width, height, cache) {
    const grid = view.scene.grid ?? defaultGrid;
    const unit = view.scene.scale?.distance ?? defaultSceneScale.distance;
    for (const { x, y, range, fade } of areas) {
      if (range === 0) continue;
      const key = `${x},${y}`;
      const polygon = cache.get(key) ?? polygonCache.get(key) ?? visionPolygon(view.walls, { x, y }, vertices);
      cache.set(key, polygon);
      context.save();
      context.beginPath();
      for (const [index, point] of polygon.entries()) {
        if (index) context.lineTo(point.x * width, point.y * height);
        else context.moveTo(point.x * width, point.y * height);
      }
      context.closePath();
      const squares = range / unit;
      const diagonal = Math.hypot(grid.columns, grid.rows);
      if (fade > 0 && squares > 0 && squares < diagonal * 1_000_000) {
        context.clip();
        context.translate(x * width, y * height);
        context.scale(width / grid.columns, height / grid.rows);
        const gradient = context.createRadialGradient(0, 0, 0, 0, 0, squares);
        gradient.addColorStop(1 - fade / 100, "#000");
        gradient.addColorStop(1, "transparent");
        context.fillStyle = gradient;
        context.fillRect(-x * grid.columns, -y * grid.rows, grid.columns, grid.rows);
        context.restore();
        continue;
      }
      if (range !== null && squares < diagonal) {
        context.clip();
        context.beginPath();
        context.ellipse(x * width, y * height, squares * width / grid.columns, squares * height / grid.rows, 0, 0, 2 * Math.PI);
      }
      context.fill();
      context.restore();
    }
  }

  function paint() {
    const { clientWidth: width, clientHeight: height } = stage;
    if (!width || !height) return;
    const editing = isEditing();
    const preview = gesture?.preview ?? fadeDraft ?? pending;
    guides.hidden = !editing;
    canvas.hidden = !view.enabled || !view.opacity;
    if (!canvas.hidden) {
      canvas.style.opacity = view.opacity;
      prepare(canvas, fog, width, height);
      const wallsKey = JSON.stringify(view.walls);
      if (wallsKey !== previousWalls) {
        polygonCache.clear();
        vertices = visionVertices(view.walls);
        previousWalls = wallsKey;
      }
      const nextCache = new Map();
      fog.globalCompositeOperation = "source-over";
      fog.fillStyle = "#000";
      fog.globalAlpha = 1;
      fog.fillRect(0, 0, width, height);
      fog.globalCompositeOperation = "destination-out";
      if (view.sources.length) {
        const darkness = (view.scene.lighting?.darkness ?? 0) / 100;
        if (!darkness) {
          coverage(fog, view.sources.map(source => ({ ...source, range: (source.vision ?? defaultTokenVision).normal })), width, height, nextCache);
        } else {
          prepare(normalMask, normalInk, width, height);
          coverage(normalInk, view.sources.map(source => ({ ...source, range: (source.vision ?? defaultTokenVision).normal })), width, height, nextCache);
          fog.globalAlpha = 1 - darkness;
          fog.drawImage(normalMask, 0, 0, width, height);
          fog.globalAlpha = 1;
          if (view.lights.length) {
            prepare(lightMask, lightInk, width, height);
            lightInk.globalCompositeOperation = "source-over";
            coverage(lightInk, view.lights.map(light => {
              const area = light.id === preview?.id && preview ? { ...light, ...preview } : light;
              return { ...area, range: area.radius };
            }), width, height, nextCache);
            lightInk.globalCompositeOperation = "destination-in";
            lightInk.drawImage(normalMask, 0, 0, width, height);
            fog.drawImage(lightMask, 0, 0, width, height);
          }
        }
        coverage(fog, view.sources.map(source => ({ ...source, range: (source.vision ?? defaultTokenVision).night })), width, height, nextCache);
      }
      polygonCache = nextCache;
    }
    if (editing) prepare(guides, ink, width, height);
    paintPieces(editing, width, height, preview);
  }

  function point(event) {
    const bounds = stage.getBoundingClientRect();
    const p = { x: clamp((event.clientX - bounds.left) / bounds.width), y: clamp((event.clientY - bounds.top) / bounds.height) };
    return p;
  }

  function lightAt(p) {
    const { clientWidth: width, clientHeight: height } = stage;
    let nearest;
    let distance = 14;
    for (const light of getScene()?.lighting?.lights ?? []) {
      const candidate = Math.hypot((light.x - p.x) * width, (light.y - p.y) * height);
      if (candidate < distance) {
        nearest = light;
        distance = candidate;
      }
    }
    return nearest;
  }

  const capture = { capture: true, signal };
  const snapLight = (scene, point) => scene.grid?.enabled ? snapBoardPosition({ ...scene.grid, alignment: "center" }, point) : point;
  function intercept(event) {
    event.preventDefault();
    event.stopImmediatePropagation();
  }
  function cancel() {
    const pointerId = gesture?.pointerId;
    gesture = undefined;
    if (pointerId !== undefined && viewport.hasPointerCapture(pointerId)) viewport.releasePointerCapture(pointerId);
  }
  function clearSelection() {
    if (!selectedId) return;
    selectedId = fadeDraft = undefined;
    paint();
  }
  document.addEventListener("pointerdown", event => {
    if (selectedId && canSelect() && event.button === 0 && viewport.contains(event.target) && !event.target.closest("[data-scene-light-control]")) {
      clearSelection();
    }
  }, capture);
  viewport.addEventListener("pointerdown", async event => {
    if (!isEditing() || !isInteractive() || !event.isPrimary || event.button !== 0 ||
      !stage.contains(event.target) || event.target.closest("[data-measure-controls]")) return;
    const scene = getScene();
    const p = point(event);
    const placement = getPlacement();
    if (!placement) {
      const control = event.target.closest("[data-scene-light-control]");
      if (!control) return;
      const handle = handles.find(item => item.button === control);
      const light = handle ? selectedLight() : currentLights().find(item => item.id === control.dataset.sceneLightControl);
      if (!light) return;
      intercept(event);
      fadeDraft = undefined;
      selectedId = light.id;
      onSelect();
      nodes.get(light.id)?.focus({ preventScroll: true });
      if (pending) return paint();
      gesture = { pointerId: event.pointerId, light, start: p, clientX: event.clientX, clientY: event.clientY, handle };
      viewport.setPointerCapture(event.pointerId);
      paint();
      return;
    }
    intercept(event);
    if (lightAt(p) || pendingPlacement === placement) return;
    pendingPlacement = placement;
    try {
      const created = await saveLight(scene, snapLight(scene, p));
      if (created && getScene()?.id === scene.id && isEditing() && getPlacement() === placement) {
        selectedId = created.id;
        onSelect();
        onPlaced();
        nodes.get(created.id)?.focus({ preventScroll: true });
      }
    } finally {
      if (pendingPlacement === placement) pendingPlacement = undefined;
    }
  }, capture);

  function updateGesture(event) {
    const { light, start, clientX, clientY, handle } = gesture;
    if (!gesture.preview && Math.hypot(event.clientX - clientX, event.clientY - clientY) < 2) return;
    const p = point(event);
    const scene = getScene();
    if (handle) {
      const { grid = defaultGrid, scale = defaultSceneScale } = scene;
      const delta = ((p.x - start.x) * grid.columns * handle.dx + (p.y - start.y) * grid.rows * handle.dy) * scale.distance;
      const radius = light.radius + delta;
      gesture.preview = { id: light.id, radius: Math.min(maxVisionRange, Math.max(Number.MIN_VALUE, scale.distance / 100, radius)) };
    } else {
      gesture.preview = { id: light.id, ...snapLight(scene, {
        x: clamp(light.x + p.x - start.x), y: clamp(light.y + p.y - start.y),
      }) };
    }
  }
  viewport.addEventListener("pointermove", event => {
    if (event.pointerId !== gesture?.pointerId) return;
    intercept(event);
    updateGesture(event);
    paint();
  }, capture);
  viewport.addEventListener("pointerup", async event => {
    if (event.pointerId !== gesture?.pointerId) return;
    intercept(event);
    updateGesture(event);
    const preview = gesture.preview;
    cancel();
    if (!preview) return paint();
    await commitLight(preview);
  }, capture);
  async function commitLight(preview) {
    pending = preview;
    paint();
    try {
      await saveLight(getScene(), preview);
    } finally {
      if (pending === preview) pending = undefined;
      paint();
      saveFadeDraft();
    }
  }
  function saveFadeDraft() {
    if (!fadeDraft?.ready || pending) return;
    const { id, fade } = fadeDraft;
    fadeDraft = undefined;
    void commitLight({ id, fade });
  }
  fadeSlider.addEventListener("input", () => {
    if (!canSelect() || !selectedLight() || gesture) return;
    fadeDraft = { id: selectedId, fade: fadeSlider.valueAsNumber };
    paint();
  }, { signal });
  fadeSlider.addEventListener("change", () => {
    const light = selectedLight();
    if (!canSelect() || !light || gesture) return;
    fadeDraft = { id: light.id, fade: fadeSlider.valueAsNumber, ready: true };
    saveFadeDraft();
  }, { signal });
  for (const type of ["pointercancel", "lostpointercapture"]) {
    viewport.addEventListener(type, event => {
      if (event.pointerId !== gesture?.pointerId) return;
      cancel();
      paint();
    }, capture);
  }
  const observer = new ResizeObserver(paint);
  observer.observe(stage);
  signal.addEventListener("abort", () => { cancel(); observer.disconnect(); }, { once: true });
  return {
    clearSelection,
    deleteSelected() {
      const light = selectedLight();
      if (!light || !canSelect() || gesture || pending) return false;
      if (pieces.contains(document.activeElement)) viewport.focus({ preventScroll: true });
      clearSelection();
      removeLight(getScene(), light.id);
      return true;
    },
    render(next) {
      if (sceneId !== getScene()?.id) {
        sceneId = getScene()?.id;
        cancel();
        pending = selectedId = fadeDraft = undefined;
      } else if (!canSelect()) {
        fadeDraft = undefined;
        cancel();
      }
      view = next;
      paint();
    },
  };
}
