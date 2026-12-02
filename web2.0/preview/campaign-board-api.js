import { randomInt, randomUUID } from "node:crypto";
import {
  bleedingDamage, breatherActionCost, characterStats, damageTypeKey, damageTypes, defenseEnduranceCost,
  headshotAttackPenalty, headshotDamageMultiplier, maxRollModifier,
  effectiveToughness, resolveIncomingDamage,
} from "../pirate/character-files.js";
import { rm } from "node:fs/promises";
import { readImage, saveImage } from "./images.js";
import { conditionEntries, conditionStacks } from "../pirate/conditions.js";
import { visibleCampaignFolders } from "./campaign-roster.js";
import {
  defaultGrid, defaultSceneColors, defaultSceneScale, maxGridCells, maxMeasurementPoints,
  measurementOrigins, measurementShapes, snapBoardPosition, snapBoardWidth, snapBoardHeight,
} from "./campaign-board-grid.js";
import { indicatorCount, indicatorLabels, indicatorResourceLabels } from "./campaign-board-indicators.js";
import { drawingSceneLimit, validateDrawing } from "./campaign-board-drawing.js";
import { boardPieceLayers, defaultSeaMasterOpacity, pieceLayer } from "./campaign-board-layers.js";
import { canSeeInLighting, closedDoorSegments, crossesWall, defaultTokenVision, legacyWallDrawing, lightingDoors, lightingWallSegments, maxLightingSegments, maxLightingWalls, maxSceneLights, maxTokenMoveWaypoints, maxVisionRange, visibleDoorPoint } from "./campaign-board-lighting.js";

const result = (payload, status = 200) => ({ status, payload });
const fail = (status, message) => result({ message }, status);
const emptyBoard = { activeSceneId: null, activeRevision: null, scenes: [], chat: [] };

function playerSceneState(board, user) {
  return board.playerScenes?.find(entry => entry.user === user);
}

function selectedPlayerScene(board, user) {
  const state = playerSceneState(board, user);
  const personal = state?.selectedSceneId === null ? undefined :
    board.scenes.find(scene => scene.playerAccess && scene.id === state?.selectedSceneId)?.id ?? state?.assignedSceneId;
  return {
    id: personal ?? board.activeSceneId,
    revision: personal ? state.revision : state ? `${board.activeRevision}:${state.revision}` : board.activeRevision,
  };
}

function playerCanOpenScene(board, user, scene) {
  return scene.playerAccess === true || scene.id === board.activeSceneId ||
    scene.id === playerSceneState(board, user)?.assignedSceneId;
}

function updatePlayerScene(board, user, change) {
  const entries = board.playerScenes ??= [];
  const previous = playerSceneState(board, user);
  const entry = { ...previous, user, ...change, revision: randomUUID() };
  if (previous) Object.assign(previous, entry);
  else entries.push(entry);
}
const visibleChatLimit = 50;
const characterSkills = new Set(Object.values(characterStats).flat());
const rollModes = ["normal", "advantage", "disadvantage"];
const rollAudiences = ["everyone", "gm", "secret"];
const boardDiceSides = [4, 6, 8, 10, 12, 20, 100];
const abilityCostLabels = ["Action Cost", "Endurance", "Cost"];
const missing = () => fail(404, "This campaign is unavailable to your account.");
const boundedText = (value, limit) => typeof value === "string" && value.trim().length <= limit ? value.trim() : "";
const position = body => ["x", "y"].every(key => Number.isFinite(body?.[key]) && body[key] >= 0 && body[key] <= 1);
const validIndicatorMax = max => Number.isFinite(max) && max > 0;
const validVisionRange = value => Number.isFinite(value) && value >= 0 && value <= maxVisionRange;
const validLightFade = value => Number.isInteger(value) && value >= 0 && value <= 100;

function placeTurn(entries, entry, position) {
  const previous = entries.indexOf(entry);
  if (previous !== -1) entries.splice(previous, 1);
  const index = position === undefined ? entries.findIndex(turn => turn.value < entry.value) : position - 1;
  entries.splice(index < 0 ? entries.length : index, 0, entry);
}

function chatDetails(body) {
  const name = boundedText(body?.name, 200);
  const source = boundedText(body?.source, 200);
  const description = boundedText(body?.description, 16000);
  if (!name || typeof body.source !== "string" || (body.source.trim() && !source) ||
    typeof body.description !== "string" || (body.description.trim() && !description)) return;
  return { name, source, description };
}

function chatAbility(body) {
  const details = chatDetails(body);
  const costs = body?.costs;
  if (!details || !Array.isArray(costs) || costs.length > abilityCostLabels.length) return;
  const entries = costs.map(cost => ({ label: cost?.label, value: boundedText(cost?.value, 200) }));
  if (entries.some(({ label, value }) => !abilityCostLabels.includes(label) || !value) ||
    new Set(entries.map(entry => entry.label)).size !== entries.length) return;
  return { ...details, costs: entries };
}

function chatCondition(body) {
  const details = chatDetails(body);
  const stacks = body?.stacks;
  if (!details || (stacks !== undefined && (!Number.isSafeInteger(stacks) || stacks < 1))) return;
  return { ...details, stacks };
}

function chatSheetLink({ assignmentId, npcId } = {}) {
  if (typeof assignmentId === "string" && npcId === undefined) return { type: "character", id: assignmentId };
  if (typeof npcId === "string" && assignmentId === undefined) return { type: "npc", id: npcId };
}

function attackDetails(details) {
  if (!details || !["body", "head"].includes(details.shot) ||
    !Number.isFinite(details.enduranceCost) || Math.abs(details.enduranceCost) > 1_000_000) return;
  const { shot, enduranceCost, damageDice, damageType, properties } = details;
  if ([damageDice, damageType, properties].some(value => typeof value !== "string" || value.trim().length > 4000)) return;
  return {
    shot, enduranceCost, damageDice: damageDice.trim(), damageType: damageType.trim(), properties: properties.trim(),
    damageMultiplier: shot === "head" ? headshotDamageMultiplier : 1,
  };
}

function damageFormula(value) {
  if (typeof value !== "string") return;
  const expression = value.replace(/\s+/g, "").toLowerCase();
  if (/^\d{1,5}$/.test(expression)) return { expression, count: 0, modifier: Number(expression) };
  const match = /^(\d{0,3})d(\d{1,4})([+-]\d{1,5})?$/.exec(expression);
  if (!match) return;
  const [, quantity, size, bonus] = match;
  const count = Number(quantity || 1);
  const sides = Number(size);
  if (count >= 1 && count <= 100 && sides >= 2 && sides <= 1000) {
    return { expression, count, sides, modifier: Number(bonus ?? 0) };
  }
}

function chatRollTerms(expression) {
  const terms = [];
  const termPattern = /(\d{0,3})d(\d{1,4})(?:([kr])(\d{1,3}))?|(\d{1,5})/iy;
  let remaining = expression.trim();
  let sign = 1;
  let diceCount = 0;
  while (remaining && terms.length < 64) {
    if (/^[+-]/.test(remaining)) {
      sign = remaining[0] === "-" ? -1 : 1;
      remaining = remaining.slice(1).trimStart();
    } else if (terms.length) return;
    termPattern.lastIndex = 0;
    const match = termPattern.exec(remaining);
    if (!match) return;
    const [, quantity, size, rule, amount, flat] = match;
    if (size === undefined) terms.push({ sign, value: Number(flat), notation: String(Number(flat)) });
    else {
      const count = Number(quantity || 1);
      const sides = Number(size);
      const choice = rule?.toLowerCase();
      const limit = Number(amount);
      const keep = choice === "k" ? limit : choice === "r" ? count - limit : count;
      diceCount += count;
      if (count < 1 || diceCount > 100 || sides < 2 || sides > 1000 ||
        (choice === "k" && keep < 1) || keep < 0 || keep > count) return;
      terms.push({ sign, count, sides, keep, notation: `${count}d${sides}${choice ? choice + limit : ""}` });
    }
    remaining = remaining.slice(match[0].length).trimStart();
  }
  if (!remaining && diceCount) return terms;
}

export function rollChatExpression(expression, rollDie = sides => randomInt(1, sides + 1)) {
  const terms = chatRollTerms(expression);
  if (!terms) return;
  const normalized = terms.map(({ sign, notation }, index) => (index ? (sign < 0 ? " - " : " + ") : sign < 0 ? "-" : "") + notation).join("");
  const parts = terms.map(({ sign, count, sides, keep, notation, value }) => {
    if (count === undefined) return { sign, notation, subtotal: value };
    const dice = Array.from({ length: count }, () => rollDie(sides));
    const kept = new Set(dice.map((die, index) => ({ die, index }))
      .sort((a, b) => b.die - a.die || a.index - b.index).slice(0, keep).map(item => item.index));
    return { sign, notation, dice, kept: [...kept], subtotal: dice.reduce((sum, die, index) => sum + (kept.has(index) ? die : 0), 0) };
  });
  return { expression: normalized, parts, total: parts.reduce((sum, part) => sum + part.sign * part.subtotal, 0) };
}

function appendChat(board, message) {
  (board.chat ??= []).push(message);
}

function canSeeChat(entry, user, isSeaMaster) {
  return isSeaMaster || !entry.audience || entry.audience === "everyone" ||
    (entry.audience === "gm" && entry.authorId === user);
}

function chatPage(chat, user, isSeaMaster, { before = chat.length, skip = 0 } = {}) {
  const messages = [];
  for (let index = before - 1; index >= 0; index -= 1) {
    const entry = chat[index];
    if (!canSeeChat(entry, user, isSeaMaster)) continue;
    if (skip > 0) {
      skip -= 1;
      continue;
    }
    if (messages.length === visibleChatLimit) return { messages: messages.reverse(), hasMore: true };
    const { authorId, damageTargets, ...visible } = entry;
    if (visible.attack && !visible.damageRoll && (isSeaMaster || authorId === user) && damageFormula(visible.attack.damageDice)) {
      visible.canRollDamage = true;
    }
    messages.push(visible);
  }
  return { messages: messages.reverse(), hasMore: false };
}

export function rollCharacterCheck(mode, modifier, rollDie = () => randomInt(1, 21)) {
  const dice = mode === "normal" ? [rollDie()] : [rollDie(), rollDie()];
  const keepSecond = (mode === "advantage" && dice[1] > dice[0]) ||
    (mode === "disadvantage" && dice[1] < dice[0]);
  const keptIndex = keepSecond ? 1 : 0;
  return { dice, keptIndex, modifier, total: dice[keptIndex] + modifier };
}

const defaultLinkedIndicators = Object.keys(indicatorResourceLabels).map(stat => ({ stat }));

function sheetIndicators(sheet) {
  return sheet && (sheet.tokenIndicators ?? defaultLinkedIndicators);
}

function tokenIndicator(token, sheet, index) {
  const override = token.indicators ? token.indicators[index] : "inherit";
  return override === "inherit" ? sheetIndicators(sheet)?.[index] : override;
}

function editsLinkedStat(indicator, type) {
  return type === "character" && indicator.stat && indicator.value === undefined;
}

function indicatorAdjustment(expression) {
  if (typeof expression !== "string" || expression.length > 24) return;
  const input = expression.trim();
  const absolute = input.startsWith("=");
  const number = (absolute ? input.slice(1) : input).trim();
  if (!/^[+-]?\s*(?:\d+(?:\.\d*)?|\.\d+)$/.test(number)) return;
  const amount = Number(number.replace(/\s+/g, ""));
  if (Number.isFinite(amount) && Math.abs(amount) <= 99999) {
    return { amount, relative: !absolute && /^[+-]/.test(number) };
  }
}

function saveIndicators(token, sheet, body) {
  const { scope, indicators } = body ?? {};
  if (!["token", "sheet"].includes(scope) || (scope === "sheet" && !sheet) ||
    !Array.isArray(indicators) || indicators.length !== indicatorCount) {
    return fail(400, "Choose a scope and configure four indicator slots.");
  }
  const validated = [];
  for (const indicator of indicators) {
    if (indicator === null || (indicator === "inherit" && scope === "token" && sheet)) {
      validated.push(indicator);
      continue;
    }
    const { stat, value, max } = indicator ?? {};
    const linkedStat = typeof stat === "string" && Object.hasOwn(indicatorLabels, stat);
    if ((stat !== undefined && !linkedStat) || (value === undefined && (!linkedStat || !sheet)) ||
      (value !== undefined && (!Number.isFinite(value) || Math.abs(value) > 99999))) {
      return fail(400, "Choose a sheet stat or enter a custom value from −99,999 to 99,999.");
    }
    if (max !== undefined && (!validIndicatorMax(max) || max > 99999)) {
      return fail(400, "Enter a maximum greater than zero and up to 99,999.");
    }
    validated.push({ stat, value, max });
  }
  if (scope === "sheet") sheet.tokenIndicators = validated;
  else token.indicators = validated;
  return result({});
}

