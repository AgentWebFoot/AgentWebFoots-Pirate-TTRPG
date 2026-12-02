import { attachCampaignFolderDragging, attachCampaignFolderEditor, campaignBoardEvents, campaignSheetFrameUrl } from "/campaigns.js";
import { compareRosterSheets, folderAncestors } from "./campaign-roster.js";
import { defaultGrid, defaultSceneColors, defaultSceneScale, maxGridCells, sameSnapGrid, snapBoardPosition } from "/campaign-board-grid.js";
import { indicatorCount, indicatorLabels } from "/campaign-board-indicators.js";
import { createDamageDialog, formatDamageAmount } from "/games/PirateSystem/damage-dialog.js";
import { damageTypeKey, formatBreatherRoll } from "/games/PirateSystem/character-files.js";
import { conditionKey, createConditionIcon, maxConditionStacks } from "/games/PirateSystem/conditions.js";
import { mountShipCombat } from "/ships.js";
import { attachBoardMeasure } from "/campaign-board-measure.js";
import { attachBoardDrawing } from "/campaign-board-drawing.js";
import { advanceTokenDrag, attachBoardLighting, canSeeInLighting, crossesWall, maxVisionRange, stopAtWall, visibleDoorPoint } from "/campaign-board-lighting.js";
import { mountBoardCompendium } from "/equipment-compendium.js";
import { defaultSeaMasterOpacity, pieceLayer } from "./campaign-board-layers.js";

const clamp = coordinate => Math.max(0, Math.min(1, coordinate));
const pingHoldDelay = 450;
const pingDuration = 2000;
const wrapAngle = degrees => (degrees % 360 + 360) % 360;
const arrows = new Map([["ArrowLeft", [-1, 0]], ["ArrowRight", [1, 0]], ["ArrowUp", [0, -1]], ["ArrowDown", [0, 1]]]);
const chatTime = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
const mapResource = "map-images";
const drawingResource = "drawings";
const rosterDragType = "application/x-pirate-sheet";
const playerSceneDragType = "application/x-pirate-player-scene";
const libraryImageDragType = "application/x-pirate-board-image";

function place(element, { x, y }) {
  element.style.left = `${x * 100}%`;
  element.style.top = `${y * 100}%`;
}

function attachSheetWindowControls(panel, offset, signal) {
  const canvas = panel.parentElement;
  const margin = 12;
  const minWidth = 320;
  const minHeight = 240;
  const geometry = measure();
  geometry.x = (canvas.clientWidth - geometry.width) / 2 + offset;
  geometry.y = (canvas.clientHeight - geometry.height) / 3 + offset;
  let adjustment;

  function measure() {
    const view = canvas.getBoundingClientRect();
    const box = panel.getBoundingClientRect();
    return { x: box.left - view.left, y: box.top - view.top, width: box.width, height: box.height };
  }

  function refresh() {
    const minimized = panel.classList.contains("is-minimized");
    const { style } = panel;
    style.width = minimized ? "" : `${Math.max(0, Math.min(geometry.width, canvas.clientWidth - 2 * margin))}px`;
    style.height = minimized ? "" : `${Math.max(0, Math.min(geometry.height, canvas.clientHeight - 2 * margin))}px`;
    const x = Math.max(margin, Math.min(geometry.x, canvas.clientWidth - panel.offsetWidth - margin));
    const y = Math.max(margin, Math.min(geometry.y, canvas.clientHeight - panel.offsetHeight - margin));
    style.inset = `${y}px auto auto ${x}px`;
  }

  function adjust(box, resize, dx, dy) {
    if (resize) {
      geometry.x = box.x;
      geometry.y = box.y;
      geometry.width = Math.min(canvas.clientWidth - box.x - margin, Math.max(minWidth, box.width + dx));
      geometry.height = Math.min(canvas.clientHeight - box.y - margin, Math.max(minHeight, box.height + dy));
    } else {
      geometry.x = Math.max(margin, Math.min(box.x + dx, canvas.clientWidth - box.width - margin));
      geometry.y = Math.max(margin, Math.min(box.y + dy, canvas.clientHeight - box.height - margin));
    }
    refresh();
  }

  function stop() {
    if (!adjustment) return;
    const { control, pointerId } = adjustment;
    adjustment = undefined;
    panel.classList.remove("is-adjusting");
    if (control.hasPointerCapture(pointerId)) control.releasePointerCapture(pointerId);
  }

  for (const [selector, resize] of [[".board-sheet-header", false], [".board-sheet-resize", true]]) {
    const control = panel.querySelector(selector);
    control.addEventListener("pointerdown", event => {
      if (adjustment || event.button !== 0 || !event.isPrimary || (!resize && event.target.closest("button"))) return;
      event.preventDefault();
      adjustment = { control, pointerId: event.pointerId, box: measure(), x: event.clientX, y: event.clientY };
      control.setPointerCapture(event.pointerId);
      panel.classList.add("is-adjusting");
    });
    function updatePosition(event) {
      if (event.pointerId !== adjustment?.pointerId) return;
      const { box, x, y } = adjustment;
      adjust(box, resize, event.clientX - x, event.clientY - y);
    }
    control.addEventListener("pointermove", updatePosition);
    control.addEventListener("pointerup", event => {
      if (event.pointerId !== adjustment?.pointerId) return;
      updatePosition(event);
      stop();
    });
    for (const type of ["pointercancel", "lostpointercapture"]) {
      control.addEventListener(type, event => {
        if (event.pointerId === adjustment?.pointerId) stop();
      });
    }
    control.addEventListener("keydown", event => {
      const direction = arrows.get(event.key);
      if (event.target !== control || !direction) return;
      event.preventDefault();
      adjust(measure(), resize, direction[0] * 16, direction[1] * 16);
    });
  }
  const observer = new ResizeObserver(refresh);
  observer.observe(canvas);
  signal.addEventListener("abort", () => observer.disconnect(), { once: true });
  return { refresh, stop };
}

