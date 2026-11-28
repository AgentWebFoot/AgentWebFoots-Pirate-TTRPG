import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { characterSlotPattern as slotPattern, characterSummary, nextCharacterSlot } from "../pirate/character-files.js";
import { normalizeExpansionSaves } from "../pirate/expansion-saves.js";
import { resolvePirateRole } from "./accounts.js";
import { createCampaignApi, migrateCampaignPermissions } from "./campaign-api.js";
import { addNpcAbility, npcSummary, saveNpc, validateNpcSnapshot } from "./pirate-npc.js";
import { readImage, saveImage } from "./images.js";
import { createShipLibrary } from "./ship-api.js";

const toolsDirectory = new URL("../pirate/", import.meta.url);
const rulesFile = new URL("rules.json", toolsDirectory);
const npcFile = new URL("NPCCompendium.JSON", toolsDirectory);
const result = (payload, status = 200) => ({ payload, status });
const fail = (status, message) => result({ message }, status);
const isRecord = value => Boolean(value) && typeof value === "object" && !Array.isArray(value);
function updateSharedCharacter(save, character) {
  save.character = character;
  save.updatedAt = new Date().toISOString();
  save.revision = randomUUID();
}
const characterEtag = entry => `"${entry.revision ?? entry.createdAt + ":" + entry.updatedAt}"`;
const readData = async file => JSON.parse(await readFile(file, "utf8"));
const expansionEtag = entry => `"${entry ? entry.revision ?? entry.updatedAt : "empty"}"`;

function mergeLocalExpansions(current, incoming) {
  for (const [type, entries] of Object.entries(incoming)) {
    const saved = current[type];
    const names = new Set(saved.map(entry => entry?.values?.name));
    const ids = new Set(saved.map(entry => entry?.id));
    for (const entry of entries) {
      if (saved.some(item => isDeepStrictEqual(item?.values, entry.values))) continue;
      const original = entry.values.name;
      let name = original;
      for (let index = 1; names.has(name); index += 1) {
        name = `${original} (Local${index === 1 ? "" : ` ${index}`})`;
      }
      const id = entry.id && !ids.has(entry.id) ? entry.id : randomUUID();
      saved.push({ ...entry, id, values: { ...entry.values, name } });
      ids.add(id);
      names.add(name);
    }
  }
  return current;
}

