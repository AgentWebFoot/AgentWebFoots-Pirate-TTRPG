import { randomBytes, randomUUID } from "node:crypto";
import { bleedingDamage, characterEvasion, characterResourceMaxima, characterSummary, effectiveToughness, npcResourceMaxima } from "../pirate/character-files.js";
import { npcSummary, validateNpcSnapshot } from "./pirate-npc.js";
import { createCampaignBoardApi } from "./campaign-board-api.js";
import { compareRosterSheets, folderAncestors, visibleCampaignFolders } from "./campaign-roster.js";
import { conditionEntries, conditionKey, maxConditionStacks } from "../pirate/conditions.js";
import { createCampaignShips } from "./ship-api.js";
import { indicatorCoreStatLabels, indicatorResourceLabels } from "./campaign-board-indicators.js";

const base = "/pirate-campaigns";
const week = 7 * 24 * 60 * 60 * 1000;
const result = (payload, status = 200) => ({ payload, status });
const fail = (status, message) => result({ message }, status);
const member = (campaign, user) => campaign.members.find(item => item.id === user);
const sheetAccessLevels = ["none", "view", "edit"];
const npcKey = npc => npc.name.trim().toLowerCase();
const privateNpcKey = entry => "private:" + entry.id;
const privateNpcSources = (data, user) => (data.privateNpcs ?? []).filter(entry => entry.user === user);

function npcEquipment(npc, name, rules, library, ruleKey, libraryKey, customKey, overridesKey) {
  if (typeof name !== "string" || !name.trim()) return;
  const key = name.trim().toLowerCase();
  const catalog = [rules[ruleKey], library[libraryKey], npc[customKey]]
    .flatMap(entries => Array.isArray(entries) ? entries : []);
  const entry = catalog.findLast(record => typeof record?.name === "string" && record.name.trim().toLowerCase() === key);
  if (entry) return { ...entry, ...npc[overridesKey]?.[name] };
}

function characterTokenStats(character, rules) {
  const loadout = (category, name, fallback) => {
    const overrides = Array.isArray(character.expansions)
      ? character.expansions.flatMap(expansion => Array.isArray(expansion?.[category]) ? expansion[category] : [])
      : [];
    const entries = [...rules[category], ...overrides];
    return entries.findLast(entry => entry?.name === name) ?? entries.findLast(entry => entry?.name === fallback);
  };
  const savedLevel = Number(character.currentLevel);
  const level = Number.isInteger(savedLevel) && savedLevel >= 1 && savedLevel <= 20 ? savedLevel : 1;
  const levelStats = Array.isArray(character.levelStats) ? character.levelStats.slice(0, level) : [];
  const settings = character.settings ?? {};
  const stats = Object.fromEntries(Object.entries(indicatorCoreStatLabels).map(([key, name]) => [
    key, settings.statOverrides?.[name] ?? levelStats.reduce((sum, row) => sum + (Number(row?.[name]) || 0), 0),
  ]));
  const resourceStats = Object.fromEntries(Object.entries(indicatorCoreStatLabels).map(([key, name]) => [name, stats[key]]));
  const armor = loadout("armors", character.armor, "No Armor");
  const shield = loadout("shields", character.shield, "No Shield");
  const protection = {
    armor, shield: shield?.name === "No Shield" ? undefined : shield, useShield: character.useShield !== false,
    toughnessOverride: settings.toughnessOverride, armorBreaker: settings.armorBreaker,
    brute: (Array.isArray(character.level1) && character.level1.includes("Brute")) ||
      (Array.isArray(character.levels) && character.levels.slice(0, level).includes("Brute")),
  };
  const weapons = Array.isArray(character.equippedWeapons) ? character.equippedWeapons.filter(weapon => weapon?.name) : [];
  const unarmed = loadout("weapons", "Unarmed Strike", "Unarmed Strike");
  return {
    ...stats,
    level,
    maxima: characterResourceMaxima(resourceStats, level, settings),
    health: character.health ?? 0,
    endurance: character.endurance ?? 0,
    minima: { health: Number(settings.healthMin) || 0, endurance: Number(settings.enduranceMin) || 0 },
    defense: {
      ...protection,
      darkMode: Boolean(settings.darkMode),
      weapons: unarmed && !weapons.some(weapon => weapon.name === unarmed.name) ? [unarmed, ...weapons] : weapons,
      bleed: bleedingDamage(character.activeConditions),
    },
    evasion: characterEvasion(settings, stats.finesse, armor),
    toughness: effectiveToughness(protection),
  };
}
function sheetAccess(campaign, assignment, user) {
  if (campaign.ownerId === user || assignment.playerId === user) return "edit";
  return assignment.permissions?.find(grant => grant.playerId === user)?.access ?? "none";
}