export function mountCampaignBoard(container, { request, id, role }) {
  container.append(document.getElementById("campaign-board").content.cloneNode(true));
  const root = container.lastElementChild;
  const find = selector => root.querySelector(selector);
  const campaignPath = `/pirate-campaigns/campaigns/${id}`;
  const endpoint = campaignPath + "/board";
  const connection = find("[data-board-connection]");
  const activeAccounts = find("[data-board-active-accounts]");
  const error = find("[data-board-error]");
  const sidebar = find(".board-sidebar");
  const sidebarTabs = [...sidebar.querySelectorAll('[role="tab"]')];
  const turnTab = find("#board-turn-order-tab");
  const compendiumTab = find("#board-compendium-tab");
  const renderShipCombat = mountShipCombat(find("#board-ship-combat-panel"), { request, path: campaignPath });
  const compendiumPanel = find("#board-compendium-panel");
  const compendiumStatus = find("[data-compendium-status]");
  const compendiumRetry = find("[data-compendium-retry]");
  let boardCompendium;
  let compendiumLoading;
  const turnList = find("[data-turn-list]");
  const turnControls = find("[data-turn-controls]");
  const customTurn = find("[data-custom-turn]");
  const turnDirections = [...turnControls.querySelectorAll("[data-turn-direction]")];
  const turnEdit = find("[data-turn-edit]");
  const turnEditForm = turnEdit.querySelector("form");
  const turnEditError = turnEdit.querySelector("[data-turn-edit-error]");
  let editingTurn;
  let renderedTurnOrder;
  let renderedActiveTurn;
  let hoveredTurnId;
  let focusedTurnId;
  const panelToggle = find("[data-toggle-panel]");
  const layerButtons = [...root.querySelectorAll("[data-layer]")];
  const layerSwitch = find(".board-layer-switch");
  const sceneMenu = find("[data-scenes-menu]");
  const sceneSummary = sceneMenu.querySelector("summary");
  const sceneChoices = find("[data-scene-choices]");
  const sceneSettings = find("[data-scene-settings]");
  const sceneSettingsForm = sceneSettings.querySelector("form");
  const sceneSettingsStatus = find("[data-scene-settings-status]");
  const assignScene = find("[data-assign-scene]");
  const resetPlayerScene = find("[data-reset-player-scene]");
  let editingSceneId;
  const layersTools = find("#board-layer-tools");
  const lightingTools = find("[data-lighting-tools]");
  const lightingEnabled = find("[data-lighting-enabled]");
  const darkness = find("[data-lighting-darkness]");
  const environmentDarkness = find("[data-environment-darkness]");
  const placeLightTool = find("[data-place-light-tool]");
  const doorTool = find("[data-door-tool]");
  const doorControls = find("[data-board-doors]");
  const doorNodes = new Map();
  const pendingDoors = new Set();
  let lightPlacement;
  let environmentPreview;
  const activate = find("[data-activate-scene]");
  const clearMap = find("[data-clear-map]");
  const gridToggle = find("[data-snap-grid]");
  const gridForm = find("[data-grid-size]");
  const scaleForm = find("[data-scene-scale]");
  const colorsForm = find("[data-scene-colors]");
  const gridColumns = gridForm.elements.columns;
  const gridRows = gridForm.elements.rows;
  const gridAlignment = gridForm.elements.alignment;
  gridColumns.max = gridRows.max = maxGridCells;
  const gridOverlay = find(".board-grid-overlay");
  const scenePanel = find("[data-board-scene]");
  const empty = find("[data-board-empty]");
  const stage = find(".board-stage");
  const pingOverlay = find("[data-ping-overlay]");
  pingOverlay.style.setProperty("--board-ping-duration", `${pingDuration}ms`);
  const viewport = find(".board-viewport");
  const selectTool = find("[data-select-tool]");
  const panTool = find("[data-pan-tool]");
  let panMode = false;
  const zoomControl = find(".board-zoom");
  const zoomInput = zoomControl.querySelector("input");
  const zoomPresets = find("[data-zoom-presets]");
  const zoomSummary = zoomPresets.querySelector("summary");
  const zoomLabel = find("[data-board-zoom]");
  const zoomButtons = zoomPresets.querySelectorAll("[data-zoom-percent]");
  const image = find(".board-background");
  const layer = find(".board-token-layer");
  const ownedLayer = find(".board-owned-token-layer");
  const indicatorLayer = find(".board-token-indicator-layer:not(.board-owned-indicator-layer)");
  const ownedIndicatorLayer = find(".board-owned-indicator-layer");
  const mapIndicatorLayer = find(".board-map-indicator-layer");
  const seaMasterLayer = find(".board-sea-master-layer");
  const seaMasterPieces = find(".board-sea-master-pieces");
  const seaMasterIndicators = find(".board-sea-master-indicator-layer");
  const seaMasterOpacity = find("[data-sea-master-opacity]");
  const seaMasterOpacityValue = find("[data-sea-master-opacity-value]");
  let seaMasterOpacityPreview;
  const indicatorValueEditor = find(".board-indicator-value-editor");
  const indicatorValueInput = indicatorValueEditor.elements.expression;
  const indicatorValueLabel = indicatorValueEditor.querySelector("[data-indicator-value-label]");
  const indicatorValueNotice = indicatorValueEditor.querySelector("[role=status]");
  const indicatorValueError = indicatorValueEditor.querySelector("[role=alert]");
  const applyIndicatorValue = indicatorValueEditor.querySelector("button");
  const mapLayer = find(".board-map-pieces");
  const mapInfo = find("[data-map-piece-info]");
  const imageHandles = find(".board-image-handles");
  const pieceMenu = find(".board-piece-menu");
  const pieceActions = [...pieceMenu.querySelectorAll("[data-piece-action]")];
  const tokenConditionsDialog = find("[data-token-conditions]");
  const sheetWindows = find(".board-sheet-windows");
  const sheetTemplate = sheetWindows.querySelector("[data-sheet-window]");
  const tokenEditorTemplate = sheetWindows.querySelector("[data-token-editor]");
  const chatForm = find("[data-chat-form]");
  const diceToggle = find("[data-dice-toggle]");
  const diceForm = find("[data-dice-form]");
  const diceRollButton = find("[data-dice-roll]");
  const diceStatus = find("[data-dice-status]");
  const chatInput = chatForm.elements.message;
  const chatStatus = find("[data-chat-status]");
  const sendChat = chatForm.querySelector("button");
  const chatHistory = find(".board-chat-history");
  const chatMessages = find("[data-chat-messages]");
  const historyControl = find("[data-chat-history-control]");
  const openChatHistory = find("[data-open-chat-history]");
  const chatArchive = find("[data-chat-archive]");
  const archiveScroll = find("[data-chat-archive-scroll]");
  const archiveMessages = find("[data-chat-archive-messages]");
  const archiveStatus = find("[data-chat-archive-status]");
  const archiveOlder = find("[data-chat-archive-older]");
  const damageDialog = createDamageDialog(root);
  const roster = find("[data-token-roster]");
  const rosterFolders = find("[data-board-folders]");
  const rosterFolderControls = find("[data-board-folder-controls]");
  const rosterLists = new Map([...roster.querySelectorAll("[data-roster-kind]")]
    .map(group => [group.dataset.rosterKind, group.querySelector("ul")]));
  const rosterHint = find("[data-roster-hint]");
  const rosterSearch = find("[data-token-search]");
  const rosterImages = [];
  const imageLibrary = find("[data-board-image-library]");
  const imageUpload = find("[data-board-image-upload]");
  const imageList = find("[data-board-image-list]");
  const imageRows = new Map();
  const imageObserver = new IntersectionObserver(entries => {
    for (const { target, isIntersecting } of entries) {
      if (!isIntersecting) continue;
      const id = target.dataset.libraryImage;
      const row = imageRows.get(id);
      if (!row || row.element !== target) continue;
      imageObserver.unobserve(target);
      row.dispose = loadArtwork(endpoint + "/images/" + id + "/content", target.querySelector("img"), () => {});
    }
  }, { root: roster });
  let imageLibraryKey;
  const expandedFolders = new Set();
  const stream = new AbortController();
  const narrowScreen = window.matchMedia("(max-width: 740px)");
  const pieceNodes = new Map();
  const pendingMoves = new Map();
  const pendingRemovals = new Set();
  let board;
  let selectedSceneId;
  let selectedTokenId;
  let selectedMapId;
  let transforming;
  let observedArtwork;
  const artworkObserver = new ResizeObserver(renderImageHandles);
  const indicatorObserver = new ResizeObserver(entries => {
    for (const { target } of entries) {
      const node = pieceNodes.get(target.dataset.piece);
      if (node) positionTokenOverlays(node);
    }
    positionIndicatorValueEditor();
  });
  let displayedSceneId;
  let drag;
  let pan;
  let pingHold;
  const pingTimers = new Set();
  let mapKey;
  let mapRequest;
  let imageUrl;
  let selectedLayer;
  let openLayerMenu;
  let chatSending = false;
  let chatVersion;
  let archiveSession;
  let gridSizeKey;
  let sceneScaleKey;
  let colorSceneId;
  let shownColors = defaultSceneColors;
  let rosterKey;
  let draggedSheet;
  const sheetPreviews = new Map();
  let frontSheet;
  let sheetStackOrder = 0;
  let menuPiece;
  let tokenEditor;
  let indicatorEdit;

  const measurement = attachBoardMeasure({
    root, viewport, stage, signal: stream.signal,
    button: find("[data-measure-toggle]"),
    options: find("[data-measure-options]"),
    overlay: find("[data-measure-overlay]"),
    help: find("[data-measure-help]"),
    getTokenDrag: () => drag?.resource === "tokens" ? drag : undefined,
    isPrivate: () => selectedLayer === "sea-master",
    publish: body => request(endpoint + "/measurement", { body }),
    remove: id => request(endpoint + "/measurement/" + id, { method: "DELETE" }),
    onPublishError: problem => { error.textContent = problem.message; },
    onModeChange: syncPointerTools,
    onOpen() {
      panMode = false;
      lightPlacement = undefined;
      setDiceOpen(false);
      drawing.close();
      closeLayerMenu();
      render();
    },
    onActivate() {
      stopPan();
      drag = undefined;
      transforming = undefined;
      selectedTokenId = null;
      selectedMapId = null;
      closePieceMenu();
      closeIndicatorValueEditor();
      render();
    },
  });

  const drawing = attachBoardDrawing({
    viewport, stage, canvas: find("[data-drawing-layer]"), button: find("[data-drawing-toggle]"), doorButton: doorTool,
    mapCanvas: find("[data-map-drawings]"), seaMasterCanvas: find("[data-sea-master-drawings]"),
    wallCanvas: find("[data-lighting-drawings]"),
    panel: find("[data-drawing-tools]"), inspector: find("[data-drawing-style]"),
    text: find("[data-board-inline-text]"), signal: stream.signal,
    isSelecting: () => !panMode && !lightPlacement && !viewport.classList.contains("is-measuring"),
    onModeChange() {
      syncPointerTools();
      renderLighting(currentScene());
    },
    onSelectDrawing() {
      lighting.clearSelection();
      if (!selectedTokenId && !selectedMapId) return;
      selectedTokenId = selectedMapId = null;
      render();
    },
    onOpen() {
      panMode = false;
      lightPlacement = undefined;
      setDiceOpen(false);
      measurement.disable();
      selectedTokenId = selectedMapId = null;
      render();
      closePieceMenu();
    },
    save(scene, mark, erased) {
      const path = scenePath(scene) + "/drawings";
      const activeRevision = board.activeRevision;
      return action(async () => {
        const result = await request(path + (mark ? (mark.id ? "/" + mark.id : "") : "/erase"), {
          body: mark ? { ...mark, activeRevision } : { ids: erased, activeRevision },
        });
        const latest = currentScene();
        if (latest?.id !== scene.id) return;
        if (mark) {
          const drawings = latest.drawings ??= [];
          const index = drawings.findIndex(item => item.id === result.id);
          if (mark.id) {
            if (index !== -1 && drawings[index].revision === mark.revision) drawings[index] = result;
          } else if (index === -1) drawings.push(result);
        } else latest.drawings = (latest.drawings ?? []).filter(item => !erased.includes(item.id));
      });
    },
  });

  const currentScene = () => board?.scenes.find(scene => scene.id === (board.isSeaMaster ? selectedSceneId : board.activeSceneId));
  const selectedToken = () => currentScene()?.tokens.find(token => token.id === selectedTokenId);
  const scenePath = scene => `${endpoint}/scenes/${scene.id}`;
  const piecePath = (scene, piece, resource) => `${scenePath(scene)}/${resource}/${piece.id}`;
  const lightingWalls = scene => scene?.lighting?.walls ?? [];
  const lighting = attachBoardLighting({
    viewport, stage, canvas: find("[data-lighting-fog]"), guides: find("[data-lighting-walls]"),
    pieces: find("[data-scene-lights]"),
    fadeControl: find("[data-scene-light-fade-control]"),
    signal: stream.signal, getScene: currentScene,
    isEditing: () => Boolean(board?.isSeaMaster && currentScene() && selectedLayer === "lighting"),
    isInteractive: () => !panMode && !viewport.matches(".is-drawing, .is-measuring"),
    getPlacement: () => lightPlacement,
    onPlaced() {
      lightPlacement = undefined;
      render();
    },
    onSelect: () => drawing.clearSelection(),
    async saveLight(scene, { id: lightId, ...changes }) {
      let saved;
      await action(async () => {
        const body = lightId ? changes : { ...changes, radius: scene.scale?.distance ?? defaultSceneScale.distance };
        saved = await request(scenePath(scene) + "/lighting/lights" + (lightId ? "/" + lightId : ""), { body });
      });
      return saved;
    },
    removeLight: (scene, lightId) => action(() => request(scenePath(scene) + "/lighting/lights/" + lightId, { method: "DELETE" })),
  });
  const findPiece = (scene, id, resource) => {
    const items = resource === drawingResource ? scene?.drawings : resource === mapResource ? scene?.mapImages : scene?.tokens;
    return items?.find(item => item.id === id);
  };
  const selectedMapPiece = () => findPiece(currentScene(), selectedMapId, mapResource);
  function selectedBoardPiece() {
    const resource = selectedMapId ? mapResource : "tokens";
    const piece = selectedMapId ? selectedMapPiece() : selectedToken();
    if (piece && pieceLayer(piece, resource) === (selectedLayer ?? "tokens")) return { piece, resource };
    return {};
  }
  const findSheet = ({ id, type }) => board?.sheets?.find(sheet => sheet.id === id && sheet.type === type);

  function raiseSheet(preview) {
    if (frontSheet === preview) return;
    frontSheet = preview;
    preview.panel.style.zIndex = String(++sheetStackOrder);
  }

  function setSheetMinimized({ controls, content, minimize, panel }, minimized) {
    controls.stop();
    content.hidden = minimized;
    minimize.textContent = minimized ? "Restore" : "Minimize";
    minimize.setAttribute("aria-expanded", String(!minimized));
    panel.classList.toggle("is-minimized", minimized);
    controls.refresh();
  }

  function closeBoardWindow(preview, restoreFocus = false) {
    const { opener, panel, controls, events } = preview;
    controls.stop();
    events.abort();
    if (frontSheet === preview) frontSheet = undefined;
    panel.remove();
    if (restoreFocus) (opener?.getClientRects().length ? opener : panelToggle).focus();
  }

  function closeSheetPreview(preview, restoreFocus = false) {
    sheetPreviews.delete(preview.key);
    closeBoardWindow(preview, restoreFocus);
  }

  function renderSheetPreviews() {
    for (const preview of sheetPreviews.values()) {
      const sheet = findSheet(preview);
      if (!sheet) closeSheetPreview(preview, preview.panel.contains(document.activeElement));
      else {
        if (preview.title.textContent !== sheet.name) {
          preview.title.textContent = sheet.name;
          preview.frame.title = sheet.name + " sheet";
        }
        syncNpcActionTarget(preview);
      }
    }
  }

  function syncNpcActionTarget(preview) {
    if (preview.type !== "npc") return;
    const scene = currentScene();
    const token = scene?.id === preview.actionSceneId && scene?.tokens.find(item => item.id === preview.actionTokenId);
    const target = preview.actionTokenId ? {
      tokenId: preview.actionTokenId, sceneId: preview.actionSceneId, activeRevision: board?.activeRevision,
      endurance: token?.damageTarget?.endurance, label: token?.label,
    } : null;
    const key = JSON.stringify(target);
    if (preview.actionTargetKey === key) return;
    preview.actionTargetKey = key;
    preview.frame.contentWindow?.postMessage({ type: "pirate-npc-action-target", target }, window.location.origin);
  }

  function createBoardWindow(key, offset, onClose, kind) {
    const panel = sheetTemplate.content.firstElementChild.cloneNode(true);
    if (kind) panel.classList.add(kind);
    const title = panel.querySelector("h2");
    const content = panel.querySelector(".board-sheet-content");
    const minimize = panel.querySelector("[data-minimize-sheet]");
    title.id = "board-sheet-title-" + key;
    content.id = "board-sheet-content-" + key;
    panel.setAttribute("aria-labelledby", title.id);
    minimize.setAttribute("aria-controls", content.id);
    const events = new AbortController();
    const { signal } = events;
    sheetWindows.append(panel);
    const controls = attachSheetWindowControls(panel, offset, signal);
    const preview = { key, panel, title, content, minimize, controls, events };
    const raise = () => raiseSheet(preview);
    panel.addEventListener("pointerdown", raise);
    panel.addEventListener("focusin", raise);
    minimize.addEventListener("click", () => setSheetMinimized(preview, !content.hidden));
    panel.querySelector("[data-close-sheet]").addEventListener("click", () => onClose(preview, true));
    panel.addEventListener("keydown", event => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      onClose(preview, true);
    });
    return preview;
  }

  function createSheetPreview(sheet, key) {
    const preview = createBoardWindow(key, (sheetPreviews.size % 6) * 28, closeSheetPreview);
    const frame = document.createElement("iframe");
    const raise = () => raiseSheet(preview);
    const { signal } = preview.events;
    frame.addEventListener("load", () => {
      frame.contentDocument?.addEventListener("pointerdown", raise, { capture: true, signal });
      frame.contentDocument?.addEventListener("focusin", raise, { signal });
      preview.actionTargetKey = undefined;
      syncNpcActionTarget(preview);
    });
    frame.src = campaignSheetFrameUrl(id, sheet, role, true);
    preview.content.append(frame);
    Object.assign(preview, { id: sheet.id, type: sheet.type, frame });
    sheetPreviews.set(key, preview);
    return preview;
  }

  function openSheetPreview(link, opener) {
    const sheet = link && findSheet(link);
    if (!sheet) return;
    if (narrowScreen.matches && !sidebar.hidden) showSidebar(false);
    const key = sheet.type + "-" + sheet.id;
    const preview = sheetPreviews.get(key) ?? createSheetPreview(sheet, key);
    preview.opener = opener;
    preview.turnTokenId = opener?.dataset.resource === "tokens" ? opener.dataset.piece : undefined;
    preview.turnSceneId = preview.turnTokenId ? currentScene()?.id : undefined;
    if (sheet.type === "npc") {
      const token = selectedToken();
      preview.actionTokenId = token?.link?.id === sheet.id ? token.id : undefined;
      preview.actionSceneId = preview.actionTokenId ? currentScene()?.id : undefined;
    }
    renderSheetPreviews();
    setSheetMinimized(preview, false);
    raiseSheet(preview);
    preview.minimize.focus();
  }

  window.addEventListener("message", async event => {
    if (event.origin !== window.location.origin || event.data?.type !== "pirate-turn-order-add") return;
    const preview = [...sheetPreviews.values()].find(item => item.frame.contentWindow === event.source);
    if (!preview) return;
    const scene = currentScene();
    let problem;
    try {
      if (!scene) throw new Error("Open a scene before adding a turn.");
      if (preview.turnTokenId && scene.id !== preview.turnSceneId) {
        throw new Error("Reopen the token's sheet on this scene to add its turn.");
      }
      const sheet = preview.type === "npc" ? { npcId: preview.id } : { assignmentId: preview.id };
      await request(scenePath(scene) + "/turn-order", {
        body: { ...sheet, tokenId: preview.turnTokenId, value: event.data.value },
      });
      if (!stream.signal.aborted) {
        showSidebar(true);
        selectSidebarTab(turnTab);
      }
    } catch (error) {
      problem = error.message;
    }
    event.source.postMessage({ type: "pirate-turn-order-result", error: problem }, event.origin);
  }, { signal: stream.signal });

  async function action(work, control) {
    error.textContent = "";
    if (control) control.disabled = true;
    try {
      await work();
    } catch (problem) {
      if (!stream.signal.aborted) error.textContent = problem.message;
    } finally {
      if (control) control.disabled = false;
      if (!stream.signal.aborted) render();
    }
  }

  function cameraCenter() {
    const map = stage.getBoundingClientRect();
    if (!map.width || !map.height) return;
    const view = viewport.getBoundingClientRect();
    return {
      x: (view.left + viewport.clientWidth / 2 - map.left) / map.width,
      y: (view.top + viewport.clientHeight / 2 - map.top) / map.height,
    };
  }

  function centerCamera({ x = 0.5, y = 0.5 } = {}) {
    const map = stage.getBoundingClientRect();
    const view = viewport.getBoundingClientRect();
    viewport.scrollBy(
      map.left + map.width * x - view.left - viewport.clientWidth / 2,
      map.top + map.height * y - view.top - viewport.clientHeight / 2,
    );
  }

  function releaseImage() {
    mapRequest?.abort();
    if (imageUrl) URL.revokeObjectURL(imageUrl);
    imageUrl = undefined;
    image.hidden = true;
    image.removeAttribute("src");
    if (stage.style.getPropertyValue("--board-aspect")) {
      const center = cameraCenter();
      stage.style.removeProperty("--board-aspect");
      if (center) centerCamera(center);
    }
  }

  function renderMap(scene) {
    const key = scene?.background ? `${scenePath(scene)}/background/${encodeURIComponent(scene.background)}` : null;
    if (key === mapKey) return;
    mapKey = key;
    drag = undefined;
    releaseImage();
    if (!key) return;
    mapRequest = new AbortController();
    const { signal } = mapRequest;
    request(key, { raw: true, signal }).then(response => response.blob()).then(blob => {
      if (signal.aborted) return;
      imageUrl = URL.createObjectURL(blob);
      image.src = imageUrl;
    }).catch(problem => {
      if (!signal.aborted) {
        mapKey = undefined;
        error.textContent = problem.message;
      }
    });
  }

  image.addEventListener("load", () => {
    if (!imageUrl || image.src !== imageUrl) return;
    // Keep token coordinates independent of the map's size on each screen.
    const center = cameraCenter();
    stage.style.setProperty("--board-aspect", image.naturalWidth / image.naturalHeight);
    image.hidden = false;
    if (center) centerCamera(center);
  });
  image.addEventListener("error", () => {
    if (imageUrl) error.textContent = "The map could not be displayed.";
  });

  function loadArtwork(path, preview, onLoad) {
    preview.alt = "";
    preview.draggable = false;
    preview.hidden = true;
    const requestImage = new AbortController();
    let url;
    preview.addEventListener("load", () => {
      preview.hidden = false;
      onLoad();
    }, { signal: requestImage.signal });
    request(path, { raw: true, signal: requestImage.signal })
      .then(response => response.blob()).then(blob => {
        if (requestImage.signal.aborted) return;
        url = URL.createObjectURL(blob);
        preview.src = url;
      }).catch(() => {});
    return () => {
      requestImage.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }

  function drawPiece(button, piece) {
    button.style.width = piece.width ? `${piece.width * 100}%` : "";
    button.style.height = piece.height ? `${piece.height * 100}%` : "";
    button.classList.toggle("board-piece-with-height", Boolean(piece.height));
    button.style.rotate = piece.rotation ? `${piece.rotation}deg` : "";
    placePiece(pieceNodes.get(piece.id), drag?.id === piece.id ? drag : piece);
  }

  function positionTokenOverlays({ button, indicators, conditions }) {
    if (!indicators && !conditions) return;
    const bounds = button.getBoundingClientRect();
    if (indicators) {
      indicators.style.marginTop = `${-bounds.height / 2}px`;
      indicators.style.setProperty("--token-indicator-width", `${bounds.width}px`);
    }
    if (conditions) {
      conditions.style.setProperty("--condition-token-width", `${bounds.width}px`);
      conditions.style.setProperty("--condition-token-height", `${bounds.height}px`);
    }
  }

  function placePiece(node, position) {
    place(node.button, position);
    if (node.indicators) {
      place(node.indicators, position);
    }
    if (node.conditions) place(node.conditions, position);
    positionTokenOverlays(node);
  }

  function renderTokenConditions(node, entries = []) {
    const key = JSON.stringify(entries.map(({ name, stacks }) => [name, stacks]));
    if (key === node.conditionKey) return;
    node.conditionKey = key;
    const byName = new Map();
    for (const { name, stacks } of entries) {
      const id = conditionKey(name);
      const previous = byName.get(id);
      byName.set(id, { name, stacks: stacks === undefined ? previous?.stacks : (previous?.stacks ?? 0) + stacks });
    }
    node.conditionDescription = Array.from(byName.values(), ({ name, stacks }) =>
      stacks === undefined ? name : `${name}, ${stacks} stacks`).join(", ");
    if (!byName.size) {
      node.conditions?.remove();
      node.conditions = undefined;
      if (!node.indicators) indicatorObserver.unobserve(node.button);
      return;
    }
    if (!node.conditions) {
      node.conditions = document.createElement("div");
      node.conditions.className = "board-token-conditions";
      node.conditions.setAttribute("aria-hidden", "true");
      node.indicatorParent.append(node.conditions);
      indicatorObserver.observe(node.button);
    }
    node.conditions.replaceChildren(...Array.from(byName.values(), ({ name, stacks }) => {
      const badge = document.createElement("span");
      badge.className = "board-token-condition";
      badge.append(createConditionIcon(name));
      if (stacks !== undefined) {
        const count = document.createElement("b");
        count.textContent = stacks;
        badge.append(count);
      }
      return badge;
    }));
  }

  function renderTokenIndicators(node, indicators, selected, interactive) {
    const visible = indicators?.map(indicator => selected || indicator?.max ? indicator : null);
    const key = JSON.stringify([selected, interactive, visible]);
    if (node.indicatorKey === key) return;
    node.indicatorKey = key;
    if (!visible?.some(Boolean)) {
      node.indicators?.remove();
      node.indicators = undefined;
      if (!node.conditions) indicatorObserver.unobserve(node.button);
      node.statDescription = "";
      return;
    }
    if (!node.indicators) {
      node.indicators = document.createElement("span");
      node.indicators.className = "board-token-indicators";
      node.indicators.dataset.indicatorPiece = node.button.dataset.piece;
      node.indicatorParent.append(node.indicators);
      indicatorObserver.observe(node.button);
    }
    node.indicators.classList.toggle("is-selected", selected);
    const circles = document.createElement("span");
    circles.className = "board-indicator-circles";
    const bars = document.createElement("span");
    bars.className = "board-indicator-bars";
    const createIndicator = (kind, index, text, label, editable) => {
      const control = document.createElement(editable ? "button" : "span");
      control.className = `board-indicator-${kind}`;
      control.dataset.indicatorSlot = index;
      control.textContent = text;
      if (editable) {
        control.type = "button";
        control.dataset.indicatorControl = kind;
        control.setAttribute("aria-label", label);
        control.title = label;
      } else control.setAttribute("aria-hidden", "true");
      return control;
    };
    const description = [];
    for (const [index, indicator] of visible.entries()) {
      if (!indicator) continue;
      const { stat, value, max, canAdjust } = indicator;
      const name = indicatorLabels[stat] ?? `Indicator ${index + 1}`;
      const overMax = max !== undefined && Number.isFinite(value) && value > max;
      const displayValue = Number.isFinite(value) && !Number.isInteger(value) ? formatDamageAmount(value) : value;
      const reading = max === undefined ? displayValue ?? "unavailable"
        : `${displayValue ?? "unavailable"} of ${max}${overMax ? ", over maximum" : ""}`;
      const editable = interactive && canAdjust;
      const label = `Edit ${name}, ${reading}`;
      if (selected) {
        const badge = createIndicator("badge", index, displayValue ?? "—", label, editable);
        badge.classList.toggle("is-over-max", overMax);
        circles.append(badge);
      }
      if (max !== undefined) {
        const bar = createIndicator("bar", index, `${value ?? "\u2014"}/${max}`, label, editable);
        bar.classList.toggle("is-over-max", overMax);
        bar.style.setProperty("--indicator-fill", `${clamp((value ?? 0) / max) * 100}%`);
        bars.append(bar);
      }
      description.push(`${name} ${reading}`);
    }
    const focused = node.indicators.contains(document.activeElement) ? document.activeElement : undefined;
    node.indicators.replaceChildren(...[circles, bars].filter(group => group.childElementCount));
    if (focused?.dataset.indicatorControl) indicatorControl({
      tokenId: node.button.dataset.piece, index: focused.dataset.indicatorSlot, kind: focused.dataset.indicatorControl,
    })?.focus({ preventScroll: true });
    node.statDescription = description.join(", ");
  }

  function indicatorControl({ tokenId, index, kind }) {
    return pieceNodes.get(tokenId)?.indicators?.querySelector(`[data-indicator-control="${kind}"][data-indicator-slot="${index}"]`);
  }

  function closeIndicatorValueEditor(restoreFocus = false) {
    const edit = indicatorEdit;
    indicatorEdit = undefined;
    indicatorValueEditor.hidden = true;
    if (restoreFocus && edit) indicatorControl(edit)?.focus();
  }

  function positionIndicatorValueEditor() {
    if (!indicatorEdit) return;
    const anchor = indicatorControl(indicatorEdit);
    const scene = currentScene();
    const reading = findPiece(scene, indicatorEdit.tokenId, "tokens")?.indicators?.[indicatorEdit.index];
    if (!anchor || indicatorEdit.sceneId !== scene?.id || reading?.stat !== indicatorEdit.stat) {
      closeIndicatorValueEditor();
      return;
    }
    const bounds = anchor.getBoundingClientRect();
    const width = indicatorValueEditor.offsetWidth;
    const height = indicatorValueEditor.offsetHeight;
    const x = Math.max(8, Math.min(bounds.left + (bounds.width - width) / 2, window.innerWidth - width - 8));
    const y = bounds.top - height - 6 >= 8 ? bounds.top - height - 6
      : Math.max(8, Math.min(bounds.bottom + 6, window.innerHeight - height - 8));
    indicatorValueEditor.style.left = `${x}px`;
    indicatorValueEditor.style.top = `${y}px`;
  }

  stage.addEventListener("click", event => {
    const control = event.target.closest("[data-indicator-control]");
    if (!control) return;
    const scene = currentScene();
    const tokenId = control.closest("[data-indicator-piece]").dataset.indicatorPiece;
    const index = Number(control.dataset.indicatorSlot);
    const reading = findPiece(scene, tokenId, "tokens")?.indicators?.[index];
    if (!reading?.canAdjust) return;
    indicatorEdit = { tokenId, index, kind: control.dataset.indicatorControl, stat: reading.stat, sceneId: scene.id,
      activeRevision: board.activeRevision };
    indicatorValueLabel.textContent = indicatorLabels[reading.stat] ?? `Indicator ${index + 1}`;
    indicatorValueInput.value = reading.value === null ? "" : reading.value < 0 ? `=${reading.value}` : String(reading.value);
    indicatorValueError.textContent = "";
    indicatorValueNotice.textContent = "";
    applyIndicatorValue.disabled = false;
    indicatorValueEditor.hidden = false;
    positionIndicatorValueEditor();
    indicatorValueInput.focus();
    indicatorValueInput.select();
  });
  indicatorValueEditor.addEventListener("keydown", event => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    closeIndicatorValueEditor(true);
  });
  document.addEventListener("pointerdown", event => {
    if (indicatorEdit && !indicatorValueEditor.contains(event.target)) closeIndicatorValueEditor();
  }, { signal: stream.signal });
  viewport.addEventListener("scroll", positionIndicatorValueEditor, { passive: true });
  indicatorValueEditor.addEventListener("submit", async event => {
    event.preventDefault();
    if (!indicatorEdit || applyIndicatorValue.disabled) return;
    const edit = indicatorEdit;
    const { sceneId, tokenId, index, activeRevision } = edit;
    applyIndicatorValue.disabled = true;
    indicatorValueError.textContent = "";
    indicatorValueNotice.textContent = "";
    try {
      const { value, cappedAtMax } = await request(`${endpoint}/scenes/${sceneId}/tokens/${tokenId}/indicator-value`, {
        body: { index, expression: indicatorValueInput.value, activeRevision },
      });
      if (indicatorEdit !== edit) return;
      if (cappedAtMax) {
        indicatorValueNotice.textContent = `Capped at the sheet maximum of ${value}.`;
        indicatorValueInput.value = value < 0 ? `=${value}` : String(value);
        indicatorValueInput.focus();
        indicatorValueInput.select();
        positionIndicatorValueEditor();
      } else closeIndicatorValueEditor(true);
    } catch (problem) {
      if (indicatorEdit === edit) {
        indicatorValueError.textContent = problem.message;
        positionIndicatorValueEditor();
      }
    } finally {
      if (indicatorEdit === edit) applyIndicatorValue.disabled = false;
    }
  });

  function edgeGeometry(scene, piece, resource) {
    if (!scene.grid?.enabled || scene.grid.alignment !== "edge") return {};
    const button = pieceNodes.get(piece.id)?.button;
    const bounds = stage.getBoundingClientRect();
    if (!button || !bounds.width || !bounds.height) return {};
    const width = piece.width ?? button.offsetWidth / bounds.width;
    const pixelWidth = width * bounds.width;
    const image = button.querySelector("img");
    const height = piece.height;
    const pixelHeight = height !== undefined ? height * bounds.height : resource === mapResource
      ? Math.max(24, image?.naturalWidth ? pixelWidth * image.naturalHeight / image.naturalWidth
        : button.getBoundingClientRect().height)
      : pixelWidth;
    const angle = (piece.rotation ?? 0) * Math.PI / 180;
    const cos = Math.abs(Math.cos(angle));
    const sin = Math.abs(Math.sin(angle));
    const footprint = {
      width: (pixelWidth * cos + pixelHeight * sin) / bounds.width,
      height: (pixelWidth * sin + pixelHeight * cos) / bounds.height,
    };
    return resource === "tokens" && !piece.width ? { width, footprint } : { footprint };
  }

  function renderPieces(scene) {
    const tokens = scene?.tokens ?? [];
    const images = scene?.mapImages ?? [];
    const visible = new Set([...tokens, ...images].map(piece => piece.id));
    for (const [id, node] of pieceNodes) {
      if (visible.has(id)) continue;
      node.dispose?.();
      node.button.remove();
      node.indicators?.remove();
      node.conditions?.remove();
      indicatorObserver.unobserve(node.button);
      pieceNodes.delete(id);
    }
    for (const [items, resource, selected] of [
      [images, mapResource, selectedMapId],
      [tokens, "tokens", selectedTokenId],
    ]) {
      const isMap = resource === mapResource;
      for (const [index, piece] of items.entries()) {
        const destination = pieceLayer(piece, resource);
        const aboveFog = destination === "tokens" && piece.isOwned && Boolean(scene.lighting?.enabled);
        const [targetLayer, indicatorParent] = destination === "map" ? [mapLayer, mapIndicatorLayer]
          : destination === "sea-master" ? [seaMasterPieces, seaMasterIndicators]
          : aboveFog ? [ownedLayer, ownedIndicatorLayer] : [layer, indicatorLayer];
        let node = pieceNodes.get(piece.id);
        if (!node) {
          const button = document.createElement("button");
          button.type = "button";
          button.className = isMap ? "board-map-piece" : "board-token";
          button.dataset.piece = piece.id;
          button.dataset.resource = resource;
          node = { button };
          pieceNodes.set(piece.id, node);
        }
        const { button } = node;
        if (button.parentNode !== targetLayer) {
          targetLayer.append(button);
          if (node.indicators) indicatorParent.append(node.indicators);
          if (node.conditions) indicatorParent.append(node.conditions);
        }
        node.indicatorParent = indicatorParent;
        button.style.zIndex = String(piece.stackOrder ?? index);
        const artwork = isMap ? piece.id : piece.image ?? null;
        if (node.artwork !== artwork) {
          node.dispose?.();
          node.artwork = artwork;
          button.replaceChildren();
          node.label = document.createElement("span");
          button.classList.remove("board-piece-has-artwork");
          if (artwork) {
            const path = piecePath(scene, piece, resource) + (isMap ? "/content" : "/image");
            const preview = document.createElement("img");
            button.append(preview);
            node.dispose = loadArtwork(path, preview, () => {
              button.classList.add("board-piece-has-artwork");
              node.label.hidden = isMap;
              renderImageHandles();
            });
          } else {
            node.dispose = undefined;
          }
          button.append(node.label);
        }
        node.label.textContent = piece.label;
        if (!isMap) {
          renderTokenIndicators(node, piece.indicators, !targetLayer.inert && piece.id === selected, !targetLayer.inert);
          renderTokenConditions(node, piece.conditions);
        }
        button.setAttribute("aria-label", [
          piece.label, piece.locked ? "Locked in place" : "", node.statDescription, node.conditionDescription,
        ].filter(Boolean).join(", "));
        if (canOpenPieceMenu(piece, resource)) {
          button.setAttribute("aria-haspopup", "menu");
          button.setAttribute("aria-keyshortcuts", board.isSeaMaster ? "Shift+F10 Delete" : "Shift+F10");
          button.title = `${piece.label} · Right-click for options`;
        } else {
          button.removeAttribute("aria-haspopup");
          if (board.isSeaMaster) button.setAttribute("aria-keyshortcuts", "Delete");
          else button.removeAttribute("aria-keyshortcuts");
          button.title = piece.label;
        }
        button.dataset.movable = String(piece.canMove && !piece.locked);
        button.setAttribute("aria-pressed", String(piece.id === selected));
        if (node.statDescription) button.title += "\n" + node.statDescription;
        if (node.conditionDescription) button.title += "\n" + node.conditionDescription;
        const preview = drag?.id === piece.id ? drag :
          transforming?.id === piece.id ? transforming.values : pendingMoves.get(piece.id);
        drawPiece(button, preview ? { ...piece, ...preview } : piece);
      }
    }
    renderTurnHighlight(scene);
  }

  function renderMapInspector() {
    const piece = selectedBoardPiece().piece;
    mapInfo.hidden = !piece;
    find("[data-map-piece-hint]").hidden = Boolean(piece);
    if (!piece) return;
    find("[data-map-piece-name]").textContent = piece.label;
  }

  function selectedArtwork() {
    const scene = currentScene();
    const { piece, resource } = selectedBoardPiece();
    if (!selectedLayer || selectedLayer === "lighting" || !piece?.canMove || piece.locked) return;
    const button = pieceNodes.get(piece.id)?.button;
    if (!button || (resource === mapResource && button.querySelector("img")?.hidden !== false)) return;
    return { scene, piece, resource, button };
  }

  function renderImageHandles() {
    const artwork = selectedArtwork();
    const button = artwork?.button;
    if (observedArtwork !== button) {
      artworkObserver.disconnect();
      observedArtwork = button;
      if (button) artworkObserver.observe(button);
    }
    imageHandles.hidden = !artwork;
    imageHandles.classList.toggle("is-above-fog", Boolean(button && ownedLayer.contains(button)));
    if (!button) return;
    imageHandles.style.left = button.style.left;
    imageHandles.style.top = button.style.top;
    imageHandles.style.rotate = button.style.rotate;
    imageHandles.style.width = `${button.offsetWidth}px`;
    imageHandles.style.height = `${button.offsetHeight}px`;
  }

  function closeTokenEditor(editor, restoreFocus = false) {
    tokenEditor = undefined;
    closeBoardWindow(editor, restoreFocus);
  }

  function renderIndicatorEditor(editor, token) {
    const { indicatorForm, indicatorFields } = editor;
    const scope = indicatorForm.elements.scope;
    scope.options[1].disabled = !token.link;
    if (!token.link) scope.value = "token";
    const shared = scope.value === "sheet";
    const settings = shared ? token.sharedIndicators : token.tokenIndicators;
    const key = JSON.stringify([scope.value, Boolean(token.link), settings]);
    if (editor.indicatorKey !== key && !editor.indicatorsDirty) {
      editor.indicatorKey = key;
      for (const [index, { stat, value, max }] of indicatorFields.entries()) {
        const indicator = settings ? settings[index] : shared || !token.link ? null : "inherit";
        stat.options[0].disabled = shared || !token.link;
        stat.value = indicator === "inherit" ? (token.link ? "inherit" : "") : indicator ? indicator.stat ?? "custom" : "";
        value.value = indicator?.value ?? "";
        max.value = indicator?.max ?? "";
      }
    }
    updateIndicatorFields(editor, token);
  }

  function updateIndicatorFields(editor, token) {
    for (const { stat, value, max } of editor.indicatorFields) {
      const linked = Boolean(token.link) && Object.hasOwn(indicatorLabels, stat.value);
      const enabled = stat.value !== "" && stat.value !== "inherit";
      value.disabled = max.disabled = !enabled;
      value.required = enabled && !linked;
      value.placeholder = linked ? "Sheet value" : "Value";
      const autoMax = linked ? token.indicatorMaxima?.[stat.value] : undefined;
      max.placeholder = Number.isFinite(autoMax) && autoMax > 0 ? `${autoMax} (auto)` : "Max";
    }
  }

  function setupIndicatorEditor(editor, sceneId, tokenId) {
    const form = editor.content.querySelector(".board-token-indicators-form");
    const container = form.querySelector("[data-indicator-fields]");
    editor.indicatorForm = form;
    editor.indicatorFields = Array.from({ length: indicatorCount }, (_, index) => {
      const row = document.createElement("div");
      row.className = "board-indicator-row";
      row.dataset.indicatorSlot = index;
      const stat = document.createElement("select");
      stat.setAttribute("aria-label", `Indicator ${index + 1} stat`);
      stat.append(new Option("Use shared settings", "inherit"), new Option("Hidden", ""),
        new Option("Custom", "custom"),
        ...Object.entries(indicatorLabels).map(([key, name]) => new Option(name, key)));
      const value = document.createElement("input");
      value.type = "number";
      value.min = -99999;
      value.max = 99999;
      value.step = "any";
      value.setAttribute("aria-label", `Indicator ${index + 1} custom value`);
      const max = document.createElement("input");
      max.type = "number";
      max.min = 0;
      max.max = 99999;
      max.step = "any";
      max.setAttribute("aria-label", `Indicator ${index + 1} maximum`);
      const slot = document.createElement("span");
      slot.textContent = index + 1;
      slot.setAttribute("aria-hidden", "true");
      row.append(slot, stat, value, max);
      container.append(row);
      return { stat, value, max };
    });
    const editedToken = () => findPiece(board?.scenes.find(scene => scene.id === sceneId), tokenId, "tokens");
    form.elements.scope.addEventListener("change", () => {
      editor.indicatorsDirty = false;
      renderIndicatorEditor(editor, editedToken());
    });
    container.addEventListener("input", () => {
      editor.indicatorsDirty = true;
      updateIndicatorFields(editor, editedToken());
    });
    form.addEventListener("submit", event => {
      event.preventDefault();
      const indicators = editor.indicatorFields.map(({ stat, value, max }) => {
        if (!stat.value) return null;
        if (stat.value === "inherit") return "inherit";
        return {
          stat: stat.value === "custom" ? undefined : stat.value,
          value: value.value === "" ? undefined : value.valueAsNumber,
          max: max.value === "" ? undefined : max.valueAsNumber,
        };
      });
      action(async () => {
        await request(`${endpoint}/scenes/${sceneId}/tokens/${tokenId}/indicators`, {
          body: { scope: form.elements.scope.value, indicators },
        });
        editor.indicatorsDirty = false;
        editor.indicatorKey = undefined;
      }, event.submitter);
    });
  }

  function renderTokenEditor() {
    if (!tokenEditor) return;
    const editor = tokenEditor;
    const scene = board?.scenes.find(scene => scene.id === editor.sceneId);
    const token = findPiece(scene, editor.tokenId, "tokens");
    const editable = scene?.carriedTokens?.find(piece => piece.id === editor.tokenId) ??
      (board?.isSeaMaster ? token : undefined);
    if (!editable) {
      closeTokenEditor(editor, editor.panel.contains(document.activeElement));
      return;
    }
    editor.title.textContent = `Edit ${editable.label}`;
    const unit = scene.scale?.unit ?? defaultSceneScale.unit;
    editor.lightForm.querySelector("[data-token-light-unit]").textContent = unit;
    if (editor.savedRadius !== editable.lightRadius) {
      editor.savedRadius = editable.lightRadius;
      editor.lightForm.elements.radius.value = editable.lightRadius;
    }
    const fade = editable.lightFade ?? 0;
    if (editor.savedFade !== fade) {
      editor.savedFade = fade;
      editor.lightForm.elements.fade.value = fade;
      editor.lightForm.querySelector("[data-token-light-fade-value]").value = fade + "%";
    }
    if (!board.isSeaMaster || !token) return;
    const savedLabel = token.customLabel ?? "";
    if (editor.input.value === editor.savedLabel) editor.input.value = savedLabel;
    editor.savedLabel = savedLabel;
    editor.input.placeholder = token.defaultLabel;
    editor.defaults.hidden = !token.link;
    editor.clearDefaults.hidden = !token.hasTokenDefaults;
    renderIndicatorEditor(editor, token);
    editor.visionForm.querySelector("[data-token-vision-unit]").textContent = unit;
    const visionKey = JSON.stringify(token.vision);
    if (editor.visionKey !== visionKey) {
      editor.visionKey = visionKey;
      editor.visionForm.elements.normal.value = token.vision.normal ?? "";
      editor.visionForm.elements.night.value = token.vision.night;
    }
    const key = JSON.stringify([board.players, token.controllers, token.ownerId, token.visionPlayers]);
    if (key === editor.permissionsKey) return;
    editor.permissionsKey = key;
    const playerList = editor.content.querySelector("[data-token-players]");
    const visionList = editor.content.querySelector("[data-token-vision-players]");
    editor.content.querySelector("[data-token-no-players]").hidden = Boolean(board.players.length);
    editor.content.querySelector("[data-token-no-vision-players]").hidden = Boolean(board.players.length);
    playerList.replaceChildren();
    visionList.replaceChildren();
    for (const player of board.players ?? []) {
      const label = document.createElement("label");
      const checkbox = document.createElement("input");
      checkbox.type = "checkbox";
      const ownsCharacter = player.id === token.ownerId;
      checkbox.checked = ownsCharacter || token.controllers.includes(player.id);
      checkbox.disabled = ownsCharacter;
      checkbox.addEventListener("change", () => {
        const canMove = checkbox.checked;
        action(async () => {
          try {
            await request(`${piecePath(scene, token, "tokens")}/control`, { body: { playerId: player.id, canMove } });
          } catch (problem) {
            checkbox.checked = !canMove;
            throw problem;
          }
        }, checkbox);
      });
      label.append(checkbox, ownsCharacter ? `${player.name} (character owner)` : player.name);
      playerList.append(label);
      const visionLabel = document.createElement("label");
      const vision = document.createElement("input");
      vision.type = "checkbox";
      vision.checked = token.visionPlayers.includes(player.id);
      vision.addEventListener("change", () => {
        const canSee = vision.checked;
        action(async () => {
          try {
            await request(piecePath(scene, token, "tokens") + "/vision", { body: { playerId: player.id, canSee } });
          } catch (problem) {
            vision.checked = !canSee;
            throw problem;
          }
        }, vision);
      });
      visionLabel.append(vision, player.name);
      visionList.append(visionLabel);
    }
  }

  function openTokenEditor(scene, token, opener) {
    if (tokenEditor && (tokenEditor.sceneId !== scene.id || tokenEditor.tokenId !== token.id)) {
      closeTokenEditor(tokenEditor);
    }
    if (!tokenEditor) {
      const editor = createBoardWindow("token-editor", 0, closeTokenEditor, "board-token-editor");
      editor.content.append(tokenEditorTemplate.content.cloneNode(true));
      for (const setting of editor.content.querySelectorAll("[data-gm-token-setting]")) setting.hidden = !board.isSeaMaster;
      const form = editor.content.querySelector("form");
      editor.input = form.elements.label;
      editor.savedLabel = "";
      editor.sceneId = scene.id;
      editor.tokenId = token.id;
      editor.lightForm = editor.content.querySelector("[data-token-light]");
      const { radius, fade } = editor.lightForm.elements;
      radius.max = maxVisionRange;
      fade.addEventListener("input", () => {
        editor.lightForm.querySelector("[data-token-light-fade-value]").value = fade.value + "%";
      });
      editor.lightForm.addEventListener("submit", event => {
        event.preventDefault();
        action(() => request(piecePath(scene, token, "tokens") + "/light", {
          body: { radius: radius.valueAsNumber, fade: fade.valueAsNumber, activeRevision: board.activeRevision },
        }), event.submitter);
      });
      editor.visionForm = editor.content.querySelector("[data-token-vision-ranges]");
      const { normal, night } = editor.visionForm.elements;
      normal.max = night.max = maxVisionRange;
      editor.visionForm.addEventListener("submit", event => {
        event.preventDefault();
        action(() => request(piecePath(scene, token, "tokens") + "/vision-ranges", {
          body: { normal: normal.value === "" ? null : normal.valueAsNumber, night: night.valueAsNumber },
        }), event.submitter);
      });
      editor.defaults = editor.content.querySelector("[data-token-defaults]");
      const defaultsPath = piecePath(scene, token, "tokens") + "/defaults";
      const status = editor.defaults.querySelector("[data-token-defaults-status]");
      const saveDefaults = editor.defaults.querySelector("[data-save-token-defaults]");
      editor.clearDefaults = editor.defaults.querySelector("[data-clear-token-defaults]");
      saveDefaults.addEventListener("click", () => action(async () => {
        status.textContent = "";
        await request(defaultsPath, { body: {} });
        status.textContent = "Defaults saved for future tokens.";
      }, saveDefaults));
      editor.clearDefaults.addEventListener("click", () => action(async () => {
        status.textContent = "";
        await request(defaultsPath, { method: "DELETE" });
        status.textContent = "Defaults cleared.";
        saveDefaults.focus();
      }, editor.clearDefaults));
      setupIndicatorEditor(editor, scene.id, token.id);
      form.addEventListener("submit", event => {
        event.preventDefault();
        action(() => request(piecePath(scene, token, "tokens") + "/rename", { body: { label: editor.input.value } }),
          event.submitter);
      });
      tokenEditor = editor;
    }
    tokenEditor.opener = opener;
    renderTokenEditor();
    setSheetMinimized(tokenEditor, false);
    raiseSheet(tokenEditor);
    (board.isSeaMaster ? tokenEditor.input : tokenEditor.lightForm.elements.radius).focus();
  }

  function showSidebar(visible) {
    const opening = sidebar.hidden && visible;
    const center = cameraCenter();
    sidebar.hidden = !visible;
    if (!visible) clearTurnHighlight();
    if (center) centerCamera(center);
    panelToggle.textContent = visible ? "Hide Panel" : "Show Panel";
    panelToggle.setAttribute("aria-expanded", String(visible));
    if (opening && !chatHistory.closest("[role=tabpanel]").hidden) chatHistory.scrollTop = chatHistory.scrollHeight;
  }

  function selectSidebarTab(selected) {
    for (const tab of sidebarTabs) {
      const active = tab === selected;
      tab.setAttribute("aria-selected", String(active));
      tab.tabIndex = active ? 0 : -1;
      find("#" + tab.getAttribute("aria-controls")).hidden = !active;
    }
    if (selected.id === "board-chat-tab") chatHistory.scrollTop = chatHistory.scrollHeight;
    if (selected === turnTab) turnList.querySelector('[aria-current="step"]')?.scrollIntoView({ block: "nearest" });
    else clearTurnHighlight();
    if (selected === compendiumTab) void loadBoardCompendium();
  }

  function loadBoardCompendium() {
    if (boardCompendium || stream.signal.aborted) return Promise.resolve(boardCompendium);
    return compendiumLoading ??= initializeBoardCompendium();
  }

  async function initializeBoardCompendium() {
    compendiumRetry.hidden = true;
    compendiumStatus.hidden = false;
    compendiumStatus.textContent = "Loading compendium…";
    try {
      const { configuration, active } = await request("/preview/compendium", { signal: stream.signal });
      if (stream.signal.aborted) return;
      boardCompendium = mountBoardCompendium(compendiumPanel, configuration, active.key, section =>
        request(endpoint + "/chat/compendium", { body: section, signal: stream.signal }));
      compendiumStatus.hidden = true;
      return boardCompendium;
    } catch (problem) {
      if (stream.signal.aborted) return;
      compendiumStatus.textContent = problem.message || "Could not load the compendium.";
      compendiumRetry.hidden = false;
    } finally {
      compendiumLoading = undefined;
    }
  }
  compendiumRetry.addEventListener("click", loadBoardCompendium, { signal: stream.signal });

  function renderTurnHighlight(scene = currentScene()) {
    const id = hoveredTurnId ?? focusedTurnId;
    const entry = id && scene?.turnOrder?.entries.find(turn => turn.id === id);
    const highlighted = new Set(entry?.tokenIds);
    for (const [tokenId, { button }] of pieceNodes) {
      if (button.dataset.resource === "tokens") button.classList.toggle("is-turn-highlighted", highlighted.has(tokenId));
    }
  }

  function clearTurnHighlight() {
    hoveredTurnId = focusedTurnId = undefined;
    renderTurnHighlight();
  }

  function openTurnEditor(scene, entry, index) {
    editingTurn = { sceneId: scene.id, id: entry.id };
    const { position, value } = turnEditForm.elements;
    position.value = "";
    position.max = scene.turnOrder.entries.length;
    value.value = entry.value;
    turnEdit.querySelector("[data-turn-edit-name]").textContent = `${entry.title} · Position ${index + 1}`;
    turnEditError.textContent = "";
    turnEditForm.querySelector('[type="submit"]').disabled = false;
    turnEdit.showModal();
  }

  function renderTurnOrder(scene) {
    const order = scene?.turnOrder;
    const count = order?.entries.length ?? 0;
    if (turnEdit.open) {
      if (!board?.isSeaMaster || editingTurn.sceneId !== scene?.id || !order?.entries.some(entry => entry.id === editingTurn.id)) {
        turnEdit.close();
      } else turnEditForm.elements.position.max = count;
    }
    turnControls.hidden = !scene || !board?.isSeaMaster;
    for (const button of turnDirections) button.disabled = count < 2;
    find("[data-turn-order-status]").textContent = count ? `${count} ${count === 1 ? "turn" : "turns"}`
      : scene ? "No turns yet. Add initiative from a sheet preview." : "Open a scene to see its turn order.";
    const key = JSON.stringify([scene?.id, order?.activeId,
      order?.entries.map(({ tokenIds, ...entry }) => [entry, Boolean(tokenIds)])]);
    if (key === renderedTurnOrder) return;
    const activeChanged = renderedActiveTurn !== order?.activeId;
    renderedActiveTurn = order?.activeId;
    renderedTurnOrder = key;
    const focused = document.activeElement?.dataset?.turnName;
    turnList.replaceChildren(...(order?.entries ?? []).map((entry, index) => {
      const row = document.createElement("li");
      row.className = "board-turn-entry";
      if (entry.id === order.activeId) row.setAttribute("aria-current", "step");
      const title = document.createElement("span");
      title.textContent = entry.title;
      if (entry.tokenIds) {
        title.dataset.turnName = entry.id;
        title.tabIndex = 0;
      }
      const value = document.createElement("strong");
      value.textContent = entry.value;
      row.append(title, value);
      const controls = document.createElement("div");
      controls.className = "board-turn-entry-actions";
      if (board.isSeaMaster) {
        const edit = document.createElement("button");
        edit.type = "button";
        edit.className = "board-button";
        edit.dataset.editTurn = entry.id;
        edit.textContent = "Edit";
        edit.setAttribute("aria-label", `Edit turn for ${entry.title}`);
        edit.setAttribute("aria-haspopup", "dialog");
        edit.addEventListener("click", () => openTurnEditor(scene, entry, index));
        controls.append(edit);
      }
      if (entry.canRemove) {
        const remove = document.createElement("button");
        remove.type = "button";
        remove.className = "board-button";
        remove.textContent = "Remove";
        remove.setAttribute("aria-label", `Remove ${entry.title} from turn order`);
        remove.addEventListener("click", () => action(async () => {
          await request(scenePath(scene) + "/turn-order/" + entry.id, { method: "DELETE" });
          if (document.activeElement === remove || document.activeElement === document.body) turnList.focus({ preventScroll: true });
        }, remove));
        controls.append(remove);
      }
      if (controls.childElementCount) row.append(controls);
      return row;
    }));
    const names = [...turnList.querySelectorAll("[data-turn-name]")];
    hoveredTurnId = names.find(name => name.matches(":hover"))?.dataset.turnName;
    focusedTurnId = undefined;
    if (focused) names.find(name => name.dataset.turnName === focused)?.focus({ preventScroll: true });
    if (activeChanged && turnTab.getAttribute("aria-selected") === "true") {
      turnList.querySelector('[aria-current="step"]')?.scrollIntoView({ block: "nearest" });
    }
  }

  function renderTools(scene) {
    const isSeaMaster = Boolean(board?.isSeaMaster);
    const mapSelected = Boolean(scene && isSeaMaster && selectedLayer === "map");
    const lightingSelected = Boolean(scene && isSeaMaster && selectedLayer === "lighting");
    const seaMasterSelected = Boolean(scene && isSeaMaster && selectedLayer === "sea-master");
    layerSwitch.hidden = !isSeaMaster;
    placeLightTool.hidden = placeLightTool.disabled = !lightingSelected;
    doorTool.hidden = doorTool.disabled = !lightingSelected;
    diceToggle.disabled = !board;
    if (!board) setDiceOpen(false);
    for (const button of layerButtons) {
      button.disabled = !scene || !isSeaMaster;
      button.setAttribute("aria-pressed", String(button.dataset.layer === (selectedLayer ?? "tokens")));
    }
    if (!scene || !isSeaMaster || openLayerMenu !== selectedLayer) openLayerMenu = undefined;
    renderLayerMenu();
    find("[data-sea-master-tools]").hidden = !seaMasterSelected;
    find("[data-measure-options] [name=audience]").closest("label").hidden = seaMasterSelected;
    seaMasterLayer.hidden = !isSeaMaster;
    const opacity = seaMasterOpacityPreview?.sceneId === scene?.id
      ? seaMasterOpacityPreview?.value : scene?.seaMasterOpacity;
    renderSeaMasterOpacity(opacity ?? defaultSeaMasterOpacity);
    lightingTools.hidden = !lightingSelected;
    lightingEnabled.checked = Boolean(scene?.lighting?.enabled);
    environmentDarkness.value = environmentLevel(scene);
    find("[data-environment-darkness-value]").value = environmentDarkness.value + "%";
    find("[data-lighting-hint]").textContent = lightPlacement ? "Click the board to place a light."
      : "Use Draw for walls and Door for openings. Select a light to move or resize it, or press Delete to remove it.";
    find("[data-map-tools]").hidden = !mapSelected;
    layer.inert = mapSelected || lightingSelected || seaMasterSelected;
    ownedLayer.inert = layer.inert;
    mapLayer.inert = !mapSelected;
    seaMasterPieces.inert = !seaMasterSelected;
    root.classList.toggle("board-map-layer-selected", mapSelected);
    root.classList.toggle("board-lighting-layer-selected", lightingSelected);
    viewport.classList.toggle("is-editing-lighting", lightingSelected && Boolean(lightPlacement));
    selectTool.disabled = panTool.disabled = !scene;
    syncPointerTools();
    if (drag && pieceLayer(findPiece(scene, drag.id, drag.resource), drag.resource) !== (selectedLayer ?? "tokens")) drag = undefined;
  }

  function renderLayerMenu() {
    layersTools.hidden = !openLayerMenu;
    for (const button of layerButtons) {
      if (button.hasAttribute("aria-expanded")) button.setAttribute("aria-expanded", String(button.dataset.layer === openLayerMenu));
    }
  }

  function closeLayerMenu() {
    openLayerMenu = undefined;
    renderLayerMenu();
  }

  function renderSeaMasterOpacity(value) {
    seaMasterOpacity.value = value;
    seaMasterOpacityValue.value = value + "%";
    seaMasterLayer.style.setProperty("--board-sea-master-opacity", value / 100);
  }

  function renderDoorControls(scene, view) {
    const doors = scene?.lighting?.doors ?? [];
    const ids = new Set(doors.map(door => door.id));
    const editing = board?.isSeaMaster && selectedLayer === "lighting";
    doorControls.inert = ["map", "sea-master"].includes(selectedLayer) ||
      viewport.matches(".is-pan-tool, .is-drawing, .is-measuring, .is-editing-lighting");
    for (const [id, button] of doorNodes) {
      if (ids.has(id)) continue;
      button.remove();
      doorNodes.delete(id);
    }
    for (const door of doors) {
      let button = doorNodes.get(door.id);
      if (!button) {
        button = document.createElement("button");
        button.type = "button";
        button.className = "board-door-control";
        button.dataset.boardDoor = door.id;
        doorNodes.set(door.id, button);
        doorControls.append(button);
      }
      const point = board.isSeaMaster ? visibleDoorPoint(door.points, { enabled: false }) : visibleDoorPoint(door.points, view);
      button.hidden = !point || (door.secret && !editing);
      if (point) place(button, point);
      button.classList.toggle("is-open", door.open);
      button.classList.toggle("is-secret", Boolean(door.secret));
      button.classList.toggle("is-locked", door.locked);
      const doorName = `${door.secret ? "secret " : ""}${door.locked ? "locked " : ""}door`;
      const label = editing ? `Select ${doorName}`
        : !board.isSeaMaster && door.locked ? `Locked door (${door.open ? "open" : "closed"})`
        : `${door.open ? "Close" : "Open"} ${doorName}`;
      button.title = editing ? label + ". Press Delete to remove the selected door." : label;
      if (editing) button.setAttribute("aria-keyshortcuts", "Delete");
      else button.removeAttribute("aria-keyshortcuts");
      button.setAttribute("aria-label", label);
      button.setAttribute("aria-disabled", String((!board.isSeaMaster && door.locked) || pendingDoors.has(door.id)));
    }
  }

  doorControls.addEventListener("click", event => {
    const button = event.target.closest("[data-board-door]");
    if (!button || button.hidden || doorControls.inert || button.getAttribute("aria-disabled") === "true") return;
    const scene = currentScene();
    const door = scene?.lighting?.doors?.find(item => item.id === button.dataset.boardDoor);
    if (!door) return;
    if (board.isSeaMaster && selectedLayer === "lighting") {
      drawing.select(door.id);
      return;
    }
    pendingDoors.add(door.id);
    button.setAttribute("aria-disabled", "true");
    action(async () => {
      try {
        await request(`${scenePath(scene)}/drawings/${door.id}/door`, {
          body: { open: !door.open, revision: door.revision, activeRevision: board.activeRevision },
        });
      } finally {
        pendingDoors.delete(door.id);
      }
    });
  });

  function renderLighting(scene) {
    const enabled = Boolean(scene?.lighting?.enabled);
    const opacity = board?.isSeaMaster ? darkness.valueAsNumber / 100 : 1;
    const walls = lightingWalls(scene);
    const tokens = (scene?.tokens ?? []).map(token => {
      const preview = drag?.id === token.id ? drag :
        transforming?.id === token.id ? transforming.values : pendingMoves.get(token.id);
      return preview ? { ...token, ...preview } : token;
    });
    const currentTokens = new Map(tokens.map(token => [token.id, token]));
    const selected = currentTokens.get(selectedTokenId);
    const sources = selected?.canSeeFrom ? [selected]
      : (scene?.lighting?.visionSources ?? []).map(source => currentTokens.get(source.id) ?? source);
    const lights = [...(scene?.lighting?.lights ?? []), ...(scene?.lighting?.tokenLights ?? []).map(light => {
      const token = currentTokens.get(light.tokenId);
      return token ? { ...light, x: token.x, y: token.y } : light;
    })];
    const lightingScene = enabled ? { ...scene, lighting: { ...scene.lighting, darkness: environmentLevel(scene) } } : scene;
    lighting.render({ enabled, opacity, walls, sources, lights, scene: lightingScene });
    renderDoorControls(scene, { enabled, walls, sources, lights, scene: lightingScene });
    for (const token of tokens) {
      const node = pieceNodes.get(token.id);
      if (!node) continue;
      const hidden = pieceLayer(token, "tokens") === "tokens" && enabled && opacity === 1 &&
        !token.isOwned && !canSeeInLighting(walls, sources, lights, token, lightingScene);
      node.button.hidden = hidden;
      if (node.indicators) node.indicators.hidden = hidden;
      if (node.conditions) node.conditions.hidden = hidden;
    }
  }

  function environmentLevel(scene) {
    return environmentPreview && environmentPreview.sceneId === scene?.id ? environmentPreview.value : scene?.lighting?.darkness ?? 0;
  }

  function renderGrid(scene) {
    const grid = scene?.grid ?? defaultGrid;
    if (!gridToggle.disabled) gridToggle.checked = grid.enabled;
    gridOverlay.hidden = !grid.enabled;
    if (grid.enabled) gridOverlay.style.backgroundSize = `${100 / grid.columns}% ${100 / grid.rows}%`;
    const sizeKey = `${scene?.id}:${grid.columns}:${grid.rows}:${grid.alignment}`;
    if (sizeKey !== gridSizeKey) {
      gridSizeKey = sizeKey;
      gridColumns.value = grid.columns;
      gridRows.value = grid.rows;
      gridAlignment.value = grid.alignment ?? "center";
    }
  }

  function renderSceneColors(scene) {
    const colors = { ...defaultSceneColors, ...scene?.colors };
    const sceneChanged = scene?.id !== colorSceneId;
    for (const [name, color] of Object.entries(colors)) {
      const input = colorsForm.elements[name];
      if (sceneChanged || input.value === shownColors[name]) input.value = color;
      if (sceneChanged || shownColors[name] !== color) stage.style.setProperty(`--board-${name}-color`, color);
    }
    colorSceneId = scene?.id;
    shownColors = colors;
  }

  function renderSceneScale(scene) {
    const { distance, unit } = scene?.scale ?? defaultSceneScale;
    const key = JSON.stringify([scene?.id, distance, unit]);
    if (key === sceneScaleKey) return;
    sceneScaleKey = key;
    scaleForm.elements.distance.value = distance;
    scaleForm.elements.unit.value = unit;
  }

  function renderScenes(scene) {
    const isSeaMaster = Boolean(board?.isSeaMaster);
    const options = board?.sceneOptions ?? [];
    const defaultId = board?.defaultSceneId;
    const assignedId = board?.assignedSceneId;
    const view = options.find(item => item.id === scene?.id);
    const visible = isSeaMaster || options.length > 0;
    find("[data-board-scene-title]").hidden = !visible;
    sceneMenu.hidden = !visible;
    if (!visible) sceneMenu.open = false;
    find("[data-board-scene-state]").textContent = !view ? "" : view.id === defaultId ? "Active scene"
      : view.id === assignedId ? "Assigned scene" : view.playerAccess ? "Open to players" : "Private preparation";
    find("[data-scene-menu-label]").textContent = scene?.name ?? "Scenes";
    find("[data-current-scene-tools]").hidden = !options.length;
    find("[data-create-scene]").hidden = !isSeaMaster;
    activate.hidden = !isSeaMaster;
    activate.disabled = !scene || scene.id === defaultId;
    const signature = JSON.stringify([isSeaMaster, defaultId, assignedId, options]);
    if (sceneChoices.dataset.scenes !== signature) {
      sceneChoices.replaceChildren(...options.map(item => {
        const row = document.createElement("li");
        row.dataset.sceneDrop = item.id;
        const button = document.createElement("button");
        button.type = "button";
        button.className = "board-button";
        button.dataset.sceneId = item.id;
        button.textContent = item.name;
        const labels = [item.id === defaultId && "Active", item.id === assignedId && "Assigned",
          item.playerAccess && "Open"].filter(Boolean);
        if (labels.length) {
          const status = document.createElement("small");
          status.textContent = labels.join(" · ");
          button.append(status);
        }
        row.append(button);
        if (isSeaMaster) {
          const gear = document.createElement("button");
          gear.type = "button";
          gear.className = "board-button board-scene-gear";
          gear.dataset.sceneSettingsId = item.id;
          gear.textContent = "⚙";
          gear.title = `Settings for ${item.name}`;
          gear.setAttribute("aria-label", gear.title);
          row.append(gear);
        }
        return row;
      }));
      sceneChoices.dataset.scenes = signature;
    }
    for (const button of sceneChoices.querySelectorAll("[data-scene-id]")) {
      if (button.dataset.sceneId === scene?.id) button.setAttribute("aria-current", "true");
      else button.removeAttribute("aria-current");
    }
  }

  function renderChat() {
    chatInput.disabled = !board;
    sendChat.disabled = !board || chatSending || !chatInput.value.trim();
    historyControl.hidden = !board?.hasChatHistory;
    if (!board && chatArchive.open) chatArchive.close();
    const messages = board?.chat ?? [];
    const version = messages.map(message => message.id + (message.damageRoll ? ":damage" : "")).join(",");
    if (version === chatVersion) {
      updateDamageButtons();
      return;
    }
    chatVersion = version;
    const follow = chatHistory.scrollHeight - chatHistory.scrollTop - chatHistory.clientHeight < 48;
    const retained = new Set(messages.map(message => message.id));
    for (const child of [...chatMessages.children]) {
      if (!retained.has(child.dataset.message)) child.remove();
    }
    const onScreen = new Map([...chatMessages.children].map(child => [child.dataset.message, child]));
    const added = document.createDocumentFragment();
    for (const message of messages) {
      const existing = onScreen.get(message.id);
      if (existing) {
        updateChatDamage(existing, message);
        continue;
      }
      added.append(renderChatMessage(message));
    }
    chatMessages.append(added);
    updateDamageButtons();
    find("[data-chat-empty]").hidden = Boolean(messages.length);
    if (follow) chatHistory.scrollTop = chatHistory.scrollHeight;
  }

  function renderChatMessage(message) {
    const item = document.createElement("li");
    item.dataset.message = message.id;
    const meta = document.createElement("div");
    meta.className = "board-message-meta";
    const sender = document.createElement("strong");
    sender.textContent = message.type === "message" && message.audience === "secret"
      ? `Whisper from ${message.sender}` : message.sender;
    const time = document.createElement("time");
    time.dateTime = message.createdAt;
    time.textContent = chatTime.format(new Date(message.createdAt));
    meta.append(sender, time);
    item.append(meta);
    if (message.type === "roll") item.append(renderChatRoll(message));
    else if (message.type === "ability" || message.type === "condition") item.append(renderChatSheetCard(message));
    else if (message.type === "compendium") item.append(renderChatCompendium(message.section));
    else if (message.type === "damage-taken") item.append(renderChatDamageTaken(message));
    else {
      const text = document.createElement("p");
      text.textContent = message.text;
      item.append(text);
    }
    return item;
  }

  function renderChatCompendium(section) {
    const card = document.createElement("div");
    card.className = "board-chat-card";
    const title = document.createElement("strong");
    title.textContent = section.title;
    const detail = document.createElement("p");
    detail.className = "board-chat-card-detail";
    detail.textContent = section.trail ? `Compendium · ${section.trail}` : "Compendium";
    card.append(title, detail);
    if (section.excerpt) {
      const excerpt = document.createElement("p");
      excerpt.textContent = section.excerpt;
      card.append(excerpt);
    }
    const open = document.createElement("button");
    open.type = "button";
    open.className = "board-button";
    open.textContent = "Open in Compendium";
    open.addEventListener("click", async () => {
      if (chatArchive.open) chatArchive.close();
      showSidebar(true);
      selectSidebarTab(compendiumTab);
      const compendium = await loadBoardCompendium();
      if (!compendium || stream.signal.aborted) return;
      const found = compendium.openSection(section);
      compendiumStatus.hidden = found;
      if (!found) {
        compendiumStatus.textContent = "This compendium section is no longer available.";
        compendiumStatus.scrollIntoView({ block: "nearest" });
      }
    });
    card.append(open);
    return card;
  }

  function updateChatDamage(item, message) {
    if (!message.damageRoll || item.querySelector(".board-chat-damage")) return;
    item.querySelector("[data-roll-damage]")?.remove();
    item.querySelector(".board-chat-roll").append(renderChatDamage(message));
  }

  async function loadChatHistory() {
    const session = archiveSession;
    if (!session || session.loading) return;
    const firstPage = !session.before;
    archiveOlder.disabled = session.loading = true;
    archiveStatus.textContent = "Loading chat history…";
    try {
      const path = endpoint + "/chat/history" + (session.before ? "/" + encodeURIComponent(session.before) : "");
      const { messages, hasMore } = await request(path, { signal: stream.signal });
      if (session !== archiveSession || !chatArchive.open) return;
      const oldHeight = archiveScroll.scrollHeight;
      const oldTop = archiveScroll.scrollTop;
      archiveMessages.prepend(...messages.map(renderChatMessage));
      session.before = messages[0]?.id ?? session.before;
      archiveOlder.hidden = !hasMore;
      archiveStatus.textContent = archiveMessages.childElementCount ? "" : "No older messages yet.";
      archiveScroll.scrollTop = firstPage ? archiveScroll.scrollHeight : oldTop + archiveScroll.scrollHeight - oldHeight;
      updateDamageButtons();
    } catch (problem) {
      if (session !== archiveSession || stream.signal.aborted) return;
      archiveStatus.textContent = problem.message;
      archiveOlder.hidden = false;
    } finally {
      if (session === archiveSession) archiveOlder.disabled = session.loading = false;
    }
  }

  function damageTargetToken() {
    return selectedLayer === "map" ? undefined : selectedToken();
  }

  function updateDamageButtons() {
    const target = damageTargetToken();
    for (const button of root.querySelectorAll("[data-take-damage]")) {
      button.disabled = !target?.damageTarget;
      button.title = target?.damageTarget ? `Apply to ${target.label}` : "Select a character or NPC token you can adjust.";
    }
  }

  function openDamageDialog(message) {
    const token = damageTargetToken();
    if (!token?.damageTarget) return;
    const { id: sceneId } = currentScene();
    const { activeRevision } = board;
    damageDialog.open({
      initial: {
        incomingDamage: Math.max(0, message.damageRoll.total),
        damageType: message.attack.damageType,
        headshot: message.attack.shot === "head",
      },
      getTarget() {
        const scene = currentScene();
        const current = scene?.id === sceneId && scene.tokens.find(item => item.id === token.id);
        if (!current?.damageTarget || !current.damageDefenses) return;
        const { braceCost, parryWeapons, shielded, unshielded, shieldByDefault, bleed, darkMode, ...limits } = current.damageDefenses;
        return {
          label: current.label, darkMode, braceCost, weapons: parryWeapons, bleed, shieldByDefault,
          shieldAvailable: Boolean(shielded),
          resources: { ...current.damageTarget, ...limits },
          toughnessFor(type, useShield) {
            const { toughnessByType, defaultToughness } = useShield ? shielded : unshielded;
            const key = damageTypeKey(type);
            return Object.hasOwn(toughnessByType, key) ? toughnessByType[key] : defaultToughness;
          },
        };
      },
      onConfirm(choices) {
        const path = [endpoint, "chat", message.id, "apply-damage"].join("/");
        return request(path, { body: { sceneId, tokenId: token.id, activeRevision, ...choices } });
      },
    });
  }

  function renderChatSheetCard({ character, ability, condition, performed }) {
    const details = condition ?? ability;
    const rows = condition
      ? (condition.stacks === undefined ? [] : [{ label: "Stacks", value: condition.stacks }])
      : ability.costs;
    const card = document.createElement("div");
    card.className = "board-chat-card board-chat-ability";
    const title = document.createElement("strong");
    title.textContent = details.name;
    const source = document.createElement("p");
    source.className = "board-chat-card-detail";
    source.textContent = [
      performed ? `${character} performed this action` : character, condition && "Condition", details.source,
      performed && (performed.recovery ? formatBreatherRoll(performed.recovery) : `${performed.cost} Endurance spent`),
    ].filter(Boolean).join(" · ");
    card.append(title, source);
    if (rows.length) {
      const costs = document.createElement("dl");
      for (const { label, value } of rows) {
        const cost = document.createElement("div");
        const name = document.createElement("dt");
        const amount = document.createElement("dd");
        name.textContent = label;
        amount.textContent = value;
        cost.append(name, amount);
        costs.append(cost);
      }
      card.append(costs);
    }
    if (details.description) {
      const description = document.createElement("p");
      description.textContent = details.description;
      card.append(description);
    }
    return card;
  }

  function chatHeadshotLabel() {
    const label = document.createElement("span");
    label.className = "board-headshot-word";
    label.textContent = "Headshot";
    return label;
  }

  function renderChatDamageTaken({ character, damage }) {
    const card = document.createElement("div");
    card.className = "board-chat-card board-chat-damage-taken";
    const name = document.createElement("strong");
    name.textContent = damage.enduranceLost || damage.healthLost ? `${character} took damage` : `${character} took no damage`;
    const detail = document.createElement("p");
    detail.className = "board-chat-card-detail";
    const defense = { dodge: "Dodge", brace: "Brace", parry: "Parry" }[damage.defense];
    detail.textContent = damage.incomingDamage > 0 ? `${damage.incomingDamage} ${damage.damageType} incoming · ${defense}` : defense;
    if (damage.parryWeapon) detail.append(` (${damage.parryWeapon})`);
    if (typeof damage.useShield === "boolean") detail.append(damage.useShield ? " (with shield)" : " (without shield)");
    if (damage.headshot) detail.append(" · ", chatHeadshotLabel());
    if (damage.armorPiercing) detail.append(" · Armor Piercing");
    const losses = document.createElement("p");
    losses.textContent = [
      damage.enduranceLost > 0 && `${formatDamageAmount(damage.enduranceLost)} Endurance lost`,
      damage.healthLost > 0 && `${formatDamageAmount(damage.healthLost)} Health lost`,
    ].filter(Boolean).join(" · ");
    card.append(name, detail);
    if (losses.textContent) card.append(losses);
    return card;
  }

  function renderChatFormula({ expression, parts, total, audience }) {
    const card = document.createElement("div");
    card.className = "board-chat-card board-chat-roll";
    const title = document.createElement("strong");
    title.textContent = { gm: "GM Roll", secret: "Secret Roll" }[audience] ?? "Dice Roll";
    const formula = document.createElement("p");
    formula.className = "board-chat-card-detail";
    formula.textContent = expression;
    const result = document.createElement("p");
    result.className = "board-roll-result";
    for (const [index, part] of parts.entries()) {
      if (part.sign < 0) result.append(index ? " \u2212 " : "\u2212");
      else if (index) result.append(" + ");
      if (!part.dice) {
        result.append(part.notation);
        continue;
      }
      result.append(`${part.notation} [`);
      for (const [dieIndex, die] of part.dice.entries()) {
        if (dieIndex) result.append(", ");
        const kept = part.kept.includes(dieIndex);
        const value = document.createElement(kept ? "b" : "s");
        value.textContent = die;
        if (!kept) value.setAttribute("aria-label", `${die}, dropped`);
        result.append(value);
      }
      result.append("]");
    }
    const number = document.createElement("strong");
    number.className = "board-roll-total";
    number.textContent = total;
    result.append(" = ", number);
    card.append(title, formula, result);
    return card;
  }

  function renderChatRoll(message) {
    if (message.check === "formula") return renderChatFormula(message);
    const card = document.createElement("div");
    card.className = "board-chat-card board-chat-roll";
    const name = document.createElement("strong");
    name.textContent = message.check === "dice" ? "Dice Roll" : `${message.character} · ${message.label}`;
    const detail = document.createElement("p");
    detail.className = "board-chat-card-detail";
    const mode = { normal: "Normal", advantage: "Advantage", disadvantage: "Disadvantage" }[message.mode];
    const audience = { gm: "GM roll", secret: "Secret roll" }[message.audience];
    if (message.attack) detail.append(message.attack.shot === "head" ? chatHeadshotLabel() : "Body shot", " · ");
    detail.append([mode, audience].filter(Boolean).join(" · "));
    const result = document.createElement("p");
    result.className = "board-roll-result";
    const count = message.dice.length === 1 ? "" : message.dice.length;
    result.append(`${count}d${message.sides ?? 20} `);
    for (const [index, die] of message.dice.entries()) {
      const kept = message.keptIndex === undefined || index === message.keptIndex;
      const value = document.createElement(kept ? "b" : "s");
      value.className = "board-roll-die";
      value.textContent = die;
      if (message.keptIndex !== undefined) value.setAttribute("aria-label", `${die}, ${kept ? "kept" : "discarded"}`);
      result.append(value);
    }
    const total = document.createElement("strong");
    total.className = "board-roll-total";
    total.textContent = message.total;
    result.append(`${message.modifier < 0 ? "−" : "+"} ${Math.abs(message.modifier)} = `, total);
    card.append(name, detail, result);
    if (message.attack) {
      const { damageDice, damageType, enduranceCost, properties } = message.attack;
      const damage = [damageDice, damageType].filter(Boolean).join(" ");
      const effects = document.createElement("p");
      effects.textContent = [
        `Endurance cost ${enduranceCost}`,
        damage && `Damage ${damage}`,
      ].filter(Boolean).join(" · ");
      card.append(effects);
      if (properties) {
        const weaponProperties = document.createElement("p");
        weaponProperties.textContent = `Properties · ${properties}`;
        card.append(weaponProperties);
      }
      if (message.damageRoll) card.append(renderChatDamage(message));
      else if (message.canRollDamage) {
        const roll = document.createElement("button");
        roll.type = "button";
        roll.className = "board-button board-roll-damage";
        roll.dataset.rollDamage = "";
        roll.textContent = "Roll Damage";
        roll.addEventListener("click", () => action(async () => {
          const { damageRoll } = await request(`${endpoint}/chat/${message.id}/damage`, { body: {} });
          const latest = board?.chat.find(entry => entry.id === message.id);
          if (latest) latest.damageRoll = damageRoll;
          const archived = [...archiveMessages.children].find(item => item.dataset.message === message.id);
          if (archived) updateChatDamage(archived, { ...message, damageRoll });
        }, roll));
        card.append(roll);
      }
    }
    return card;
  }

  function renderChatDamage(message) {
    const { attack, damageRoll } = message;
    const block = document.createElement("div");
    block.className = "board-chat-damage";
    block.setAttribute("role", "status");
    const heading = document.createElement("strong");
    heading.textContent = "Damage";
    if (attack.shot === "head") heading.append(" · ", chatHeadshotLabel());
    if (attack.damageType) heading.append(" · ", attack.damageType);
    const result = document.createElement("p");
    result.className = "board-roll-result";
    if (damageRoll.dice.length) {
      result.append(`${damageRoll.expression} →`);
      for (const die of damageRoll.dice) {
        const value = document.createElement("span");
        value.className = "board-roll-die";
        value.textContent = die;
        result.append(value);
      }
      if (damageRoll.modifier) result.append(`${damageRoll.modifier < 0 ? "−" : "+"} ${Math.abs(damageRoll.modifier)}`);
      result.append("=");
    }
    const total = document.createElement("strong");
    total.className = "board-roll-total";
    total.textContent = damageRoll.total;
    if (attack.shot === "head") total.append("\u00a0×2");
    result.append(total);
    const takeDamage = document.createElement("button");
    takeDamage.type = "button";
    takeDamage.className = "board-button";
    takeDamage.dataset.takeDamage = "";
    takeDamage.setAttribute("aria-haspopup", "dialog");
    takeDamage.textContent = "Take Damage";
    takeDamage.addEventListener("click", () => openDamageDialog(message));
    block.append(heading, result, takeDamage);
    return block;
  }

  function clearRoster() {
    for (const dispose of rosterImages.splice(0)) dispose();
    for (const list of rosterLists.values()) {
      list.replaceChildren();
      list.parentElement.hidden = true;
    }
    rosterFolders.replaceChildren();
    rosterKey = undefined;
  }

  function expandRosterFolder(id) {
    const folders = new Map((board?.folders ?? []).map(folder => [folder.id, folder]));
    for (const folder of folderAncestors(folders, id)) expandedFolders.add(folder.id);
    for (const details of rosterFolders.querySelectorAll("[data-folder-id]")) {
      if (expandedFolders.has(details.dataset.folderId) && !details.hidden) details.open = true;
    }
  }

  const openFolderEditor = attachCampaignFolderEditor(root, {
    path: campaignPath, request,
    onSaved(folder) {
      expandedFolders.add(folder.id);
      expandRosterFolder(folder.parentId);
      expandRosterFolder(folder.id);
    },
  });
  find("[data-board-new-folder]").addEventListener("click", () => {
    if (board?.isSeaMaster) openFolderEditor();
  });
  attachCampaignFolderDragging(roster, {
    getFolders: () => board?.isSeaMaster ? board.folders : [],
    onMove: (folderId, parentId) => action(async () => {
      await request(`${campaignPath}/folders/${folderId}/parent`, { body: { parentId } });
      if (parentId) expandRosterFolder(parentId);
    }),
  });

  function renderRosterFolders(folders) {
    const lists = new Map();
    const branches = new Map();
    for (const folder of folders) {
      const details = document.createElement("details");
      details.className = "board-roster-folder";
      details.dataset.folderId = folder.id;
      details.open = expandedFolders.has(folder.id);
      details.addEventListener("toggle", () => {
        if (!details.isConnected || rosterSearch.value.trim()) return;
        if (details.open) expandedFolders.add(folder.id);
        else expandedFolders.delete(folder.id);
      });
      const summary = document.createElement("summary");
      summary.textContent = folder.name;
      details.append(summary);
      if (board.isSeaMaster) {
        summary.draggable = true;
        summary.dataset.folderDrag = folder.id;
        summary.title = "Drag to move folder";
        const controls = document.createElement("div");
        controls.className = "board-roster-folder-actions";
        const rename = document.createElement("button");
        rename.type = "button";
        rename.className = "board-button";
        rename.textContent = "Rename";
        rename.setAttribute("aria-label", "Rename folder " + folder.name);
        rename.addEventListener("click", () => openFolderEditor(folder));
        const remove = document.createElement("button");
        remove.type = "button";
        remove.className = "board-button";
        remove.textContent = "Delete Folder";
        remove.setAttribute("aria-label", "Delete folder " + folder.name);
        remove.addEventListener("click", () => {
          if (!window.confirm(`Delete “${folder.name}”? Its sheets and subfolders will move up one level.`)) return;
          action(async () => {
            await request(`${campaignPath}/folders/${folder.id}`, { method: "DELETE" });
            expandedFolders.delete(folder.id);
          }, remove);
        });
        controls.append(rename, remove);
        details.append(controls);
      }
      const list = document.createElement("ul");
      list.setAttribute("aria-label", folder.name);
      lists.set(folder.id, list);
      details.append(list);
      const children = document.createElement("div");
      children.className = "board-roster-folders";
      details.append(children);
      branches.set(folder.id, { details, children });
    }
    for (const folder of folders) {
      const parent = branches.get(folder.parentId)?.children ?? rosterFolders;
      parent.append(branches.get(folder.id).details);
    }
    return lists;
  }

  function renderRoster(scene) {
    const sheets = board?.sheets ?? [];
    const folders = [...(board?.folders ?? [])].sort((a, b) => a.name.localeCompare(b.name));
    const canManageFolders = Boolean(board?.isSeaMaster);
    const key = JSON.stringify([Boolean(scene), canManageFolders, folders, sheets]);
    if (key === rosterKey) return;
    clearRoster();
    rosterKey = key;
    rosterFolderControls.hidden = !canManageFolders;
    const folderLists = renderRosterFolders(folders);
    for (const sheet of [...sheets].sort(compareRosterSheets)) {
      const list = folderLists.get(sheet.folderId) ?? rosterLists.get(sheet.type);
      if (!list) continue;
      const collection = sheet.type === "npc" ? "npcs" : "assignments";
      const row = document.createElement("li");
      row.className = "board-roster-row";
      row.draggable = canManageFolders || Boolean(scene && sheet.canPlace);
      row.dataset.sheetId = sheet.id;
      const thumbnail = document.createElement("span");
      thumbnail.className = "board-roster-thumbnail";
      thumbnail.setAttribute("aria-hidden", "true");
      const initial = document.createElement("span");
      initial.textContent = Array.from(sheet.name)[0]?.toUpperCase();
      thumbnail.append(initial);
      if (sheet.image) {
        const preview = document.createElement("img");
        thumbnail.append(preview);
        rosterImages.push(loadArtwork(`${campaignPath}/${collection}/${sheet.id}/token-artwork/content`, preview,
          () => { initial.hidden = true; }));
      }
      const name = document.createElement("button");
      name.type = "button";
      name.className = "board-roster-sheet";
      name.textContent = sheet.name;
      name.setAttribute("aria-haspopup", "dialog");
      name.addEventListener("click", () => openSheetPreview(sheet, name));
      row.append(thumbnail, name);
      list.append(row);
      list.parentElement.hidden = false;
    }
    filterRoster();
  }

  function clearImageLibrary() {
    imageObserver.disconnect();
    for (const row of imageRows.values()) row.dispose?.();
    imageRows.clear();
    imageList.replaceChildren();
  }

  function renderImageLibrary(scene) {
    imageLibrary.hidden = !board?.isSeaMaster;
    const images = board?.isSeaMaster ? board.images ?? [] : [];
    const key = JSON.stringify(images);
    if (key !== imageLibraryKey) {
      imageLibraryKey = key;
      const ids = new Set(images.map(image => image.id));
      for (const [id, row] of imageRows) {
        if (ids.has(id)) continue;
        imageObserver.unobserve(row.element);
        row.dispose?.();
        row.element.remove();
        imageRows.delete(id);
      }
      for (const image of [...images].sort((a, b) => a.label.localeCompare(b.label, undefined, { numeric: true }))) {
        const existing = imageRows.get(image.id);
        if (existing) {
          imageList.append(existing.element);
          continue;
        }
        const row = document.createElement("li");
        row.className = "board-roster-row";
        row.draggable = true;
        row.dataset.libraryImage = image.id;
        const thumbnail = document.createElement("span");
        thumbnail.className = "board-roster-thumbnail";
        thumbnail.setAttribute("aria-hidden", "true");
        const preview = document.createElement("img");
        thumbnail.append(preview);
        const place = document.createElement("button");
        place.type = "button";
        place.className = "board-roster-sheet";
        place.textContent = image.label;
        place.title = "Place in the center of your view";
        place.setAttribute("aria-label", "Place " + image.label);
        place.dataset.placeLibraryImage = "";
        place.addEventListener("click", () => {
          const { x, y } = cameraCenter() ?? { x: 0.5, y: 0.5 };
          placeLibraryImage(image.id, clamp(x), clamp(y), place);
        });
        const background = document.createElement("button");
        background.type = "button";
        background.className = "board-button board-image-background";
        background.textContent = "Set as Background";
        background.setAttribute("aria-label", "Set " + image.label + " as scene background");
        background.addEventListener("click", () => {
          const scene = currentScene();
          if (scene && board?.isSeaMaster) action(() => request(scenePath(scene) + "/background/from-library", {
            body: { imageId: image.id },
          }), background);
        });
        row.append(thumbnail, place, background);
        imageList.append(row);
        imageRows.set(image.id, { element: row });
        imageObserver.observe(row);
      }
    }
    for (const button of imageList.querySelectorAll("button")) {
      button.disabled = !scene || (Object.hasOwn(button.dataset, "placeLibraryImage") && selectedLayer === "lighting");
    }
  }

  function filterRoster() {
    const query = rosterSearch.value.trim().toLowerCase();
    const sheets = new Map((board?.sheets ?? []).map(sheet => [sheet.id, sheet]));
    const folders = new Map((board?.folders ?? []).map(folder => [folder.id, folder]));
    const visibleFolders = new Set();
    const matches = value => value.toLowerCase().includes(query);
    let visibleCount = 0;
    for (const folder of folders.values()) {
      const path = folderAncestors(folders, folder.id);
      if (path.some(item => matches(item.name))) {
        for (const item of path) visibleFolders.add(item.id);
      }
    }
    for (const row of roster.querySelectorAll("[data-sheet-id]")) {
      const sheet = sheets.get(row.dataset.sheetId);
      const path = folderAncestors(folders, sheet.folderId);
      row.hidden = !matches(sheet.name) && !path.some(item => matches(item.name));
      if (!row.hidden) {
        visibleCount++;
        for (const folder of path) visibleFolders.add(folder.id);
      }
    }
    for (const details of rosterFolders.querySelectorAll("[data-folder-id]")) {
      const id = details.dataset.folderId;
      details.hidden = !visibleFolders.has(id);
      const open = query ? !details.hidden : expandedFolders.has(id);
      if (details.open !== open) details.open = open;
    }
    for (const list of rosterLists.values()) {
      list.parentElement.hidden = !list.querySelector("[data-sheet-id]:not([hidden])");
    }
    rosterHint.textContent = query && !visibleCount && !visibleFolders.size ? "No matching tokens or folders."
      : !sheets.size ? "No campaign sheets to show."
        : board.isSeaMaster ? "Drag to sort or move between folders. Drag onto the board to place a token."
          : currentScene() && [...sheets.values()].some(sheet => sheet.canPlace) ? "Drag a sheet onto the board to place its token." : "";
    rosterHint.hidden = !rosterHint.textContent;
  }

  rosterSearch.addEventListener("input", filterRoster);

  function render() {
    find("[data-board-campaign]").textContent = board?.name ?? "";
    if (board?.isSeaMaster) selectedSceneId ??= board.activeSceneId ?? board.scenes[0]?.id;
    const scene = currentScene();
    const sceneChanged = displayedSceneId !== scene?.id;
    if (sceneChanged) {
      lightPlacement = undefined;
      selectedTokenId = null;
      selectedMapId = null;
      drag = undefined;
      transforming = undefined;
      stopPan();
      clearPings();
      displayedSceneId = scene?.id;
    }
    if (drag) {
      const piece = findPiece(scene, drag.id, drag.resource);
      if (!piece?.canMove || piece.locked || piece.revision !== drag.revision || !sameSnapGrid(drag.grid, scene.grid) ||
        (!board.isSeaMaster && drag.activeRevision !== board.activeRevision)) {
        drag = undefined;
      }
    }
    if (transforming) {
      const piece = findPiece(scene, transforming.id, transforming.resource);
      const layerName = pieceLayer(piece, transforming.resource);
      if (!piece?.canMove || piece.locked || piece.revision !== transforming.revision || selectedLayer !== layerName ||
        !sameSnapGrid(transforming.grid, scene.grid) ||
        (!board.isSeaMaster && transforming.activeRevision !== board.activeRevision)) {
        transforming = undefined;
      }
    }
    scenePanel.hidden = !scene;
    zoomControl.hidden = !scene;
    empty.hidden = !board || Boolean(scene);
    empty.textContent = board?.isSeaMaster ? "Open Scenes to create your first scene." : "Waiting for the Sea Master to activate a scene.";
    renderScenes(scene);
    renderTools(scene);
    renderGrid(scene);
    renderSceneScale(scene);
    renderSceneColors(scene);
    renderRoster(scene);
    renderImageLibrary(scene);
    renderSheetPreviews();
    renderTokenEditor();
    renderConditionDialog();
    renderPieceMenu(scene);
    renderChat();
    renderTurnOrder(scene);
    renderShipCombat(board?.shipCombat, board?.isSeaMaster);
    damageDialog.refresh();
    renderMap(scene);
    if (sceneChanged && scene) centerCamera();
    measurement.refresh(scene);
    drawing.refresh(scene, selectedLayer !== "tokens" && board?.isSeaMaster ? selectedLayer : undefined);
    renderPieces(scene);
    renderLighting(scene);
    positionIndicatorValueEditor();
    renderImageHandles();
    renderMapInspector();
    clearMap.disabled = !scene?.background;
  }

  showSidebar(!narrowScreen.matches);
  turnEdit.querySelector("[data-turn-edit-cancel]").addEventListener("click", () => turnEdit.close());
  turnEdit.addEventListener("close", () => {
    const id = editingTurn?.id;
    editingTurn = undefined;
    if (id && turnTab.getAttribute("aria-selected") === "true") {
      turnList.querySelector(`[data-edit-turn="${CSS.escape(id)}"]`)?.focus({ preventScroll: true });
    }
  });
  turnEditForm.addEventListener("submit", async event => {
    event.preventDefault();
    const edit = editingTurn;
    const scene = currentScene();
    const submit = turnEditForm.querySelector('[type="submit"]');
    if (!edit || scene?.id !== edit.sceneId || submit.disabled) return;
    const { position, value } = turnEditForm.elements;
    submit.disabled = true;
    turnEditError.textContent = "";
    try {
      await request(scenePath(scene) + "/turn-order/" + edit.id, {
        body: { value: value.valueAsNumber, position: position.value ? position.valueAsNumber : undefined },
      });
      if (editingTurn === edit) turnEdit.close();
    } catch (problem) {
      if (editingTurn === edit) turnEditError.textContent = problem.message;
    } finally {
      if (editingTurn === edit) submit.disabled = false;
    }
  });
  turnList.addEventListener("pointerover", event => {
    hoveredTurnId = event.target.closest("[data-turn-name]")?.dataset.turnName;
    renderTurnHighlight();
  });
  turnList.addEventListener("pointerout", event => {
    if (!event.target.closest("[data-turn-name]")) return;
    hoveredTurnId = undefined;
    renderTurnHighlight();
  });
  turnList.addEventListener("focusin", event => {
    focusedTurnId = event.target.dataset.turnName;
    renderTurnHighlight();
  });
  turnList.addEventListener("focusout", event => {
    if (!event.target.dataset.turnName) return;
    focusedTurnId = undefined;
    renderTurnHighlight();
  });
  for (const button of turnDirections) button.addEventListener("click", () => {
    const scene = currentScene();
    if (!scene?.turnOrder) return;
    action(() => request(scenePath(scene) + "/turn-order/advance", {
      body: { direction: Number(button.dataset.turnDirection), activeId: scene.turnOrder.activeId },
    }), button);
  });
  customTurn.addEventListener("submit", event => {
    event.preventDefault();
    const scene = currentScene();
    if (!scene || !board?.isSeaMaster) return;
    const { title, value } = customTurn.elements;
    action(async () => {
      await request(scenePath(scene) + "/turn-order", { body: { title: title.value, value: value.valueAsNumber } });
      customTurn.reset();
    }, event.submitter);
  });
  for (const [index, tab] of sidebarTabs.entries()) {
    tab.addEventListener("click", () => selectSidebarTab(tab));
    tab.addEventListener("keydown", event => {
      const last = sidebarTabs.length - 1;
      const next = { Home: 0, End: last, ArrowLeft: (index + last) % sidebarTabs.length,
        ArrowRight: (index + 1) % sidebarTabs.length }[event.key];
      if (next === undefined) return;
      event.preventDefault();
      selectSidebarTab(sidebarTabs[next]);
      sidebarTabs[next].focus();
    });
  }
  panelToggle.addEventListener("click", () => {
    closeLayerMenu();
    showSidebar(sidebar.hidden);
    render();
  });
  function movePlayerToScene(playerId, sceneId) {
    return request(endpoint + "/player-scene", { body: { playerId, sceneId } });
  }
  function openSceneSettings(id) {
    const scene = board?.isSeaMaster && board.sceneOptions.find(item => item.id === id);
    if (!scene || sceneSettings.open) return;
    editingSceneId = id;
    sceneSettingsForm.elements.name.value = scene.name;
    sceneSettingsForm.elements.playerAccess.checked = scene.playerAccess;
    const select = sceneSettingsForm.elements.playerId;
    select.replaceChildren(new Option("Choose a player", ""), ...board.players.map(player => {
      const current = board.sceneOptions.find(item => item.id === player.sceneId);
      return new Option(current ? `${player.name} · ${current.name}` : player.name, player.id);
    }));
    assignScene.disabled = resetPlayerScene.disabled = true;
    sceneSettingsStatus.textContent = "";
    sceneSettings.showModal();
  }
  async function saveSceneSetting(control, save, message) {
    if (control.disabled) return;
    control.disabled = true;
    sceneSettingsStatus.textContent = "";
    try {
      await save();
      sceneSettingsStatus.textContent = message;
    } catch (problem) {
      sceneSettingsStatus.textContent = problem.message;
    } finally {
      control.disabled = false;
    }
  }
  sceneSettingsForm.elements.playerId.addEventListener("change", event => {
    assignScene.disabled = resetPlayerScene.disabled = !event.target.value;
  });
  find("[data-close-scene-settings]").addEventListener("click", () => sceneSettings.close());
  sceneSettingsForm.addEventListener("submit", event => {
    event.preventDefault();
    const { name, playerAccess } = sceneSettingsForm.elements;
    const body = { name: name.value.trim(), playerAccess: playerAccess.checked };
    saveSceneSetting(event.submitter, async () => {
      const saved = await request(`${endpoint}/scenes/${editingSceneId}/access`, { body });
      if (name.value.trim() === body.name) name.value = saved.name;
    }, "Scene settings saved.");
  });
  assignScene.addEventListener("click", () => {
    saveSceneSetting(assignScene, () => movePlayerToScene(sceneSettingsForm.elements.playerId.value, editingSceneId), "Player moved to this scene.");
  });
  resetPlayerScene.addEventListener("click", () => {
    saveSceneSetting(resetPlayerScene, () => movePlayerToScene(sceneSettingsForm.elements.playerId.value, null), "Player returned to the campaign scene.");
  });
  sceneChoices.addEventListener("click", event => {
    const gear = event.target.closest("[data-scene-settings-id]");
    if (gear) {
      openSceneSettings(gear.dataset.sceneSettingsId);
      return;
    }
    const choice = event.target.closest("[data-scene-id]");
    if (!choice) return;
    if (board?.isSeaMaster) {
      selectedSceneId = choice.dataset.sceneId;
      render();
    } else {
      action(async () => {
        await request(endpoint + "/scene-view", { body: { sceneId: choice.dataset.sceneId } });
        sceneMenu.open = false;
        sceneSummary.focus({ preventScroll: true });
      }, choice);
    }
  });
  function clearSceneDrop() {
    sceneChoices.querySelector("[data-scene-drop-active]")?.removeAttribute("data-scene-drop-active");
  }
  activeAccounts.addEventListener("dragstart", event => {
    const account = event.target.closest("[data-drag-player-id]");
    if (!board?.isSeaMaster || !account || !board.sceneOptions.length) return;
    event.dataTransfer.setData(playerSceneDragType, account.dataset.dragPlayerId);
    event.dataTransfer.effectAllowed = "move";
    sceneMenu.open = true;
  });
  activeAccounts.addEventListener("dragend", clearSceneDrop);
  sceneChoices.addEventListener("dragover", event => {
    const target = event.target.closest("[data-scene-drop]");
    if (!board?.isSeaMaster || !target || !event.dataTransfer.types.includes(playerSceneDragType)) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
    if (!target.hasAttribute("data-scene-drop-active")) clearSceneDrop();
    target.setAttribute("data-scene-drop-active", "");
  });
  sceneChoices.addEventListener("dragleave", event => {
    const active = sceneChoices.querySelector("[data-scene-drop-active]");
    if (!active?.contains(event.relatedTarget)) clearSceneDrop();
  });
  sceneChoices.addEventListener("drop", event => {
    const target = event.target.closest("[data-scene-drop]");
    const playerId = event.dataTransfer.getData(playerSceneDragType);
    if (!board?.isSeaMaster || !target || !playerId) return;
    event.preventDefault();
    clearSceneDrop();
    const sceneId = target.dataset.sceneDrop;
    const player = board.players.find(item => item.id === playerId);
    const scene = board.sceneOptions.find(item => item.id === sceneId);
    if (!player || !scene) return;
    const status = find("[data-scene-drop-status]");
    status.textContent = "";
    action(async () => {
      const { assignedSceneId } = await movePlayerToScene(playerId, sceneId);
      status.textContent = assignedSceneId === null ? `${player.name} now follows the active scene.`
        : `Moved ${player.name} to ${scene.name}.`;
    });
  });
  sceneMenu.addEventListener("keydown", event => {
    if (event.key !== "Escape" || !sceneMenu.open) return;
    sceneMenu.open = false;
    sceneSummary.focus();
  });
  document.addEventListener("pointerdown", event => {
    if (sceneMenu.open && !sceneMenu.contains(event.target)) sceneMenu.open = false;
  }, { signal: stream.signal });
  document.addEventListener("pointerdown", event => {
    if (!diceForm.hidden && !diceForm.contains(event.target) && !diceToggle.contains(event.target)) setDiceOpen(false);
  }, { signal: stream.signal, capture: true });
  function setDiceOpen(open) {
    diceForm.hidden = !open;
    diceToggle.setAttribute("aria-expanded", String(open));
  }
  function syncPointerTools() {
    viewport.classList.toggle("is-pan-tool", panMode);
    panTool.setAttribute("aria-pressed", String(panMode));
    placeLightTool.setAttribute("aria-pressed", String(Boolean(lightPlacement)));
    const selecting = !panMode && !lightPlacement &&
      !viewport.matches(".is-measuring, .is-drawing");
    selectTool.setAttribute("aria-pressed", String(selecting));
  }
  function activatePointerTool(panning) {
    panMode = panning;
    lightPlacement = undefined;
    drawing.close();
    measurement.disable();
    setDiceOpen(false);
    render();
    viewport.focus({ preventScroll: true });
  }
  selectTool.addEventListener("click", () => activatePointerTool(false));
  panTool.addEventListener("click", () => activatePointerTool(true));
  placeLightTool.addEventListener("click", () => {
    if (!board?.isSeaMaster || selectedLayer !== "lighting" || !currentScene()) return;
    if (lightPlacement) return activatePointerTool(false);
    panMode = false;
    drawing.close();
    measurement.disable();
    setDiceOpen(false);
    lightPlacement = Symbol();
    render();
    viewport.focus({ preventScroll: true });
  });
  for (const control of [viewport, placeLightTool]) control.addEventListener("keydown", event => {
    if (event.key !== "Escape" || !lightPlacement) return;
    event.preventDefault();
    event.stopPropagation();
    activatePointerTool(false);
    placeLightTool.focus();
  });
  function refreshDiceMode() {
    const { sides, count, mode } = diceForm.elements;
    const canUseMode = sides.value === "20" && count.valueAsNumber === 1;
    for (const option of mode.options) option.disabled = option.value !== "normal" && !canUseMode;
    if (!canUseMode) mode.value = "normal";
    find("[data-dice-mode-hint]").hidden = canUseMode;
    diceStatus.hidden = true;
  }
  diceToggle.addEventListener("click", () => {
    const open = diceForm.hidden;
    if (open) {
      panMode = false;
      lightPlacement = undefined;
      drawing.close();
      measurement.disable();
      closeLayerMenu();
      refreshDiceMode();
    }
    setDiceOpen(open);
    if (open) diceForm.elements.sides.focus();
  });
  diceForm.addEventListener("input", refreshDiceMode);
  diceForm.addEventListener("submit", event => {
    event.preventDefault();
    if (!board || diceRollButton.disabled) return;
    const { sides, count, modifier, mode, audience } = diceForm.elements;
    const body = {
      check: "dice", sides: Number(sides.value), count: count.valueAsNumber, modifier: modifier.valueAsNumber,
      mode: mode.value, audience: audience.value,
    };
    diceStatus.hidden = true;
    action(async () => {
      await request(endpoint + "/rolls", { body });
      if (body.audience === "secret" && !board?.isSeaMaster) {
        diceStatus.textContent = "Secret roll sent to the Sea Master.";
        diceStatus.hidden = false;
        return;
      }
      if (narrowScreen.matches) setDiceOpen(false);
      showSidebar(true);
      selectSidebarTab(find("#board-chat-tab"));
    }, diceRollButton);
  });
  function setLayer(name) {
    if (!board?.isSeaMaster && name && name !== "tokens") return;
    if (name !== "lighting") lightPlacement = undefined;
    const token = selectedToken();
    const mapPiece = selectedMapPiece();
    if (token && pieceLayer(token, "tokens") !== (name ?? "tokens")) selectedTokenId = null;
    if (mapPiece && pieceLayer(mapPiece, mapResource) !== (name ?? "tokens")) selectedMapId = null;
    selectedLayer = name;
    if (selectedLayer && narrowScreen.matches) showSidebar(false);
    render();
  }
  for (const button of layerButtons) {
    button.addEventListener("click", () => {
      if (!board?.isSeaMaster || !currentScene()) return;
      const name = button.dataset.layer;
      if (openLayerMenu === name) return closeLayerMenu();
      panMode = false;
      setDiceOpen(false);
      drawing.close();
      measurement.disable();
      openLayerMenu = name === "tokens" ? undefined : name;
      setLayer(name);
    });
  }
  document.addEventListener("pointerdown", event => {
    if (openLayerMenu && !layersTools.contains(event.target) && !layerButtons.some(button => button.contains(event.target))) {
      closeLayerMenu();
    }
  }, { capture: true, signal: stream.signal });
  lightingEnabled.addEventListener("change", () => {
    const scene = currentScene();
    if (!scene || !board?.isSeaMaster) return;
    const enabled = lightingEnabled.checked;
    action(() => request(scenePath(scene) + "/lighting", { body: { enabled } }), lightingEnabled);
  });
  environmentDarkness.addEventListener("input", () => {
    const scene = currentScene();
    if (!scene) return;
    environmentPreview = { sceneId: scene.id, value: environmentDarkness.valueAsNumber };
    find("[data-environment-darkness-value]").value = environmentDarkness.value + "%";
    renderLighting(scene);
  });
  environmentDarkness.addEventListener("change", () => {
    const scene = currentScene();
    if (!scene || !board?.isSeaMaster) return;
    const preview = environmentPreview = { sceneId: scene.id, value: environmentDarkness.valueAsNumber };
    action(async () => {
      try {
        const result = await request(scenePath(scene) + "/lighting", { body: { darkness: preview.value } });
        const latest = currentScene();
        if (latest?.id === scene.id && latest.lighting.darkness === scene.lighting.darkness) latest.lighting.darkness = result.darkness;
      } finally {
        if (preview === environmentPreview) environmentPreview = undefined;
      }
    }, environmentDarkness);
  });
  darkness.addEventListener("input", () => {
    find("[data-lighting-darkness-value]").value = darkness.value + "%";
    renderLighting(currentScene());
  });
  seaMasterOpacity.addEventListener("input", () => {
    const scene = currentScene();
    if (!scene || !board?.isSeaMaster) return;
    seaMasterOpacityPreview = { sceneId: scene.id, value: seaMasterOpacity.valueAsNumber };
    renderSeaMasterOpacity(seaMasterOpacityPreview.value);
  });
  seaMasterOpacity.addEventListener("change", () => {
    const scene = currentScene();
    const preview = seaMasterOpacityPreview;
    if (!scene || !board?.isSeaMaster || preview?.sceneId !== scene.id) return;
    action(async () => {
      try {
        const { opacity } = await request(scenePath(scene) + "/sea-master-opacity", { body: { opacity: preview.value } });
        const latest = currentScene();
        if (latest?.id === scene.id && seaMasterOpacityPreview === preview) latest.seaMasterOpacity = opacity;
      } finally {
        if (seaMasterOpacityPreview === preview) seaMasterOpacityPreview = undefined;
      }
    });
  });
  find(".board-layer-dock").addEventListener("keydown", event => {
    if (event.key !== "Escape" || event.defaultPrevented) return;
    if (!diceForm.hidden && (diceForm.contains(event.target) || event.target === diceToggle)) {
      event.preventDefault();
      setDiceOpen(false);
      diceToggle.focus();
      return;
    }
    if (!openLayerMenu ||
      event.target.closest("[data-measure-options], [data-measure-toggle], [data-drawing-tools], [data-drawing-toggle], [data-door-tool], [data-drawing-style]")) return;
    const opener = layerButtons.find(button => button.dataset.layer === openLayerMenu);
    event.preventDefault();
    closeLayerMenu();
    opener?.focus();
  });
  narrowScreen.addEventListener("change", () => {
    if (narrowScreen.matches && !sidebar.hidden) closeLayerMenu();
  }, { signal: stream.signal });
  chatInput.addEventListener("input", renderChat);
  openChatHistory.addEventListener("click", () => {
    if (!board?.hasChatHistory || chatArchive.open) return;
    archiveSession = {};
    archiveMessages.replaceChildren();
    archiveOlder.hidden = true;
    chatArchive.showModal();
    loadChatHistory();
  });
  find("[data-close-chat-history]").addEventListener("click", () => chatArchive.close());
  chatArchive.addEventListener("close", () => {
    if (chatArchive.open) return;
    archiveSession = undefined;
    archiveMessages.replaceChildren();
  });
  archiveOlder.addEventListener("click", loadChatHistory);
  chatInput.addEventListener("keydown", event => {
    if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
    event.preventDefault();
    if (!sendChat.disabled) chatForm.requestSubmit(sendChat);
  });
  chatInput.addEventListener("input", () => { chatStatus.textContent = ""; });
  chatForm.addEventListener("submit", event => {
    event.preventDefault();
    const draft = chatInput.value;
    if (!board || chatSending || !draft.trim()) return;
    chatSending = true;
    chatStatus.textContent = "";
    renderChat();
    action(async () => {
      try {
        const sent = await request(endpoint + "/chat", { body: { text: draft } });
        if (chatInput.value === draft) chatInput.value = "";
        if (!board?.isSeaMaster) {
          if (sent.whisper) chatStatus.textContent = "Whisper sent to the Sea Master.";
          if (sent.secretRoll) chatStatus.textContent = "Secret roll sent to the Sea Master.";
        }
        chatHistory.scrollTop = chatHistory.scrollHeight;
      } finally {
        chatSending = false;
      }
    });
  });

  find("[data-create-scene]").addEventListener("submit", event => {
    event.preventDefault();
    const form = event.currentTarget;
    const name = form.elements.name.value;
    action(async () => {
      const created = await request(endpoint + "/scenes", { body: { name } });
      selectedSceneId = created.id;
      form.reset();
    }, event.submitter);
  });
  activate.addEventListener("click", () => {
    const scene = currentScene();
    if (scene) action(async () => {
      await request(scenePath(scene) + "/activate", { body: {} });
      if (sceneMenu.open) {
        sceneMenu.open = false;
        sceneSummary.focus();
      }
    }, activate);
  });
  imageUpload.addEventListener("change", () => {
    const file = imageUpload.files[0];
    if (file && board?.isSeaMaster) action(async () => {
      try {
        const created = await request(endpoint + "/images", { file });
        if (board?.isSeaMaster && !board.images?.some(image => image.id === created.id)) {
          (board.images ??= []).push(created);
        }
      } finally {
        imageUpload.value = "";
      }
    }, imageUpload);
  });
  clearMap.addEventListener("click", () => {
    const scene = currentScene();
    if (scene) action(() => request(scenePath(scene) + "/background", { method: "DELETE" }), clearMap);
  });
  function saveGridSettings(body, control) {
    const scene = currentScene();
    if (!scene || !board.isSeaMaster) return;
    action(async () => {
      const previousGrid = scene.grid;
      const { grid } = await request(scenePath(scene) + "/grid", { body });
      const latest = currentScene();
      if (latest?.id === scene.id && latest.grid === previousGrid) latest.grid = grid;
    }, control);
  }
  gridToggle.addEventListener("change", () => {
    const initialRows = stage.clientWidth
      ? Math.min(maxGridCells, Math.max(1, Math.round(defaultGrid.columns * stage.clientHeight / stage.clientWidth)))
      : defaultGrid.rows;
    saveGridSettings({ enabled: gridToggle.checked, initialRows }, gridToggle);
  });
  gridForm.addEventListener("submit", event => {
    event.preventDefault();
    saveGridSettings({
      columns: gridColumns.valueAsNumber, rows: gridRows.valueAsNumber, alignment: gridAlignment.value,
    }, event.submitter);
  });
  scaleForm.addEventListener("submit", event => {
    event.preventDefault();
    const scene = currentScene();
    if (!scene || !board.isSeaMaster) return;
    const body = { distance: scaleForm.elements.distance.valueAsNumber, unit: scaleForm.elements.unit.value.trim() };
    action(async () => {
      const previousScale = scene.scale;
      const { scale } = await request(scenePath(scene) + "/scale", { body });
      const latest = currentScene();
      if (latest?.id === scene.id && latest.scale === previousScale) latest.scale = scale;
    }, event.submitter);
  });
  colorsForm.addEventListener("submit", event => {
    event.preventDefault();
    const scene = currentScene();
    if (!scene || !board.isSeaMaster) return;
    const body = Object.fromEntries([...new FormData(colorsForm)].filter(([name, color]) => color !== shownColors[name]));
    if (!Object.keys(body).length) return;
    action(async () => {
      const previousColors = scene.colors;
      const { colors } = await request(scenePath(scene) + "/colors", { body });
      const latest = currentScene();
      if (latest?.id === scene.id && latest.colors === previousColors) latest.colors = colors;
    }, event.submitter);
  });
  function removePiece(scene, piece, resource) {
    if (pendingRemovals.has(piece.id)) return;
    pendingRemovals.add(piece.id);
    action(async () => {
      try {
        await request(piecePath(scene, piece, resource), { method: "DELETE" });
      } finally {
        pendingRemovals.delete(piece.id);
      }
    });
  }

  document.addEventListener("keydown", event => {
    if (!board?.isSeaMaster || event.key !== "Delete" || event.repeat || event.defaultPrevented || event.isComposing ||
      event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || drag || pan || transforming || menuPiece) return;
    const target = event.target;
    if (target !== document.body && !root.contains(target)) return;
    if (target instanceof HTMLElement && (target.isContentEditable ||
      target.closest("input, textarea, select, dialog, .board-sheet-window, [data-indicator-control], .board-indicator-value-editor, .board-active-accounts"))) return;
    const doorButton = target instanceof Element && target.closest("[data-board-door]");
    if (selectedLayer === "lighting") {
      const door = drawing.selectedDoor();
      if (door && (!doorButton || doorButton.dataset.boardDoor === door.id)) {
        event.preventDefault();
        if (doorButton) viewport.focus({ preventScroll: true });
        removePiece(currentScene(), door, drawingResource);
      } else if (!doorButton && lighting.deleteSelected()) event.preventDefault();
      return;
    }
    if (doorButton) return;
    const scene = currentScene();
    const { piece, resource } = selectedBoardPiece();
    if (!piece || pendingRemovals.has(piece.id)) return;
    event.preventDefault();
    removePiece(scene, piece, resource);
  }, { signal: stream.signal });
  function setZoom(percent) {
    const center = cameraCenter();
    stage.style.setProperty("--board-zoom", percent / 100);
    if (center) centerCamera(center);
    zoomInput.value = percent;
    zoomLabel.textContent = `${percent}%`;
    for (const button of zoomButtons) button.setAttribute("aria-pressed", String(Number(button.dataset.zoomPercent) === percent));
    positionIndicatorValueEditor();
  }
  zoomInput.addEventListener("input", () => setZoom(zoomInput.valueAsNumber));
  for (const button of zoomButtons) button.addEventListener("click", () => {
    setZoom(Number(button.dataset.zoomPercent));
    zoomPresets.open = false;
    zoomSummary.focus({ preventScroll: true });
  });
  zoomPresets.addEventListener("keydown", event => {
    if (event.key !== "Escape" || !zoomPresets.open) return;
    event.preventDefault();
    event.stopPropagation();
    zoomPresets.open = false;
    zoomSummary.focus({ preventScroll: true });
  });
  document.addEventListener("pointerdown", event => {
    if (!zoomPresets.contains(event.target)) zoomPresets.open = false;
  }, { signal: stream.signal });
  function placeSheet(sheetId, x, y) {
    const scene = currentScene();
    const sheet = board?.sheets?.find(item => item.id === sheetId);
    if (!scene || !sheet?.canPlace) return;
    const destination = ["map", "sea-master"].includes(selectedLayer) ? selectedLayer : "tokens";
    const body = { x, y, link: { id: sheet.id, type: sheet.type }, layer: destination, activeRevision: board.activeRevision };
    action(async () => {
      const created = await request(scenePath(scene) + "/tokens", { body });
      if (currentScene()?.id === scene.id) {
        selectedMapId = null;
        selectedTokenId = created.id;
        setLayer(destination);
      }
    });
  }

  function placeLibraryImage(imageId, x, y, control) {
    const scene = currentScene();
    if (!scene || !board?.isSeaMaster || !board.images?.some(image => image.id === imageId) || selectedLayer === "lighting") return;
    const layer = selectedLayer ?? "tokens";
    action(async () => {
      const created = await request(scenePath(scene) + "/" + mapResource + "/place", { body: { imageId, x, y, layer } });
      if (currentScene()?.id === scene.id && (selectedLayer ?? "tokens") === layer) {
        selectedMapId = created.id;
        selectedTokenId = null;
        setLayer(layer);
      }
    }, control);
  }

  let rosterDropMarker;
  function markRosterDrop(target, position) {
    if (rosterDropMarker) delete rosterDropMarker.dataset.rosterDrop;
    rosterDropMarker = target;
    if (target) target.dataset.rosterDrop = position;
  }

  function finishRosterDrag() {
    draggedSheet = undefined;
    delete roster.dataset.dragKind;
    markRosterDrop();
  }

  function rosterDropTarget(event, sheet) {
    const row = event.target.closest("[data-sheet-id]");
    const folder = event.target.closest("[data-folder-id]");
    const group = event.target.closest("[data-roster-kind]");
    if (row?.dataset.sheetId === sheet.id || (!folder && group?.dataset.rosterKind !== sheet.type)) return;
    const folderId = folder?.dataset.folderId ?? null;
    if (row) {
      const bounds = row.getBoundingClientRect();
      const before = event.clientY < bounds.top + bounds.height / 2;
      return {
        target: row, position: before ? "before" : "after",
        body: { folderId, [before ? "beforeId" : "afterId"]: row.dataset.sheetId },
      };
    }
    if (folder || group) {
      return { target: folder?.querySelector("summary") ?? group, position: "inside", body: { folderId } };
    }
  }

  roster.addEventListener("dragstart", event => {
    const row = event.target.closest("[data-sheet-id]");
    if (!row?.draggable) return;
    draggedSheet = row.dataset.sheetId;
    const sheet = board.sheets.find(item => item.id === draggedSheet);
    event.dataTransfer.setData(rosterDragType, draggedSheet);
    event.dataTransfer.effectAllowed = board.isSeaMaster ? "copyMove" : "copy";
    if (board.isSeaMaster && sheet) roster.dataset.dragKind = sheet.type;
    row.addEventListener("dragend", finishRosterDrag, { once: true });
  });
  roster.addEventListener("dragover", event => {
    const sheet = board?.isSeaMaster && board.sheets.find(item => item.id === draggedSheet);
    const destination = sheet && rosterDropTarget(event, sheet);
    markRosterDrop(destination?.target, destination?.position);
    if (!destination) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
  });
  roster.addEventListener("dragleave", event => {
    if (!roster.contains(event.relatedTarget)) markRosterDrop();
  });
  roster.addEventListener("drop", event => {
    const sheet = board?.isSeaMaster && board.sheets.find(item => item.id === draggedSheet);
    const destination = sheet && rosterDropTarget(event, sheet);
    if (!destination || event.dataTransfer.getData(rosterDragType) !== sheet.id) return;
    event.preventDefault();
    finishRosterDrag();
    const collection = sheet.type === "npc" ? "npcs" : "assignments";
    action(async () => {
      await request(`${campaignPath}/${collection}/${sheet.id}/folder`, { body: destination.body });
      if (destination.body.folderId) expandRosterFolder(destination.body.folderId);
    });
  });
  imageList.addEventListener("dragstart", event => {
    const row = event.target.closest("[data-library-image]");
    if (!row || !board?.isSeaMaster) return;
    event.dataTransfer.setData(libraryImageDragType, row.dataset.libraryImage);
    event.dataTransfer.effectAllowed = "copy";
  });
  stage.addEventListener("dragover", event => {
    const types = event.dataTransfer.types;
    const libraryImage = types.includes(libraryImageDragType) && board?.isSeaMaster && currentScene() && selectedLayer !== "lighting";
    const sheet = types.includes(rosterDragType) && board?.sheets.some(sheet => sheet.id === draggedSheet && sheet.canPlace);
    if (!libraryImage && !sheet) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
  });
  stage.addEventListener("drop", event => {
    const imageId = event.dataTransfer.getData(libraryImageDragType);
    const sheetId = event.dataTransfer.getData(rosterDragType);
    if (!imageId && (!draggedSheet || sheetId !== draggedSheet)) return;
    event.preventDefault();
    const bounds = stage.getBoundingClientRect();
    const x = clamp((event.clientX - bounds.left) / bounds.width);
    const y = clamp((event.clientY - bounds.top) / bounds.height);
    if (imageId) placeLibraryImage(imageId, x, y);
    else {
      finishRosterDrag();
      placeSheet(sheetId, x, y);
    }
  });

  function movePiece(scene, piece, resource, target) {
    const { x, y, activeRevision, revision, footprint, width, route } = target;
    const point = !route && resource === "tokens" && !board.isSeaMaster
      ? stopAtWall(lightingWalls(scene), piece, { x, y }, scene.grid, footprint) : { x, y };
    if (point.x === piece.x && point.y === piece.y) return render();
    const changes = footprint ? { ...point, footprint, width } : point;
    if (route?.length > 2) changes.waypoints = route.slice(1, -1);
    return savePieceChange(scene, piece, resource, "move", changes, revision, activeRevision);
  }

  function savePieceChange(scene, piece, resource, operation, values,
    revision = piece.revision, activeRevision = board.activeRevision) {
    if (pendingMoves.has(piece.id)) return;
    pendingMoves.set(piece.id, values);
    renderPieces(scene);
    renderLighting(scene);
    renderImageHandles();
    return action(async () => {
      try {
        const moved = await request(piecePath(scene, piece, resource) + "/" + operation, {
          body: { ...values, activeRevision, revision },
        });
        const latest = findPiece(currentScene(), piece.id, resource);
        if (latest?.revision === revision) Object.assign(latest, moved);
      } finally {
        pendingMoves.delete(piece.id);
      }
    });
  }

  function pieceAt(event) {
    const button = event.target.closest("[data-piece]");
    const scene = currentScene();
    const resource = button?.dataset.resource;
    const piece = button && findPiece(scene, button.dataset.piece, resource);
    return { button, scene, piece, resource };
  }

  function closePieceMenu(restoreFocus = false) {
    const opener = menuPiece?.opener;
    menuPiece = undefined;
    pieceMenu.hidden = true;
    if (restoreFocus) opener?.focus();
  }

  const conditionForm = tokenConditionsDialog.querySelector("form");
  const conditionFields = conditionForm.querySelector("fieldset");
  const conditionSelect = conditionForm.elements.condition;
  const conditionList = tokenConditionsDialog.querySelector("[data-active-conditions]");
  const conditionError = conditionForm.querySelector("[role=alert]");
  const conditionSubmit = conditionForm.querySelector("[type=submit]");
  const cancelConditionEdit = conditionForm.querySelector("[data-cancel-condition-edit]");
  const conditionStackField = conditionForm.elements.stacks;
  const conditionSourceField = conditionForm.elements.source;
  conditionStackField.max = maxConditionStacks;
  let conditionTarget;
  let editingCondition;
  let conditionListKey;
  let savingCondition = false;

  function conditionToken() {
    const scene = currentScene();
    return scene?.id === conditionTarget?.sceneId && scene?.tokens.find(token => token.id === conditionTarget.id);
  }

  function conditionOptions(token) {
    const options = [...(board?.conditionOptions ?? []), ...(token?.extraConditionOptions ?? [])];
    return options.filter((option, index) => options.findIndex(item => conditionKey(item.name) === conditionKey(option.name)) === index);
  }

  function renderConditionFields() {
    const option = editingCondition ?? conditionOptions(conditionToken()).find(item => item.name === conditionSelect.value);
    conditionSelect.closest("label").hidden = conditionSelect.disabled = Boolean(editingCondition);
    conditionStackField.closest("label").hidden = conditionStackField.disabled = !option?.hasStack;
    conditionSourceField.closest("label").hidden = conditionSourceField.disabled = !option?.hasSource;
    conditionStackField.required = Boolean(option?.hasStack);
    conditionSubmit.disabled = !option;
    conditionForm.querySelector("legend").textContent = editingCondition ? "Edit " + editingCondition.name : "Add a condition";
    conditionSubmit.textContent = editingCondition ? "Save Condition" : "Add Condition";
    cancelConditionEdit.hidden = !editingCondition;
  }

  function selectConditionEntry(entry) {
    editingCondition = entry;
    conditionStackField.value = entry?.stacks ?? 1;
    conditionSourceField.value = entry?.source ?? "";
    renderConditionFields();
    if (entry) (entry.hasStack ? conditionStackField : conditionSourceField).focus();
  }

  function renderConditionDialog() {
    if (!tokenConditionsDialog.open) return;
    const token = conditionToken();
    if (!token?.canEditConditions) {
      tokenConditionsDialog.close();
      return;
    }
    tokenConditionsDialog.querySelector("[data-condition-token]").textContent = token.label;
    const options = conditionOptions(token);
    const key = JSON.stringify([options, token.conditions]);
    if (key === conditionListKey) return;
    conditionListKey = key;
    const selection = conditionSelect.value;
    conditionSelect.replaceChildren(new Option("Choose a condition", ""), ...options.map(({ name }) => new Option(name, name)));
    conditionSelect.value = options.some(option => option.name === selection) ? selection : "";
    if (editingCondition && !token.conditions.some(condition => condition.id === editingCondition.id)) selectConditionEntry();
    conditionList.replaceChildren(...token.conditions.map(entry => {
      const row = document.createElement("li");
      const label = document.createElement("span");
      label.append(createConditionIcon(entry.name), entry.name);
      if (entry.hasStack) label.append(` ×${entry.stacks}`);
      if (entry.source) label.append(` (${entry.source})`);
      row.append(label);
      for (const [text, operation] of [
        ...(entry.hasStack || entry.hasSource ? [["Edit", () => selectConditionEntry(entry)]] : []),
        ["Remove", () => saveTokenCondition({ operation: "remove", id: entry.id })],
      ]) {
        const button = document.createElement("button");
        button.type = "button";
        button.className = "board-button";
        button.textContent = text;
        button.setAttribute("aria-label", `${text} ${entry.name}`);
        button.disabled = savingCondition;
        button.addEventListener("click", operation);
        row.append(button);
      }
      return row;
    }));
    renderConditionFields();
  }

  async function saveTokenCondition(change) {
    const token = conditionToken();
    if (!token?.canEditConditions || savingCondition) return;
    savingCondition = conditionFields.disabled = true;
    conditionError.textContent = "";
    try {
      await request(piecePath(currentScene(), token, "tokens") + "/conditions", {
        body: { ...change, activeRevision: board.activeRevision },
      });
      conditionSelect.value = "";
      selectConditionEntry();
    } catch (problem) {
      conditionError.textContent = problem.message;
    } finally {
      savingCondition = conditionFields.disabled = false;
      for (const button of conditionList.querySelectorAll("button")) button.disabled = false;
    }
  }

  function openTokenConditions(scene, token, opener) {
    conditionTarget = { sceneId: scene.id, id: token.id, opener };
    conditionListKey = undefined;
    conditionForm.reset();
    editingCondition = undefined;
    conditionError.textContent = "";
    tokenConditionsDialog.showModal();
    renderConditionDialog();
    conditionSelect.focus();
  }

  tokenConditionsDialog.querySelector("[data-close-token-conditions]").addEventListener("click", () => tokenConditionsDialog.close());
  tokenConditionsDialog.addEventListener("close", () => {
    conditionTarget?.opener?.focus();
    conditionTarget = undefined;
  });
  cancelConditionEdit.addEventListener("click", () => {
    selectConditionEntry();
    conditionSelect.focus();
  });
  conditionSelect.addEventListener("change", () => selectConditionEntry());
  conditionForm.addEventListener("submit", event => {
    event.preventDefault();
    const change = editingCondition
      ? { operation: "edit", id: editingCondition.id }
      : { operation: "add", name: conditionSelect.value };
    if (!conditionStackField.disabled) change.stacks = conditionStackField.valueAsNumber;
    if (!conditionSourceField.disabled) change.source = conditionSourceField.value;
    saveTokenCondition(change);
  });

  function canOpenPieceMenu(piece, resource) {
    if (resource === drawingResource) return Boolean(piece?.canErase);
    return Boolean(piece && (board.isSeaMaster || (resource === "tokens" && (piece.link || piece.canMove || piece.canEditConditions))));
  }

  function renderPieceMenu(scene) {
    if (!menuPiece) return;
    const { resource } = menuPiece;
    const piece = scene?.id === menuPiece.sceneId && findPiece(scene, menuPiece.id, resource);
    const isMap = resource === mapResource;
    const isDrawing = resource === drawingResource;
    if (!canOpenPieceMenu(piece, resource) || pieceLayer(piece, resource) !== (selectedLayer ?? "tokens")) {
      closePieceMenu();
      return;
    }
    for (const control of pieceActions) {
      const operation = control.dataset.pieceAction;
      const ordering = operation === "front" || operation === "back";
      if (operation === "layer") {
        control.hidden = !board.isSeaMaster || Boolean(piece.door) || pieceLayer(piece, resource) === control.dataset.destinationLayer;
        control.disabled = pendingMoves.has(piece.id);
      } else if (operation === "edit") {
        control.hidden = isDrawing || isMap || !piece.canMove;
        control.disabled = false;
      } else if (operation === "conditions") {
        control.hidden = resource !== "tokens" || !piece.canEditConditions;
        control.disabled = false;
      } else if (operation === "lock") {
        control.hidden = !(isDrawing ? piece.canErase : piece.canMove);
        control.disabled = pendingMoves.has(piece.id);
        control.textContent = piece.locked ? "Unlock" : "Lock in place";
      } else if (ordering) {
        control.hidden = false;
        control.disabled = !(isDrawing ? piece.canErase : piece.canMove);
      } else {
        control.hidden = isDrawing || (isMap && operation !== "delete");
        control.disabled = operation === "preview" ? !piece.link : !board.isSeaMaster;
      }
    }
  }

  function showPieceMenu(event, keyboard = false) {
    const { button, scene, piece, resource } = pieceAt(event);
    const hit = !keyboard && drawing.at(event, Boolean(piece));
    const mark = hit?.canErase ? hit : undefined;
    const target = mark ?? piece;
    const layer = mark ? drawingResource : resource;
    if (!canOpenPieceMenu(target, layer)) return;
    event.preventDefault();
    if (!mark) {
      selectPiece(piece, resource);
      setLayer(pieceLayer(piece, resource));
    }
    menuPiece = { sceneId: scene.id, id: target.id, resource: layer, opener: mark ? viewport : button };
    pieceMenu.hidden = false;
    renderPieceMenu(scene);
    const anchor = keyboard ? button.getBoundingClientRect() : null;
    const x = anchor ? anchor.left + anchor.width / 2 : event.clientX;
    const y = anchor ? anchor.bottom : event.clientY;
    pieceMenu.style.left = `${Math.max(8, Math.min(x, window.innerWidth - pieceMenu.offsetWidth - 8))}px`;
    pieceMenu.style.top = `${Math.max(8, Math.min(y, window.innerHeight - pieceMenu.offsetHeight - 8))}px`;
    pieceActions.find(control => !control.hidden && !control.disabled)?.focus();
  }

  stage.addEventListener("contextmenu", event => showPieceMenu(event));
  document.addEventListener("pointerdown", event => {
    if (menuPiece && !pieceMenu.contains(event.target)) closePieceMenu();
  }, { signal: stream.signal });
  pieceMenu.addEventListener("keydown", event => {
    if (event.key === "Escape" || event.key === "Tab") {
      if (event.key === "Escape") event.preventDefault();
      closePieceMenu(true);
      return;
    }
    const enabled = pieceActions.filter(control => !control.hidden && !control.disabled);
    const index = enabled.indexOf(document.activeElement);
    const direction = arrows.get(event.key)?.[1];
    if (!direction) return;
    event.preventDefault();
    enabled[(index + direction + enabled.length) % enabled.length]?.focus();
  });
  pieceMenu.addEventListener("click", event => {
    const item = event.target.closest("[data-piece-action]");
    if (!menuPiece || !item || item.hidden || item.disabled) return;
    const scene = currentScene();
    const { resource, opener } = menuPiece;
    const piece = scene?.id === menuPiece.sceneId && findPiece(scene, menuPiece.id, resource);
    closePieceMenu(true);
    if (!piece) return;
    const operation = item.dataset.pieceAction;
    if (operation === "layer") {
      const destination = item.dataset.destinationLayer;
      action(async () => {
        const changed = await request(piecePath(scene, piece, resource) + "/layer", {
          body: { layer: destination, revision: piece.revision },
        });
        const latest = currentScene()?.id === scene.id && findPiece(currentScene(), piece.id, resource);
        if (latest?.revision === piece.revision) {
          if (destination === pieceLayer(undefined, resource)) delete latest.layer;
          else latest.layer = destination;
          delete latest.wallType;
          delete latest.wallReversed;
          delete latest.stackOrder;
          latest.revision = changed.revision;
        }
        if (selectedTokenId === piece.id) selectedTokenId = null;
        if (selectedMapId === piece.id) selectedMapId = null;
      });
    } else if (operation === "lock") {
      savePieceChange(scene, piece, resource, operation, { locked: !piece.locked });
    } else if (operation === "front" || operation === "back") {
      action(() => request(piecePath(scene, piece, resource) + "/order", {
        body: { direction: operation, activeRevision: board.activeRevision },
      }));
    } else if (operation === "preview") openSheetPreview(piece.link, opener);
    else if (operation === "edit") openTokenEditor(scene, piece, opener);
    else if (operation === "conditions") openTokenConditions(scene, piece, opener);
    else if (operation === "delete") removePiece(scene, piece, resource);
    else if (operation === "copy") action(async () => {
      const copy = await request(piecePath(scene, piece, resource) + "/copy", { body: {} });
      if (currentScene()?.id === scene.id) selectedTokenId = copy.id;
    });
  });

  function selectPiece(piece, resource) {
    selectedMapId = resource === mapResource ? piece.id : null;
    selectedTokenId = resource === "tokens" ? piece.id : null;
  }

  function stopPan() {
    if (!pan) return;
    const { pointerId } = pan;
    pan = undefined;
    viewport.classList.remove("is-panning");
    if (viewport.hasPointerCapture(pointerId)) viewport.releasePointerCapture(pointerId);
  }

  function stopPingHold(event) {
    if (!pingHold || (event && event.pointerId !== pingHold.pointerId)) return;
    clearTimeout(pingHold.timer);
    pingHold = undefined;
  }

  function clearPings() {
    stopPingHold();
    for (const timer of pingTimers) clearTimeout(timer);
    pingTimers.clear();
    pingOverlay.replaceChildren();
  }

  function showPing({ sceneId, x, y }) {
    if (currentScene()?.id !== sceneId) return;
    const ring = document.createElement("div");
    ring.className = "board-ping";
    ring.style.left = `${x * 100}%`;
    ring.style.top = `${y * 100}%`;
    pingOverlay.append(ring);
    const timer = setTimeout(() => {
      ring.remove();
      pingTimers.delete(timer);
    }, pingDuration);
    pingTimers.add(timer);
  }

  function canStartPing() {
    return !transforming && !viewport.matches(".is-measuring, .is-drawing, .is-editing-lighting");
  }

  viewport.addEventListener("pointerdown", event => {
    if (event.button !== 0 || !event.isPrimary || pingHold || !canStartPing() || !stage.contains(event.target) ||
      event.target.closest(".board-image-handle, [data-indicator-control], [data-measure-controls], [data-board-inline-text], [data-scene-light-control], [data-board-door]")) return;
    const scene = currentScene();
    const bounds = stage.getBoundingClientRect();
    if (!scene || !bounds.width || !bounds.height) return;
    const { clientX, clientY, pointerId } = event;
    const x = clamp((clientX - bounds.left) / bounds.width);
    const y = clamp((clientY - bounds.top) / bounds.height);
    const activeRevision = board.activeRevision;
    const timer = setTimeout(() => {
      pingHold = undefined;
      if (currentScene()?.id !== scene.id || !canStartPing()) return;
      request(scenePath(scene) + "/ping", { body: { x, y, activeRevision }, signal: stream.signal })
        .catch(problem => { if (!stream.signal.aborted) error.textContent = problem.message; });
    }, pingHoldDelay);
    pingHold = { pointerId, clientX, clientY, timer };
  }, { signal: stream.signal });
  document.addEventListener("pointermove", event => {
    if (event.pointerId === pingHold?.pointerId &&
      Math.hypot(event.clientX - pingHold.clientX, event.clientY - pingHold.clientY) >= (drag ? 1 : 4)) stopPingHold();
  }, { capture: true, signal: stream.signal });
  for (const type of ["pointerup", "pointercancel", "lostpointercapture"]) {
    document.addEventListener(type, stopPingHold, { capture: true, signal: stream.signal });
  }
  viewport.addEventListener("scroll", () => stopPingHold(), { passive: true, signal: stream.signal });
  window.addEventListener("blur", () => stopPingHold(), { signal: stream.signal });

  viewport.addEventListener("pointerdown", event => {
    if (event.button !== 0 || !event.isPrimary || drag || pan || transforming ||
      event.target.closest("[data-piece], .board-image-handle, [data-indicator-control], [data-measure-controls], [data-board-inline-text], [data-scene-light-control], [data-board-door]")) return;
    pan = {
      pointerId: event.pointerId, x: event.clientX, y: event.clientY,
      left: viewport.scrollLeft, top: viewport.scrollTop,
    };
    viewport.setPointerCapture(event.pointerId);
  });
  function panCamera(event) {
    if (event.pointerId !== pan?.pointerId) return;
    const dx = event.clientX - pan.x;
    const dy = event.clientY - pan.y;
    if (!pan.moved && Math.hypot(dx, dy) < 4) return;
    pan.moved = true;
    viewport.classList.add("is-panning");
    viewport.scrollTo(pan.left - dx, pan.top - dy);
  }
  viewport.addEventListener("pointermove", panCamera);
  viewport.addEventListener("pointerup", event => {
    if (event.pointerId !== pan?.pointerId) return;
    panCamera(event);
    const clickedEmptySpace = !pan.moved;
    stopPan();
    if (clickedEmptySpace && !panMode && (selectedTokenId || selectedMapId)) {
      selectedTokenId = null;
      selectedMapId = null;
      render();
    }
  });
  for (const type of ["pointercancel", "lostpointercapture"]) {
    viewport.addEventListener(type, event => {
      if (event.pointerId === pan?.pointerId) stopPan();
    });
  }

  function resizeGeometry({ button, piece }, handle, bounds) {
    const { corner, side } = handle.dataset;
    if (!corner && !side) return;
    const axis = side && ("ew".includes(side) ? "width" : "height");
    const direction = corner ?? side;
    const size = getComputedStyle(button);
    const width = piece.width ?? Number.parseFloat(size.width) / bounds.width;
    const height = piece.height ?? Number.parseFloat(size.height) / bounds.height;
    const radians = (piece.rotation ?? 0) * Math.PI / 180;
    const horizontal = axis === "height" ? 0 : width * bounds.width * (direction.includes("e") ? 1 : -1);
    const vertical = axis === "width" ? 0 : height * bounds.height * (direction.includes("s") ? 1 : -1);
    return {
      axis, width, height,
      diagonalX: horizontal * Math.cos(radians) - vertical * Math.sin(radians),
      diagonalY: horizontal * Math.sin(radians) + vertical * Math.cos(radians),
    };
  }

  function anchoredExtent(piece, resize, bounds, scale, cells) {
    const { axis, width, height, diagonalX, diagonalY } = resize;
    const extent = axis === "height" ? height : width;
    let minimum = cells ? 1 / cells : 0.02;
    let maximum = 1;
    // Limit the resize before moving the center to keep the opposite edge or corner fixed.
    for (const [center, slope] of [
      [piece.x, diagonalX / (2 * bounds.width * extent)],
      [piece.y, diagonalY / (2 * bounds.height * extent)],
    ]) {
      if (Math.abs(slope) < 1e-10) continue;
      const first = extent - center / slope;
      const last = extent + (1 - center) / slope;
      minimum = Math.max(minimum, Math.min(first, last));
      maximum = Math.min(maximum, Math.max(first, last));
    }
    if (!cells) return minimum <= maximum ? Math.max(minimum, Math.min(maximum, extent * scale)) : undefined;
    const first = Math.ceil(minimum * cells - 1e-10);
    const last = Math.floor(maximum * cells + 1e-10);
    return first <= last ? Math.max(first, Math.min(last, Math.round(extent * scale * cells))) / cells : undefined;
  }

  function resizeValues({ scene, piece, resource }, resize, bounds, scale) {
    const { axis, width, height, diagonalX, diagonalY } = resize;
    const grid = scene.grid;
    const dimensions = {};
    const initialExtent = axis === "height" ? height : width;
    const cells = grid?.enabled ? (axis === "height" ? grid.rows : grid.columns) : 0;
    const nextExtent = anchoredExtent(piece, resize, bounds, scale, cells);
    if (nextExtent === undefined) return;
    if (axis === "height") {
      Object.assign(dimensions, { axis, width, height: nextExtent });
    } else {
      dimensions.width = nextExtent;
      if (axis) Object.assign(dimensions, { axis, height });
      else if (piece.height !== undefined || resource === mapResource) dimensions.height = height * nextExtent / width;
    }
    const shift = (nextExtent / initialExtent - 1) / 2;
    const position = {
      x: clamp(piece.x + diagonalX * shift / bounds.width),
      y: clamp(piece.y + diagonalY * shift / bounds.height),
    };
    return { ...dimensions, ...position, anchored: true };
  }

  imageHandles.addEventListener("pointerdown", event => {
    const handle = event.target.closest(".board-image-handle");
    const artwork = selectedArtwork();
    if (!handle || !artwork || event.button !== 0 || !event.isPrimary ||
      drag || pan || transforming || pendingMoves.has(artwork.piece.id)) return;
    event.preventDefault();
    const { piece } = artwork;
    const bounds = stage.getBoundingClientRect();
    const centerX = bounds.left + piece.x * bounds.width;
    const centerY = bounds.top + piece.y * bounds.height;
    transforming = {
      ...artwork, id: piece.id, pointerId: event.pointerId, revision: piece.revision,
      activeRevision: board.activeRevision, bounds, resize: resizeGeometry(artwork, handle, bounds),
      grid: artwork.scene.grid,
      startX: event.clientX, startY: event.clientY, centerX, centerY,
      startAngle: Math.atan2(event.clientY - centerY, event.clientX - centerX),
    };
    handle.setPointerCapture(event.pointerId);
  });

  function previewTransform(event) {
    const gesture = transforming;
    if (event.pointerId !== gesture?.pointerId) return;
    const { piece, button, resize, bounds, centerX, centerY } = gesture;
    const dx = event.clientX - gesture.startX;
    const dy = event.clientY - gesture.startY;
    if (!gesture.values && Math.hypot(dx, dy) < 1) return;
    if (resize) {
      const { diagonalX, diagonalY } = resize;
      const projection = (dx * diagonalX + dy * diagonalY) / (diagonalX ** 2 + diagonalY ** 2);
      gesture.values = resizeValues(gesture, resize, bounds, 1 + projection);
      if (gesture.values && gesture.resource === "tokens" &&
        crossesWall(lightingWalls(currentScene()), piece, gesture.values)) gesture.values = undefined;
    } else {
      const angle = Math.atan2(event.clientY - centerY, event.clientX - centerX);
      gesture.values = { rotation: wrapAngle((piece.rotation ?? 0) + (angle - gesture.startAngle) * 180 / Math.PI) };
    }
    drawPiece(button, { ...piece, ...gesture.values });
    renderLighting(currentScene());
    renderImageHandles();
  }

  imageHandles.addEventListener("pointermove", previewTransform);
  imageHandles.addEventListener("pointerup", event => {
    if (event.pointerId !== transforming?.pointerId) return;
    previewTransform(event);
    const { scene, piece, resource, values, revision, activeRevision } = transforming;
    transforming = undefined;
    if (values) savePieceChange(scene, piece, resource, "transform", values, revision, activeRevision);
    else render();
  });
  for (const type of ["pointercancel", "lostpointercapture"]) {
    imageHandles.addEventListener(type, event => {
      if (event.pointerId !== transforming?.pointerId) return;
      transforming = undefined;
      render();
    });
  }
  imageHandles.addEventListener("keydown", event => {
    const handle = event.target.closest(".board-image-handle");
    const artwork = selectedArtwork();
    if (!handle || !artwork || !arrows.has(event.key)) return;
    event.preventDefault();
    const { scene, piece, resource } = artwork;
    const direction = event.key === "ArrowUp" || event.key === "ArrowRight" ? 1 : -1;
    const grid = scene.grid;
    const bounds = stage.getBoundingClientRect();
    const resize = resizeGeometry(artwork, handle, bounds);
    let values = { rotation: wrapAngle((piece.rotation ?? 0) + direction * 5) };
    if (resize) {
      const vertical = resize.axis === "height";
      const extent = vertical ? resize.height : resize.width;
      const cells = vertical ? grid?.rows : grid?.columns;
      const step = grid?.enabled ? 1 / cells : 0.02;
      values = resizeValues(artwork, resize, bounds, 1 + direction * step / extent);
    }
    if (values) savePieceChange(scene, piece, resource, "transform", values);
  });

  stage.addEventListener("click", event => {
    const { piece, resource } = pieceAt(event);
    if (!piece || pendingMoves.has(piece.id)) return;
    selectPiece(piece, resource);
    setLayer(pieceLayer(piece, resource));
  });
  stage.addEventListener("pointerdown", event => {
    const { button, scene, piece, resource } = pieceAt(event);
    if (event.button !== 0 || drag || pan || transforming || !piece?.canMove || piece.locked || pendingMoves.has(piece.id)) return;
    const rect = stage.getBoundingClientRect();
    drag = {
      id: piece.id, resource, sceneId: scene.id, pointerId: event.pointerId,
      revision: piece.revision, activeRevision: board.activeRevision,
      x: piece.x, y: piece.y,
      origin: { x: piece.x, y: piece.y },
      route: resource === "tokens" && !board.isSeaMaster ? [{ x: piece.x, y: piece.y }] : undefined,
      startX: event.clientX, startY: event.clientY, grid: scene.grid,
      ...edgeGeometry(scene, piece, resource),
      offsetX: piece.x - (event.clientX - rect.left) / rect.width,
      offsetY: piece.y - (event.clientY - rect.top) / rect.height,
    };
    selectPiece(piece, resource);
    button.setPointerCapture(event.pointerId);
    render();
  });
  function updateDragPosition(event) {
    const rect = stage.getBoundingClientRect();
    const scene = currentScene();
    const samples = event.getCoalescedEvents?.();
    const walls = lightingWalls(scene);
    for (const sample of samples?.length ? samples : [event]) {
      if (!drag.moved && Math.hypot(sample.clientX - drag.startX, sample.clientY - drag.startY) < 1) continue;
      const point = snapBoardPosition(scene?.grid, {
        x: clamp((sample.clientX - rect.left) / rect.width + drag.offsetX),
        y: clamp((sample.clientY - rect.top) / rect.height + drag.offsetY),
        footprint: drag.footprint,
      });
      const next = drag.route ? advanceTokenDrag(walls, drag.route, point, scene?.grid, drag.footprint) : point;
      Object.assign(drag, next, { moved: true });
    }
  }
  stage.addEventListener("pointermove", event => {
    if (event.pointerId !== drag?.pointerId) return;
    updateDragPosition(event);
    placePiece(pieceNodes.get(drag.id), drag);
    measurement.updateTravel();
    renderLighting(currentScene());
    renderImageHandles();
  });
  stage.addEventListener("pointerup", event => {
    if (event.pointerId !== drag?.pointerId) return;
    updateDragPosition(event);
    const target = drag;
    drag = undefined;
    const scene = currentScene();
    const piece = findPiece(scene, target.id, target.resource);
    measurement.updateTravel();
    if (piece && scene.id === target.sceneId &&
      (Math.abs(target.x - piece.x) > 0.00001 || Math.abs(target.y - piece.y) > 0.00001)) {
      movePiece(scene, piece, target.resource, target);
    } else render();
  });
  function cancelDrag(event) {
    if (event.pointerId !== drag?.pointerId) return;
    drag = undefined;
    render();
  }
  stage.addEventListener("pointercancel", cancelDrag);
  stage.addEventListener("lostpointercapture", cancelDrag);
  stage.addEventListener("keydown", event => {
    if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) {
      showPieceMenu(event, true);
      return;
    }
    const delta = arrows.get(event.key);
    const { scene, piece, resource } = pieceAt(event);
    if (!delta || !piece?.canMove || piece.locked) return;
    event.preventDefault();
    const step = event.shiftKey ? 0.05 : 0.01;
    const cells = event.shiftKey ? 5 : 1;
    const grid = scene.grid;
    const geometry = edgeGeometry(scene, piece, resource);
    movePiece(scene, piece, resource, {
      ...geometry,
      ...snapBoardPosition(grid, {
        x: clamp(piece.x + delta[0] * (grid?.enabled ? cells / grid.columns : step)),
        y: clamp(piece.y + delta[1] * (grid?.enabled ? cells / grid.rows : step)),
        footprint: geometry.footprint,
      }),
      revision: piece.revision, activeRevision: board.activeRevision,
    });
  });

  function unavailable() {
    board = undefined;
    renderActiveAccounts([]);
    connection.textContent = "";
    connection.removeAttribute("data-live");
    error.textContent = "This campaign is unavailable to your account.";
    render();
  }

  function renderActiveAccounts(accounts) {
    activeAccounts.hidden = accounts.length === 0;
    activeAccounts.replaceChildren(...accounts.map(({ id, name, isSeaMaster }) => {
      const item = document.createElement("li");
      if (id && !isSeaMaster) {
        item.draggable = true;
        item.dataset.dragPlayerId = id;
        item.title = "Drag onto a scene to move this player";
      }
      const accountName = document.createElement("bdi");
      accountName.textContent = name;
      accountName.title = name;
      item.append(accountName);
      if (isSeaMaster) {
        const role = document.createElement("abbr");
        role.title = "Sea Master";
        role.textContent = "SM";
        item.append(role);
      }
      return item;
    }));
  }

  async function connect() {
    while (!stream.signal.aborted) {
      try {
        measurement.setShared([]);
        for await (const { activeAccounts: accounts, ...snapshot } of campaignBoardEvents(request, endpoint, stream.signal)) {
          if (snapshot.unavailable) {
            unavailable();
            return;
          }
          if (snapshot.measurements) {
            measurement.setShared(snapshot.measurements);
            continue;
          }
          if (snapshot.ping) {
            showPing(snapshot.ping);
            continue;
          }
          if (accounts) {
            renderActiveAccounts(accounts);
            if (!Object.hasOwn(snapshot, "activeSceneId")) continue;
          }
          board = snapshot;
          connection.textContent = "Live";
          connection.setAttribute("data-live", "");
          render();
        }
      } catch (problem) {
        if (stream.signal.aborted) return;
        if ([401, 403, 404].includes(problem.status)) {
          unavailable();
          return;
        }
      }
      if (!stream.signal.aborted) {
        renderActiveAccounts([]);
        connection.textContent = "Reconnecting to board…";
        connection.removeAttribute("data-live");
        await new Promise(resolve => setTimeout(resolve, 1000));
      }
    }
  }

  connect();
  return () => {
    stream.abort();
    boardCompendium?.destroy();
    damageDialog.destroy();
    stopPan();
    clearPings();
    artworkObserver.disconnect();
    indicatorObserver.disconnect();
    releaseImage();
    renderPieces();
    clearRoster();
    clearImageLibrary();
    for (const preview of sheetPreviews.values()) closeSheetPreview(preview);
    if (tokenEditor) closeTokenEditor(tokenEditor);
    closePieceMenu();
    closeIndicatorValueEditor();
  };
}