function updatePiece(piece, body, changes) {
  if (piece.locked && !Object.hasOwn(changes, "locked")) return fail(409, "Unlock this piece before moving or resizing it.");
  if (body?.revision !== piece.revision) return fail(409, "The board changed. Try the change again.");
  Object.assign(piece, changes, { revision: randomUUID() });
  return result({ ...changes, revision: piece.revision });
}

function setPieceLock(piece, body) {
  if (typeof body?.locked !== "boolean") return fail(400, "Choose whether to lock this piece.");
  return updatePiece(piece, body, { locked: body.locked });
}

function drawingStackEdge(drawings, layer, direction, excluded) {
  const orders = drawings.filter(mark => mark.layer === layer && mark !== excluded).map(mark => mark.stackOrder ?? 0);
  return direction === "front" ? Math.max(0, ...orders) : Math.min(0, ...orders);
}

function transformPiece(piece, body, grid, walls = []) {
  const changes = {};
  const axis = body?.axis;
  if (axis !== undefined && (!["width", "height"].includes(axis) || body[axis] === undefined)) {
    return fail(400, "Choose the dimension to resize.");
  }
  if (body?.width !== undefined) {
    const minimumWidth = grid?.enabled ? Math.min(0.02, 1 / grid.columns) : 0.02;
    if (!Number.isFinite(body.width) || body.width <= 0 || (axis !== "height" &&
      (body.width < minimumWidth || body.width > 1))) {
      return fail(400, "Choose a valid image width within the board.");
    }
    if (axis !== "height") changes.width = snapBoardWidth(grid, body.width);
    else if (piece.width === undefined) changes.width = body.width;
  }
  if (body?.height !== undefined) {
    const minimumHeight = grid?.enabled ? Math.min(0.02, 1 / grid.rows) : 0.02;
    if (!Number.isFinite(body.height) || body.height <= 0 || (axis === "height" &&
      (body.height < minimumHeight || body.height > 1))) {
      return fail(400, "Choose a valid image height within the board.");
    }
    if (axis === "height") changes.height = snapBoardHeight(grid, body.height);
    else if (axis !== "width" || piece.height === undefined) changes.height = body.height;
  }
  if (body?.rotation !== undefined) {
    if (!Number.isFinite(body.rotation)) return fail(400, "Choose a valid rotation.");
    changes.rotation = (body.rotation % 360 + 360) % 360;
  }
  if (body?.x !== undefined || body?.y !== undefined) {
    if (!position(body)) return fail(400, "Choose a position within the board.");
    // Anchored resizes have already snapped their size and calculated the center.
    const anchored = axis !== undefined || (body.anchored === true && changes.width !== undefined);
    Object.assign(changes, anchored ? { x: body.x, y: body.y } : snapBoardPosition(grid, body));
    if (crossesWall(walls, piece, changes)) return fail(409, "A wall blocks this token.");
  }
  if (!Object.keys(changes).length) return fail(400, "Choose an image size or rotation.");
  return updatePiece(piece, body, changes);
}