export function migrateCampaignPermissions(campaign) {
  for (const player of campaign.members) {
    const { peerAccess } = player;
    if (player.id !== campaign.ownerId && ["view", "edit"].includes(peerAccess)) {
      for (const assignment of campaign.assignments) {
        if (assignment.playerId === player.id) continue;
        assignment.permissions ??= [];
        if (!assignment.permissions.some(grant => grant.playerId === player.id)) {
          assignment.permissions.push({ playerId: player.id, access: peerAccess });
        }
      }
    }
    delete player.peerAccess;
  }
}
const overview = (campaign, user) => ({
  id: campaign.id, name: campaign.name, seaMaster: member(campaign, campaign.ownerId).name,
  isSeaMaster: campaign.ownerId === user,
});
const createInvite = () => ({
  token: randomBytes(32).toString("base64url"), expiresAt: new Date(Date.now() + week).toISOString(),
});
const validInvite = invite => Date.parse(invite.expiresAt) > Date.now();

export function createCampaignApi({
  getState, update, linkedShare, ensureLinkedShare, releaseShare, characterEtag, updateSharedCharacter, isRecord,
  getNpcLibrary, observe, boardImages, sheetArtwork, discardSheetArtwork, characterRules, npcEquipmentDefaults,
}) {
  const sourceCharacter = (data, sheet) => data.characters.find(entry => entry.id === sheet.characterId);
  const libraryArtwork = (data, sheet) => data.npcArtwork?.["npc:" + sheet.sourceKey];
  const baseConditions = characterRules.conditions ?? [];
  const savedCharacter = (data, sheet) => {
    const entry = sourceCharacter(data, sheet);
    return linkedShare(data, entry) ?? entry;
  };
  const campaignShips = createCampaignShips({ update, savedCharacter });
  const extraConditions = character => (Array.isArray(character?.expansions) ? character.expansions : [])
    .flatMap(expansion => Array.isArray(expansion?.conditions) ? expansion.conditions : [])
    .filter(condition => typeof condition?.name === "string" && condition.name.trim().length > 0 && condition.name.length <= 160);

  function changeConditions(entries, definitions, body) {
    const { operation, id, name, stacks, source, direction } = body ?? {};
    if (!["add", "edit", "remove", "move"].includes(operation)) return fail(400, "Choose a valid condition action.");
    if (operation === "add" && typeof name !== "string") return fail(400, "Choose an available condition.");
    const conditions = conditionEntries(entries);
    const index = conditions.findIndex(condition => String(condition.id) === id);
    if (operation !== "add" && index === -1) return fail(409, "This condition changed. Review the current conditions and try again.");
    if (operation === "remove") {
      conditions.splice(index, 1);
    } else if (operation === "move") {
      if (![-1, 1].includes(direction)) return fail(400, "Choose a direction to move the condition.");
      const position = index + direction;
      if (position >= 0 && position < conditions.length) {
        [conditions[index], conditions[position]] = [conditions[position], conditions[index]];
      }
    } else if (operation === "add" || operation === "edit") {
      const definition = operation === "add" ? definitions.find(item => conditionKey(item.name) === conditionKey(name)) : conditions[index];
      if (!definition) return fail(400, "Choose an available condition.");
      if (operation === "add" && conditions.length >= 100) return fail(400, "A token or sheet can have up to 100 condition entries.");
      if ((stacks !== undefined && (!definition.hasStack || !Number.isSafeInteger(stacks) || stacks < 1 || stacks > maxConditionStacks)) ||
        (source !== undefined && (!definition.hasSource || typeof source !== "string" || source.length > 160))) {
        return fail(400, "Enter a valid stack count or condition source.");
      }
      if (operation === "add") {
        conditions.push({
          id: randomUUID(), name: definition.name, description: definition.description ?? "",
          hasStack: Boolean(definition.hasStack), hasSource: Boolean(definition.hasSource),
          stacks: definition.hasStack ? stacks ?? 1 : null, source: source ?? "",
        });
      } else {
        Object.assign(conditions[index], stacks !== undefined && { stacks }, source !== undefined && { source });
      }
    }
    return result({ conditions });
  }

  function updateCharacterConditions(data, sheet, body) {
    const save = savedCharacter(data, sheet);
    if (!save) return fail(404, "The linked character sheet is unavailable.");
    const change = changeConditions(save.character.activeConditions, [...baseConditions, ...extraConditions(save.character)], body);
    if (change.status >= 400) return change;
    updateSharedCharacter(save, { ...save.character, activeConditions: change.payload.conditions });
    return result({ character: save.character, etag: characterEtag(save), shared: Boolean(linkedShare(data, sourceCharacter(data, sheet))) });
  }

  function describe(data, campaign, active) {
    const isSeaMaster = campaign.ownerId === active.key;
    const assignments = campaign.assignments.flatMap(item => {
      const access = sheetAccess(campaign, item, active.key);
      if (access === "none") return [];
      const entry = data.characters.find(character => character.id === item.characterId);
      const save = linkedShare(data, entry) ?? entry;
      return [{
        ...characterSummary(entry.slot, save.character, save.updatedAt),
        id: item.id, playerId: item.playerId, canEdit: access === "edit", folderId: item.folderId ?? null,
        rosterOrder: item.rosterOrder,
        permissions: isSeaMaster ? item.permissions ?? [] : undefined,
      }];
    });
    const npcs = (campaign.npcs ?? []).flatMap(entry => {
      const access = sheetAccess(campaign, entry, active.key);
      if (access === "none") return [];
      return [{
        ...npcSummary(entry.npc), id: entry.id, canEdit: access === "edit", folderId: entry.folderId ?? null,
        rosterOrder: entry.rosterOrder,
        permissions: isSeaMaster ? entry.permissions ?? [] : undefined,
      }];
    });
    return {
      ...overview(campaign, active.key),
      members: campaign.members.map(item => ({
        id: item.id, name: item.name, isSeaMaster: item.id === campaign.ownerId,
      })),
      assignments,
      npcs,
      ships: campaignShips.list(campaign),
      folders: visibleCampaignFolders(campaign.folders, [...assignments, ...npcs], isSeaMaster),
      invite: isSeaMaster && validInvite(campaign.invite) ? campaign.invite : undefined,
    };
  }

  function findInvite(data, token) {
    return typeof token === "string" && /^[\w-]{43}$/.test(token)
      ? data.campaigns.find(campaign => campaign.invite.token === token && validInvite(campaign.invite))
      : undefined;
  }
  const boardRoute = createCampaignBoardApi({
    getState, update, observe, sheetAccess, imageDirectory: boardImages, conditionOptions: baseConditions,
    campaignShips,
    editTokenConditions(data, sheet, token, body) {
      if (token.link?.type === "character") return updateCharacterConditions(data, sheet, body);
      const change = changeConditions(token.conditions, baseConditions, body);
      if (change.status >= 400) return change;
      token.conditions = change.payload.conditions;
      return result({});
    },
    sheetStats(data, sheet, type) {
      if (type === "npc") {
        const { npc } = sheet;
        const stats = Object.fromEntries([
          ...Object.entries(indicatorResourceLabels).map(([key, name]) => [
            key, sheet.npc.sideStatOverrides?.[name] ?? sheet.npc.sideStats?.[name],
          ]),
          ...Object.entries(indicatorCoreStatLabels).map(([key, name]) => [key, sheet.npc.stats?.[name]]),
        ]);
        const defaults = npcResourceMaxima(sheet.npc.stats ?? {}, sheet.npc.difficulty);
        const health = stats.health ?? defaults.health;
        const endurance = stats.endurance ?? defaults.endurance;
        const library = data.npcLibrary ?? npcEquipmentDefaults;
        const armor = npcEquipment(npc, npc.selectedArmorName, characterRules, library, "armors", "npcArmors", "customArmors", "armorOverrides");
        const shield = npcEquipment(npc, npc.selectedShieldName, characterRules, library, "shields", "npcShields", "customShields", "shieldOverrides");
        const weaponNames = Array.isArray(npc.selectedWeaponNames) ? npc.selectedWeaponNames : [];
        const weapons = weaponNames.map(name =>
          npcEquipment(npc, name, characterRules, library, "weapons", "npcWeapons", "customWeapons", "weaponOverrides")).filter(Boolean);
        const toughnessOverride = npc.sideStatOverrides?.Toughness ?? (armor || shield ? undefined : stats.toughness);
        const defense = { armor, shield: shield?.name === "No Shield" ? undefined : shield, weapons, toughnessOverride };
        return { ...stats, health, endurance, toughness: effectiveToughness(defense), maxima: { health, endurance }, defense };
      }
      const entry = sourceCharacter(data, sheet);
      const character = (linkedShare(data, entry) ?? entry)?.character;
      return character && characterTokenStats(character, characterRules);
    },
    writeSheetStat(data, sheet, stat, value, stats) {
      const entry = sourceCharacter(data, sheet);
      const save = linkedShare(data, entry) ?? entry;
      if (!save) return;
      const character = { ...save.character };
      const settings = { ...character.settings };
      let savedValue = value;
      if (stat === "health" || stat === "endurance") {
        const min = Number(settings[stat + "Min"] ?? 0);
        const max = Number(stats.maxima[stat]);
        savedValue = Math.max(Number.isFinite(min) ? min : 0, Number.isFinite(max) ? Math.min(max, value) : value);
        character[stat] = savedValue;
      } else if (stat === "evasion" || stat === "toughness") {
        character.settings = { ...settings, [stat + "Override"]: value };
      } else {
        character.settings = { ...settings, statOverrides: { ...settings.statOverrides, [indicatorCoreStatLabels[stat]]: value } };
      }
      updateSharedCharacter(save, character);
      return savedValue;
    },
    sheetToken(data, sheet, type) {
      if (type === "npc") return {
        name: sheet.npc.name,
        image: (sheet.tokenArtwork === undefined ? libraryArtwork(data, sheet) : sheet.tokenArtwork) ?? null,
      };
      const entry = sourceCharacter(data, sheet);
      const save = linkedShare(data, entry) ?? entry;
      return {
        name: (typeof save?.character.name === "string" && save.character.name.trim()) || "Untitled Character",
        image: entry?.tokenArtwork ?? null,
        conditions: save?.character.activeConditions,
        conditionOptions: extraConditions(save?.character),
      };
    },
  });

  return async (path, method, active, body, { ifMatch, upload } = {}) => {
    const boardPath = /^\/pirate-campaigns\/campaigns\/([^/]+)\/board(?:\/(.+))?$/.exec(path);
    if (boardPath) return boardRoute(boardPath[1], boardPath[2]?.split("/") ?? [], method, active, body, upload);
    const user = active.key;
    const player = { id: user, name: active.username };
    const data = getState();
    if (path === base + "/campaigns") {
      if (method === "GET") {
        return result({ campaigns: data.campaigns.filter(c => member(c, user)).map(c => overview(c, user)) });
      }
      if (method === "POST") {
        const name = typeof body?.name === "string" ? body.name.trim() : "";
        if (!name || name.length > 100) return fail(400, "Enter a campaign name of 1 to 100 characters.");
        return update(next => {
          const campaign = {
            id: randomUUID(), name, ownerId: user, members: [player], assignments: [], invite: createInvite(),
          };
          next.campaigns.push(campaign);
          return result(overview(campaign, user), 201);
        });
      }
    }
    if (method === "POST" && path === base + "/invites/preview") {
      const campaign = findInvite(data, body?.token);
      if (!campaign) return fail(404, "This invite expired or was replaced. Ask the Sea Master for a new link.");
      return result({ ...overview(campaign, user), joined: Boolean(member(campaign, user)) });
    }
    if (method === "POST" && path === base + "/invites/join") {
      return update(next => {
        const campaign = findInvite(next, body?.token);
        if (!campaign) return fail(404, "This invite expired or was replaced. Ask the Sea Master for a new link.");
        if (!member(campaign, user)) campaign.members.push(player);
        return result(overview(campaign, user));
      });
    }

    const [, , , id, resource, resourceId, subresource, ...rest] = path.split("/");
    const artworkRoute = ["assignments", "npcs"].includes(resource) && resourceId && subresource === "token-artwork" &&
      (!rest.length || (rest.length === 1 && rest[0] === "content"));
    if (!path.startsWith(base + "/campaigns/") || (rest.length && !artworkRoute)) return fail(404, "Campaign route not found.");
    const findCampaign = state => state.campaigns.find(campaign => campaign.id === id && member(campaign, user));
    const missing = () => fail(404, "This campaign is unavailable to your account.");
    const campaign = findCampaign(data);
    if (!campaign) return missing();
    if (["ships", "ship-library", "ship-combat"].includes(resource)) {
      return campaignShips.route({ data, campaign, findCampaign, user, method, resource, id: resourceId, subresource, body, ifMatch });
    }
    if (artworkRoute) {
      const isNpc = resource === "npcs";
      return sheetArtwork(method, rest[0], upload, state => {
        const current = findCampaign(state);
        const sheet = (isNpc ? current?.npcs : current?.assignments)?.find(item => item.id === resourceId);
        const access = sheet ? sheetAccess(current, sheet, user) : "none";
        if (access === "none") return;
        const target = isNpc ? sheet : sourceCharacter(state, sheet);
        return target && { target, canEdit: access === "edit", inherited: isNpc ? libraryArtwork(state, sheet) : undefined };
      });
    }
    const movingFolder = Boolean(resourceId && subresource === "parent");
    if (resource === "folders" && (subresource === undefined || (method === "POST" && movingFolder))) {
      if (campaign.ownerId !== user) return fail(403, "Only the Sea Master can manage folders.");
      if (method === "POST") {
        const newName = typeof body?.name === "string" ? body.name.trim() : "";
        if (!movingFolder && (!newName || newName.length > 80)) {
          return fail(400, "Enter a folder name of 1 to 80 characters.");
        }
        if (movingFolder && body?.parentId !== null && (typeof body?.parentId !== "string" || !body.parentId)) {
          return fail(400, "Choose a destination folder or the top level.");
        }
        return update(next => {
          const current = findCampaign(next);
          if (!current) return missing();
          current.folders ??= [];
          const existing = current.folders.find(item => item.id === resourceId);
          if (resourceId && !existing) return fail(404, "This folder no longer exists.");
          const name = movingFolder ? existing.name : newName;
          const parentId = movingFolder || !existing ? body?.parentId ?? null : existing.parentId ?? null;
          const folders = new Map(current.folders.map(folder => [folder.id, folder]));
          if (parentId !== null && !folders.has(parentId)) {
            return fail(404, "The parent folder no longer exists.");
          }
          if (movingFolder && folderAncestors(folders, parentId).some(folder => folder.id === resourceId)) {
            return fail(409, "Choose a destination outside this folder and its subfolders.");
          }
          if (current.folders.some(folder => folder.id !== resourceId && (folder.parentId ?? null) === parentId &&
            folder.name.toLowerCase() === name.toLowerCase())) {
            return fail(409, "A folder with that name already exists.");
          }
          if (resourceId === undefined) {
            const folder = { id: randomUUID(), name, ...(parentId && { parentId }) };
            current.folders.push(folder);
            return result({ folder }, 201);
          }
          if (movingFolder) {
            if (parentId === null) delete existing.parentId;
            else existing.parentId = parentId;
          } else {
            existing.name = name;
          }
          return result({ folder: existing });
        });
      }
      if (method === "DELETE" && resourceId) return update(next => {
        const current = findCampaign(next);
        if (!current) return missing();
        const folder = current.folders?.find(item => item.id === resourceId);
        if (!folder) return result({ removed: true });
        const parentId = folder.parentId;
        current.folders = current.folders.filter(item => item !== folder);
        const siblings = current.folders.filter(item => item.parentId === parentId);
        for (const child of current.folders.filter(item => item.parentId === folder.id)) {
          const originalName = child.name;
          for (let suffix = 2; siblings.some(item => item.name.toLowerCase() === child.name.toLowerCase()); suffix++) {
            const ending = ` (${suffix})`;
            child.name = originalName.slice(0, 80 - ending.length) + ending;
          }
          if (parentId) child.parentId = parentId;
          else delete child.parentId;
          siblings.push(child);
        }
        for (const sheet of [...current.assignments, ...(current.npcs ?? [])]) {
          if (sheet.folderId !== resourceId) continue;
          if (parentId) sheet.folderId = parentId;
          else delete sheet.folderId;
          delete sheet.rosterOrder;
        }
        return result({ removed: true });
      });
    }
    if (method === "POST" && ["assignments", "npcs"].includes(resource) && resourceId && subresource === "folder") {
      if (campaign.ownerId !== user) return fail(403, "Only the Sea Master can move sheets between folders.");
      const { folderId, beforeId, afterId } = body ?? {};
      if (folderId !== null && (typeof folderId !== "string" || !folderId)) {
        return fail(400, "Choose a folder or move this sheet out of its folder.");
      }
      if ((beforeId !== undefined && typeof beforeId !== "string") ||
        (afterId !== undefined && typeof afterId !== "string") ||
        (beforeId !== undefined && afterId !== undefined)) return fail(400, "Choose a valid drop position.");
      return update(next => {
        const current = findCampaign(next);
        if (!current) return missing();
        const sheet = current[resource]?.find(item => item.id === resourceId);
        if (!sheet) return fail(404, "This sheet is no longer assigned.");
        if (folderId !== null && !current.folders?.some(folder => folder.id === folderId)) {
          return fail(404, "This folder no longer exists.");
        }
        const { assignments, npcs } = describe(next, current, active);
        const entries = folderId === null ? (resource === "npcs" ? npcs : assignments) : [...assignments, ...npcs];
        const siblings = entries.filter(item => item.id !== sheet.id && item.folderId === folderId)
          .map(item => ({ ...item, name: item.name.trim() || "Untitled Character" })).sort(compareRosterSheets);
        const anchor = beforeId ?? afterId;
        const position = anchor === undefined ? siblings.length : siblings.findIndex(item => item.id === anchor);
        if (position < 0) return fail(409, "That drop position has changed. Try again.");
        siblings.splice(position + Number(afterId !== undefined), 0, sheet);
        const order = new Map(siblings.map((item, index) => [item.id, index]));
        if (folderId === null) delete sheet.folderId;
        else sheet.folderId = folderId;
        for (const item of [...current.assignments, ...(current.npcs ?? [])]) {
          if (order.has(item.id)) item.rosterOrder = order.get(item.id);
        }
        return result({ folderId });
      });
    }
    if (method === "POST" && ["assignments", "npcs"].includes(resource) && resourceId && subresource === "permissions") {
      if (campaign.ownerId !== user) return fail(403, "Only the Sea Master can change sheet permissions.");
      const { playerId, access } = body ?? {};
      if (!sheetAccessLevels.includes(access)) return fail(400, "Choose a valid sheet permission.");
      return update(next => {
        const current = findCampaign(next);
        if (!current) return missing();
        const assignment = current[resource]?.find(item => item.id === resourceId);
        if (!assignment) return fail(404, "This sheet is no longer assigned.");
        if (!member(current, playerId)) return fail(404, "This player is no longer in the campaign.");
        if (playerId === user || playerId === assignment.playerId) {
          return fail(400, "The Sea Master and character owner always have edit access.");
        }
        assignment.permissions = (assignment.permissions ?? []).filter(grant => grant.playerId !== playerId);
        if (access !== "none") assignment.permissions.push({ playerId, access });
        return result({ access });
      });
    }
    if (resource === "assignments" && resourceId && subresource === "conditions" && method === "POST") {
      return update(next => {
        const current = findCampaign(next);
        if (!current) return missing();
        const sheet = current.assignments.find(item => item.id === resourceId);
        const access = sheet ? sheetAccess(current, sheet, user) : "none";
        if (access === "none") return fail(404, "This character is unavailable to your account.");
        if (access !== "edit") return fail(403, "You have view-only access to this character.");
        return updateCharacterConditions(next, sheet, body);
      });
    }
    if (subresource !== undefined) return fail(404, "Campaign route not found.");
    if (resource === "npc-library" && resourceId === undefined && method === "GET") {
      if (campaign.ownerId !== user) return fail(403, "Only the Sea Master can add NPCs.");
      const assigned = new Set((campaign.npcs ?? []).map(item => item.sourceKey));
      const library = await getNpcLibrary(data);
      return result({ npcs: [
        ...privateNpcSources(data, user).map(entry => ({
          ...npcSummary(entry.npc), id: privateNpcKey(entry), assigned: assigned.has(privateNpcKey(entry)), source: "private",
        })),
        ...library.npcs.map(npc => ({
          ...npcSummary(npc), id: npcKey(npc), assigned: assigned.has(npcKey(npc)),
        })),
      ] });
    }
    if (resource === "npcs" && resourceId === undefined && method === "POST") {
      if (campaign.ownerId !== user) return fail(403, "Only the Sea Master can add NPCs.");
      const ids = body?.npcIds;
      if (!Array.isArray(ids) || !ids.length || ids.some(id => typeof id !== "string" || !id)) {
        return fail(400, "Choose NPCs from My NPCs or the compendium.");
      }
      return update(async next => {
        const current = findCampaign(next);
        if (!current) return missing();
        const library = await getNpcLibrary(next);
        const templates = new Map(library.npcs.map(npc => [npcKey(npc), { npc }]));
        for (const entry of privateNpcSources(next, user)) {
          templates.set(privateNpcKey(entry), { npc: entry.npc, tokenArtwork: entry.tokenArtwork ?? null });
        }
        current.npcs ??= [];
        const assigned = new Map(current.npcs.map(item => [item.sourceKey, item]));
        const npcs = [];
        let created = false;
        for (const sourceKey of new Set(ids)) {
          let entry = assigned.get(sourceKey);
          if (!entry) {
            const template = templates.get(sourceKey);
            if (!template) return fail(404, "An NPC could not be found in My NPCs or the compendium.");
            entry = { id: randomUUID(), sourceKey, ...structuredClone(template), revision: randomUUID() };
            current.npcs.push(entry);
            created = true;
          }
          npcs.push({ id: entry.id });
        }
        return result({ npcs }, created ? 201 : 200);
      });
    }
    if (resource === "npcs" && resourceId) {
      const unavailable = () => fail(404, "This NPC is unavailable to your account.");
      if (method === "GET") {
        const entry = campaign.npcs?.find(item => item.id === resourceId);
        const access = entry ? sheetAccess(campaign, entry, user) : "none";
        if (access === "none") return unavailable();
        const etag = characterEtag(entry);
        return { ...result({
          npc: entry.npc, etag, canEdit: access === "edit", isSeaMaster: campaign.ownerId === user,
          combatEndurance: entry.combatEndurance ?? Number(entry.npc.sideStatOverrides?.Endurance ??
            entry.npc.sideStats?.Endurance ?? npcResourceMaxima(entry.npc.stats ?? {}, entry.npc.difficulty).endurance),
        }), etag };
      }
      if (method === "POST") return update(next => {
        const current = findCampaign(next);
        if (!current) return missing();
        const entry = current.npcs?.find(item => item.id === resourceId);
        const access = entry ? sheetAccess(current, entry, user) : "none";
        if (access === "none") return unavailable();
        if (access !== "edit") return fail(403, "You have view-only access to this NPC.");
        if (ifMatch === undefined) return fail(428, "Load the latest NPC before saving.");
        if (ifMatch !== characterEtag(entry)) return fail(412, "The NPC changed. Load the latest version before saving.");
        entry.npc = validateNpcSnapshot(body?.npc);
        entry.revision = randomUUID();
        const etag = characterEtag(entry);
        return { ...result({ npc: entry.npc, etag }), etag };
      });
      if (method === "DELETE") {
        if (campaign.ownerId !== user) return fail(403, "Only the Sea Master can remove NPCs.");
        let removedArtwork;
        const response = await update(next => {
          const current = findCampaign(next);
          if (!current) return missing();
          removedArtwork = current.npcs?.find(item => item.id === resourceId)?.tokenArtwork;
          current.npcs = (current.npcs ?? []).filter(item => item.id !== resourceId);
          return result({ removed: true });
        });
        await discardSheetArtwork(removedArtwork);
        return response;
      }
    }
    if (method === "GET" && resource === undefined) return result(describe(data, campaign, active));
    if (method === "GET" && resource === "characters" && resourceId === undefined) {
      if (!active.canUseCloudSharing) return fail(403, "This account needs Pirate cloud access to assign a character.");
      const assigned = new Set(campaign.assignments.map(item => item.characterId));
      const characters = data.characters.filter(entry => entry.user === user).flatMap(entry => {
        const share = linkedShare(data, entry);
        if (share && share.ownerUser !== user) return [];
        const { character, updatedAt } = share ?? entry;
        return [{ ...characterSummary(entry.slot, character, updatedAt), id: entry.id, assigned: assigned.has(entry.id) }];
      });
      return result({ characters });
    }
    if (resource === "assignments" && resourceId && ["GET", "POST"].includes(method)) {
      function accessSheet(state, current) {
        const assignment = current.assignments.find(item => item.id === resourceId);
        const access = assignment ? sheetAccess(current, assignment, user) : "none";
        if (access === "none") return {};
        const entry = state.characters.find(item => item.id === assignment.characterId);
        return { save: linkedShare(state, entry), canEdit: access === "edit" };
      }
      const unavailable = () => fail(404, "This character is unavailable to your account.");
      const sheetResult = (save, canEdit) => {
        const etag = characterEtag(save);
        return { ...result({
          character: save.character, updatedAt: save.updatedAt, etag, canEdit, shared: true,
          isSeaMaster: campaign.ownerId === user,
        }), etag };
      };
      if (method === "GET") {
        const { save, canEdit } = accessSheet(data, campaign);
        return save ? sheetResult(save, canEdit) : unavailable();
      }
      return update(next => {
        const current = findCampaign(next);
        if (!current) return missing();
        const { save, canEdit } = accessSheet(next, current);
        if (!save) return unavailable();
        if (!canEdit) return fail(403, "You have view-only access to this character.");
        if (!isRecord(body?.character)) return fail(400, "Character save data must be an object.");
        if (ifMatch === undefined) return fail(428, "Load the latest sheet before saving.");
        if (ifMatch !== characterEtag(save)) return fail(412, "The cloud sheet changed. Review the latest save before saving again.");
        updateSharedCharacter(save, body.character);
        const etag = characterEtag(save);
        return { ...result({ etag, updatedAt: save.updatedAt, shared: true }), etag };
      });
    }
    if (method === "POST" && resource === "invite" && resourceId === undefined) {
      if (campaign.ownerId !== user) return fail(403, "Only the Sea Master can replace the invite link.");
      return update(next => {
        const current = findCampaign(next);
        if (!current) return missing();
        current.invite = createInvite();
        return result({ invite: current.invite });
      });
    }
    if (method === "POST" && resource === "assignments" && resourceId === undefined) {
      if (!active.canUseCloudSharing) return fail(403, "This account needs Pirate cloud access to assign a character.");
      const batch = body?.characterIds !== undefined;
      const ids = batch ? body.characterIds : [body?.characterId];
      if (!Array.isArray(ids) || !ids.length || ids.some(id => typeof id !== "string" || !id)) {
        return fail(400, "Choose characters from your Cloud Saves.");
      }
      return update(next => {
        const current = findCampaign(next);
        if (!current) return missing();
        const owned = new Map(next.characters.filter(item => item.user === user).map(item => [item.id, item]));
        const assigned = new Map(current.assignments.map(item => [item.characterId, item]));
        const assignments = [];
        let created = false;
        for (const id of new Set(ids)) {
          const entry = owned.get(id);
          if (!entry) return fail(404, "Choose characters from your Cloud Saves.");
          const share = linkedShare(next, entry);
          if (share && share.ownerUser !== user) return fail(403, "You can only assign characters you own.");
          let assignment = assigned.get(id);
          if (!assignment) {
            ensureLinkedShare(next, entry);
            assignment = { id: randomUUID(), characterId: entry.id, playerId: user };
            current.assignments.push(assignment);
            created = true;
          }
          assignments.push({ id: assignment.id });
        }
        return result(batch ? { assignments } : assignments[0], created ? 201 : 200);
      });
    }
    if (method === "DELETE" && resourceId && ["assignments", "members"].includes(resource)) {
      return update(next => {
        const current = findCampaign(next);
        if (!current) return missing();
        let removed;
        if (resource === "members") {
          if (current.ownerId !== user) return fail(403, "Only the Sea Master can remove members.");
          if (!resourceId.startsWith("player-")) return fail(400, "Choose a campaign member.");
          const target = decodeURIComponent(resourceId.slice("player-".length));
          if (target === user) return fail(400, "The Sea Master is the campaign owner.");
          current.members = current.members.filter(item => item.id !== target);
          if (current.board?.playerScenes) current.board.playerScenes = current.board.playerScenes.filter(entry => entry.user !== target);
          for (const scene of current.board?.scenes ?? []) {
            for (const token of scene.tokens) token.controllers = token.controllers.filter(player => player !== target);
          }
          removed = current.assignments.filter(item => item.playerId === target);
          for (const assignment of [...current.assignments, ...(current.npcs ?? [])]) {
            if (assignment.permissions) {
              assignment.permissions = assignment.permissions.filter(grant => grant.playerId !== target);
            }
            const defaults = assignment.tokenDefaults;
            if (defaults) {
              defaults.controllers = defaults.controllers.filter(player => player !== target);
              if (defaults.visionPlayers) {
                defaults.visionPlayers = defaults.visionPlayers.filter(player => player !== target);
              }
            }
          }
        } else {
          removed = current.assignments.filter(item => item.id === resourceId);
          if (removed.some(item => item.playerId !== user && current.ownerId !== user)) {
            return fail(403, "You can only remove your own character assignments.");
          }
        }
        current.assignments = current.assignments.filter(item => !removed.includes(item));
        for (const { characterId } of removed) {
          if (next.campaigns.some(c => c.assignments.some(item => item.characterId === characterId))) continue;
          releaseShare(next, next.characters.find(item => item.id === characterId));
        }
        return result({ removed: true });
      });
    }
    return fail(404, "Campaign route not found.");
  };
}
