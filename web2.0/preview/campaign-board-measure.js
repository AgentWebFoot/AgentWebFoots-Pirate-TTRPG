import { defaultSceneScale, distanceInSquares, maxMeasurementPoints, measureShape, snapBoardPosition } from "./campaign-board-grid.js";

const format = new Intl.NumberFormat(undefined, { maximumSignificantDigits: 6 });
const clamp = value => Math.max(0, Math.min(1, value));
const samePoint = (a, b) => a?.x === b?.x && a?.y === b?.y;

export function attachBoardMeasure({
  root, viewport, stage, button, options, overlay, help, signal, onOpen, onActivate, onModeChange,
  getTokenDrag, isPrivate, publish, remove, onPublishError,
}) {
  const startButton = options.querySelector("[data-measure-start]");
  const originField = options.querySelector("[data-measure-origin]");
  const savedRoutes = new Map();
  const liveRoutes = document.createElement("div");
  overlay.append(liveRoutes);
  let scene;
  let active = false;
  let points = [];
  let endpoint;
  let gesture;
  let travel;
  let area;
  let shared = [];
  let selectedId;
  let pending;
  let sending = false;
  let scheduled;
  const emptyPublication = { points: [] };
  const emptyKey = JSON.stringify(emptyPublication);
  const audienceForMeasurement = () => isPrivate() ? "you" : options.elements.audience.value;
  let desiredKey = emptyKey;
  let sentKey = emptyKey;

  function path(waypoints, preview) {
    return samePoint(waypoints.at(-1), preview) ? waypoints : [...waypoints, { x: preview.x, y: preview.y }];
  }

  function localMeasurement() {
    if (travel) return { points: path(travel.points, travel.drag) };
    if (active && points.length) return { points: path(points, endpoint), ...area };
  }

  function schedulePublication() {
    if (!pending || sending || scheduled !== undefined) return;
    scheduled = setTimeout(async () => {
      scheduled = undefined;
      const { body, key } = pending;
      pending = undefined;
      sending = true;
      try {
        await publish(body);
        sentKey = key;
      } catch (problem) {
        if (!signal.aborted && desiredKey === key) onPublishError(problem);
      } finally {
        sending = false;
        schedulePublication();
      }
    }, 100);
  }

  function sync(force = false) {
    const audience = audienceForMeasurement();
    const measurement = localMeasurement();
    const body = scene && audience !== "you" && measurement
      ? { sceneId: scene.id, audience, ...measurement, points: measurement.points.slice() }
      : emptyPublication;
    const key = JSON.stringify(body);
    if (key === desiredKey && (!force || (key === emptyKey && sentKey === emptyKey))) return;
    desiredKey = key;
    pending = { body, key };
    schedulePublication();
  }

  function position(element, point) {
    element.style.left = `${point.x * 100}%`;
    element.style.top = `${point.y * 100}%`;
  }

  function render() {
    const measurement = localMeasurement();
    const visible = shared.filter(item => item.sceneId === scene?.id);
    overlay.hidden = !scene || (!measurement && !visible.length);
    liveRoutes.replaceChildren();
    const savedIds = new Set(visible.map(item => item.id));
    for (const [id, { group }] of savedRoutes) {
      if (savedIds.has(id)) continue;
      group.remove();
      savedRoutes.delete(id);
    }
    if (!savedIds.has(selectedId)) selectedId = undefined;
    if (overlay.hidden) return;

    const board = stage.getBoundingClientRect();
    const view = viewport.getBoundingClientRect();
    const scale = scene.scale ?? defaultSceneScale;
    for (const item of visible) {
      if (!item.id) {
        liveRoutes.append(renderMeasurement(item, board, view, scale));
        continue;
      }
      const key = JSON.stringify([item, board, view, scale, scene.grid]);
      const previous = savedRoutes.get(item.id);
      if (previous?.key === key) continue;
      const group = renderMeasurement(item, board, view, scale);
      if (previous) previous.group.replaceWith(group);
      else overlay.insertBefore(group, liveRoutes);
      savedRoutes.set(item.id, { key, group });
    }
    if (measurement) liveRoutes.append(renderMeasurement(measurement, board, view, scale));
  }

  function renderMeasurement({ id, points: route, shape, origin, name, canDelete }, board, view, scale) {
    const group = document.createElement("div");
    group.className = name ? "board-measure-route is-shared" : "board-measure-route";
    const markers = document.createDocumentFragment();
    const extent = shape && measureShape(route[0], route.at(-1), shape, origin, scene.grid);
    let squares = extent?.squares ?? 0;
    if (squares > 0) {
      const shaded = document.createElement("div");
      shaded.className = `board-measure-shape is-${shape}`;
      position(shaded, extent);
      shaded.style.width = `${extent.width * 100}%`;
      shaded.style.height = `${extent.height * 100}%`;
      group.append(shaded);
    }

    for (const [index, point] of route.entries()) {
      const end = index === route.length - 1;
      if (index) {
        const previous = route[index - 1];
        const dx = (point.x - previous.x) * board.width;
        const dy = (point.y - previous.y) * board.height;
        const line = document.createElement("div");
        line.className = end ? "board-measure-line is-end" : "board-measure-line";
        position(line, previous);
        line.style.width = `${Math.hypot(dx, dy)}px`;
        line.style.transform = `rotate(${Math.atan2(dy, dx)}rad)`;
        group.append(line);
        if (!shape) squares += distanceInSquares(previous, point, scene.grid);
      }
      if (!end || !index) {
        const marker = document.createElement("div");
        marker.className = "board-measure-point";
        position(marker, point);
        markers.append(marker);
      }
      if (end || index) {
        const label = document.createElement("div");
        label.className = end ? "board-measure-label is-total" : "board-measure-label";
        label.classList.toggle("is-left", view.right - board.left - point.x * board.width < 150);
        label.classList.toggle("is-below", board.top + point.y * board.height - view.top < 56);
        position(label, point);
        const distance = `${format.format(squares * scale.distance)} ${scale.unit}`;
        if (end && canDelete) {
          label.dataset.measureControls = "";
          const toggle = document.createElement("button");
          toggle.type = "button";
          toggle.dataset.measureSelect = id;
          toggle.textContent = distance;
          toggle.setAttribute("aria-label", `Measurement ${distance}`);
          toggle.setAttribute("aria-expanded", String(id === selectedId));
          const trash = document.createElement("button");
          trash.type = "button";
          trash.dataset.measureDelete = id;
          trash.hidden = id !== selectedId;
          trash.setAttribute("aria-label", "Delete measurement");
          trash.title = "Delete measurement";
          trash.textContent = "🗑︎";
          label.append(toggle, trash);
        } else label.textContent = distance;
        if (end) {
          if (name) {
            const sender = document.createElement("small");
            sender.textContent = name;
            label.prepend(sender);
          }
          const count = document.createElement("small");
          count.textContent = `${format.format(squares)} sq`;
          label.append(count);
          if (shape) {
            const dimension = document.createElement("small");
            dimension.textContent = shape === "circle" ? (origin === "center" ? "Radius" : "Diameter")
              : origin === "center" ? "Center to edge" : "Side length";
            label.append(dimension);
          }
        }
        markers.append(label);
      }
    }
    group.append(markers);
    return group;
  }

  function selectSaved(id) {
    for (const [routeId, { group }] of savedRoutes) {
      const toggle = group.querySelector("[data-measure-select]");
      if (!toggle) continue;
      toggle.setAttribute("aria-expanded", String(routeId === id));
      group.querySelector("[data-measure-delete]").hidden = routeId !== id;
    }
    selectedId = id;
  }

  overlay.addEventListener("click", async event => {
    const toggle = event.target.closest("[data-measure-select]");
    if (toggle) {
      const id = toggle.dataset.measureSelect;
      selectSaved(id === selectedId ? undefined : id);
      return;
    }
    const trash = event.target.closest("[data-measure-delete]");
    if (!trash) return;
    const id = trash.dataset.measureDelete;
    trash.disabled = true;
    try {
      await remove(id);
      if (selectedId === id) selectSaved(undefined);
      if (document.activeElement === trash || document.activeElement === document.body) viewport.focus({ preventScroll: true });
    } catch (problem) {
      if (!signal.aborted) onPublishError(problem);
    } finally {
      trash.disabled = false;
    }
  }, { signal });

  function update() {
    render();
    sync();
  }

  function release() {
    const pointerId = gesture?.id;
    gesture = undefined;
    if (pointerId !== undefined && viewport.hasPointerCapture(pointerId)) viewport.releasePointerCapture(pointerId);
  }

  function clear() {
    release();
    points = [];
    endpoint = undefined;
    area = undefined;
    travel = undefined;
    update();
  }

  function keep(measurement) {
    if (options.elements.duration.value !== "keep" ||
      !measurement.points.some(point => !samePoint(point, measurement.points[0]))) return;
    publish({ sceneId: scene.id, audience: audienceForMeasurement(), ...measurement, retain: true })
      .catch(problem => { if (!signal.aborted) onPublishError(problem); });
  }

  function updateTravel() {
    if (!travel) return;
    if (travel.drag !== getTokenDrag()) travel = undefined;
    update();
  }

  function showOptions(open) {
    options.hidden = !open;
    button.setAttribute("aria-expanded", String(open));
    if (open) onOpen();
  }

  function updateOptions() {
    const isLine = options.elements.shape.value === "line";
    originField.hidden = isLine;
    options.elements.origin.disabled = isLine;
    help.textContent = isLine ? "Drag or click to measure. Q adds a waypoint. Esc cancels the current path."
      : "Drag or click twice to measure the area. Esc cancels the current area.";
  }

  function setActive(value) {
    if (value === active) return;
    active = value;
    button.classList.toggle("is-active", active);
    startButton.textContent = active ? "Stop measuring" : "Start measuring";
    help.hidden = !active;
    viewport.classList.toggle("is-measuring", active);
    onModeChange();
    if (active) {
      onActivate();
      viewport.focus({ preventScroll: true });
    } else {
      release();
      points = [];
      endpoint = undefined;
      area = undefined;
      update();
    }
  }

  function pointAt(event) {
    const bounds = stage.getBoundingClientRect();
    return snapBoardPosition(scene.grid, {
      x: clamp((event.clientX - bounds.left) / bounds.width),
      y: clamp((event.clientY - bounds.top) / bounds.height),
    });
  }

  function intercept(event) {
    event.preventDefault();
    event.stopImmediatePropagation();
  }

  const pointerOptions = { capture: true, signal };
  viewport.addEventListener("pointerdown", event => {
    if (!active || !event.isPrimary || event.button !== 0 || gesture ||
      event.target.closest("[data-measure-controls]")) return;
    intercept(event);
    const starting = !points.length;
    endpoint = pointAt(event);
    if (starting) {
      points = [endpoint];
      const { shape, origin } = options.elements;
      area = shape.value === "line" ? undefined : { shape: shape.value, origin: origin.value };
    }
    gesture = { id: event.pointerId, x: event.clientX, y: event.clientY, starting, moved: false };
    viewport.focus({ preventScroll: true });
    viewport.setPointerCapture(event.pointerId);
    update();
  }, pointerOptions);
  viewport.addEventListener("pointermove", event => {
    if (!active || !points.length || !event.isPrimary || (gesture && gesture.id !== event.pointerId) ||
      (!gesture && event.target.closest("[data-measure-controls]"))) return;
    intercept(event);
    endpoint = pointAt(event);
    if (gesture && Math.hypot(event.clientX - gesture.x, event.clientY - gesture.y) >= 4) gesture.moved = true;
    update();
  }, pointerOptions);
  viewport.addEventListener("pointerup", event => {
    if (gesture?.id !== event.pointerId) return;
    intercept(event);
    endpoint = pointAt(event);
    const finished = !gesture.starting || gesture.moved || points.length > 1;
    release();
    if (finished) {
      keep({ points: path(points, endpoint), ...area });
      points = [];
      endpoint = undefined;
      area = undefined;
    }
    update();
  }, pointerOptions);
  for (const type of ["pointercancel", "lostpointercapture"]) {
    viewport.addEventListener(type, event => {
      if (gesture?.id === event.pointerId) clear();
    }, pointerOptions);
  }
  for (const type of ["click", "contextmenu"]) {
    viewport.addEventListener(type, event => {
      if (active && event.pointerType !== "" && !event.target.closest("[data-measure-controls]")) intercept(event);
    }, pointerOptions);
  }

  button.addEventListener("click", () => showOptions(options.hidden), { signal });
  options.addEventListener("submit", event => {
    event.preventDefault();
    showOptions(false);
    setActive(!active);
    if (!active) button.focus();
  }, { signal });
  options.addEventListener("change", event => {
    if (event.target.name === "shape" || event.target.name === "origin") {
      release();
      points = [];
      endpoint = undefined;
      area = undefined;
      updateOptions();
    }
    update();
  }, { signal });
  document.addEventListener("pointerdown", event => {
    if (!options.hidden && !options.contains(event.target) && !button.contains(event.target)) showOptions(false);
  }, { signal, capture: true });
  document.addEventListener("keydown", event => {
    if (!options.hidden && event.key === "Escape" && (options.contains(event.target) || event.target === button)) {
      event.preventDefault();
      showOptions(false);
      button.focus();
      return;
    }
    const tokenDrag = getTokenDrag();
    if (event.defaultPrevented || event.isComposing || event.repeat ||
      event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const target = event.target;
    if (target !== document.body && (!root.contains(target) || target.isContentEditable ||
      target.closest("input, textarea, select, dialog, [role=dialog], .board-piece-menu"))) return;
    if (event.key === "Escape") {
      if (!localMeasurement() && !selectedId) return;
      event.preventDefault();
      if (localMeasurement()) clear();
      else {
        const toggle = savedRoutes.get(selectedId)?.group.querySelector("[data-measure-select]");
        selectSaved(undefined);
        toggle?.focus({ preventScroll: true });
      }
    } else if (event.key.toLowerCase() === "q") {
      if (tokenDrag) {
        event.preventDefault();
        if (travel?.drag !== tokenDrag) {
          travel = { drag: tokenDrag, points: [tokenDrag.origin] };
        } else if (travel.points.length < maxMeasurementPoints - 1 && !samePoint(travel.points.at(-1), tokenDrag)) {
          travel.points.push({ x: tokenDrag.x, y: tokenDrag.y });
        }
        update();
      } else if (active && !area && points.length && points.length < maxMeasurementPoints - 1 &&
        !samePoint(points.at(-1), endpoint)) {
        event.preventDefault();
        points.push(endpoint);
        update();
      }
    }
  }, { signal });
  const observer = new ResizeObserver(render);
  observer.observe(stage);
  viewport.addEventListener("scroll", render, { passive: true, signal });
  const heartbeat = setInterval(() => sync(true), 20_000);
  signal.addEventListener("abort", () => {
    clearInterval(heartbeat);
    clear();
    observer.disconnect();
  }, { once: true });
  updateOptions();

  return {
    disable() {
      showOptions(false);
      setActive(false);
    },
    updateTravel,
    setShared(next) {
      shared = next;
      render();
    },
    refresh(nextScene) {
      const changed = scene?.id !== nextScene?.id;
      scene = nextScene;
      button.disabled = !scene;
      if (!scene) {
        showOptions(false);
        setActive(false);
      }
      if (changed) clear();
      else if (travel) updateTravel();
      else render();
    },
  };
}