export function createCampaignBoardApi({
  getState, update, observe, sheetAccess, sheetToken, sheetStats, writeSheetStat,
  imageDirectory, conditionOptions, editTokenConditions, campaignShips,
}) {
  const measurements = new Map();
  const liveListeners = new Map();

  function activeAccounts(campaign, user) {
    const connected = new Set(Array.from(liveListeners.get(campaign.id) ?? [], listener => listener.user));
    return campaign.members.filter(member => connected.has(member.id))
      .map(({ id, name }) => ({ name, isSeaMaster: id === campaign.ownerId,
        ...(user === campaign.ownerId && { id }) }));
  }

  function publishActiveAccounts(id) {
    const campaign = getState().campaigns.find(item => item.id === id);
    if (!campaign) return;
    const members = new Set(campaign.members.map(member => member.id));
    const playerPayload = JSON.stringify({ activeAccounts: activeAccounts(campaign) });
    const managerPayload = JSON.stringify({ activeAccounts: activeAccounts(campaign, campaign.ownerId) });
    for (const listener of liveListeners.get(id) ?? []) {
      if (members.has(listener.user)) listener.publishActiveAccounts(listener.user === campaign.ownerId ? managerPayload : playerPayload);
    }
  }

  function visibleMeasurements(campaign, user) {
    const isSeaMaster = campaign.ownerId === user;
    const view = selectedPlayerScene(campaign.board ?? emptyBoard, user);
    return [...(campaign.board?.measurements ?? []), ...(measurements.get(campaign.id)?.values() ?? [])]
      .filter(({ id, user: sender, sceneId, audience }) =>
        (isSeaMaster || sceneId === view.id) &&
        campaign.members.some(member => member.id === sender) &&
        (sender === user ? Boolean(id) : audience === "everyone" || (isSeaMaster && audience === "sea-master")))
      .map(({ id, user: sender, sceneId, name, points, shape, origin }) => ({
        sceneId, name: id && sender === user ? undefined : name, points, shape, origin,
        ...(id && { id, canDelete: sender === user }),
      }));
  }

  function publishMeasurements(id) {
    for (const listener of liveListeners.get(id) ?? []) listener.publishRulers();
  }

  function clearMeasurement(id, user) {
    const entries = measurements.get(id);
    const entry = entries?.get(user);
    if (!entry) return;
    clearTimeout(entry.timer);
    entries.delete(user);
    if (!entries.size) measurements.delete(id);
    publishMeasurements(id);
  }

  function findCampaign(data, id, user) {
    return data.campaigns.find(item => item.id === id && item.members.some(member => member.id === user));
  }

  function findSheet(campaign, link) {
    if (link?.type === "character") return campaign.assignments.find(sheet => sheet.id === link.id);
    if (link?.type === "npc") return campaign.npcs?.find(sheet => sheet.id === link.id);
  }

  const characterOwner = (sheet, type) => type === "character" ? sheet?.playerId : undefined;
  const controlsToken = (token, ownerId, user) => ownerId === user || token.controllers.includes(user);
  const visionPlayers = (token, ownerId) => token.visionPlayers ?? (ownerId ? [ownerId] : []);
  const currentPlayers = (campaign, players) => players?.filter(id => campaign.members.some(member => member.id === id));

  function canAdjustIndicator(campaign, token, sheet, indicator, user) {
    const access = sheet ? sheetAccess(campaign, sheet, user) : "none";
    const controls = (!token.link || Boolean(sheet)) && controlsToken(token, characterOwner(sheet, token.link?.type), user);
    if (editsLinkedStat(indicator, token.link?.type)) return access === "edit" || controls;
    return campaign.ownerId === user || controls;
  }

  function canApplyTokenDamage(campaign, token, sheet, user) {
    if (!sheet) return false;
    return sheetAccess(campaign, sheet, user) === "edit" ||
      (token.link.type === "npc" && token.controllers.includes(user));
  }

  function canEditTokenConditions(campaign, token, sheet, user) {
    if (token.link?.type === "character") return Boolean(sheet && sheetAccess(campaign, sheet, user) === "edit");
    return campaign.ownerId === user || (sheet
      ? sheetAccess(campaign, sheet, user) !== "none" && canApplyTokenDamage(campaign, token, sheet, user)
      : controlsToken(token, undefined, user));
  }

  const conditionOption = ({ name, hasStack, hasSource }) => ({ name, hasStack: Boolean(hasStack), hasSource: Boolean(hasSource) });
  const boardConditionOptions = conditionOptions.map(conditionOption);

  function tokenDamageResource(token, stats, stat) {
    const overrides = token.indicators?.filter(indicator => indicator?.stat === stat && Number.isFinite(indicator.value)) ?? [];
    const value = overrides[0]?.value ?? token.combatResources?.[stat] ?? stats?.[stat];
    return { value: value == null ? NaN : Number(value), overrides };
  }

  function damageResources(token, stats) {
    const health = tokenDamageResource(token, stats, "health");
    const endurance = tokenDamageResource(token, stats, "endurance");
    if (Number.isFinite(health.value) && Number.isFinite(endurance.value)) return { health, endurance };
  }

  function damageLimits(token, stats, resources) {
    return {
      minHealth: stats?.minima?.health ?? 0,
      minEndurance: stats?.minima?.endurance ?? 0,
      maxHealth: token.link.type === "character" && !resources.health.overrides.length ? stats?.maxima.health : undefined,
      maxEndurance: token.link.type === "character" && !resources.endurance.overrides.length ? stats?.maxima.endurance : undefined,
    };
  }

  function damageDefenses(token, stats, resources) {
    const protection = stats?.defense ?? {};
    const { armor, shield, weapons = [], darkMode = true } = protection;
    const typedEntries = [armor, shield].flatMap(item => Array.isArray(item?.toughnessEntries) ? item.toughnessEntries : []);
    const keys = new Set([...damageTypes, ...typedEntries.map(entry => entry?.type)].map(damageTypeKey).filter(Boolean));
    function toughnessProfile(useShield) {
      const setup = { ...protection, useShield };
      return {
        defaultToughness: effectiveToughness(setup, ""),
        toughnessByType: Object.fromEntries([...keys].map(key => [key, effectiveToughness(setup, key)])),
      };
    }
    return {
      ...damageLimits(token, stats, resources), darkMode,
      bleed: protection.bleed ?? bleedingDamage(token.conditions),
      unshielded: toughnessProfile(false),
      shielded: shield ? toughnessProfile(true) : undefined,
      shieldByDefault: Boolean(shield) && protection.useShield !== false,
      braceCost: defenseEnduranceCost("brace", shield),
      parryWeapons: weapons.filter(weapon => typeof weapon.name === "string")
        .map(weapon => ({ name: weapon.name, cost: defenseEnduranceCost("parry", null, weapon) })),
    };
  }

  function lightingFor(scene, campaign, user, ownerFor = token => characterOwner(findSheet(campaign, token.link), token.link?.type)) {
    const enabled = scene.lighting?.enabled ?? false;
    const walls = lightingWallSegments(scene);
    const lights = scene.lighting?.lights ?? [];
    const publicTokens = scene.tokens.filter(token => pieceLayer(token, "tokens") === "tokens");
    const tokenLights = publicTokens.filter(token => token.lightRadius > 0)
      .map(({ id: tokenId, x, y, lightRadius: radius, lightFade: fade }) => ({ tokenId, x, y, radius, fade }));
    const isSeaMaster = campaign.ownerId === user;
    const playerIds = new Set(campaign.members.filter(member => member.id !== user).map(member => member.id));
    const sources = publicTokens.filter(token => {
      const viewers = visionPlayers(token, ownerFor(token));
      return isSeaMaster ? viewers.some(viewer => playerIds.has(viewer)) : viewers.includes(user);
    });
    return { enabled, walls, lights, tokenLights, sources };
  }

  function snapshot(data, campaign, user) {
    const board = campaign.board ?? emptyBoard;
    const isSeaMaster = campaign.ownerId === user;
    const view = isSeaMaster ? { id: board.activeSceneId, revision: board.activeRevision } : selectedPlayerScene(board, user);
    const chat = chatPage(board.chat ?? [], user, isSeaMaster);
    const sheets = new Map();
    for (const [type, entries] of [["character", campaign.assignments], ["npc", campaign.npcs ?? []]]) {
      for (const sheet of entries) {
        sheets.set(sheet.id, {
          id: sheet.id, type, ...sheetToken(data, sheet, type),
          record: sheet,
          ownerId: characterOwner(sheet, type),
          visible: sheetAccess(campaign, sheet, user) !== "none",
        });
      }
    }
    const sheetValues = new Map();
    function getSheetValues(sheet) {
      if (!sheet) return;
      if (!sheetValues.has(sheet.id)) sheetValues.set(sheet.id, sheetStats(data, sheet.record, sheet.type));
      return sheetValues.get(sheet.id);
    }

    function readIndicators(token, sheet) {
      if (!isSeaMaster && token.link && !sheet?.visible &&
        !(sheet && pieceLayer(token, "tokens") === "tokens" && token.controllers.includes(user))) return;
      if (!token.indicators && !sheet) return;
      return Array.from({ length: indicatorCount }, (_, index) => {
        const indicator = tokenIndicator(token, sheet?.record, index);
        if (!indicator) return null;
        const { stat } = indicator;
        const stats = stat ? getSheetValues(sheet) : undefined;
        const value = indicator.value ?? token.combatResources?.[stat] ?? stats?.[stat];
        const max = indicator.max ?? stats?.maxima?.[stat];
        if (value === undefined && !sheet) return null;
        return {
          stat, value: Number.isFinite(value) ? value : null, max: validIndicatorMax(max) ? max : undefined,
          canAdjust: canAdjustIndicator(campaign, token, sheet?.record, indicator, user),
        };
      });
    }
    const visibleSheets = [...sheets.values()].filter(sheet => sheet.visible);
    function sceneSnapshot(scene) {
      const ownerFor = token => sheets.get(token.link?.id)?.ownerId;
      const { enabled, walls, lights, tokenLights, sources } = lightingFor(scene, campaign, user, ownerFor);
      const emitters = [...lights, ...tokenLights];
      const marks = lightingDoors(scene);
      const doors = marks.flatMap(({ id, revision, points, door }) => {
        if (!isSeaMaster && (door.secret || !visibleDoorPoint(points, { enabled, walls, sources, lights: emitters, scene }))) return [];
        return [{ id, revision, points, open: door.open, locked: door.locked, ...(isSeaMaster && { secret: door.secret }) }];
      });
      const visible = isSeaMaster ? scene.tokens : scene.tokens.filter(token => {
        const layer = pieceLayer(token, "tokens");
        return layer !== "sea-master" && (!enabled || layer === "map" ||
          ownerFor(token) === user || canSeeInLighting(walls, sources, emitters, token, scene));
      });
      const visibleIds = new Set(visible.map(token => token.id));
      const tokensBySheet = new Map();
      for (const { id, link } of visible) {
        if (!link) continue;
        const key = `${link.type}:${link.id}`;
        if (!tokensBySheet.has(key)) tokensBySheet.set(key, []);
        tokensBySheet.get(key).push(id);
      }
      const privateTokenIds = new Set(scene.tokens.filter(token => token.layer === "sea-master").map(token => token.id));
      const turnEntries = (scene.turnOrder?.entries ?? []).filter(entry => isSeaMaster || !privateTokenIds.has(entry.tokenId));
      const activeTurn = turnEntries.find(entry => entry.id === scene.turnOrder?.activeId) ?? turnEntries[0];
      return {
        id: scene.id, name: scene.name, background: scene.background ?? null, grid: { ...defaultGrid, ...scene.grid },
        ...(isSeaMaster && { seaMasterOpacity: scene.seaMasterOpacity ?? defaultSeaMasterOpacity }),
        lighting: {
          enabled, darkness: scene.lighting?.darkness ?? 0,
          walls: isSeaMaster || enabled ? walls : closedDoorSegments(marks),
          doors,
          lights: isSeaMaster || enabled ? lights : [],
          tokenLights: isSeaMaster || enabled ? tokenLights.map(({ tokenId, ...light }) => ({
            ...light, tokenId: visibleIds.has(tokenId) ? tokenId : undefined,
          })) : [],
          visionSources: enabled ? sources.map(({ id, x, y, vision }) => ({
            id, x, y, vision: vision ?? defaultTokenVision,
          })) : [],
        },
        carriedTokens: scene.tokens.filter(token => pieceLayer(token, "tokens") === "tokens" &&
          (isSeaMaster || controlsToken(token, ownerFor(token), user)))
          .map(token => ({
            id: token.id, label: token.customLabel ?? sheets.get(token.link?.id)?.name ?? token.label,
            lightRadius: token.lightRadius ?? 0,
            lightFade: token.lightFade,
          })),
        colors: { ...defaultSceneColors, ...scene.colors },
        scale: { ...defaultSceneScale, ...scene.scale },
        turnOrder: {
          activeId: activeTurn?.id ?? null,
          entries: turnEntries.map(({ id, title, value, author, link }) => ({
            id, title, value, canRemove: isSeaMaster || author === user,
            tokenIds: link ? tokensBySheet.get(`${link.type}:${link.id}`) ?? [] : undefined,
          })),
        },
        drawings: (scene.drawings ?? []).filter(mark => isSeaMaster || !["lighting", "sea-master"].includes(mark.layer))
          .map(({ author, ...mark }) => ({ ...mark, canErase: isSeaMaster || (pieceLayer(mark, "drawings") === "tokens" && author === user) }))
          .concat(isSeaMaster ? (scene.lighting?.walls ?? []).map(wall => ({ ...legacyWallDrawing(wall), canErase: true })) : [])
          .sort((left, right) => (left.stackOrder ?? 0) - (right.stackOrder ?? 0)),
        mapImages: (scene.mapImages ?? []).filter(piece => isSeaMaster || piece.layer !== "sea-master")
          .map(({ id, label, x, y, width, height, revision, rotation, locked, layer, stackOrder }) => ({
            id, label, x, y, width, height, revision, layer, stackOrder, rotation: rotation ?? 0, locked: locked ?? false, canMove: isSeaMaster,
        })),
        tokens: visible.map(token => {
          const sheet = sheets.get(token.link?.id);
          const playerToken = pieceLayer(token, "tokens") === "tokens";
          const viewers = currentPlayers(campaign, visionPlayers(token, sheet?.ownerId));
          const resources = (isSeaMaster || playerToken) && canApplyTokenDamage(campaign, token, sheet?.record, user)
            ? damageResources(token, getSheetValues(sheet))
            : undefined;
          const canEditConditions = (isSeaMaster || playerToken) && canEditTokenConditions(campaign, token, sheet?.record, user);
          const conditions = conditionEntries(token.link?.type === "character" ? sheet?.conditions : token.conditions)
            .map(({ id, name, hasStack, hasSource, stacks, source }) => ({
              id: canEditConditions ? String(id) : undefined, name, hasStack: Boolean(hasStack),
              stacks: hasStack ? conditionStacks(stacks) : undefined,
              hasSource: canEditConditions ? Boolean(hasSource) : undefined,
              source: canEditConditions && hasSource ? source : undefined,
            }));
          return {
            id: token.id, label: token.customLabel ?? sheet?.name ?? token.label, x: token.x, y: token.y, revision: token.revision,
            layer: token.layer, stackOrder: token.stackOrder,
            customLabel: isSeaMaster ? token.customLabel : undefined,
            defaultLabel: isSeaMaster ? sheet?.name ?? token.label : undefined,
            image: sheet?.image ?? token.image ?? null,
            canEditConditions,
            conditions,
            extraConditionOptions: canEditConditions && sheet?.conditionOptions?.length
              ? sheet.conditionOptions.map(conditionOption) : undefined,
            indicators: readIndicators(token, sheet),
            tokenIndicators: isSeaMaster ? token.indicators : undefined,
            sharedIndicators: isSeaMaster ? sheetIndicators(sheet?.record) : undefined,
            hasTokenDefaults: isSeaMaster && sheet ? Boolean(sheet.record.tokenDefaults) : undefined,
            indicatorMaxima: isSeaMaster ? getSheetValues(sheet)?.maxima : undefined,
            width: token.width,
            height: token.height,
            rotation: token.rotation ?? 0,
            locked: token.locked ?? false,
            canMove: isSeaMaster || (playerToken && controlsToken(token, sheet?.ownerId, user)),
            isOwned: !isSeaMaster && playerToken && sheet?.ownerId === user,
            canSeeFrom: isSeaMaster ? token.layer !== "map" : playerToken && viewers.includes(user),
            vision: isSeaMaster || (playerToken && viewers.includes(user)) ? token.vision ?? defaultTokenVision : undefined,
            lightRadius: isSeaMaster || (playerToken && controlsToken(token, sheet?.ownerId, user)) ? token.lightRadius ?? 0 : undefined,
            lightFade: isSeaMaster ? token.lightFade : undefined,
            visionPlayers: isSeaMaster ? viewers : undefined,
            damageTarget: resources && { health: resources.health.value, endurance: resources.endurance.value },
            damageDefenses: resources && damageDefenses(token, getSheetValues(sheet), resources),
            ownerId: isSeaMaster ? sheet?.ownerId : undefined,
            controllers: isSeaMaster ? token.controllers : undefined,
            link: sheet?.visible ? token.link : undefined,
          };
        }),
      };
    }
    return {
      name: campaign.name, isSeaMaster, activeSceneId: view.id, activeRevision: view.revision,
      defaultSceneId: board.activeSceneId,
      assignedSceneId: isSeaMaster ? undefined : playerSceneState(board, user)?.assignedSceneId,
      sceneOptions: board.scenes.filter(scene => isSeaMaster || playerCanOpenScene(board, user, scene))
        .map(({ id, name, playerAccess }) => ({ id, name, playerAccess: Boolean(playerAccess) })),
      chat: chat.messages, hasChatHistory: chat.hasMore,
      shipCombat: campaignShips.forBoard(data, campaign, user),
      campaignShips: campaignShips.list(campaign),
      conditionOptions: boardConditionOptions,
      folders: visibleCampaignFolders(campaign.folders, visibleSheets.map(sheet => sheet.record), isSeaMaster),
      sheets: visibleSheets.map(({ id, type, name, image, ownerId, record }) => ({
        id, type, name, image, folderId: record.folderId ?? null, canPlace: isSeaMaster || ownerId === user,
        rosterOrder: record.rosterOrder,
      })),
      scenes: board.scenes.filter(scene => isSeaMaster || scene.id === view.id).map(sceneSnapshot),
      ...(isSeaMaster ? {
        players: campaign.members.filter(member => member.id !== user).map(member => ({
          ...member, sceneId: selectedPlayerScene(board, member.id).id,
          assignedSceneId: playerSceneState(board, member.id)?.assignedSceneId,
        })),
        images: (board.images ?? []).map(({ id, label }) => ({ id, label })),
      } : {}),
    };
  }

  async function discardImage(name) {
    if (!name || getState().campaigns.some(({ board }) => board?.images?.some(image => image.image === name) ||
      board?.scenes.some(scene => scene.background === name || scene.mapImages?.some(piece => piece.image === name) ||
        scene.tokens.some(token => token.image === name)))) return;
    await rm(new URL(name, imageDirectory), { force: true }).catch(error => console.error("Board image cleanup failed", error));
  }

  return async function boardRoute(id, parts, method, active, body, upload) {
    const user = active.key;
    const data = getState();
    const campaign = findCampaign(data, id, user);
    if (!campaign) return missing();
    const isSeaMaster = campaign.ownerId === user;
    const [resource, sceneId, action, itemId, operation, ...rest] = parts;
    if (rest.length) return fail(404, "Board route not found.");
    if (!resource && !parts.length && method === "GET") {
      return result({ ...snapshot(data, campaign, user), measurements: visibleMeasurements(campaign, user),
        activeAccounts: activeAccounts(campaign, user) });
    }
    if (resource === "images") {
      if (!isSeaMaster) return fail(403, "Only the Sea Master can access the board image library.");
      if (method === "GET" && parts.length === 3 && action === "content") {
        const entry = campaign.board?.images?.find(image => image.id === sceneId);
        const image = entry && await readImage(imageDirectory, entry.image);
        return image ? { status: 200, image } : fail(404, "This library image is unavailable.");
      }
      if (method !== "POST" || parts.length !== 1 || !upload) return fail(404, "Board route not found.");
      const saved = await saveImage(imageDirectory, upload);
      if (saved.status !== 201) return fail(saved.status, saved.error);
      try {
        const response = await update(next => {
          const current = findCampaign(next, id, user);
          if (!current) return missing();
          const board = current.board ??= structuredClone(emptyBoard);
          const original = decodeURIComponent(upload.headers["x-compendium-filename"] ?? "");
          const label = original.replace(/\.[^.]+$/, "").trim().slice(0, 60) || "Board image";
          const entry = { id: randomUUID(), label, image: saved.name };
          (board.images ??= []).push(entry);
          return result({ id: entry.id, label }, 201);
        });
        if (response.status >= 400) await discardImage(saved.name);
        return response;
      } catch (error) {
        await discardImage(saved.name);
        throw error;
      }
    }
    if (resource === "events" && parts.length === 1 && method === "GET") {
      return { status: 200, subscribe(send) {
        let last;
        let lastMeasurements = "[]";
        let lastActiveAccounts;
        function publishRulers(current = findCampaign(getState(), id, user)) {
          if (!current) return;
          const rulers = visibleMeasurements(current, user);
          const key = JSON.stringify(rulers);
          if (key !== lastMeasurements) {
            lastMeasurements = key;
            send(JSON.stringify({ measurements: rulers }));
          }
        }
        function publish() {
          const state = getState();
          const current = findCampaign(state, id, user);
          const board = current ? snapshot(state, current, user) : { unavailable: true };
          const payload = JSON.stringify(board);
          if (payload !== last) {
            const initial = last === undefined && current;
            last = payload;
            if (initial) {
              const presence = { activeAccounts: activeAccounts(current, user) };
              lastActiveAccounts = JSON.stringify(presence);
              send(JSON.stringify({ ...board, ...presence }));
            } else {
              send(payload, !current);
            }
          }
          publishRulers(current);
        }
        const listeners = liveListeners.get(id) ?? new Set();
        const listener = {
          user,
          publishActiveAccounts(payload) {
            if (payload === lastActiveAccounts) return;
            lastActiveAccounts = payload;
            send(payload);
          },
          publishRulers: () => publishRulers(),
          publishPing(ping) {
            const current = findCampaign(getState(), id, user);
            if (current && (current.ownerId === user || selectedPlayerScene(current.board ?? emptyBoard, user).id === ping.sceneId)) {
              send(JSON.stringify({ ping }));
            }
          },
        };
        liveListeners.set(id, listeners);
        listeners.add(listener);
        const unsubscribe = observe(publish);
        publish();
        publishActiveAccounts(id);
        return () => {
          unsubscribe();
          listeners.delete(listener);
          if (!listeners.size) liveListeners.delete(id);
          else publishActiveAccounts(id);
        };
      } };
    }
    if (resource === "measurement" && parts.length === 2 && method === "DELETE") {
      return update(next => {
        const current = findCampaign(next, id, user);
        if (!current) return missing();
        const saved = current.board?.measurements;
        const index = saved?.findIndex(item => item.id === sceneId && item.user === user) ?? -1;
        if (index === -1) return fail(404, "This measurement is unavailable to your account.");
        saved.splice(index, 1);
        return result({});
      });
    }
    if (resource === "measurement" && parts.length === 1 && method === "POST") {
      const { points, audience, sceneId: rulerScene, shape, origin, retain } = body ?? {};
      if (!Array.isArray(points) || points.length > maxMeasurementPoints || !points.every(position)) {
        return fail(400, "Choose valid measurement points.");
      }
      if ((shape !== undefined || origin !== undefined) &&
        (!measurementShapes.includes(shape) || !measurementOrigins.includes(origin) || points.length > 2)) {
        return fail(400, "Choose a valid measurement shape and origin.");
      }
      if (retain !== undefined && typeof retain !== "boolean") return fail(400, "Choose whether to keep the measurement.");
      if (retain && !points.some(point => point.x !== points[0].x || point.y !== points[0].y)) {
        return fail(400, "Measure between at least two different points.");
      }
      if (!points.length) {
        clearMeasurement(id, user);
        return result({});
      }
      if (!["everyone", "sea-master"].includes(audience) && !(retain && audience === "you")) {
        return fail(400, "Choose who can see the measurement.");
      }
      const board = campaign.board ?? emptyBoard;
      if (!board.scenes.some(scene => scene.id === rulerScene) || (!isSeaMaster && selectedPlayerScene(board, user).id !== rulerScene)) {
        return fail(404, "This scene is unavailable to your account.");
      }
      const measurement = {
        user, sceneId: rulerScene, audience, name: campaign.members.find(member => member.id === user).name,
        points: points.map(({ x, y }) => ({ x, y })), shape, origin,
      };
      if (retain) {
        return update(next => {
          const current = findCampaign(next, id, user);
          if (!current) return missing();
          if (!current.board?.scenes.some(scene => scene.id === rulerScene) ||
            (current.ownerId !== user && selectedPlayerScene(current.board, user).id !== rulerScene)) {
            return fail(404, "This scene is unavailable to your account.");
          }
          const saved = { ...measurement, id: randomUUID() };
          (current.board.measurements ??= []).push(saved);
          return result({ id: saved.id }, 201);
        });
      }
      const entries = measurements.get(id) ?? new Map();
      clearTimeout(entries.get(user)?.timer);
      const timer = setTimeout(() => clearMeasurement(id, user), 60_000);
      timer.unref();
      entries.set(user, { ...measurement, timer });
      measurements.set(id, entries);
      publishMeasurements(id);
      return result({});
    }
    if (resource === "chat" && parts.length === 1 && method === "POST") {
      const text = boundedText(body?.text, 1000);
      if (!text) return fail(400, "Enter a message of 1 to 1,000 characters.");
      const whisperCommand = /^\/w(?=\s|$)/i.exec(text);
      const whisper = whisperCommand ? text.slice(whisperCommand[0].length).trim() : "";
      if (whisperCommand && !whisper) return fail(400, "Enter a message after /w.");
      const command = /^\/(roll|gmroll|secretroll)(?=\s|$)/i.exec(text);
      const audience = { gmroll: "gm", secretroll: "secret" }[command?.[1].toLowerCase()];
      const roll = !whisper && (command || /\bd\d|\d+d\d/i.test(text))
        ? rollChatExpression(command ? text.slice(command[0].length) : text) : undefined;
      if (command && !roll) {
        const prefix = command[0].toLowerCase();
        return fail(400, `Enter a dice expression like ${prefix} 1d20 + 1d6, ${prefix} 4d6k3, or ${prefix} 4d6r2. Use up to 100 dice.`);
      }
      return update(next => {
        const current = findCampaign(next, id, user);
        if (!current) return missing();
        const board = current.board ??= structuredClone(emptyBoard);
        const message = {
          id: randomUUID(), createdAt: new Date().toISOString(),
          sender: current.members.find(member => member.id === user).name,
          ...(roll ? { type: "roll", check: "formula", ...roll } : { type: "message", text: whisper || text }),
          ...(whisper && { audience: "secret" }),
          ...(audience && { audience, authorId: user }),
        };
        appendChat(board, message);
        if (whisper) return result({ whisper: true }, 201);
        if (audience === "secret") return result({ secretRoll: true }, 201);
        return result({ id: message.id }, 201);
      });
    }
    if (resource === "chat" && sceneId === "compendium" && parts.length === 2 && method === "POST") {
      const title = boundedText(body?.title, 200);
      const trail = boundedText(body?.trail, 400);
      const excerpt = boundedText(body?.excerpt, 480);
      const { occurrence } = body ?? {};
      if (!title || typeof body.trail !== "string" || (body.trail.trim() && !trail) ||
        typeof body.excerpt !== "string" || (body.excerpt.trim() && !excerpt) ||
        !Number.isInteger(occurrence) || occurrence < 0 || occurrence > 10000) {
        return fail(400, "Choose a valid compendium section to share.");
      }
      return update(next => {
        const current = findCampaign(next, id, user);
        if (!current) return missing();
        const board = current.board ??= structuredClone(emptyBoard);
        const message = {
          id: randomUUID(), type: "compendium", createdAt: new Date().toISOString(),
          sender: current.members.find(member => member.id === user).name,
          section: { title, trail, occurrence, excerpt },
        };
        appendChat(board, message);
        return result({ id: message.id }, 201);
      });
    }
    if (resource === "chat" && sceneId === "history" && parts.length <= 3 && method === "GET") {
      const chat = campaign.board?.chat ?? [];
      if (!action) return result(chatPage(chat, user, isSeaMaster, { skip: visibleChatLimit }));
      const before = chat.findIndex(entry => entry.id === action && canSeeChat(entry, user, isSeaMaster));
      const live = chatPage(chat, user, isSeaMaster);
      if (before === -1 || live.messages.some(message => message.id === action)) {
        return fail(404, "This chat history page is unavailable.");
      }
      return result(chatPage(chat, user, isSeaMaster, { before }));
    }
    if (resource === "chat" && parts.length === 3 && action === "damage" && method === "POST") {
      return update(next => {
        const current = findCampaign(next, id, user);
        if (!current) return missing();
        const entry = current.board?.chat?.find(message => message.id === sceneId);
        const isSeaMaster = current.ownerId === user;
        if (!entry?.attack || !canSeeChat(entry, user, isSeaMaster)) {
          return fail(404, "This attack is unavailable to your account.");
        }
        if (entry.authorId !== user && !isSeaMaster) {
          return fail(403, "Only the attacker or the Sea Master can roll this damage.");
        }
        if (entry.damageRoll) return result({ damageRoll: entry.damageRoll });
        const formula = damageFormula(entry.attack.damageDice);
        if (!formula) return fail(400, "This attack does not have a supported damage formula.");
        const { expression, count, sides, modifier } = formula;
        const dice = Array.from({ length: count }, () => randomInt(1, sides + 1));
        entry.damageRoll = { expression, dice, modifier, total: dice.reduce((sum, die) => sum + die, modifier) };
        return result({ damageRoll: entry.damageRoll }, 201);
      });
    }
    if (resource === "chat" && parts.length === 3 && action === "apply-damage" && method === "POST") {
      const { sceneId: targetSceneId, tokenId, activeRevision, armorPiercing = false, defense = "dodge", parryWeapon,
        incomingDamage: enteredDamage, damageType: enteredType, headshot: enteredHeadshot, useShield } = body ?? {};
      if (typeof targetSceneId !== "string" || typeof tokenId !== "string" || typeof armorPiercing !== "boolean" ||
        (enteredDamage !== undefined && (!Number.isFinite(enteredDamage) || enteredDamage < 0 || !Number.isFinite(enteredDamage * 2))) ||
        (enteredType !== undefined && typeof enteredType !== "string") ||
        (enteredHeadshot !== undefined && typeof enteredHeadshot !== "boolean") ||
        (useShield !== undefined && (defense !== "brace" || typeof useShield !== "boolean")) ||
        !["dodge", "brace", "parry"].includes(defense)) {
        return fail(400, "Select a token and choose how to apply the damage.");
      }
      return update(next => {
        const current = findCampaign(next, id, user);
        if (!current) return missing();
        const board = current.board;
        const entry = board?.chat?.find(message => message.id === sceneId);
        const isSeaMaster = current.ownerId === user;
        if (!entry?.attack || !entry.damageRoll || !canSeeChat(entry, user, isSeaMaster)) {
          return fail(404, "This damage roll is unavailable to your account.");
        }
        const view = selectedPlayerScene(board, user);
        if (!isSeaMaster && (targetSceneId !== view.id || activeRevision !== view.revision)) {
          return fail(409, "The active scene changed. Select the target again.");
        }
        const targetScene = board.scenes.find(scene => scene.id === targetSceneId);
        const token = targetScene?.tokens.find(item => item.id === tokenId);
        if (!token || (!isSeaMaster && pieceLayer(token, "tokens") !== "tokens")) return fail(404, "This token is unavailable.");
        const sheet = findSheet(current, token.link);
        if (!canApplyTokenDamage(current, token, sheet, user)) {
          return fail(403, "You cannot apply damage to this token.");
        }
        if (entry.damageTargets?.includes(tokenId)) return fail(409, "This damage roll was already applied to this token.");

        const type = token.link.type;
        const stats = sheetStats(next, sheet, type);
        const resources = damageResources(token, stats);
        if (!resources || !stats) return fail(400, "This token needs Health and Endurance values to take damage.");
        const protection = stats.defense ?? {};
        const { shield, weapons = [], bleed = bleedingDamage(token.conditions) } = protection;
        if (useShield && !shield) return fail(400, "Choose a token with an equipped shield to use it.");
        const bracingWithShield = defense === "brace" && Boolean(shield) && (useShield ?? protection.useShield ?? true);
        const weapon = defense === "parry" && typeof parryWeapon === "string" && weapons.find(item => item.name === parryWeapon);
        if (defense === "parry" && !weapon) return fail(400, "Choose a weapon equipped by this token to parry.");
        const enduranceCost = defenseEnduranceCost(defense, bracingWithShield ? shield : null, weapon);
        const incomingDamage = enteredDamage ?? Math.max(0, entry.damageRoll.total);
        const rolledType = entry.attack.damageType || "Physical";
        const damageType = enteredType === undefined ? rolledType :
          [...damageTypes, rolledType].find(type => damageTypeKey(type) === damageTypeKey(enteredType));
        if (!damageType) return fail(400, "Choose a damage type.");
        const headshot = enteredHeadshot ?? (entry.attack.shot === "head");
        const { nextHealth, nextEndurance, healthLost, enduranceLost } = resolveIncomingDamage({
          incoming: incomingDamage, headshot, armorPiercing, defense,
          toughness: effectiveToughness({ ...protection, useShield: bracingWithShield }, damageType), bleed, enduranceCost,
          health: resources.health.value, endurance: resources.endurance.value,
          ...damageLimits(token, stats, resources),
        });
        for (const [stat, value, lost] of [["health", nextHealth, healthLost], ["endurance", nextEndurance, enduranceLost]]) {
          if (!lost) continue;
          const { overrides } = resources[stat];
          for (const indicator of overrides) indicator.value = value;
          if (type === "npc") (token.combatResources ??= {})[stat] = value;
          else if (!overrides.length) writeSheetStat(next, sheet, stat, value, stats);
        }
        (entry.damageTargets ??= []).push(tokenId);
        appendChat(board, {
          id: randomUUID(), type: "damage-taken", createdAt: new Date().toISOString(),
          sender: current.members.find(member => member.id === user).name,
          audience: token.layer === "sea-master" ? "secret" : entry.audience, authorId: entry.authorId,
          character: token.customLabel ?? sheetToken(next, sheet, type).name,
          damage: {
            incomingDamage, damageType, defense, headshot, armorPiercing, enduranceLost, healthLost,
            ...(defense === "brace" && { useShield: bracingWithShield }),
            ...(weapon && { parryWeapon: weapon.name }),
          },
        });
        return result({ healthLost, enduranceLost }, 201);
      });
    }
    if (resource === "rolls" && parts.length === 1 && method === "POST") {
      const { check, label, mode, modifier, audience, count, sides } = body ?? {};
      const isDiceRoll = check === "dice";
      const link = chatSheetLink(body ?? {});
      const attack = check === "attack" ? attackDetails(body.attack) : undefined;
      const validSheetCheck = link && typeof label === "string" && (
        check === "stat" && Object.hasOwn(characterStats, label) ||
        link.type === "character" && check === "skill" && characterSkills.has(label) ||
        attack && boundedText(label, 200)
      );
      const validDiceRoll = boardDiceSides.includes(sides) && Number.isInteger(count) && count >= 1 && count <= 100 &&
        (mode === "normal" || (sides === 20 && count === 1));
      if (!(isDiceRoll ? validDiceRoll : validSheetCheck) ||
        !rollModes.includes(mode) || !rollAudiences.includes(audience) ||
        !Number.isSafeInteger(modifier) || Math.abs(modifier) > maxRollModifier) {
        return fail(400, "Choose a valid roll, an integer modifier, a roll mode, and a chat audience.");
      }
      return update(next => {
        const current = findCampaign(next, id, user);
        if (!current) return missing();
        let source = { sides };
        if (!isDiceRoll) {
          const sheet = findSheet(current, link);
          const access = sheet ? sheetAccess(current, sheet, user) : "none";
          if (access === "none") return fail(404, "This sheet is unavailable to your account.");
          if (attack && link.type === "character" && access !== "edit") {
            return fail(403, "Attack rolls require edit access to the character sheet.");
          }
          source = { label: label.trim(), character: sheetToken(next, sheet, link.type).name };
        }
        const board = current.board ??= structuredClone(emptyBoard);
        const dice = isDiceRoll && mode === "normal" ? Array.from({ length: count }, () => randomInt(1, sides + 1)) : null;
        const roll = dice ? { dice, modifier, total: dice.reduce((sum, value) => sum + value, modifier) }
          : rollCharacterCheck(mode, modifier - (attack?.shot === "head" ? headshotAttackPenalty : 0));
        appendChat(board, {
          id: randomUUID(), type: "roll", createdAt: new Date().toISOString(),
          sender: current.members.find(member => member.id === user).name,
          authorId: user, audience, check, mode, ...source, ...(attack && { attack }), ...roll,
        });
        return result({}, 201);
      });
    }
    if (["abilities", "conditions"].includes(resource) && parts.length === 1 && method === "POST") {
      const condition = resource === "conditions";
      const type = condition ? "condition" : "ability";
      const details = condition ? chatCondition(body) : chatAbility(body);
      const link = chatSheetLink(body ?? {});
      if (!link || !details) {
        return fail(400, condition ? "Choose a condition with a valid name, description, and stack count."
          : "Choose an ability with a valid name, description, and costs.");
      }
      return update(next => {
        const current = findCampaign(next, id, user);
        if (!current) return missing();
        const sheet = findSheet(current, link);
        if (!sheet || sheetAccess(current, sheet, user) === "none") {
          return fail(404, "This sheet is unavailable to your account.");
        }
        const board = current.board ??= structuredClone(emptyBoard);
        const message = {
          id: randomUUID(), type, createdAt: new Date().toISOString(),
          sender: current.members.find(member => member.id === user).name,
          character: sheetToken(next, sheet, link.type).name, [type]: details,
        };
        appendChat(board, message);
        return result({ id: message.id }, 201);
      });
    }
    if (resource === "perform-action" && parts.length === 1 && method === "POST") {
      const ability = chatAbility(body);
      const link = chatSheetLink(body ?? {});
      const { cost, endurance, minEndurance = 0, target, breather } = body ?? {};
      if (!ability || !link || !Number.isFinite(cost) || cost < 0 || !Number.isFinite(endurance) ||
        !Number.isFinite(minEndurance) || (target && link.type !== "npc")) {
        return fail(400, "Choose an action and enter a valid Endurance cost.");
      }
      const breatherCost = link.type === "character" ? breatherActionCost(ability.name) : 0;
      if (breatherCost && cost !== 0) return fail(400, "Catch a Breather has no Endurance cost.");
      return update(next => {
        const current = findCampaign(next, id, user);
        if (!current) return missing();
        const sheet = findSheet(current, link);
        const access = sheet ? sheetAccess(current, sheet, user) : "none";
        if (access === "none") return fail(404, "This sheet is unavailable to your account.");
        const board = current.board ??= structuredClone(emptyBoard);
        let token;
        if (target) {
          const view = selectedPlayerScene(board, user);
          if (current.ownerId !== user && (target.sceneId !== view.id || target.activeRevision !== view.revision)) {
            return fail(409, "The active scene changed. Open the NPC token again.");
          }
          const scene = board.scenes.find(item => item.id === target.sceneId);
          token = scene?.tokens.find(item => item.id === target.tokenId && item.link?.type === "npc" && item.link.id === link.id);
          if (!token || (current.ownerId !== user && pieceLayer(token, "tokens") !== "tokens")) {
            return fail(404, "This NPC token is unavailable.");
          }
        }
        if (!(token ? canApplyTokenDamage(current, token, sheet, user) : access === "edit")) {
          return fail(403, "You do not have permission to spend this sheet’s Endurance.");
        }
        const isNpc = link.type === "npc";
        const stats = isNpc ? sheetStats(next, sheet, "npc") : undefined;
        const resource = token ? tokenDamageResource(token, stats, "endurance") : undefined;
        const currentEndurance = isNpc ? resource?.value ?? Number(sheet.combatEndurance ?? stats.endurance) : endurance;
        if (!Number.isFinite(currentEndurance) || currentEndurance !== endurance) {
          return fail(409, "Endurance changed. Review the current value and try again.");
        }
        if (cost > Math.max(0, currentEndurance - (isNpc ? 0 : minEndurance))) {
          return fail(409, "There is not enough Endurance to perform this action.");
        }
        let remaining = currentEndurance - cost;
        let recovery;
        if (breatherCost) {
          const saved = breather === undefined ? sheetStats(next, sheet, "character") : undefined;
          const { grit, level, maxEndurance } = breather ?? { grit: saved?.grit, level: saved?.level, maxEndurance: saved?.maxima.endurance };
          if (!Number.isFinite(grit) || !Number.isInteger(level) || level < 1 || level > 20 || !Number.isFinite(maxEndurance)) {
            return fail(400, "Catch a Breather needs valid Grit, Level, and maximum Endurance.");
          }
          const die = randomInt(1, 11);
          const levelBonus = breatherCost === 3 ? level : 0;
          const total = die + grit + levelBonus;
          remaining = Math.max(currentEndurance, Math.min(maxEndurance, currentEndurance + Math.max(0, total)));
          recovery = { die, grit, level: levelBonus, total, regained: remaining - currentEndurance };
        }
        if (isNpc && cost > 0) {
          if (token) {
            for (const indicator of resource.overrides) indicator.value = remaining;
            (token.combatResources ??= {}).endurance = remaining;
          } else sheet.combatEndurance = remaining;
        }
        appendChat(board, {
          id: randomUUID(), type: "ability", createdAt: new Date().toISOString(),
          sender: current.members.find(member => member.id === user).name,
          character: token?.customLabel ?? sheetToken(next, sheet, link.type).name, ability,
          ...(token?.layer === "sea-master" && { audience: "secret", authorId: user }),
          performed: { cost, ...(recovery && { recovery }) },
        });
        return result({ endurance: remaining, ...(recovery && { recovery }) }, 201);
      });
    }
    if (resource === "damage-taken" && parts.length === 1 && method === "POST") {
      const link = chatSheetLink(body ?? {});
      const { incomingDamage, enduranceLost, healthLost, defense, headshot, armorPiercing, useShield } = body ?? {};
      const damageType = boundedText(body?.damageType, 30);
      const amounts = [incomingDamage, enduranceLost, healthLost];
      if (link?.type !== "character" || !damageType || !["dodge", "brace", "parry"].includes(defense) ||
        typeof headshot !== "boolean" || typeof armorPiercing !== "boolean" ||
        (useShield !== undefined && (defense !== "brace" || typeof useShield !== "boolean")) ||
        amounts.some(amount => !Number.isFinite(amount) || amount < 0) || !amounts.some(amount => amount > 0)) {
        return fail(400, "Choose a character, valid damage amounts, and a defense.");
      }
      return update(next => {
        const current = findCampaign(next, id, user);
        if (!current) return missing();
        const sheet = findSheet(current, link);
        const access = sheet ? sheetAccess(current, sheet, user) : "none";
        if (access === "none") return fail(404, "This character is unavailable to your account.");
        if (access !== "edit") return fail(403, "Reporting damage requires edit access to the character sheet.");
        const board = current.board ??= structuredClone(emptyBoard);
        const message = {
          id: randomUUID(), type: "damage-taken", createdAt: new Date().toISOString(),
          sender: current.members.find(member => member.id === user).name,
          character: sheetToken(next, sheet, link.type).name,
          damage: { incomingDamage, damageType, defense, headshot, armorPiercing, enduranceLost, healthLost,
            ...(useShield !== undefined && { useShield }) },
        };
        appendChat(board, message);
        return result({ id: message.id }, 201);
      });
    }
    if (method === "POST" && parts.length === 1 && resource === "scene-view") {
      const { sceneId: requested } = body ?? {};
      if (isSeaMaster) return fail(403, "The Sea Master previews scenes from the scene menu.");
      if (requested !== null && typeof requested !== "string") return fail(400, "Choose a scene to open.");
      return update(next => {
        const current = findCampaign(next, id, user);
        if (!current) return missing();
        const board = current.board ??= structuredClone(emptyBoard);
        const chosen = board.scenes.find(scene => scene.id === requested);
        if (requested !== null && (!chosen || !playerCanOpenScene(board, user, chosen))) {
          return fail(404, "This scene is unavailable to your account.");
        }
        updatePlayerScene(board, user, { selectedSceneId: requested === board.activeSceneId ? null : requested });
        return result({});
      });
    }
    if (method === "POST" && parts.length === 1 && resource === "player-scene") {
      if (!isSeaMaster) return fail(403, "Only the Sea Master can assign a player's scene.");
      const { playerId, sceneId: requestedSceneId } = body ?? {};
      if (typeof playerId !== "string" || (requestedSceneId !== null && typeof requestedSceneId !== "string")) {
        return fail(400, "Choose a player and a scene.");
      }
      return update(next => {
        const current = findCampaign(next, id, user);
        if (!current) return missing();
        if (playerId === user || !current.members.some(member => member.id === playerId)) {
          return fail(404, "This player is unavailable.");
        }
        const board = current.board ??= structuredClone(emptyBoard);
        if (requestedSceneId !== null && !board.scenes.some(scene => scene.id === requestedSceneId)) {
          return fail(404, "This scene is unavailable.");
        }
        const assignedSceneId = requestedSceneId === board.activeSceneId ? null : requestedSceneId;
        updatePlayerScene(board, playerId, { assignedSceneId, selectedSceneId: undefined });
        return result({ assignedSceneId });
      });
    }
    if (resource !== "scenes") return fail(404, "Board route not found.");

    const activeBoard = campaign.board ?? emptyBoard;
    const scene = activeBoard.scenes.find(item => item.id === sceneId);
    const activeView = selectedPlayerScene(activeBoard, user);
    if (sceneId && (!scene || (!isSeaMaster && scene.id !== activeView.id))) {
      return fail(404, "This scene is unavailable to your account.");
    }
    if (scene && action === "ping" && parts.length === 3 && method === "POST") {
      if (!position(body)) return fail(400, "Choose a point on the board to ping.");
      if (!isSeaMaster && body.activeRevision !== activeView.revision) {
        return fail(409, "The active scene changed. Try the ping again.");
      }
      const ping = { sceneId, x: body.x, y: body.y };
      for (const listener of liveListeners.get(id) ?? []) listener.publishPing(ping);
      return result({}, 201);
    }
    if (action === "turn-order" && ((method === "POST" && (parts.length === 3 || parts.length === 4)) ||
      (method === "DELETE" && parts.length === 4))) {
      return update(next => {
        const current = findCampaign(next, id, user);
        if (!current) return missing();
        const manager = current.ownerId === user;
        const board = current.board;
        const selected = board?.scenes.find(item => item.id === sceneId);
        if (!selected || (!manager && sceneId !== selectedPlayerScene(board, user).id)) {
          return fail(404, "This scene is unavailable to your account.");
        }
        const order = selected.turnOrder ??= { entries: [], activeId: null };
        const { entries } = order;
        const activeId = order.activeId ?? entries[0]?.id ?? null;
        const activeIndex = entries.findIndex(entry => entry.id === activeId);
        if (method === "DELETE") {
          const index = entries.findIndex(entry => entry.id === itemId && (manager || (entry.author === user &&
            !selected.tokens.some(token => token.id === entry.tokenId && token.layer === "sea-master"))));
          if (index === -1) return fail(404, "This turn is unavailable to your account.");
          entries.splice(index, 1);
          if (order.activeId === itemId) order.activeId = (entries[index] ?? entries[0])?.id ?? null;
          return result({});
        }
        if (itemId === "advance") {
          if (!manager) return fail(403, "Only the Sea Master can advance the turn order.");
          const { direction, activeId: expected } = body ?? {};
          if (![-1, 1].includes(direction)) return fail(400, "Choose the previous or next turn.");
          if (expected !== activeId) return fail(409, "The active turn changed. Try again.");
          if (entries.length) order.activeId = entries[(activeIndex + direction + entries.length) % entries.length].id;
          return result({ activeId: order.activeId });
        }
        const { value, tokenId, position } = body ?? {};
        if (itemId && !manager) return fail(403, "Only the Sea Master can edit the turn order.");
        if ((!itemId || value !== undefined || position === undefined) &&
          (!Number.isFinite(value) || Math.abs(value) > maxRollModifier)) {
          return fail(400, `Enter an initiative value from -${maxRollModifier} to ${maxRollModifier}.`);
        }
        if (itemId) {
          const entry = entries.find(turn => turn.id === itemId);
          if (!entry) return fail(404, "This turn is unavailable to your account.");
          if (position !== undefined && (!Number.isInteger(position) || position < 1 || position > entries.length)) {
            return fail(400, "Choose a position within the turn list.");
          }
          if (position !== undefined || (value !== undefined && value !== entry.value)) {
            if (value !== undefined) entry.value = value;
            placeTurn(entries, entry, position);
            order.activeId = activeId;
          }
          return result({ id: entry.id });
        }
        const link = chatSheetLink(body ?? {});
        let title;
        let existing;
        if (link) {
          const sheet = findSheet(current, link);
          const access = sheet ? sheetAccess(current, sheet, user) : "none";
          if (access === "none") return fail(404, "This sheet is unavailable to your account.");
          const token = tokenId === undefined ? undefined : selected.tokens.find(item =>
            item.id === tokenId && item.link?.id === link.id && item.link.type === link.type &&
            (manager || pieceLayer(item, "tokens") === "tokens"));
          if (tokenId !== undefined && !token) return fail(404, "This token is unavailable on this scene.");
          if (access !== "edit" && !(token && controlsToken(token, characterOwner(sheet, link.type), user))) {
            return fail(403, "You need edit access to the sheet or control of the token to add its turn.");
          }
          title = token?.customLabel ?? sheetToken(next, sheet, link.type).name;
          existing = entries.find(entry => entry.link?.type === link.type && entry.link.id === link.id && entry.tokenId === tokenId);
        } else {
          if (!manager) return fail(403, "Only the Sea Master can add custom turns.");
          title = boundedText(body?.title, 80);
          if (!title) return fail(400, "Enter a turn title of 1 to 80 characters.");
        }
        const entry = existing ?? { id: randomUUID(), author: user, link, tokenId };
        const reposition = !existing || entry.value !== value;
        Object.assign(entry, { title, value });
        if (reposition) placeTurn(entries, entry);
        return result({ id: entry.id }, existing ? 200 : 201);
      });
    }
    if (method === "POST" && itemId && operation === "layer" && parts.length === 5 &&
      ["drawings", "tokens", "map-images"].includes(action)) {
      if (!isSeaMaster) return fail(403, "Only the Sea Master can move pieces between layers.");
      const { layer, revision } = body ?? {};
      if (!boardPieceLayers.includes(layer)) return fail(400, "Choose a board layer.");
      return update(next => {
        const current = findCampaign(next, id, user);
        if (!current) return missing();
        const selected = current.board?.scenes.find(item => item.id === sceneId);
        const pieces = action === "tokens" ? selected?.tokens
          : action === "map-images" ? selected?.mapImages : selected?.drawings;
        const legacyWalls = action === "drawings" ? selected?.lighting?.walls : undefined;
        const oldWall = legacyWalls?.find(item => item.id === itemId);
        const piece = oldWall ? legacyWallDrawing(oldWall) : pieces?.find(item => item.id === itemId);
        if (!piece || piece.door) return fail(404, "This board piece is unavailable to move.");
        if (piece.revision !== revision) return fail(409, "This board piece changed. Try again.");
        if (pieceLayer(piece, action) === layer) return result({ layer, revision });
        if (layer === pieceLayer(undefined, action)) delete piece.layer;
        else piece.layer = layer;
        delete piece.stackOrder;
        delete piece.wallType;
        delete piece.wallReversed;
        piece.revision = randomUUID();
        if (oldWall) {
          legacyWalls.splice(legacyWalls.indexOf(oldWall), 1);
          (selected.drawings ??= []).push({ ...piece, author: user });
        }
        return result({ layer, revision: piece.revision });
      });
    }
    const lock = method === "POST" && parts.length === 5 && operation === "lock" && itemId &&
      ["drawings", "tokens", "map-images"].includes(action);
    const doorToggle = method === "POST" && action === "drawings" && itemId && operation === "door" && parts.length === 5;
    const drawingOrder = method === "POST" && action === "drawings" && itemId && operation === "order" && parts.length === 5;
    if (method === "DELETE" && action === "drawings" && itemId && parts.length === 4) {
      if (!isSeaMaster) return fail(403, "Only the Sea Master can delete doors.");
      return update(next => {
        const current = findCampaign(next, id, user);
        if (!current) return missing();
        const selected = current.board?.scenes.find(item => item.id === sceneId);
        const index = selected?.drawings?.findIndex(mark => mark.id === itemId && mark.kind === "door" && mark.layer === "lighting") ?? -1;
        if (index === -1) return fail(404, "This door is unavailable.");
        selected.drawings.splice(index, 1);
        return result({});
      });
    }
    if (method === "POST" && action === "drawings" && (parts.length === 3 || parts.length === 4 || lock || doorToggle || drawingOrder)) {
      const removing = itemId === "erase";
      const editing = Boolean(itemId) && !removing;
      const mark = itemId ? undefined : validateDrawing(body);
      const ids = body?.ids;
      if (removing ? !Array.isArray(ids) || !ids.length || ids.length > drawingSceneLimit ||
        !ids.every(id => typeof id === "string" && id.length <= 36) : !editing && !mark) {
        return fail(400, "Choose valid drawing points, text, or marks to erase.");
      }
      return update(next => {
        const current = findCampaign(next, id, user);
        if (!current) return missing();
        const board = current.board;
        const selected = board?.scenes.find(item => item.id === sceneId);
        if (!selected) return fail(404, "This scene is unavailable to your account.");
        const view = selectedPlayerScene(board, user);
        if (!isSeaMaster && (sceneId !== view.id || body?.activeRevision !== view.revision)) {
          return fail(409, "The active scene changed. Select the scene again.");
        }
        const drawings = selected.drawings ??= [];
        const legacy = selected.lighting?.walls ?? [];
        if (removing) {
          const erase = new Set(ids);
          if (!isSeaMaster && (drawings.some(item => erase.has(item.id) && (item.layer || item.author !== user)) ||
            legacy.some(wall => erase.has(wall.id)))) {
            return fail(403, "You can only erase your own drawings.");
          }
          if (drawings.some(item => erase.has(item.id) && item.kind === "door")) {
            return fail(400, "Select a door and press Delete to remove it.");
          }
          selected.drawings = drawings.filter(item => !erase.has(item.id));
          if (selected.lighting?.walls) selected.lighting.walls = legacy.filter(wall => !erase.has(wall.id));
          return result({});
        }
        if (editing) {
          const oldWall = legacy.find(wall => wall.id === itemId);
          const drawing = oldWall ? legacyWallDrawing(oldWall) : drawings.find(item => item.id === itemId);
          if (doorToggle) {
            if (!drawing?.door || (!isSeaMaster && drawing.door.secret)) return fail(404, "This door is unavailable.");
            if (!isSeaMaster) {
              const { enabled, walls, lights, tokenLights, sources } = lightingFor(selected, current, user);
              if (!visibleDoorPoint(drawing.points, { enabled, walls, sources, lights: [...lights, ...tokenLights], scene: selected })) {
                return fail(404, "This door is unavailable.");
              }
              if (drawing.door.locked) return fail(403, "This door is locked.");
            }
            if (typeof body?.open !== "boolean") return fail(400, "Choose whether to open or close the door.");
            if (drawing.revision !== body.revision) return fail(409, "This door changed. Try again.");
            drawing.door.open = body.open;
            drawing.revision = randomUUID();
            if (lightingWallSegments(selected).length > maxLightingSegments) return fail(409, "This scene has reached its lighting wall limit.");
            return result({ open: drawing.door.open, revision: drawing.revision });
          }
          if (!drawing) return fail(404, "This drawing is unavailable.");
          if (!isSeaMaster && (drawing.layer || drawing.author !== user)) return fail(403, "You can only edit your own drawings.");
          const convertWall = () => {
            if (!oldWall) return;
            legacy.splice(legacy.indexOf(oldWall), 1);
            drawings.push(drawing);
          };
          if (drawingOrder) {
            const direction = body?.direction;
            if (direction !== "front" && direction !== "back") return fail(400, "Choose front or back.");
            const edge = drawingStackEdge(drawings, drawing.layer, direction, drawing);
            drawing.stackOrder = edge + (direction === "front" ? 1 : -1);
            if (oldWall) {
              drawing.revision = randomUUID();
              drawing.author = user;
              convertWall();
            }
            return result({});
          }
          if (lock) {
            const response = setPieceLock(drawing, body);
            if (response.status < 400) convertWall();
            return response;
          }
          if (drawing.locked) return fail(409, "Unlock this drawing before editing it.");
          if (drawing.revision !== body?.revision) return fail(409, "The drawing changed. Try again.");
          const fields = ["points", "color", "fill", "fillOpacity", "strokeOpacity", "stretched", "wallType", "wallReversed", "door"];
          if (drawing.kind === "text") fields.push("text", "fontSize");
          const changes = { ...drawing };
          const submitted = fields.filter(field => Object.hasOwn(body ?? {}, field));
          if (!submitted.length) return fail(400, "Choose drawing properties to edit.");
          for (const field of submitted) changes[field] = body[field];
          const changed = validateDrawing(changes);
          if (!changed) return fail(400, "Choose valid drawing points or text.");
          Object.assign(drawing, changed, { revision: randomUUID() });
          if (changed.wallType !== "one-way") delete drawing.wallReversed;
          convertWall();
          if (drawing.layer && lightingWallSegments(selected).length > maxLightingSegments) {
            return fail(409, "This scene has reached its lighting wall limit.");
          }
          if (JSON.stringify(board.scenes.flatMap(item => item.drawings ?? [])).length > 500_000) {
            return fail(409, "The campaign drawing limit was reached. Erase some marks to make room.");
          }
          const { author, ...visible } = drawing;
          return result({ ...visible, canErase: true });
        }
        if (mark.layer && !isSeaMaster) return fail(403, "Only the Sea Master can draw on this layer.");
        const created = { ...mark, id: randomUUID(), revision: randomUUID(), author: user };
        const front = drawingStackEdge(drawings, mark.layer, "front");
        if (front > 0) created.stackOrder = front + 1;
        if (drawings.length >= drawingSceneLimit ||
          JSON.stringify([...board.scenes.flatMap(item => item.drawings ?? []), created]).length > 500_000) {
          return fail(409, "The campaign drawing limit was reached. Erase some marks to make room.");
        }
        drawings.push(created);
        if (mark.layer && lightingWallSegments(selected).length > maxLightingSegments) {
          return fail(409, "This scene has reached its lighting wall limit.");
        }
        const { author, ...visible } = created;
        return result({ ...visible, canErase: true }, 201);
      });
    }
    if (method === "GET" && action === "background" && itemId && parts.length === 4) {
      if (scene?.background !== itemId) return fail(404, "This map image is unavailable.");
      const image = await readImage(imageDirectory, itemId);
      return image ? { status: 200, image } : fail(404, "This map image is unavailable.");
    }
    if (method === "GET" && action === "map-images" && operation === "content") {
      const piece = scene?.mapImages?.find(item => item.id === itemId && (isSeaMaster || item.layer !== "sea-master"));
      const image = piece && await readImage(imageDirectory, piece.image);
      return image ? { status: 200, image } : fail(404, "This map image is unavailable.");
    }

    const move = method === "POST" && itemId && operation === "move";
    const transform = method === "POST" && itemId && operation === "transform";
    const reorder = method === "POST" && itemId && operation === "order" && ["tokens", "map-images"].includes(action);
    const adjustIndicator = method === "POST" && action === "tokens" && itemId && operation === "indicator-value";
    const tokenLight = method === "POST" && action === "tokens" && itemId && operation === "light" && parts.length === 5;
    const tokenConditions = method === "POST" && action === "tokens" && itemId && operation === "conditions" && parts.length === 5;
    const createToken = method === "POST" && action === "tokens" && parts.length === 3;
    const tokenImage = action === "tokens" && itemId && operation === "image";
    if (tokenImage) {
      const token = scene?.tokens.find(item => item.id === itemId);
      if (!token || (!isSeaMaster && (token.layer === "sea-master" || (token.layer === "map" && method !== "GET")))) {
        return fail(404, "This token is unavailable.");
      }
      if (method === "GET") {
        const sheet = findSheet(campaign, token.link);
        const name = (sheet && sheetToken(data, sheet, token.link.type).image) ?? token.image;
        const image = name && await readImage(imageDirectory, name);
        return image ? { status: 200, image } : fail(404, "This token has no image.");
      }
      if (!isSeaMaster && !token.controllers.includes(user)) return fail(403, "You cannot change this token’s image.");
    }
    if (!isSeaMaster && !(action === "tokens" &&
      (createToken || move || transform || tokenImage || adjustIndicator || reorder || lock || tokenLight || tokenConditions))) {
      return fail(403, "Only the Sea Master can manage the board.");
    }
    let uploaded;
    const privateImageUpload = action === "map-images" && itemId === "sea-master" && parts.length === 4;
    const sceneImage = scene && (privateImageUpload || (["background", "map-images"].includes(action) && parts.length === 3));
    if (method === "POST" && (sceneImage || tokenImage)) {
      const saved = await saveImage(imageDirectory, upload);
      if (saved.status !== 201) return fail(saved.status, saved.error);
      uploaded = saved.name;
    }
    let oldImage;
    try {
      const response = await update(next => {
        const current = findCampaign(next, id, user);
        if (!current) return missing();
        const board = current.board ??= structuredClone(emptyBoard);
        if (method === "POST" && parts.length === 1) {
          const name = boundedText(body?.name, 80);
          if (!name) return fail(400, "Enter a scene name of 1 to 80 characters.");
          const created = { id: randomUUID(), name, tokens: [] };
          board.scenes.push(created);
          return result({ id: created.id }, 201);
        }
        const selected = board.scenes.find(item => item.id === sceneId);
        const view = selectedPlayerScene(board, user);
        if (!selected || (!isSeaMaster && selected.id !== view.id)) {
          return fail(404, "This scene is unavailable to your account.");
        }
        if (method === "POST" && action === "activate" && parts.length === 3) {
          if (board.activeSceneId !== selected.id) {
            board.activeSceneId = selected.id;
            board.activeRevision = randomUUID();
          }
          return result({});
        }
        if (method === "POST" && action === "access" && parts.length === 3) {
          const { name, playerAccess } = body ?? {};
          if (typeof playerAccess !== "boolean") return fail(400, "Choose whether players can open this scene.");
          if (name !== undefined) {
            const title = boundedText(name, 80);
            if (!title) return fail(400, "Enter a scene name of 1 to 80 characters.");
            selected.name = title;
          }
          selected.playerAccess = playerAccess;
          if (!playerAccess) {
            for (const entry of board.playerScenes ?? []) {
              if (entry.selectedSceneId === selected.id && entry.assignedSceneId !== selected.id) {
                updatePlayerScene(board, entry.user, { selectedSceneId: undefined });
              }
            }
          }
          return result({ playerAccess, ...(name !== undefined && { name: selected.name }) });
        }
        if (method === "POST" && action === "sea-master-opacity" && parts.length === 3) {
          const opacity = body?.opacity;
          if (!Number.isInteger(opacity) || opacity < 0 || opacity > 100) return fail(400, "Choose an opacity from 0 to 100 percent.");
          selected.seaMasterOpacity = opacity;
          return result({ opacity });
        }
        if (action === "lighting") {
          const lighting = selected.lighting ??= { enabled: false, walls: [] };
          if (method === "POST" && parts.length === 3) {
            const { enabled, darkness } = body ?? {};
            if ((enabled === undefined && darkness === undefined) || (enabled !== undefined && typeof enabled !== "boolean") ||
              (darkness !== undefined && (!Number.isInteger(darkness) || darkness < 0 || darkness > 100))) {
              return fail(400, "Choose a lighting setting or darkness from 0 to 100 percent.");
            }
            if (enabled !== undefined) lighting.enabled = enabled;
            if (darkness !== undefined) lighting.darkness = darkness;
            return result({ enabled: lighting.enabled, darkness: lighting.darkness ?? 0 });
          }
          if (itemId === "lights" && method === "POST" && parts.length === 4) {
            const { x, y, radius, fade } = body ?? {};
            if (!position({ x, y }) || !validVisionRange(radius) || radius === 0) return fail(400, "Choose a light position and positive radius.");
            if (fade !== undefined && !validLightFade(fade)) return fail(400, "Choose an edge fade from 0 to 100 percent.");
            const lights = lighting.lights ??= [];
            if (lights.length >= maxSceneLights) return fail(409, "This scene has reached its light limit.");
            const light = { id: randomUUID(), x, y, radius, ...(fade !== undefined && { fade }) };
            lights.push(light);
            return result(light, 201);
          }
          if (itemId === "lights" && method === "POST" && parts.length === 5) {
            const light = lighting.lights?.find(light => light.id === operation);
            if (!light) return fail(404, "This light is unavailable.");
            const { x, y, radius, fade } = body ?? {};
            const moving = x !== undefined || y !== undefined;
            if (moving && !position({ x, y })) return fail(400, "Choose a position within the board.");
            if ((!moving && fade === undefined || radius !== undefined) && (!validVisionRange(radius) || radius === 0)) {
              return fail(400, "Choose a positive light radius.");
            }
            if (fade !== undefined && !validLightFade(fade)) return fail(400, "Choose an edge fade from 0 to 100 percent.");
            if (moving) Object.assign(light, { x, y });
            if (radius !== undefined) light.radius = radius;
            if (fade !== undefined) light.fade = fade;
            return result(light);
          }
          if (itemId === "lights" && method === "DELETE" && parts.length === 5) {
            const index = lighting.lights?.findIndex(light => light.id === operation) ?? -1;
            if (index === -1) return fail(404, "This light is unavailable.");
            lighting.lights.splice(index, 1);
            return result({});
          }
          if (itemId === "walls" && method === "POST" && parts.length === 4) {
            const { a, b } = body ?? {};
            if (!position(a) || !position(b) || Math.hypot(a.x - b.x, a.y - b.y) < 0.001) {
              return fail(400, "Draw a wall between two different board positions.");
            }
            if (lighting.walls.length >= maxLightingWalls) return fail(409, "This scene has reached its wall limit.");
            if (lightingWallSegments(selected).length >= maxLightingSegments) return fail(409, "This scene has reached its lighting wall limit.");
            const wall = { id: randomUUID(), a: { x: a.x, y: a.y }, b: { x: b.x, y: b.y } };
            lighting.walls.push(wall);
            return result(wall, 201);
          }
          if (itemId === "walls" && method === "DELETE" && parts.length === 5) {
            const index = lighting.walls.findIndex(wall => wall.id === operation);
            if (index === -1) return fail(404, "This wall is unavailable.");
            lighting.walls.splice(index, 1);
            return result({});
          }
          return fail(404, "Board route not found.");
        }
        if (method === "POST" && action === "grid" && parts.length === 3) {
          const { enabled, columns, rows, initialRows, alignment } = body ?? {};
          if ((enabled === undefined && columns === undefined && rows === undefined && alignment === undefined) ||
            (enabled !== undefined && typeof enabled !== "boolean") ||
            (alignment !== undefined && !["center", "edge"].includes(alignment)) ||
            [columns, rows, initialRows].some(value => value !== undefined &&
              (!Number.isInteger(value) || value < 1 || value > maxGridCells))) {
            return fail(400, "Choose a valid snap-to-grid setting.");
          }
          selected.grid = {
            enabled: enabled ?? selected.grid?.enabled ?? defaultGrid.enabled,
            columns: columns ?? selected.grid?.columns ?? defaultGrid.columns,
            rows: rows ?? selected.grid?.rows ?? initialRows ?? defaultGrid.rows,
            alignment: alignment ?? selected.grid?.alignment ?? defaultGrid.alignment,
          };
          return result({ grid: selected.grid });
        }
        if (method === "POST" && action === "colors" && parts.length === 3) {
          const colors = Object.entries(body ?? {});
          if (!colors.length || colors.some(([name, color]) =>
            !Object.hasOwn(defaultSceneColors, name) || typeof color !== "string" || !/^#[0-9a-f]{6}$/i.test(color))) {
            return fail(400, "Choose a valid background or grid color.");
          }
          selected.colors = { ...defaultSceneColors, ...selected.colors };
          for (const [name, color] of colors) selected.colors[name] = color.toLowerCase();
          return result({ colors: selected.colors });
        }
        if (method === "POST" && action === "scale" && parts.length === 3) {
          const { distance } = body ?? {};
          const unit = boundedText(body?.unit, 20);
          if (!Number.isFinite(distance) || distance <= 0 || distance > 1e9 || !unit) {
            return fail(400, "Enter a distance per square greater than zero, up to one billion, and a unit.");
          }
          selected.scale = { distance, unit };
          return result({ scale: selected.scale });
        }
        const libraryBackground = method === "POST" && action === "background" &&
          itemId === "from-library" && parts.length === 4;
        const libraryPlacement = method === "POST" && action === "map-images" && itemId === "place" && parts.length === 4;
        if (libraryBackground || libraryPlacement) {
          const entry = board.images?.find(image => image.id === body?.imageId);
          if (!entry) return fail(404, "This library image is unavailable.");
          if (libraryBackground) {
            oldImage = selected.background;
            selected.background = entry.image;
            return result({});
          }
          const { layer } = body;
          if (!boardPieceLayers.includes(layer) || !position(body)) {
            return fail(400, "Choose a layer and a position within the board.");
          }
          const grid = { ...defaultGrid, ...selected.grid };
          const tokenSized = layer === "tokens";
          const width = snapBoardWidth(grid, tokenSized ? (grid.enabled ? 1 / grid.columns : 0.06) : 0.3);
          const snapped = snapBoardPosition(tokenSized ? { ...grid, alignment: "center" } : grid, body);
          const piece = { id: randomUUID(), image: entry.image, label: entry.label, ...snapped, width, revision: randomUUID(),
            ...(layer !== "map" && { layer }) };
          (selected.mapImages ??= []).push(piece);
          return result({ id: piece.id }, 201);
        }
        if (action === "background" && parts.length === 3 && (uploaded || method === "DELETE")) {
          oldImage = selected.background;
          selected.background = uploaded ?? null;
          return result({});
        }
        if (reorder) {
          const pieces = action === "tokens" ? selected.tokens : selected.mapImages ?? [];
          const index = pieces.findIndex(piece => piece.id === itemId);
          if (index === -1) return fail(404, "This board piece is unavailable.");
          const piece = pieces[index];
          const { direction, activeRevision } = body ?? {};
          if (direction !== "front" && direction !== "back") return fail(400, "Choose front or back.");
          if (!isSeaMaster) {
            if (pieceLayer(piece, action) !== "tokens") return fail(404, "This board piece is unavailable.");
            if (!controlsToken(piece, characterOwner(findSheet(current, piece.link), piece.link?.type), user)) {
              return fail(403, "You cannot reorder this token.");
            }
            if (activeRevision !== view.revision) return fail(409, "The active scene changed. Try again.");
          }
          pieces.splice(index, 1);
          if (direction === "front") pieces.push(piece);
          else pieces.unshift(piece);
          const layer = pieceLayer(piece, action);
          const neighbors = [
            [selected.tokens, "tokens"],
            [selected.mapImages ?? [], "map-images"],
          ].flatMap(([items, resource]) => items.flatMap((item, index) =>
            item !== piece && pieceLayer(item, resource) === layer ? [item.stackOrder ?? index] : []));
          piece.stackOrder = direction === "front" ? Math.max(0, ...neighbors) + 1 : Math.min(0, ...neighbors) - 1;
          return result({});
        }
        if (action === "map-images") {
          if (uploaded) {
            const images = selected.mapImages ??= [];
            const original = decodeURIComponent(upload.headers["x-compendium-filename"] ?? "");
            const label = boundedText(original.replace(/\.[^.]+$/, ""), 60) || "Map image";
            const offset = (images.length % 7) * 0.025;
            const position = snapBoardPosition(selected.grid, { x: 0.5 + offset, y: 0.5 + offset });
            const piece = { id: randomUUID(), image: uploaded, label, ...position,
              width: snapBoardWidth(selected.grid, 0.3), revision: randomUUID(),
              ...(privateImageUpload && { layer: "sea-master" }) };
            images.push(piece);
            return result({ id: piece.id }, 201);
          }
          const piece = selected.mapImages?.find(item => item.id === itemId);
          if (!piece) return fail(404, "This map image is unavailable.");
          if (lock) return setPieceLock(piece, body);
          if (move) {
            if (!position(body)) return fail(400, "Choose a position within the board.");
            return updatePiece(piece, body, snapBoardPosition(selected.grid, body));
          }
          if (transform) return transformPiece(piece, body, selected.grid);
          if (method === "POST" && operation === "resize") {
            const width = body?.width;
            if (!Number.isFinite(width) || width < 0.05 || width > 1) {
              return fail(400, "Choose an image width from 5% to 100% of the board.");
            }
            return updatePiece(piece, body, { width: snapBoardWidth(selected.grid, width) });
          }
          if (method === "DELETE" && parts.length === 4) {
            selected.mapImages = selected.mapImages.filter(item => item !== piece);
            oldImage = piece.image;
            return result({});
          }
          return fail(404, "Board route not found.");
        }
        if (action !== "tokens") return fail(404, "Board route not found.");
        if (createToken) {
          const link = body?.link;
          const sheet = findSheet(current, link);
          if (!isSeaMaster && characterOwner(sheet, link?.type) !== user) {
            return fail(403, "You can only place tokens for your own characters.");
          }
          if (!isSeaMaster && body.activeRevision !== view.revision) {
            return fail(409, "The active scene changed. Try placing the token again.");
          }
          if (link && !sheet) return fail(400, "Choose a sheet assigned to this campaign.");
          const layer = body?.layer ?? "tokens";
          if (!boardPieceLayers.includes(layer)) return fail(400, "Choose a board layer.");
          if (!isSeaMaster && layer !== "tokens") return fail(403, "Only the Sea Master can place tokens on this layer.");
          const label = sheet ? sheetToken(next, sheet, link.type).name : boundedText(body?.label, 60);
          if (!label || !position(body)) return fail(400, "Choose a sheet and valid board position.");
          const grid = { ...defaultGrid, ...selected.grid };
          // A token the size of one cell aligns to both its center and its edges.
          const size = grid.enabled ? { width: 1 / grid.columns, height: 1 / grid.rows } : {};
          const token = {
            id: randomUUID(), label, ...snapBoardPosition({ ...grid, alignment: "center" }, body), ...size,
            controllers: [], revision: randomUUID(),
            ...(layer !== "tokens" && { layer }),
          };
          if (sheet) {
            token.link = { type: link.type, id: link.id };
            if (sheet.tokenDefaults) Object.assign(token, structuredClone(sheet.tokenDefaults));
          }
          selected.tokens.push(token);
          return result({ id: token.id }, 201);
        }
        const token = selected.tokens.find(item => item.id === itemId);
        if (!token || (!isSeaMaster && pieceLayer(token, action) !== "tokens")) return fail(404, "This token is unavailable.");
        const sheet = findSheet(current, token.link);
        const ownerId = characterOwner(sheet, token.link?.type);
        if (tokenConditions) {
          if (!canEditTokenConditions(current, token, sheet, user)) return fail(403, "You cannot edit this token’s conditions.");
          if (!isSeaMaster && body?.activeRevision !== view.revision) return fail(409, "The active scene changed. Open the token again.");
          const changed = editTokenConditions(next, sheet, token, body);
          return changed.status < 400 ? result({}) : changed;
        }
        if (lock || move || transform || tokenLight) {
          if (!isSeaMaster && !controlsToken(token, ownerId, user)) return fail(403, "You cannot change this token.");
          if (!isSeaMaster && body?.activeRevision !== view.revision) {
            return fail(409, "The board changed. Try the change again.");
          }
          if (lock) return setPieceLock(token, body);
          if (tokenLight) {
            const { radius, fade } = body ?? {};
            if (!validVisionRange(radius)) return fail(400, "Enter a light radius of zero or greater.");
            if (fade !== undefined && !validLightFade(fade)) return fail(400, "Choose an edge fade from 0 to 100 percent.");
            token.lightRadius = radius;
            if (fade !== undefined) token.lightFade = fade;
            return result({ lightRadius: token.lightRadius, lightFade: token.lightFade });
          }
        }
        if (adjustIndicator) {
          if (!isSeaMaster && body?.activeRevision !== view.revision) {
            return fail(409, "The active scene changed. Try the adjustment again.");
          }
          const { index, expression } = body ?? {};
          const adjustment = indicatorAdjustment(expression);
          if (!Number.isInteger(index) || index < 0 || index >= indicatorCount || !adjustment) {
            return fail(400, "Enter a number, +number, or -number. Use = before a negative value to set it directly.");
          }
          const indicator = tokenIndicator(token, sheet, index);
          if (!indicator || !canAdjustIndicator(current, token, sheet, indicator, user)) {
            return fail(403, "You cannot change this indicator.");
          }
          const type = token.link?.type;
          const stats = sheet && indicator.stat ? sheetStats(next, sheet, type) : undefined;
          const previous = indicator.value ?? token.combatResources?.[indicator.stat] ?? stats?.[indicator.stat];
          if (adjustment.relative && !Number.isFinite(previous)) return fail(400, "Set a value before applying an adjustment.");
          const value = adjustment.relative ? previous + adjustment.amount : adjustment.amount;
          if (Math.abs(value) > 99999) return fail(400, "Use a value from −99,999 to 99,999.");
          if (editsLinkedStat(indicator, type)) {
            const savedValue = writeSheetStat(next, sheet, indicator.stat, value, stats);
            if (savedValue === undefined) {
              return fail(404, "The linked character sheet is unavailable.");
            }
            return result({ value: savedValue, cappedAtMax: savedValue < value });
          }
          token.indicators ??= Array(indicatorCount).fill(sheet ? "inherit" : null);
          token.indicators[index] = { ...indicator, value };
          return result({ value });
        }
        if (method === "POST" && operation === "indicators") return saveIndicators(token, sheet, body);
        if (operation === "defaults" && parts.length === 5 && ["POST", "DELETE"].includes(method)) {
          if (!sheet) return fail(400, "Link this token to a campaign sheet to save defaults.");
          if (method === "DELETE") {
            delete sheet.tokenDefaults;
          } else {
            sheet.tokenDefaults = structuredClone({
              controllers: currentPlayers(current, token.controllers),
              visionPlayers: currentPlayers(current, token.visionPlayers),
              vision: token.vision,
              lightRadius: token.lightRadius,
              lightFade: token.lightFade,
              indicators: token.indicators?.map(indicator =>
                indicator?.stat ? { stat: indicator.stat, max: indicator.max } : indicator),
            });
          }
          return result({});
        }
        if (method === "POST" && operation === "rename") {
          const label = boundedText(body?.label, 60);
          if (typeof body?.label !== "string" || body.label.trim().length > 60) {
            return fail(400, "Use up to 60 characters for the token name.");
          }
          if (label) token.customLabel = label;
          else delete token.customLabel;
          return result({});
        }
        if (method === "POST" && operation === "copy") {
          const grid = { ...defaultGrid, ...selected.grid };
          const offset = (coordinate, step) => coordinate + step <= 1
            ? coordinate + step : Math.max(0, coordinate - step);
          const copy = {
            ...structuredClone(token), id: randomUUID(), revision: randomUUID(), locked: false,
            x: offset(token.x, grid.enabled ? 1 / grid.columns : 0.035),
            y: offset(token.y, grid.enabled ? 1 / grid.rows : 0.035),
          };
          selected.tokens.push(copy);
          return result({ id: copy.id }, 201);
        }
        if (tokenImage && (uploaded || method === "DELETE")) {
          if (!isSeaMaster && !token.controllers.includes(user)) return fail(403, "You cannot change this token’s image.");
          oldImage = token.image;
          if (uploaded) token.image = uploaded;
          else delete token.image;
          return result({ image: token.image ?? null });
        }
        if (move || transform) {
          const walls = selected.lighting?.enabled ? lightingWallSegments(selected) : closedDoorSegments(lightingDoors(selected));
          if (transform) return transformPiece(token, body, selected.grid, walls);
          if (!position(body)) return fail(400, "Choose a position within the board.");
          const { waypoints = [], footprint } = body;
          if (!Array.isArray(waypoints) || waypoints.length > maxTokenMoveWaypoints || !waypoints.every(position)) {
            return fail(400, "Choose a valid movement path within the board.");
          }
          const changes = snapBoardPosition(selected.grid, body);
          if (!isSeaMaster) {
            let from = token;
            for (const point of waypoints) {
              const to = snapBoardPosition(selected.grid, { ...point, footprint });
              if (crossesWall(walls, from, to)) return fail(409, "A wall blocks this token.");
              from = to;
            }
            if (crossesWall(walls, from, changes)) return fail(409, "A wall blocks this token.");
          }
          if (selected.grid?.enabled && selected.grid.alignment === "edge" && token.width === undefined &&
            Number.isFinite(body.width) && body.width > 0 && body.width <= 1) {
            changes.width = body.width;
          }
          return updatePiece(token, body, changes);
        }
        if (method === "POST" && operation === "control") {
          const { playerId, canMove } = body ?? {};
          if (typeof canMove !== "boolean" || playerId === user || !current.members.some(item => item.id === playerId)) {
            return fail(400, "Choose a player in this campaign.");
          }
          if (playerId === ownerId) return fail(400, "The character owner always controls this token.");
          token.controllers = token.controllers.filter(owner => owner !== playerId);
          if (canMove) token.controllers.push(playerId);
          return result({});
        }
        if (method === "POST" && operation === "vision") {
          const { playerId, canSee } = body ?? {};
          if (typeof canSee !== "boolean" || playerId === user || !current.members.some(member => member.id === playerId)) {
            return fail(400, "Choose a player in this campaign.");
          }
          token.visionPlayers = visionPlayers(token, ownerId).filter(viewer => viewer !== playerId);
          if (canSee) token.visionPlayers.push(playerId);
          return result({});
        }
        if (method === "POST" && operation === "vision-ranges" && parts.length === 5) {
          const { normal, night } = body ?? {};
          if ((normal !== null && !validVisionRange(normal)) || !validVisionRange(night)) {
            return fail(400, "Enter valid normal and night vision ranges.");
          }
          token.vision = { normal, night };
          return result(token.vision);
        }
        if (method === "DELETE" && parts.length === 4) {
          selected.tokens = selected.tokens.filter(item => item !== token);
          oldImage = token.image;
          return result({});
        }
        return fail(404, "Board route not found.");
      });
      await discardImage(response.status < 400 ? oldImage : uploaded);
      return response;
    } catch (error) {
      await discardImage(uploaded);
      throw error;
    }
  };
}