export async function createPirateApi(stateDirectory, accounts) {
  const file = new URL("pirate.json", stateDirectory);
  let state = { characters: [], homebrew: [], shares: [], campaigns: [] };
  try {
    state = await readData(file);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const observers = new Set();
  let pending = Promise.resolve();
  function update(change) {
    const save = pending.then(async () => {
      const next = structuredClone(state);
      const response = await change(next);
      if (response.status >= 400) return response;
      const temp = new URL(`pirate-${randomUUID()}.tmp`, stateDirectory);
      try {
        await writeFile(temp, JSON.stringify(next, null, 2) + "\n", { flag: "wx" });
        await rename(temp, file);
        state = next;
        for (const publish of observers) {
          try {
            publish();
          } catch (error) {
            console.error("Board update notification failed", error);
          }
        }
      } finally {
        await rm(temp, { force: true });
      }
      return response;
    });
    pending = save.catch(() => {});
    return save;
  }
  if (!state.campaigns || state.characters.some(entry => !entry.id) ||
    state.campaigns.some(campaign => campaign.members.some(player => Object.hasOwn(player, "peerAccess")))) {
    await update(next => {
      next.campaigns ??= [];
      for (const entry of next.characters) entry.id ??= randomUUID();
      for (const campaign of next.campaigns) migrateCampaignPermissions(campaign);
      return result({});
    });
  }

  function saveCharacter(next, user, slot, character, localImportId) {
    const now = new Date().toISOString();
    const existing = next.characters.find(item => item.user === user && item.slot === slot);
    const entry = {
      id: existing?.id ?? randomUUID(), user, slot, character, createdAt: existing?.createdAt ?? now, updatedAt: now,
      revision: randomUUID(), localImportId: localImportId ?? existing?.localImportId, tokenArtwork: existing?.tokenArtwork,
    };
    next.characters = next.characters.filter(item => item !== existing);
    next.characters.push(entry);
    return entry;
  }

  function linkedShare(data, entry) {
    return entry?.shareCode ? data.shares.find(share => share.code === entry.shareCode) : undefined;
  }

  // Legacy shares use the same value for linking and redemption. Campaign
  // shares keep their internal link when a manual code is issued or revoked.
  const redeemCode = share => share.publicCode === undefined ? share.code : share.publicCode;

  function ensureLinkedShare(next, source) {
    const existing = linkedShare(next, source);
    if (existing) return existing;
    const share = {
      code: randomUUID(), publicCode: null, ownerUser: source.user, character: source.character,
      updatedAt: source.updatedAt, revision: source.revision ?? source.createdAt + ":" + source.updatedAt,
    };
    source.shareCode = share.code;
    next.shares.push(share);
    return share;
  }

  function detachShare(next, share, keepSource) {
    for (const entry of next.characters) {
      if (entry === keepSource || entry.shareCode !== share.code) continue;
      entry.character = share.character;
      entry.updatedAt = share.updatedAt;
      entry.revision = share.revision;
      delete entry.shareCode;
    }
    if (keepSource) share.publicCode = null;
    else next.shares = next.shares.filter(item => item !== share);
  }

  const boardImages = new URL("board-images/", stateDirectory);

  async function discardSheetArtwork(name) {
    if (!name || state.characters.some(entry => entry.tokenArtwork === name) ||
      state.privateNpcs?.some(entry => entry.tokenArtwork === name) ||
      state.campaigns.some(campaign => campaign.npcs?.some(entry => entry.tokenArtwork === name)) ||
      Object.values(state.npcArtwork ?? {}).includes(name)) return;
    await rm(new URL(name, boardImages), { force: true })
      .catch(error => console.error("Sheet artwork cleanup failed", error));
  }

  async function sheetArtwork(method, content, upload, resolve) {
    const sheet = await resolve(state);
    if (!sheet) return fail(404, "This sheet is unavailable to your account.");
    const imageName = ({ target, key = "tokenArtwork", inherited }) => target?.[key] === undefined
      ? inherited : target[key];
    if (method === "GET") {
      const name = imageName(sheet);
      if (!content) return result({ image: name ?? null });
      const image = name && await readImage(boardImages, name);
      return image ? { status: 200, image } : fail(404, "This sheet has no token artwork.");
    }
    if (content || !["POST", "DELETE"].includes(method)) return fail(404, "Sheet artwork route not found.");
    if (!sheet.canEdit) return fail(403, "You have view-only access to this sheet.");
    let uploaded;
    if (method === "POST") {
      const saved = await saveImage(boardImages, upload);
      if (saved.status !== 201) return fail(saved.status, saved.error);
      uploaded = saved.name;
    }
    let previous;
    try {
      const response = await update(async next => {
        const current = await resolve(next, true);
        if (!current) return fail(404, "This sheet is unavailable to your account.");
        if (!current.canEdit) return fail(403, "You have view-only access to this sheet.");
        const { target, key = "tokenArtwork" } = current;
        previous = target[key];
        target[key] = uploaded ?? null;
        return result({ image: target[key] });
      });
      await discardSheetArtwork(response.status < 400 ? previous : uploaded);
      return response;
    } catch (error) {
      await discardSheetArtwork(uploaded);
      throw error;
    }
  }

  const shipLibrary = createShipLibrary({ getState: () => state, update });
  const campaignApi = createCampaignApi({
    getState: () => state, update, linkedShare, ensureLinkedShare,
    boardImages, sheetArtwork, discardSheetArtwork,
    observe(publish) {
      observers.add(publish);
      return () => observers.delete(publish);
    },
    getNpcLibrary: data => data.npcLibrary ?? readData(npcFile),
    npcEquipmentDefaults: await readData(npcFile),
    characterRules: await readData(rulesFile),
    characterEtag, updateSharedCharacter, isRecord,
    releaseShare(next, source) {
      const share = linkedShare(next, source);
      if (share && !redeemCode(share)) detachShare(next, share);
    },
  });

  async function privateNpcRoutes(parts, method, user, body, { ifMatch, upload }) {
    const [id, resource, ...rest] = parts;
    const unavailable = () => fail(404, "This private NPC is unavailable to your account.");
    const mine = data => (data.privateNpcs ?? []).filter(entry => entry.user === user);
    const find = data => mine(data).find(entry => entry.id === id);
    const summary = entry => ({ id: entry.id, ...npcSummary(entry.npc) });
    const filterEntry = entry => {
      const {
        stats, sideStats, speed, selectedArmorName, selectedShieldName, selectedWeaponNames,
        selectedActionAbilityNames, selectedPassiveAbilityNames,
      } = entry.npc;
      return {
        ...summary(entry), stats, sideStats, speed, selectedArmorName, selectedShieldName, selectedWeaponNames,
        selectedActionAbilityNames, selectedPassiveAbilityNames,
      };
    };
    const snapshot = (entry, status = 200) => {
      const etag = characterEtag(entry);
      return { ...result({ ...summary(entry), npc: entry.npc, etag }, status), etag };
    };
    if (id && resource === "token-artwork" && (!rest.length || (rest.length === 1 && rest[0] === "content"))) {
      return sheetArtwork(method, rest[0], upload, data => {
        const target = find(data);
        return target && { target, canEdit: true };
      });
    }
    if (resource !== undefined) return unavailable();
    if (method === "GET") {
      if (!id) return result({ npcs: mine(state).map(filterEntry) });
      const entry = find(state);
      return entry ? snapshot(entry) : unavailable();
    }
    if (method === "POST") return update(next => {
      if (!id) {
        const entry = { id: randomUUID(), user, npc: validateNpcSnapshot(body?.npc), revision: randomUUID() };
        (next.privateNpcs ??= []).push(entry);
        return snapshot(entry, 201);
      }
      const entry = find(next);
      if (!entry) return unavailable();
      if (ifMatch === undefined) return fail(428, "Load the latest NPC before saving.");
      if (ifMatch !== characterEtag(entry)) return fail(412, "This NPC changed. Load the latest save before editing it again.");
      entry.npc = validateNpcSnapshot(body?.npc);
      entry.revision = randomUUID();
      return snapshot(entry);
    });
    if (id && method === "DELETE") {
      let artwork;
      const response = await update(next => {
        const entry = find(next);
        if (!entry) return unavailable();
        if (ifMatch !== characterEtag(entry)) return fail(412, "This NPC changed. Load the latest save before deleting it.");
        artwork = entry.tokenArtwork;
        next.privateNpcs = next.privateNpcs.filter(item => item !== entry);
        return result({ removed: true });
      });
      await discardSheetArtwork(artwork);
      return response;
    }
    return unavailable();
  }

  async function characterRoutes(path, method, user, body, { ifMatch, endSharing, upload }) {
    const base = "/pirate-character-sheet";
    const saves = base + "/saves";
    const mine = state.characters.filter(item => item.user === user);
    if (path === saves && method === "GET") {
      const assigned = new Set(state.campaigns.flatMap(campaign => campaign.assignments.map(item => item.characterId)));
      const list = mine.map(entry => {
        const share = linkedShare(state, entry);
        const { character, updatedAt } = share ?? entry;
        return {
          ...characterSummary(entry.slot, character, updatedAt),
          createdAt: entry.createdAt,
          shared: Boolean(share && redeemCode(share)),
          shareOwner: share?.ownerUser === user && Boolean(redeemCode(share)),
          campaignAssigned: assigned.has(entry.id),
        };
      });
      list.sort((left, right) => Number(left.slot.slice(4)) - Number(right.slot.slice(4)));
      return result({ saves: list });
    }
    if (path === saves && method === "POST") {
      if (!isRecord(body?.character)) return fail(400, "Character save data must be an object.");
      const { localImportId } = body;
      if (localImportId !== undefined && (typeof localImportId !== "string" || !/^[a-f0-9]{64}$/.test(localImportId))) {
        return fail(400, "Invalid local save identifier.");
      }
      return update(next => {
        const saves = next.characters.filter(item => item.user === user);
        const imported = localImportId ? saves.find(item => item.localImportId === localImportId) : undefined;
        if (imported) {
          const save = linkedShare(next, imported) ?? imported;
          return result({ slot: imported.slot, updatedAt: save.updatedAt, etag: characterEtag(save) });
        }
        const slot = nextCharacterSlot(saves.map(item => item.slot));
        const save = saveCharacter(next, user, slot, body.character, localImportId);
        return result({ slot, updatedAt: save.updatedAt, etag: characterEtag(save) }, 201);
      });
    }
    const artwork = /^\/pirate-character-sheet\/saves\/(slot[1-9]\d*)\/token-artwork(\/content)?$/.exec(path);
    if (artwork) return sheetArtwork(method, artwork[2], upload, data => {
      const target = data.characters.find(item => item.user === user && item.slot === artwork[1]);
      return target && { target, canEdit: true };
    });
    if (path.startsWith(saves + "/")) {
      const slot = path.slice(saves.length + 1);
      if (!slotPattern.test(slot)) return fail(400, "A valid save slot is required.");
      if (method === "GET") {
        const entry = mine.find(item => item.slot === slot);
        if (!entry) return fail(404, "No cloud save found for that slot.");
        const share = linkedShare(state, entry);
        const { character, updatedAt } = share ?? entry;
        const etag = characterEtag(share ?? entry);
        return { ...result({ slot, character, createdAt: entry.createdAt, updatedAt, etag, shared: Boolean(share) }), etag };
      }
      if (method === "POST") {
        if (!isRecord(body?.character)) return fail(400, "Character save data must be an object.");
        return update(next => {
          const entry = next.characters.find(item => item.user === user && item.slot === slot);
          const share = linkedShare(next, entry);
          if (ifMatch !== undefined && (!entry || ifMatch !== characterEtag(share ?? entry))) {
            return fail(412, "The cloud sheet changed. Review the latest save before saving again.");
          }
          let saved = share;
          if (saved) updateSharedCharacter(saved, body.character);
          else {
            saved = saveCharacter(next, user, slot, body.character);
          }
          return result({
            message: `Cloud save updated for ${slot}.`, slot,
            updatedAt: saved.updatedAt, etag: characterEtag(saved), shared: Boolean(share),
          });
        });
      }
      if (method === "DELETE") {
        let removedArtwork;
        const response = await update(next => {
          const entry = next.characters.find(item => item.user === user && item.slot === slot);
          const share = linkedShare(next, entry);
          if (ifMatch !== undefined) {
            if (!entry || ifMatch !== characterEtag(share ?? entry)) return fail(412, "The cloud save changed during the move.");
          }
          if (share?.ownerUser === user) {
            if (redeemCode(share) && !endSharing) {
              return fail(409, "This character is shared. Refresh Cloud Saves and confirm ending the share.");
            }
            detachShare(next, share);
          }
          for (const campaign of next.campaigns) {
            campaign.assignments = campaign.assignments.filter(item => item.characterId !== entry?.id);
          }
          next.characters = next.characters.filter(item => item.user !== user || item.slot !== slot);
          removedArtwork = entry?.tokenArtwork;
          return result({ message: `Cloud save cleared for ${slot}.`, slot });
        });
        await discardSheetArtwork(removedArtwork);
        return response;
      }
    }
    if (method === "POST" && path === base + "/share-codes/generate") {
      if (!slotPattern.test(body?.slot)) return fail(400, "A valid source slot is required.");
      return update(next => {
        const source = next.characters.find(item => item.user === user && item.slot === body.slot);
        if (!source) return fail(404, "Save that slot first before generating a share code.");
        const share = ensureLinkedShare(next, source);
        const code = redeemCode(share) ?? randomBytes(8).toString("hex").toUpperCase();
        if (!redeemCode(share)) share.publicCode = code;
        return result({ message: `Share code generated for ${body.slot}.`, code, slot: body.slot });
      });
    }
    if (method === "POST" && path === base + "/share-codes/redeem") {
      const code = String(body?.code ?? "").trim().toUpperCase();
      if (!code) return fail(400, "A share code is required.");
      if (body.slot !== undefined && !slotPattern.test(body.slot)) return fail(400, "A valid target slot is required.");
      return update(next => {
        const share = next.shares.find(item => redeemCode(item) === code);
        if (!share) return fail(404, "That share code was not found.");
        const slots = next.characters.filter(item => item.user === user);
        const existing = share.ownerUser === undefined ? undefined : slots.find(item => item.shareCode === share.code);
        const name = typeof share.character.name === "string" ? share.character.name : "";
        if (existing) return result({ message: "Shared character is already in Cloud Saves.", slot: existing.slot, name });
        const slot = body.slot ?? nextCharacterSlot(slots.map(item => item.slot));
        if (slots.some(item => item.slot === slot && item.shareCode)) {
          return fail(409, "Choose a save that is not linked to another shared sheet.");
        }
        const entry = saveCharacter(next, user, slot, share.character);
        if (share.ownerUser !== undefined) entry.shareCode = share.code;
        const message = body.slot === undefined ? "Shared character imported." : `Share code imported into ${slot}.`;
        return result({ message, slot, name });
      });
    }
    if (method === "POST" && path === base + "/share-codes/unshare") {
      if (!slotPattern.test(body?.slot)) return fail(400, "A valid source slot is required.");
      return update(next => {
        const entry = next.characters.find(item => item.user === user && item.slot === body.slot);
        const share = linkedShare(next, entry);
        if (!share || !redeemCode(share)) return fail(404, "That character has no manual share code.");
        if (share.ownerUser !== user) return fail(403, "Only the original owner can unshare this character.");
        const assigned = next.campaigns.some(campaign => campaign.assignments.some(item => item.characterId === entry.id));
        detachShare(next, share, assigned ? entry : undefined);
        return result({ message: "Sharing ended. Each participant kept a cloud copy." });
      });
    }
    return fail(404, "Pirate route not found.");
  }

  return async function pirateApi(path, method, active, body, options = {}) {
    if (path.startsWith("/pirate-campaigns/")) return campaignApi(path, method, active, body, options);
    const role = active.pirateRole;
    const ship = /^\/pirate-system\/(ship-saves|ship-compendium)(?:\/([^/]+))?$/.exec(path);
    if (ship) return shipLibrary(ship.slice(2).filter(Boolean), method, active.key, body, options.ifMatch, {
      publicList: ship[1] === "ship-compendium", canPublish: ["writer", "owner"].includes(role),
    });
    const access = {
      role,
      canUseCloudSharing: active.canUseCloudSharing,
      canManageRoles: ["admin", "writer", "owner"].includes(role),
    };
    if (method === "GET" && path === "/pirate-system/access") return result({ access });
    if (method === "GET" && path === "/pirate-system/rules") return result(await readData(rulesFile));
    if (method === "GET" && path === "/pirate-system/npc-compendium/data") {
      return result(state.npcLibrary ?? await readData(npcFile));
    }
    const privateNpcPath = "/pirate-system/npc-saves";
    if (path === privateNpcPath || path.startsWith(privateNpcPath + "/")) {
      const parts = path === privateNpcPath ? [] : path.slice(privateNpcPath.length + 1).split("/");
      if (parts.some(part => !part)) return fail(404, "Private NPC route not found.");
      return privateNpcRoutes(parts, method, active.key, body, options);
    }
    const npcArtwork = /^\/pirate-system\/npc-compendium\/token-artwork\/([^/]+)(\/content)?$/.exec(path);
    if (npcArtwork) {
      const name = decodeURIComponent(npcArtwork[1]).trim().toLowerCase();
      return sheetArtwork(method, npcArtwork[2], options.upload, async (data, writing) => {
        const library = data.npcLibrary ?? await readData(npcFile);
        if (!library.npcs.some(npc => npc.name.trim().toLowerCase() === name)) return;
        return {
          target: writing ? (data.npcArtwork ??= {}) : data.npcArtwork,
          key: "npc:" + name,
          canEdit: ["writer", "owner"].includes(role),
        };
      });
    }
    if (method === "POST" && path.startsWith("/pirate-system/roles/")) {
      if (!access.canManageRoles) return fail(403, "This account cannot manage Pirate roles.");
      const patron = account => ({ id: account.key, username: account.username, pirateRole: resolvePirateRole(account) });
      if (path.endsWith("/list")) return result({ patrons: accounts.list().map(patron) });
      if (path.endsWith("/set-role")) {
        const items = await accounts.assignPirate(body?.targetUserId, body?.role, role);
        const updated = patron(items.find(item => item.key === body.targetUserId));
        return result({ patron: updated, message: `${updated.username} now has Pirate ${updated.pirateRole} access.` });
      }
    }
    if (method === "POST" && ["/pirate-system/npc-compendium/add-ability", "/pirate-system/npc-compendium/save-npc"].includes(path)) {
      if (!["writer", "owner"].includes(role)) return fail(403, "Only Pirate Writers and Owners can save to the NPC library.");
      return update(async next => {
        next.npcLibrary ??= await readData(npcFile);
        const updated = path.endsWith("/save-npc") ? saveNpc(next.npcLibrary, body) : addNpcAbility(next.npcLibrary, body);
        return updated ? result(updated) : fail(409, "An NPC ability with that name already exists.");
      });
    }
    if (path.startsWith("/pirate-character-sheet/") || ["/pirate-homebrew/saves", "/pirate-homebrew/saves/migrate"].includes(path)) {
      if (!access.canUseCloudSharing) return fail(403, "This account cannot use cloud sharing.");
      if (path.startsWith("/pirate-character-sheet/")) return characterRoutes(path, method, active.key, body, options);
      const user = active.key;
      if (path.endsWith("/migrate")) {
        if (method !== "POST") return fail(405, "Use POST to migrate expansions.");
        if (!isRecord(body?.homebrew)) return fail(400, "Expansion save data must be an object.");
        const incoming = normalizeExpansionSaves(body.homebrew);
        const entries = Object.values(incoming).flat();
        if (entries.some(entry => !isRecord(entry?.values) || typeof entry.values.name !== "string" || !entry.values.name.trim())) {
          return fail(400, "A local expansion has invalid data or is missing a name.");
        }
        const receipt = createHash("sha256").update(JSON.stringify(incoming)).digest("hex");
        return update(next => {
          const existing = next.homebrew.find(item => item.user === user);
          const receipts = existing?.localImportReceipts ?? [];
          if (receipts.includes(receipt)) return result({ processed: entries.length });
          const updatedAt = new Date().toISOString();
          const homebrew = mergeLocalExpansions(normalizeExpansionSaves(existing?.homebrew), incoming);
          next.homebrew = next.homebrew.filter(item => item !== existing);
          next.homebrew.push({
            user, homebrew, createdAt: existing?.createdAt ?? updatedAt, updatedAt,
            revision: randomUUID(), localImportReceipts: [...receipts, receipt],
          });
          return result({ processed: entries.length });
        });
      }
      if (method === "GET") {
        const existing = state.homebrew.find(item => item.user === user);
        const { homebrew = normalizeExpansionSaves(), createdAt = null, updatedAt = null } = existing ?? {};
        return result({ homebrew, createdAt, updatedAt, etag: expansionEtag(existing) });
      }
      if (method === "POST") {
        if (!isRecord(body?.homebrew)) return fail(400, "Homebrew save data must be an object.");
        return update(next => {
          const homebrew = normalizeExpansionSaves(body.homebrew);
          const updatedAt = new Date().toISOString();
          const existing = next.homebrew.find(item => item.user === user);
          if (options.ifMatch !== undefined && options.ifMatch !== expansionEtag(existing)) {
            return fail(412, "Cloud expansions changed. Reload Expansions before saving again.");
          }
          const entry = { ...existing, user, homebrew, createdAt: existing?.createdAt ?? updatedAt, updatedAt, revision: randomUUID() };
          next.homebrew = next.homebrew.filter(item => item !== existing);
          next.homebrew.push(entry);
          return result({ message: "Cloud homebrew saved.", homebrew, updatedAt, etag: expansionEtag(entry) });
        });
      }
    }
    return fail(404, "Pirate route not found.");
  };
}
