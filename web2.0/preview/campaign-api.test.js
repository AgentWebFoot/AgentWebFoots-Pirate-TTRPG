import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { createPreviewServer } from "./server.js";
import { effectiveToughness } from "../pirate/character-files.js";
import { distanceInSquares, measureShape } from "./campaign-board-grid.js";
import { drawingBounds, moveDrawing } from "./campaign-board-drawing.js";
import { advanceTokenDrag, canSeeInLighting, canSeePoint, crossesWall, lightingWallSegments, stopAtWall, visionPolygon } from "./campaign-board-lighting.js";
import { rollCharacterCheck, rollChatExpression } from "./campaign-board-api.js";
import { campaignBoardEvents } from "./campaigns.js";
import { beginShipRound, crewShipAbilities, emptyShipCombat, takeShipAction } from "./ship-combat.js";
import { shipPair } from "./ship-rules.js";

const campaigns = "/pirate-campaigns/campaigns";
const invites = "/pirate-campaigns/invites";
const saves = "/pirate-character-sheet/saves";
const codes = "/pirate-character-sheet/share-codes";
const seaMaster = { username: "Sea Master", role: "user" };
const player = { username: "Player One", role: "traveler" };
const visitor = { username: "Visitor", role: "traveler" };

async function fixture(t, initialState) {
  const directory = await mkdtemp(join(tmpdir(), "pirate-campaign-test-"));
  const stateDirectory = pathToFileURL(directory + sep);
  const stateFile = new URL("pirate.json", stateDirectory);
  let server;
  let origin;

  async function stop() {
    if (server?.listening) await new Promise((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
    });
  }

  t.after(async () => {
    await stop();
    await rm(directory, { recursive: true, force: true });
  });
  if (initialState) await writeFile(stateFile, JSON.stringify(initialState));

  async function start() {
    server = await createPreviewServer({ stateDirectory, compendiumFile: new URL("compendium.json", stateDirectory) });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    origin = "http://127.0.0.1:" + server.address().port;
  }
  await start();
  function fetchAs(account, path, { headers, ...options } = {}) {
    return fetch(origin + path, {
      ...options,
      headers: {
        Origin: origin,
        "X-Preview-Username": encodeURIComponent(account.username), "X-Preview-Role": account.role,
        ...headers,
      },
    });
  }
  return {
    start, stop, stateFile, fetchAs,
    async request(account, path, { body, ifMatch, method = body === undefined ? "GET" : "POST", status = 200 } = {}) {
      const response = await fetchAs(account, path, {
        method,
        headers: {
          "Content-Type": "application/json",
          ...(ifMatch === undefined ? {} : { "If-Match": ifMatch }),
        },
        body: JSON.stringify(body),
      });
      const data = await response.json();
      assert.equal(response.status, status, `${method} ${path}: ${JSON.stringify(data)}`);
      return data;
    },
  };
}

test("campaigns grant scoped live reads and preserve independent manual shares", async t => {
  const { request, stateFile, stop, start } = await fixture(t);
  const { id } = await request(seaMaster, campaigns, { body: { name: "The Painted Tide" }, status: 201 });
  const campaign = campaigns + "/" + id;
  const { invite } = await request(seaMaster, campaign);
  const { slot } = await request(player, saves, { body: { character: { name: "Avery", health: 10 } }, status: 201 });
  await request(player, campaign, { status: 404 });
  await request(player, invites + "/preview", { body: { token: invite.token } });
  assert.deepEqual(await request(player, campaigns), { campaigns: [] });

  await Promise.all(Array.from({ length: 2 }, () => request(player, invites + "/join", { body: { token: invite.token } })));
  const joined = await request(player, campaign);
  assert.equal(joined.members.length, 2);
  assert.equal(joined.invite, undefined);
  await request(player, campaign + "/invite", { body: {}, status: 403 });
  const { invite: replacement } = await request(seaMaster, campaign + "/invite", { body: {} });
  await request(visitor, invites + "/join", { body: { token: invite.token }, status: 404 });
  await request(visitor, invites + "/join", { body: { token: replacement.token } });
  assert.equal((await request(seaMaster, campaign)).members.length, 3);

  const { characters: [character] } = await request(player, campaign + "/characters");
  await request(visitor, campaign + "/assignments", { body: { characterId: character.id }, status: 404 });
  const assignment = await request(player, campaign + "/assignments", { body: { characterId: character.id }, status: 201 });
  assert.deepEqual(await request(player, campaign + "/assignments", { body: { characterId: character.id } }), assignment);
  const sheet = campaign + "/assignments/" + assignment.id;
  assert.equal((await request(seaMaster, sheet)).character.health, 10);
  await request(seaMaster, sheet, { body: { character: { health: 50 } }, status: 428 });
  await request(visitor, sheet, { status: 404 });
  assert.deepEqual((await request(visitor, campaign)).assignments, []);
  const internalShare = JSON.parse(await readFile(stateFile, "utf8")).shares[0];
  await request(visitor, codes + "/redeem", { body: { code: internalShare.code }, status: 404 });

  const { id: otherId } = await request(seaMaster, campaigns, { body: { name: "Second Fleet" }, status: 201 });
  const other = campaigns + "/" + otherId;
  await request(player, invites + "/join", { body: { token: (await request(seaMaster, other)).invite.token } });
  const otherAssignment = await request(player, other + "/assignments", { body: { characterId: character.id }, status: 201 });
  const otherSheet = other + "/assignments/" + otherAssignment.id;
  await request(player, saves + "/" + slot, { body: { character: { name: "Avery", health: 8 } } });
  assert.equal((await request(seaMaster, sheet)).character.health, 8);

  const { code } = await request(player, codes + "/generate", { body: { slot } });
  const redeemed = await request(visitor, codes + "/redeem", { body: { code } });
  assert.deepEqual((await request(visitor, campaign + "/characters")).characters, []);
  await request(visitor, saves + "/" + redeemed.slot, { body: { character: { name: "Avery", health: 6 } } });
  assert.equal((await request(seaMaster, sheet)).character.health, 6);
  await request(player, codes + "/unshare", { body: { slot } });
  await request(visitor, codes + "/redeem", { body: { code }, status: 404 });
  await request(player, saves + "/" + slot, { body: { character: { name: "Avery", health: 4 } } });
  assert.equal((await request(visitor, saves + "/" + redeemed.slot)).character.health, 6);
  assert.equal((await request(seaMaster, sheet)).character.health, 4);

  await request(seaMaster, campaign + "/members/player-" + encodeURIComponent(player.username.toLowerCase()), { method: "DELETE" });
  await request(player, campaign, { status: 404 });
  await request(seaMaster, sheet, { status: 404 });
  await stop();
  await start();
  assert.equal((await request(seaMaster, otherSheet)).character.health, 4);
  await request(player, saves + "/" + slot, { method: "DELETE" });
  await request(seaMaster, otherSheet, { status: 404 });
  const newSave = await request(player, saves, { body: { character: { name: "Different character" } }, status: 201 });
  assert.equal(newSave.slot, slot);
  const { characters: [newCharacter] } = await request(player, other + "/characters");
  assert.notEqual(newCharacter.id, character.id);
  assert.deepEqual((await request(seaMaster, other)).assignments, []);
});

test("legacy saves receive persistent IDs and expired invites can be replaced", async t => {
  const { request, start, stop, stateFile } = await fixture(t, {
    characters: [{ user: player.username.toLowerCase(), slot: "slot1", character: { name: "Legacy" }, updatedAt: "2020-01-01" }],
    homebrew: [],
    shares: [{ code: "SNAPSHOT", character: { name: "Independent copy" }, updatedAt: "2020-01-01" }],
  });
  const migrated = JSON.parse(await readFile(stateFile, "utf8"));
  assert.ok(migrated.characters[0].id);
  const { id } = await request(seaMaster, campaigns, { body: { name: "The Old Fleet" }, status: 201 });
  const campaign = campaigns + "/" + id;
  const copy = await request(player, codes + "/redeem", { body: { code: "SNAPSHOT" } });
  assert.equal(copy.slot, "slot2");
  await stop();
  const state = JSON.parse(await readFile(stateFile, "utf8"));
  assert.equal(state.characters[0].id, migrated.characters[0].id);
  const { token } = state.campaigns[0].invite;
  state.campaigns[0].invite.expiresAt = "2020-01-01";
  await writeFile(stateFile, JSON.stringify(state));
  await start();
  await request(player, invites + "/preview", { body: { token }, status: 404 });
  await request(player, invites + "/join", { body: { token }, status: 404 });
  assert.equal((await request(seaMaster, campaign)).invite, undefined);
  const { invite } = await request(seaMaster, campaign + "/invite", { body: {} });
  await request(player, invites + "/join", { body: { token: invite.token } });
  const { characters } = await request(player, campaign + "/characters");
  assert.ok(characters.some(character => character.id === migrated.characters[0].id));
});

test("each sheet has independent player permissions while owners and Sea Masters can always edit", async t => {
  const { request, start, stop } = await fixture(t);
  const { id } = await request(seaMaster, campaigns, { body: { name: "Crew Sheets" }, status: 201 });
  const campaign = campaigns + "/" + id;
  const assignments = campaign + "/assignments";
  const { invite } = await request(seaMaster, campaign);
  for (const account of [player, visitor]) await request(account, invites + "/join", { body: { token: invite.token } });
  const masterWithCloudAccess = { ...seaMaster, role: "traveler" };
  for (const account of [player, masterWithCloudAccess]) {
    for (const name of ["Sailor", "Captain"]) {
      await request(account, saves, { body: { character: { name } }, status: 201 });
    }
  }
  const selection = async account => (await request(account, campaign + "/characters")).characters.map(item => item.id);
  const playerIds = await selection(player);
  const masterIds = await selection(masterWithCloudAccess);
  await request(player, assignments, { body: { characterIds: [playerIds[0], masterIds[0]] }, status: 404 });
  assert.deepEqual((await request(seaMaster, campaign)).assignments, []);
  const batch = await request(player, assignments, { body: { characterIds: [...playerIds, playerIds[0]] }, status: 201 });
  assert.equal(batch.assignments.length, 2);
  assert.deepEqual(await request(player, assignments, { body: { characterIds: playerIds } }), batch);
  const { characters: alreadyAssigned } = await request(player, campaign + "/characters");
  assert.deepEqual(alreadyAssigned.map(character => [character.id, character.assigned]), playerIds.map(id => [id, true]));
  await request(masterWithCloudAccess, assignments, { body: { characterIds: masterIds }, status: 201 });
  assert.equal((await request(seaMaster, campaign)).assignments.length, 4);
  const sheet = assignments + "/" + batch.assignments[0].id;
  const secondSheet = assignments + "/" + batch.assignments[1].id;
  const initial = await request(player, sheet);
  assert.equal(initial.canEdit, true);
  assert.equal((await request(seaMaster, sheet)).canEdit, true);
  assert.deepEqual((await request(visitor, campaign)).assignments, []);
  await request(visitor, sheet, { status: 404 });

  const playerId = visitor.username.toLowerCase();
  const permission = sheet + "/permissions";
  const grant = (access, targetSheet = sheet) => request(seaMaster, targetSheet + "/permissions", { body: { playerId, access } });
  await request(visitor, permission, { body: { playerId, access: "edit" }, status: 403 });
  await request(seaMaster, permission, { body: { playerId: player.username.toLowerCase(), access: "none" }, status: 400 });
  await grant("view");
  const visible = await request(visitor, sheet);
  assert.equal(visible.canEdit, false);
  const visibleAssignments = (await request(visitor, campaign)).assignments;
  assert.deepEqual(visibleAssignments.map(item => item.id), [batch.assignments[0].id]);
  assert.equal(visibleAssignments[0].permissions, undefined);
  await request(visitor, secondSheet, { status: 404 });
  const body = { character: { name: "Updated by Sea Master" } };
  await request(visitor, sheet, { body, ifMatch: visible.etag, status: 403 });
  const saved = await request(seaMaster, sheet, { body, ifMatch: visible.etag });
  assert.equal((await request(player, saves + "/slot1")).character.name, body.character.name);
  await request(player, sheet, { body, ifMatch: visible.etag, status: 412 });
  const byOwner = await request(player, sheet, { body: { character: { name: "Updated by owner" } }, ifMatch: saved.etag });

  await grant("edit");
  await grant("view", secondSheet);
  await stop();
  await start();
  assert.equal((await request(visitor, sheet)).canEdit, true);
  assert.equal((await request(visitor, secondSheet)).canEdit, false);
  const updated = await request(visitor, sheet, { body: { character: { name: "Updated by player" } }, ifMatch: byOwner.etag });
  await request(visitor, sheet, { method: "DELETE", status: 403 });
  await grant("view");
  await request(visitor, sheet, { body, ifMatch: updated.etag, status: 403 });
  await grant("none");
  await request(visitor, sheet, { body, ifMatch: updated.etag, status: 404 });
  assert.equal((await request(seaMaster, sheet)).character.name, "Updated by player");
  assert.equal((await request(visitor, secondSheet)).canEdit, false);
  await request(seaMaster, campaign + "/members/player-" + playerId, { method: "DELETE" });
  await request(visitor, invites + "/join", { body: { token: invite.token } });
  await request(visitor, secondSheet, { status: 404 });
});

test("previous player-wide permissions convert to grants on existing sheets only", async t => {
  const { request, start, stop, stateFile } = await fixture(t);
  const { id } = await request(seaMaster, campaigns, { body: { name: "Existing Campaign" }, status: 201 });
  const campaign = campaigns + "/" + id;
  const { invite } = await request(seaMaster, campaign);
  await request(player, invites + "/join", { body: { token: invite.token } });
  await request(visitor, invites + "/join", { body: { token: invite.token } });
  async function assign(name) {
    await request(player, saves, { body: { character: { name } }, status: 201 });
    const { characters } = await request(player, campaign + "/characters");
    const character = characters.find(item => !item.assigned);
    const assignment = await request(player, campaign + "/assignments", { body: { characterId: character.id }, status: 201 });
    return campaign + "/assignments/" + assignment.id;
  }
  const existing = await assign("Existing sheet");
  await stop();
  const state = JSON.parse(await readFile(stateFile, "utf8"));
  const playerId = visitor.username.toLowerCase();
  state.campaigns[0].members.find(item => item.id === playerId).peerAccess = "edit";
  await writeFile(stateFile, JSON.stringify(state));
  await start();
  assert.equal((await request(visitor, existing)).canEdit, true);
  const migrated = await request(seaMaster, campaign);
  assert.deepEqual(migrated.assignments[0].permissions, [{ playerId, access: "edit" }]);
  await request(visitor, await assign("New sheet"), { status: 404 });
});

test("Sea Masters can add and share individual campaign NPC copies", async t => {
  const { request, start, stop } = await fixture(t);
  const { id } = await request(seaMaster, campaigns, { body: { name: "NPC Fleet" }, status: 201 });
  const campaign = campaigns + "/" + id;
  const npcList = campaign + "/npcs";
  const { invite } = await request(seaMaster, campaign);
  for (const account of [player, visitor]) await request(account, invites + "/join", { body: { token: invite.token } });
  const { npcs: templates } = await request(seaMaster, campaign + "/npc-library");
  const npcIds = templates.slice(0, 2).map(item => item.id);
  assert.equal(npcIds.length, 2);
  await request(player, campaign + "/npc-library", { status: 403 });
  await request(player, npcList, { body: { npcIds }, status: 403 });
  await request(seaMaster, npcList, { body: { npcIds: [npcIds[0], "missing NPC"] }, status: 404 });
  assert.deepEqual((await request(seaMaster, campaign)).npcs, []);
  const batch = await request(seaMaster, npcList, { body: { npcIds: [...npcIds, npcIds[0]] }, status: 201 });
  assert.deepEqual(await request(seaMaster, npcList, { body: { npcIds } }), batch);
  const [npc, otherNpc] = batch.npcs.map(item => npcList + "/" + item.id);
  assert.equal((await request(seaMaster, npc)).canEdit, true);
  assert.deepEqual((await request(player, campaign)).npcs, []);
  await request(player, npc, { status: 404 });
  const playerId = player.username.toLowerCase();
  const permission = npc + "/permissions";
  const grant = access => request(seaMaster, permission, { body: { playerId, access } });
  await request(player, permission, { body: { playerId, access: "edit" }, status: 403 });
  await grant("view");
  const view = await request(player, npc);
  assert.equal(view.canEdit, false);
  assert.equal(view.isSeaMaster, false);
  assert.equal((await request(seaMaster, npc)).isSeaMaster, true);
  assert.deepEqual((await request(player, campaign)).npcs.map(item => item.id), [batch.npcs[0].id]);
  await request(player, otherNpc, { status: 404 });
  await request(visitor, npc, { status: 404 });
  const board = campaign + "/board";
  const npcId = batch.npcs[0].id;
  const npcRoll = { npcId, check: "stat", label: "Brawn", modifier: 5, mode: "advantage", audience: "secret" };
  const npcAbility = { npcId, name: "Parry", source: "Active Ability", description: "Raise the guard.", costs: [] };
  const npcAttack = {
    ...npcRoll, check: "attack", label: "Cutlass", modifier: 8, audience: "gm",
    attack: { shot: "head", enduranceCost: 2, damageDice: "1d8", damageType: "Slashing", properties: "" },
  };
  await request(visitor, board + "/rolls", { body: npcRoll, status: 404 });
  await request(visitor, board + "/rolls", { body: npcAttack, status: 404 });
  await request(visitor, board + "/abilities", { body: npcAbility, status: 404 });
  await request(player, board + "/rolls", { body: { ...npcRoll, check: "skill", label: "Lifting" }, status: 400 });
  await request(player, board + "/rolls", { body: npcRoll, status: 201 });
  assert.deepEqual((await request(player, board)).chat, []);
  await request(player, board + "/abilities", { body: npcAbility, status: 201 });
  const { chat: [roll, ability] } = await request(seaMaster, board);
  assert.equal(roll.character, view.npc.name);
  assert.equal(roll.total, Math.max(...roll.dice) + 5);
  assert.equal(ability.character, view.npc.name);
  assert.deepEqual((await request(visitor, board)).chat, [ability]);
  await request(player, board + "/rolls", { body: npcAttack, status: 201 });
  const attack = (await request(player, board)).chat.at(-1);
  assert.equal(attack.character, view.npc.name);
  assert.equal(attack.total, Math.max(...attack.dice) + 3);
  const { damageRoll } = await request(player, board + "/chat/" + attack.id + "/damage", { body: {}, status: 201 });
  assert.equal(damageRoll.total, damageRoll.dice[0]);
  assert.deepEqual((await request(visitor, board)).chat, [ability]);
  const body = { npc: { ...view.npc, name: "Renamed for this campaign" } };
  await request(player, npc, { body, ifMatch: view.etag, status: 403 });
  await grant("edit");
  const saved = await request(player, npc, { body, ifMatch: view.etag });
  await request(seaMaster, npc, { body, ifMatch: view.etag, status: 412 });
  await request(player, npc, { method: "DELETE", status: 403 });
  const { npcs: library } = await request(seaMaster, "/pirate-system/npc-compendium/data");
  assert.ok(library.some(item => item.name === view.npc.name));
  assert.ok(library.every(item => item.name !== body.npc.name));
  await stop();
  await start();
  assert.equal((await request(player, npc)).npc.name, body.npc.name);
  await grant("none");
  await request(player, npc, { body, ifMatch: saved.etag, status: 404 });
  await request(seaMaster, npc, { method: "DELETE" });
  await request(seaMaster, npc, { status: 404 });
  assert.deepEqual((await request(seaMaster, campaign)).npcs.map(item => item.id), [batch.npcs[1].id]);
});

test("Sea Masters can organize characters and NPCs in the same campaign folder", async t => {
  const { request, start, stop } = await fixture(t);
  const { id } = await request(seaMaster, campaigns, { body: { name: "Folder Fleet" }, status: 201 });
  const campaign = campaigns + "/" + id;
  const { invite } = await request(seaMaster, campaign);
  for (const account of [player, visitor]) await request(account, invites + "/join", { body: { token: invite.token } });
  await request(player, saves, { body: { character: { name: "Avery" } }, status: 201 });
  const { characters: [character] } = await request(player, campaign + "/characters");
  const sheet = await request(player, campaign + "/assignments", { body: { characterId: character.id }, status: 201 });
  const { npcs: [template] } = await request(seaMaster, campaign + "/npc-library");
  const { npcs: [npc] } = await request(seaMaster, campaign + "/npcs", { body: { npcIds: [template.id] }, status: 201 });
  const npcPath = campaign + "/npcs/" + npc.id;
  const sheetPath = campaign + "/assignments/" + sheet.id;
  const folders = campaign + "/folders";
  assert.equal((await request(seaMaster, campaign)).assignments[0].folderId, null);
  await request(player, folders, { body: { name: "Crew" }, status: 403 });
  const { folder } = await request(seaMaster, folders, { body: { name: " Crew " }, status: 201 });
  assert.equal(folder.name, "Crew");
  const folderPath = folders + "/" + folder.id;
  await request(seaMaster, folders, { body: { name: "crew" }, status: 409 });
  assert.deepEqual((await request(player, campaign)).folders, []);
  await request(player, sheetPath + "/folder", { body: { folderId: folder.id }, status: 403 });
  await request(seaMaster, sheetPath + "/folder", { body: { folderId: folder.id } });
  await request(seaMaster, npcPath + "/folder", { body: { folderId: folder.id } });
  const { id: otherId } = await request(seaMaster, campaigns, { body: { name: "Other Fleet" }, status: 201 });
  const { folder: otherFolder } = await request(seaMaster, campaigns + "/" + otherId + "/folders", {
    body: { name: "Crew" }, status: 201,
  });
  await request(seaMaster, npcPath + "/folder", { body: { folderId: otherFolder.id }, status: 404 });
  const { folder: renamed } = await request(seaMaster, folderPath, { body: { name: "Deck crew" } });
  await stop();
  await start();
  const details = await request(seaMaster, campaign);
  assert.deepEqual(details.folders, [renamed]);
  assert.equal(details.assignments[0].folderId, folder.id);
  assert.equal(details.npcs[0].folderId, folder.id);
  assert.deepEqual((await request(player, campaign)).folders, [renamed]);
  assert.deepEqual((await request(player, campaign)).npcs, []);
  assert.deepEqual((await request(visitor, campaign)).folders, []);
  const board = campaign + "/board";
  const masterRoster = await request(seaMaster, board);
  assert.deepEqual(masterRoster.folders, details.folders);
  assert.deepEqual(masterRoster.sheets.map(({ id, folderId }) => [id, folderId]), [
    [sheet.id, folder.id], [npc.id, folder.id],
  ]);
  const playerRoster = await request(player, board);
  assert.deepEqual(playerRoster.folders, [renamed]);
  assert.deepEqual(playerRoster.sheets.map(item => item.id), [sheet.id]);
  assert.deepEqual((await request(visitor, board)).folders, []);
  await request(seaMaster, npcPath + "/permissions", { body: { playerId: visitor.username.toLowerCase(), access: "view" } });
  assert.deepEqual((await request(visitor, campaign)).folders, [renamed]);
  assert.deepEqual((await request(visitor, campaign)).assignments, []);
  await request(player, folderPath, { method: "DELETE", status: 403 });
  await request(seaMaster, sheetPath + "/folder", { body: { folderId: null } });
  assert.deepEqual((await request(player, campaign)).folders, []);
  await request(seaMaster, folderPath, { method: "DELETE" });
  const after = await request(seaMaster, campaign);
  assert.deepEqual(after.folders, []);
  assert.equal(after.npcs[0].folderId, null);
  assert.equal(after.assignments[0].folderId, null);
  assert((await request(seaMaster, board)).sheets.every(item => item.folderId === null));
  assert.equal((await request(visitor, npcPath)).canEdit, false);
});

test("the campaign roster shares nested folders and manual order across views", async t => {
  const { request, start, stop } = await fixture(t);
  const { id } = await request(seaMaster, campaigns, { body: { name: "Nested Fleet" }, status: 201 });
  const campaign = campaigns + "/" + id;
  const folders = campaign + "/folders";
  const board = campaign + "/board";
  const { invite } = await request(seaMaster, campaign);
  await request(player, invites + "/join", { body: { token: invite.token } });
  await request(player, saves, { body: { character: { name: "Avery" } }, status: 201 });
  const { characters: [character] } = await request(player, campaign + "/characters");
  const sheet = await request(player, campaign + "/assignments", { body: { characterId: character.id }, status: 201 });
  const { npcs: [template] } = await request(seaMaster, campaign + "/npc-library");
  const { npcs: [npc] } = await request(seaMaster, campaign + "/npcs", { body: { npcIds: [template.id] }, status: 201 });
  const sheetFolder = campaign + "/assignments/" + sheet.id + "/folder";
  const npcFolder = campaign + "/npcs/" + npc.id + "/folder";
  const { folder: parent } = await request(seaMaster, folders, { body: { name: "Crew" }, status: 201 });
  const { folder: rootChild } = await request(seaMaster, folders, { body: { name: "Scouting Crew" }, status: 201 });
  const moveChild = folders + "/" + rootChild.id + "/parent";
  await request(player, moveChild, { body: { parentId: parent.id }, status: 403 });
  await request(seaMaster, moveChild, { body: {}, status: 400 });
  await request(seaMaster, moveChild, { body: { parentId: sheet.id }, status: 404 });
  await request(seaMaster, moveChild, { body: { parentId: rootChild.id }, status: 409 });
  const { folder: child } = await request(seaMaster, moveChild, { body: { parentId: parent.id } });
  assert.deepEqual(child, { ...rootChild, parentId: parent.id });
  const { folder: grandchild } = await request(seaMaster, folders, { body: { name: "Scouts", parentId: child.id }, status: 201 });
  await request(seaMaster, folders + "/" + parent.id + "/parent", { body: { parentId: grandchild.id }, status: 409 });
  const { folder: sameName } = await request(seaMaster, folders, { body: { name: "Scouting Crew" }, status: 201 });
  await request(seaMaster, moveChild, { body: { parentId: null }, status: 409 });
  await request(seaMaster, folders + "/" + sameName.id, { method: "DELETE" });
  await request(seaMaster, folders, { body: { name: "scouts", parentId: child.id }, status: 409 });
  await request(seaMaster, folders, { body: { name: "Lost", parentId: sheet.id }, status: 404 });
  await request(seaMaster, sheetFolder, { body: { folderId: grandchild.id } });
  await request(seaMaster, npcFolder, { body: { folderId: grandchild.id, beforeId: sheet.id } });
  await request(seaMaster, sheetFolder, { body: { folderId: parent.id, afterId: npc.id }, status: 409 });
  await request(player, sheetFolder, { body: { folderId: grandchild.id, beforeId: npc.id }, status: 403 });
  assert.deepEqual((await request(player, board)).folders, [parent, child, grandchild]);
  assert.deepEqual((await request(player, campaign)).folders, [parent, child, grandchild]);
  await stop();
  await start();
  const details = await request(seaMaster, campaign);
  assert.equal(details.assignments[0].rosterOrder, 1);
  assert.equal(details.npcs[0].rosterOrder, 0);
  assert.deepEqual((await request(seaMaster, board)).sheets.map(item => item.rosterOrder), [1, 0]);
  await request(seaMaster, npcFolder, { body: { folderId: grandchild.id, afterId: sheet.id } });
  assert.deepEqual((await request(seaMaster, board)).sheets.map(item => item.rosterOrder), [0, 1]);
  const { folder: unrooted } = await request(seaMaster, moveChild, { body: { parentId: null } });
  assert.deepEqual(unrooted, rootChild);
  assert.deepEqual((await request(player, board)).folders, [rootChild, grandchild]);
  await request(seaMaster, moveChild, { body: { parentId: parent.id } });
  await request(seaMaster, folders + "/" + child.id, { method: "DELETE" });
  const updated = await request(player, board);
  assert.deepEqual(updated.folders, [parent, { ...grandchild, parentId: parent.id }]);
  assert.equal(updated.sheets[0].folderId, grandchild.id);
});

test("board presence lists connected campaign accounts once and removes them on disconnect", async t => {
  const { request, fetchAs } = await fixture(t);
  const { id } = await request(seaMaster, campaigns, { body: { name: "Board Presence" }, status: 201 });
  const campaign = campaigns + "/" + id;
  const { invite } = await request(seaMaster, campaign);
  for (const account of [player, visitor]) await request(account, invites + "/join", { body: { token: invite.token } });
  const board = campaign + "/board";
  const controllers = [];
  function connect(account) {
    const controller = new AbortController();
    controllers.push(controller);
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(7500)]);
    const stream = campaignBoardEvents((path, options) => fetchAs(account, path, { signal: options.signal }), board, signal);
    return { disconnect: () => controller.abort(), next: async () => (await stream.next()).value };
  }
  try {
    assert.deepEqual((await request(visitor, board)).activeAccounts, []);
    const gm = connect(seaMaster);
    const gmAccount = { name: seaMaster.username, isSeaMaster: true };
    const gmIdentity = { ...gmAccount, id: seaMaster.username.toLowerCase() };
    assert.deepEqual((await gm.next()).activeAccounts, [gmIdentity]);
    const first = connect(player);
    const joined = [gmAccount, { name: player.username, isSeaMaster: false }];
    assert.deepEqual((await first.next()).activeAccounts, joined);
    assert.deepEqual(await gm.next(), { activeAccounts: [gmIdentity, { ...joined[1], id: player.username.toLowerCase() }] });
    const second = connect(player);
    assert.deepEqual((await second.next()).activeAccounts, joined);
    first.disconnect();
    assert.deepEqual((await request(visitor, board)).activeAccounts, joined);
    second.disconnect();
    assert.deepEqual(await gm.next(), { activeAccounts: [gmIdentity] });
  } finally {
    controllers.forEach(controller => controller.abort());
  }
});

test("players can open shared scenes and the Sea Master can move individual players to private scenes", async t => {
  const { request, stop, start } = await fixture(t);
  const { id } = await request(seaMaster, campaigns, { body: { name: "Split Party" }, status: 201 });
  const campaign = campaigns + "/" + id;
  const { invite } = await request(seaMaster, campaign);
  for (const account of [player, visitor]) await request(account, invites + "/join", { body: { token: invite.token } });
  const board = campaign + "/board";
  const create = async name => (await request(seaMaster, board + "/scenes", { body: { name }, status: 201 })).id;
  const harbor = await create("Harbor");
  const world = await create("World Map");
  const cabin = await create("Cabin");
  const access = (account, sceneId, playerAccess, status = 200) => request(account, board + "/scenes/" + sceneId + "/access", { body: { playerAccess }, status });
  const activate = sceneId => request(seaMaster, board + "/scenes/" + sceneId + "/activate", { body: {} });
  const view = (account, sceneId, status = 200) => request(account, board + "/scene-view", { body: { sceneId }, status });
  const assign = (account, playerId, sceneId, status = 200) => request(account, board + "/player-scene", { body: { playerId, sceneId }, status });
  const state = account => request(account, board);
  const playerId = player.username.toLowerCase();
  await activate(harbor);
  await access(player, world, true, 404);
  await view(player, world, 404);
  await access(seaMaster, world, true);
  const original = await state(player);
  assert.deepEqual(original.sceneOptions.map(scene => scene.id), [harbor, world]);
  assert.deepEqual(original.scenes.map(scene => scene.id), [harbor]);
  await view(player, world);
  const worldView = await state(player);
  assert.equal(worldView.activeSceneId, world);
  assert.equal((await state(visitor)).activeSceneId, harbor);
  const rename = (account, name, status = 200) => request(account, board + "/scenes/" + world + "/access", {
    body: { name, playerAccess: true }, status,
  });
  await rename(player, "Private Map", 403);
  await rename(seaMaster, "   ", 400);
  await rename(seaMaster, "x".repeat(81), 400);
  assert.deepEqual(await rename(seaMaster, "  Chart of the Seas  "), { name: "Chart of the Seas", playerAccess: true });
  const renamed = await state(player);
  assert.equal(renamed.scenes[0].name, "Chart of the Seas");
  assert.equal(renamed.activeRevision, worldView.activeRevision);
  assert.equal((await state(visitor)).sceneOptions.find(scene => scene.id === world).name, "Chart of the Seas");
  const ping = (sceneId, activeRevision, status) => request(player, board + "/scenes/" + sceneId + "/ping", {
    body: { x: 0.5, y: 0.5, activeRevision }, status,
  });
  await ping(harbor, original.activeRevision, 404);
  await ping(world, original.activeRevision, 409);
  await ping(world, worldView.activeRevision, 201);
  await assign(player, playerId, cabin, 403);
  await assign(seaMaster, playerId, cabin);
  assert.equal((await state(player)).activeSceneId, cabin);
  assert.deepEqual((await state(visitor)).sceneOptions.map(scene => scene.id), [harbor, world]);
  await view(visitor, cabin, 404);
  await view(player, world);
  await view(player, cabin);
  await view(player, world);
  await access(seaMaster, world, false);
  assert.equal((await state(player)).activeSceneId, cabin);
  await stop();
  await start();
  assert.equal((await state(player)).activeSceneId, cabin);
  await activate(world);
  assert.equal((await state(player)).activeSceneId, cabin);
  assert.equal((await state(visitor)).activeSceneId, world);
  assert.deepEqual(await assign(seaMaster, playerId, world), { assignedSceneId: null });
  const returned = await state(player);
  assert.equal(returned.activeSceneId, world);
  assert.equal(returned.assignedSceneId, null);
  assert.deepEqual(returned.sceneOptions.map(scene => scene.id), [world]);
  assert.equal(returned.scenes[0].name, "Chart of the Seas");
  await activate(harbor);
  assert.equal((await state(player)).activeSceneId, harbor);
});

test("board scenes, private maps, and authorized drops stream to campaign members", { timeout: 15_000 }, async t => {
  const { request, fetchAs, stop, start } = await fixture(t);
  const { id } = await request(seaMaster, campaigns, { body: { name: "Board Fleet" }, status: 201 });
  const campaign = campaigns + "/" + id;
  const board = campaign + "/board";
  const { invite } = await request(seaMaster, campaign);
  await request(player, invites + "/join", { body: { token: invite.token } });
  await request(player, saves, { body: { character: { name: "Avery" } }, status: 201 });
  const { characters: [character] } = await request(player, campaign + "/characters");
  const sheet = await request(player, campaign + "/assignments", { body: { characterId: character.id }, status: 201 });
  await request(visitor, board + "/events", { status: 404 });
  await request(visitor, board + "/chat", { body: { text: "No access" }, status: 404 });
  await request(visitor, invites + "/join", { body: { token: invite.token } });
  await request(player, board + "/scenes", { body: { name: "Unauthorized" }, status: 403 });
  const { id: dock } = await request(seaMaster, board + "/scenes", { body: { name: "Docks" }, status: 201 });
  const { id: ship } = await request(seaMaster, board + "/scenes", { body: { name: "Ship" }, status: 201 });
  const upload = board + "/scenes/" + dock + "/background";
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jkKAAAAAASUVORK5CYII=", "base64");
  const sendImage = (account, body = png) => fetchAs(account, upload, {
    method: "POST", headers: { "Content-Type": "image/png", "X-Compendium-Filename": "map.png" }, body,
  });
  assert.equal((await sendImage(seaMaster, Buffer.from("invalid png"))).status, 415);
  assert.equal((await sendImage(seaMaster)).status, 200);
  const { scenes: [dockScene] } = await request(seaMaster, board);
  const mapPath = upload + "/" + dockScene.background;
  await request(player, mapPath, { status: 404 });
  const tokenRoot = board + "/scenes/" + dock + "/tokens";
  const { id: token } = await request(seaMaster, tokenRoot, {
    body: { label: "Crew", x: 0.5, y: 0.5, link: { type: "character", id: sheet.id } }, status: 201,
  });
  const tokenPath = tokenRoot + "/" + token;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 7500);
  let iterator;
  try {
    const stream = await fetchAs(player, board + "/events", { signal: controller.signal });
    assert.match(stream.headers.get("content-type"), /^text\/event-stream/);
    iterator = stream.body.pipeThrough(new TextDecoderStream())[Symbol.asyncIterator]();
    let buffer = "";
    async function next() {
      while (true) {
        const end = buffer.indexOf("\n\n");
        if (end !== -1) {
          const line = buffer.slice(0, end);
          buffer = buffer.slice(end + 2);
          if (line.startsWith("data: ")) return JSON.parse(line.slice(6));
          continue;
        }
        const chunk = await iterator.next();
        assert.equal(chunk.done, false, "board stream ended before the next snapshot");
        buffer += chunk.value;
      }
    }
    const first = await next();
    assert.deepEqual(first.scenes, []);
    assert.deepEqual(first.chat, []);
    await request(player, board + "/chat", { body: { text: "  " }, status: 400 });
    await request(player, board + "/chat", { body: { text: "z".repeat(1001) }, status: 400 });
    const { id: messageId } = await request(seaMaster, board + "/chat", {
      body: { text: " Meet on deck. ", sender: "Spoofed sender" }, status: 201,
    });
    const waiting = await next();
    assert.deepEqual(waiting.scenes, []);
    assert.deepEqual(waiting.chat.map(({ id, sender, text }) => ({ id, sender, text })), [
      { id: messageId, sender: seaMaster.username, text: "Meet on deck." },
    ]);
    await request(seaMaster, board + "/scenes/" + dock + "/activate", { body: {} });
    const active = await next();
    assert.deepEqual(active.scenes.map(scene => scene.name), ["Docks"]);
    assert.equal(active.chat[0].id, messageId);
    assert.equal(active.scenes[0].tokens[0].link.id, sheet.id);
    assert.equal(active.scenes[0].tokens[0].controllers, undefined);
    assert.equal(active.scenes[0].tokens[0].canMove, true);
    assert.deepEqual(active.scenes[0].scale, { distance: 5, unit: "ft" });
    const scalePath = board + "/scenes/" + dock + "/scale";
    await request(player, scalePath, { body: { distance: 2, unit: "m" }, status: 403 });
    await request(seaMaster, scalePath, { body: { distance: 0, unit: "m" }, status: 400 });
    await request(seaMaster, scalePath, { body: { distance: 2, unit: "   " }, status: 400 });
    const scale = { distance: 0.5, unit: "leagues" };
    await request(seaMaster, scalePath, { body: { ...scale, unit: " leagues " } });
    assert.deepEqual((await next()).scenes[0].scale, scale);
    const { scenes: [visitorScene] } = await request(visitor, board);
    assert.equal(visitorScene.tokens[0].label, "Avery");
    assert.equal(visitorScene.tokens[0].link, undefined);
    const image = await fetchAs(player, mapPath);
    assert.equal(image.headers.get("content-type"), "image/png");
    assert.deepEqual(Buffer.from(await image.arrayBuffer()), png);
    assert.equal((await sendImage(player)).status, 403);
    const move = { x: 0.25, y: 0.75, revision: active.scenes[0].tokens[0].revision, activeRevision: active.activeRevision };
    await request(visitor, tokenPath + "/move", { body: move, status: 403 });
    await request(seaMaster, tokenPath + "/control", {
      body: { playerId: player.username.toLowerCase(), canMove: false }, status: 400,
    });
    const contenders = await Promise.all([player, seaMaster].map(account => fetchAs(account, tokenPath + "/move", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(move),
    })));
    assert.deepEqual(contenders.map(response => response.status).sort(), [200, 409]);
    assert.equal((await next()).scenes[0].tokens[0].y, 0.75);
    await request(player, tokenPath + "/move", { body: move, status: 409 });
    const { revision } = (await request(player, board)).scenes[0].tokens[0];
    await request(seaMaster, board + "/scenes/" + ship + "/activate", { body: {} });
    const shipSnapshot = await next();
    assert.deepEqual(shipSnapshot.scenes.map(scene => scene.name), ["Ship"]);
    assert.deepEqual(shipSnapshot.scenes[0].scale, { distance: 5, unit: "ft" });
    await request(player, mapPath, { status: 404 });
    await request(seaMaster, board + "/scenes/" + dock + "/activate", { body: {} });
    assert.equal((await next()).scenes[0].tokens[0].x, 0.25);
    await request(player, tokenPath + "/move", { body: { ...move, revision }, status: 409 });
    await request(seaMaster, campaign + "/members/player-" + encodeURIComponent(player.username.toLowerCase()), { method: "DELETE" });
    assert.deepEqual(await next(), { unavailable: true });
    await request(player, board, { status: 404 });
  } finally {
    clearTimeout(timeout);
    controller.abort();
    await iterator?.return().catch(() => {});
  }
  await stop();
  await start();
  const reloaded = await request(seaMaster, board);
  assert.equal(reloaded.chat[0].text, "Meet on deck.");
  assert.equal(reloaded.activeSceneId, dock);
  assert.deepEqual(reloaded.scenes[0].scale, { distance: 0.5, unit: "leagues" });
  assert.equal(reloaded.scenes[0].tokens[0].y, 0.75);
  assert.deepEqual(reloaded.scenes[0].tokens[0].controllers, []);
  assert.equal(reloaded.scenes[0].tokens[0].link, undefined);
  await request(seaMaster, upload, { method: "DELETE" });
  await request(seaMaster, mapPath, { status: 404 });
});

test("ruler segments count diagonal and orthogonal steps equally", () => {
  const grid = { enabled: false, columns: 12, rows: 8 };
  const start = { x: 0, y: 0 };
  const turn = { x: 0.25, y: 0.5 };
  const end = { x: 0.75, y: 0.5 };
  assert.equal(distanceInSquares(start, { x: 1 / 12, y: 1 / 8 }, grid), 1);
  assert.equal(distanceInSquares(start, turn, grid), 4);
  assert.equal(distanceInSquares(turn, start, grid), 4);
  assert.equal(distanceInSquares(start, turn, grid) + distanceInSquares(turn, end, grid), 10);
});

test("area measurements use a radius from center and a full span from edge to edge", () => {
  const grid = { columns: 16, rows: 8 };
  const start = { x: 0.5, y: 0.5 };
  const horizontal = { x: 0.75, y: 0.5 };
  assert.deepEqual(measureShape(start, horizontal, "circle", "center", grid), {
    squares: 4, x: 0.25, y: 0, width: 0.5, height: 1,
  });
  assert.deepEqual(measureShape(start, horizontal, "circle", "edge", grid), {
    squares: 4, x: 0.5, y: 0.25, width: 0.25, height: 0.5,
  });
  const diagonal = { x: 0.75, y: 0.875 };
  assert.equal(measureShape(start, diagonal, "circle", "center", grid).squares, 4);
  assert.equal(measureShape(start, diagonal, "circle", "edge", grid).squares, 4);
  const oneSquareDiagonal = { x: 0.5625, y: 0.625 };
  assert.equal(measureShape(start, oneSquareDiagonal, "circle", "edge", grid).squares * 2, 2);
  assert.equal(measureShape(start, diagonal, "square", "center", grid).squares, 4);
  assert.deepEqual(measureShape(start, diagonal, "square", "edge", grid), {
    squares: 4, x: 0.5, y: 0.4375, width: 0.25, height: 0.5,
  });
});

test("chat dice expressions add, subtract, keep the highest, and drop the lowest", () => {
  const roll = (formula, results) => rollChatExpression(formula, sides => {
    const value = results.shift();
    assert(value >= 1 && value <= sides);
    return value;
  });
  assert.equal(roll("1d20 + 1d6", [15, 4]).total, 19);
  assert.equal(roll("2d20 - 1d6 + 5 - 2", [15, 10, 4]).total, 24);
  const kept = roll("4d6k3", [6, 3, 2, 5]);
  assert.equal(kept.total, 14);
  assert.deepEqual(kept.parts[0].kept, [0, 3, 1]);
  const dropped = roll("4d6r2", [1, 6, 4, 6]);
  assert.equal(dropped.total, 12);
  assert.deepEqual(dropped.parts[0].kept, [1, 3]);
  assert.equal(roll("-d6 + 2", [6]).total, -4);
  for (const invalid of ["1d20 +", "4d6k0", "4d6r5", "100d6 + 1d6", "1d0", "d1001", "1d6 2", "3+2", "1d6 * 2"]) {
    assert.equal(rollChatExpression(invalid, () => assert.fail("Invalid expression rolled dice")), undefined, invalid);
  }
});

test("typed dice expressions support public, GM, and secret rolls while ordinary chat stays text", async t => {
  const { request } = await fixture(t);
  const { id } = await request(seaMaster, campaigns, { body: { name: "Typed Dice Fleet" }, status: 201 });
  const campaign = campaigns + "/" + id;
  const { invite } = await request(seaMaster, campaign);
  await request(player, invites + "/join", { body: { token: invite.token } });
  const board = campaign + "/board";
  const send = (text, status = 201) => request(player, board + "/chat", { body: { text }, status });
  await send("/roll 4d6k8", 400);
  await send("/roll", 400);
  await send("/gmroll", 400);
  await send("/gmroll 4d6r5", 400);
  await send("/secretroll", 400);
  await send("/secretroll 4d6k5", 400);
  await send("/roll 1d20 + 1d6");
  await send("2d20 - 1d6");
  await send("I need to roll 4d6k3.");
  await send("/GMROLL 4d6k3 - 4d6r2 + 3");
  await request(seaMaster, board + "/chat", { body: { text: "/gmroll 1d20" }, status: 201 });
  assert.deepEqual(await send("/SECRETROLL 4d6k3 - 4d6r2 + 3"), { secretRoll: true });
  assert.deepEqual(await request(seaMaster, board + "/chat", {
    body: { text: "/secretroll 1d20" }, status: 201,
  }), { secretRoll: true });
  await request(visitor, invites + "/join", { body: { token: invite.token } });
  const { chat } = await request(seaMaster, board);
  assert.deepEqual(chat.map(message => message.type), ["roll", "roll", "message", "roll", "roll", "roll", "roll"]);
  assert.deepEqual(chat.slice(0, 2).map(message => message.expression), ["1d20 + 1d6", "2d20 - 1d6"]);
  for (const message of chat.slice(0, 2)) {
    assert.equal(message.check, "formula");
    assert.equal(message.total, message.parts.reduce((sum, part) => sum + part.sign * part.subtotal, 0));
  }
  assert.equal(chat[2].text, "I need to roll 4d6k3.");
  assert.equal(chat[3].audience, "gm");
  assert.equal(chat[3].expression, "4d6k3 - 4d6r2 + 3");
  assert.deepEqual(chat[3].parts.slice(0, 2).map(part => part.kept.length), [3, 2]);
  assert.equal(chat[3].total, chat[3].parts[0].subtotal - chat[3].parts[1].subtotal + 3);
  assert.equal(chat[4].audience, "gm");
  assert.equal(chat[5].audience, "secret");
  assert.equal(chat[5].sender, player.username);
  assert.equal(chat[5].expression, chat[3].expression);
  assert.deepEqual(chat[5].parts.slice(0, 2).map(part => part.kept.length), [3, 2]);
  assert.equal(chat[5].total, chat[5].parts[0].subtotal - chat[5].parts[1].subtotal + 3);
  assert.equal(chat[6].audience, "secret");
  assert.equal(chat[6].sender, seaMaster.username);
  assert.deepEqual((await request(player, board)).chat, chat.slice(0, 4));
  assert.deepEqual((await request(visitor, board)).chat, chat.slice(0, 3));
});

test("whispers are plain text delivered only to the Sea Master in live chat", async t => {
  const { request, fetchAs } = await fixture(t);
  const { id } = await request(seaMaster, campaigns, { body: { name: "Whisper Fleet" }, status: 201 });
  const campaign = campaigns + "/" + id;
  const { invite } = await request(seaMaster, campaign);
  const board = campaign + "/board";
  await request(visitor, board + "/chat", { body: { text: "/w Hello" }, status: 404 });
  for (const account of [player, visitor]) await request(account, invites + "/join", { body: { token: invite.token } });
  await request(player, board + "/chat", { body: { text: "/w  " }, status: 400 });
  const signal = AbortSignal.timeout(7500);
  const events = [seaMaster, player, visitor].map(account => campaignBoardEvents(
    (path, options) => fetchAs(account, path, { signal: options.signal }), board, signal,
  ));
  async function nextChat(stream) {
    let event;
    do {
      const next = await stream.next();
      assert.equal(next.done, false);
      event = next.value;
    } while (!event.chat);
    return event.chat;
  }
  try {
    await Promise.all(events.map(stream => stream.next()));
    const receipt = await request(player, board + "/chat", { body: { text: " /W 2d20 - 1d6\nStay quiet." }, status: 201 });
    assert.deepEqual(receipt, { whisper: true });
    const [whisper] = await nextChat(events[0]);
    assert.equal(whisper.sender, player.username);
    assert.equal(whisper.type, "message");
    assert.equal(whisper.audience, "secret");
    assert.equal(whisper.text, "2d20 - 1d6\nStay quiet.");
    await request(visitor, board + "/chat", { body: { text: "/weather report" }, status: 201 });
    for (const stream of events.slice(1)) {
      const chat = await nextChat(stream);
      assert.deepEqual(chat.map(message => message.text), ["/weather report"]);
    }
    assert.deepEqual((await request(player, board)).chat.map(message => message.text), ["/weather report"]);
  } finally {
    await Promise.all(events.map(stream => stream.return()));
  }
});

test("Compendium writers can add class abilities, including to newly created classes", async t => {
  const { request, stop, start } = await fixture(t);
  const writer = { username: "Compendium Keeper", role: "owner" };
  const path = "/writer/ability/add";
  const ability = { tabId: "classes", classId: "Brute", name: "Stand Firm", rank: 2, type: "Action",
    description: "Hold your position.", actionCost: 1, enduranceCost: "Weapon" };
  await request(player, path, { body: ability, status: 403 });
  await request(writer, path, { body: { ...ability, rank: 0 }, status: 400 });
  await request(writer, path, { body: { ...ability, classId: "Missing Class" }, status: 400 });
  await request(writer, path, { body: { ...ability, tabId: "equipment" }, status: 400 });
  const { configuration, entryId } = await request(writer, path, { body: ability });
  const entries = configuration.collections.find(collection => collection.id === "classes").entries;
  assert.deepEqual(entries.find(entry => entry.id === entryId), { id: entryId, class: "Brute", rank: 2,
    name: "Stand Firm", description: "Hold your position.", type: "Action", actionCost: 1, enduranceCost: "Weapon" });
  const reference = { tabId: "classes", entryId };
  await request(writer, "/writer/entry", { body: { reference, values: { name: "Stand Steady" } } });
  const navigate = (path, title, type) => request(writer, "/writer/navigation", { body: { action: "add", path, title, type } });
  const page = (await navigate([], "New Classes", "classes")).tabs.at(-1);
  const group = (await navigate([page.id], "Specialists")).tabs.at(-1).classPageStructure.groups[0];
  const newClass = (await navigate([page.id, group.key], "Lookout")).tabs.at(-1).classPageStructure.groups[0].classes[0];
  const passive = await request(writer, path, { body: { tabId: page.id, classId: newClass, name: "Keen Eyes",
    rank: 1, type: "Passive", description: "Spot hazards from farther away." } });
  const newCollection = passive.configuration.tabs.at(-1).collectionId;
  await stop();
  await start();
  const { configuration: reloaded } = await request(player, "/preview/compendium");
  assert.equal(reloaded.collections.find(collection => collection.id === "classes").entries.find(entry => entry.id === entryId).name, "Stand Steady");
  assert.equal(reloaded.collections.find(collection => collection.id === newCollection).entries[0].id, passive.entryId);
});

test("compendium section cards are posted to shared campaign chat", async t => {
  const { request } = await fixture(t);
  const { id } = await request(seaMaster, campaigns, { body: { name: "Reference Fleet" }, status: 201 });
  const campaign = campaigns + "/" + id;
  const { invite } = await request(seaMaster, campaign);
  await request(player, invites + "/join", { body: { token: invite.token } });
  const board = campaign + "/board";
  const share = board + "/chat/compendium";
  const section = { title: "Combat", trail: "General Rules", occurrence: 0, excerpt: "An overview of combat." };
  await request(visitor, share, { body: section, status: 404 });
  await request(player, share, { body: { ...section, occurrence: -1 }, status: 400 });
  await request(player, share, { body: { ...section, excerpt: "x".repeat(481) }, status: 400 });
  const sent = await request(player, share, { body: section, status: 201 });
  const { chat: [message] } = await request(seaMaster, board);
  assert.deepEqual([message.id, message.type, message.sender, message.section],
    [sent.id, "compendium", player.username, section]);
});

test("character rolls keep the correct d20 before adding the modifier", () => {
  function roll(mode, modifier, values) {
    const result = rollCharacterCheck(mode, modifier, () => values.shift());
    assert.equal(values.length, 0);
    return result;
  }
  assert.deepEqual(roll("normal", 3, [10]), { dice: [10], keptIndex: 0, modifier: 3, total: 13 });
  assert.deepEqual(roll("advantage", 4, [5, 14]), { dice: [5, 14], keptIndex: 1, modifier: 4, total: 18 });
  assert.deepEqual(roll("disadvantage", -2, [16, 8]), { dice: [16, 8], keptIndex: 1, modifier: -2, total: 6 });
  assert.deepEqual(roll("disadvantage", 0, [12, 12]), { dice: [12, 12], keptIndex: 0, modifier: 0, total: 12 });
});

test("character roll chat visibility is enforced for the roller, Sea Master, and other players", async t => {
  const { request, stop, start } = await fixture(t);
  const { id } = await request(seaMaster, campaigns, { body: { name: "Roll Fleet" }, status: 201 });
  const campaign = campaigns + "/" + id;
  const { invite } = await request(seaMaster, campaign);
  for (const account of [player, visitor]) {
    await request(account, invites + "/join", { body: { token: invite.token } });
  }
  await request(player, saves, { body: { character: { name: "Avery", levelStats: [{ Finesse: 4 }] } }, status: 201 });
  const { characters: [character] } = await request(player, campaign + "/characters");
  const { id: assignmentId } = await request(player, campaign + "/assignments", {
    body: { characterId: character.id }, status: 201,
  });
  const board = campaign + "/board";
  const rolls = board + "/rolls";
  const body = { assignmentId, check: "stat", label: "Finesse", mode: "normal", modifier: 4, audience: "everyone" };
  await request(visitor, rolls, { body, status: 404 });
  await request(player, rolls, { body: { ...body, check: "skill" }, status: 400 });
  await request(player, rolls, { body: { ...body, modifier: 1.5 }, status: 400 });
  await request(player, rolls, { body, status: 201 });
  await request(player, rolls, {
    body: { ...body, check: "skill", label: "Sneaking", mode: "advantage", audience: "gm" }, status: 201,
  });
  const receipt = await request(player, rolls, {
    body: { ...body, mode: "disadvantage", modifier: -3, audience: "secret" }, status: 201,
  });
  assert.deepEqual(receipt, {});
  const seaMasterReceipt = await request(seaMaster, rolls, {
    body: { ...body, audience: "secret" }, status: 201,
  });
  assert.deepEqual(seaMasterReceipt, {});
  const { chat: gmChat } = await request(seaMaster, board);
  assert.deepEqual(gmChat.map(entry => entry.audience), ["everyone", "gm", "secret", "secret"]);
  assert.deepEqual(gmChat.slice(2).map(entry => entry.sender), [player.username, seaMaster.username]);
  assert.deepEqual((await request(player, board)).chat, gmChat.slice(0, 2));
  assert.deepEqual((await request(visitor, board)).chat, gmChat.slice(0, 1));
  assert.deepEqual(gmChat.map(entry => [entry.type, entry.character, entry.label]), [
    ["roll", "Avery", "Finesse"], ["roll", "Avery", "Sneaking"], ["roll", "Avery", "Finesse"], ["roll", "Avery", "Finesse"],
  ]);
  assert.equal(gmChat[0].dice.length, 1);
  for (const roll of gmChat) {
    assert.equal(roll.authorId, undefined);
    assert.ok(roll.dice.every(value => Number.isInteger(value) && value >= 1 && value <= 20));
    assert.equal(roll.total, roll.dice[roll.keptIndex] + roll.modifier);
  }
  assert.equal(gmChat[1].dice[gmChat[1].keptIndex], Math.max(...gmChat[1].dice));
  assert.equal(gmChat[2].dice[gmChat[2].keptIndex], Math.min(...gmChat[2].dice));
  await stop();
  await start();
  assert.deepEqual((await request(seaMaster, board)).chat, gmChat);
  assert.deepEqual((await request(player, board)).chat, gmChat.slice(0, 2));
});

test("chat archives messages past the newest 50 visible to each member", async t => {
  const { request, stop, start } = await fixture(t);
  const { id } = await request(seaMaster, campaigns, { body: { name: "History Fleet" }, status: 201 });
  const campaign = campaigns + "/" + id;
  const { invite } = await request(seaMaster, campaign);
  for (const account of [player, visitor]) await request(account, invites + "/join", { body: { token: invite.token } });
  const board = campaign + "/board";
  const history = board + "/chat/history";
  const roll = { check: "dice", sides: 20, count: 1, modifier: 0, mode: "normal" };
  for (const audience of ["gm", "secret"]) {
    await request(player, board + "/rolls", { body: { ...roll, audience }, status: 201 });
  }
  await request(player, board + "/chat", { body: { text: "/w Hidden in the archive" }, status: 201 });
  await request(player, board + "/chat", { body: { text: "/gmroll 4d6k3" }, status: 201 });
  await request(player, board + "/chat", { body: { text: "/secretroll 4d6r2" }, status: 201 });
  for (let index = 1; index <= 205; index++) {
    await request(player, board + "/chat", { body: { text: `Message ${index}` }, status: 201 });
    if (index === 50) {
      assert.equal((await request(visitor, board)).hasChatHistory, false);
      assert.deepEqual(await request(visitor, history), { messages: [], hasMore: false });
    }
  }
  const { chat, hasChatHistory } = await request(visitor, board);
  assert.equal(hasChatHistory, true);
  assert.equal(chat.length, 50);
  assert.equal(chat[0].text, "Message 156");
  assert.equal(chat.at(-1).text, "Message 205");
  await request(visitor, history + "/" + chat[0].id, { status: 404 });
  await stop();
  await start();
  async function allHistory(account) {
    const pages = [];
    let url = history;
    while (url) {
      const page = await request(account, url);
      pages.unshift(page.messages);
      url = page.hasMore ? history + "/" + page.messages[0].id : undefined;
    }
    return pages.flat();
  }
  const oldest = await allHistory(visitor);
  assert.deepEqual(oldest.map(message => message.text), Array.from({ length: 155 }, (_, i) => `Message ${i + 1}`));
  const playerHistory = await allHistory(player);
  assert.equal(playerHistory[0].audience, "gm");
  assert.equal(playerHistory[1].expression, "4d6k3");
  assert.deepEqual(playerHistory.slice(2), oldest);
  const gmHistory = await allHistory(seaMaster);
  assert.deepEqual(gmHistory.slice(0, 5).map(message => message.audience), ["gm", "secret", "secret", "gm", "secret"]);
  assert.equal(gmHistory[2].text, "Hidden in the archive");
  assert.deepEqual(gmHistory[3], playerHistory[1]);
  assert.equal(gmHistory[4].expression, "4d6r2");
  await request(visitor, history + "/" + gmHistory[1].id, { status: 404 });
  await request(player, history + "/" + gmHistory[2].id, { status: 404 });
  await request(visitor, history + "/" + gmHistory[3].id, { status: 404 });
  await request(player, history + "/" + gmHistory[4].id, { status: 404 });
});

test("toolbar dice rolls work without a sheet and respect the chat audience", async t => {
  const { request } = await fixture(t);
  const { id } = await request(seaMaster, campaigns, { body: { name: "Dice Fleet" }, status: 201 });
  const campaign = campaigns + "/" + id;
  const { invite } = await request(seaMaster, campaign);
  const board = campaign + "/board";
  const rolls = board + "/rolls";
  const pool = { check: "dice", sides: 6, count: 3, modifier: -2, mode: "normal", audience: "everyone" };
  await request(player, rolls, { body: pool, status: 404 });
  for (const account of [player, visitor]) await request(account, invites + "/join", { body: { token: invite.token } });
  for (const invalid of [{ count: 101 }, { sides: 3 }, { mode: "advantage" }, { sides: 20, mode: "disadvantage" }]) {
    await request(player, rolls, { body: { ...pool, ...invalid }, status: 400 });
  }
  await request(player, rolls, { body: pool, status: 201 });
  const d20 = { ...pool, sides: 20, count: 1, modifier: 4 };
  await request(player, rolls, { body: { ...d20, mode: "advantage", audience: "gm" }, status: 201 });
  const receipt = await request(player, rolls, {
    body: { ...d20, mode: "disadvantage", audience: "secret" }, status: 201,
  });
  assert.deepEqual(receipt, {});
  assert.deepEqual(await request(seaMaster, rolls, {
    body: { ...d20, audience: "secret" }, status: 201,
  }), {});
  const { chat } = await request(seaMaster, board);
  assert.deepEqual(chat.map(entry => entry.sides), [6, 20, 20, 20]);
  assert.deepEqual(chat.map(entry => entry.dice.length), [3, 2, 2, 1]);
  assert.equal(chat[3].audience, "secret");
  assert.equal(chat[3].sender, seaMaster.username);
  assert.ok(chat[0].dice.every(die => die >= 1 && die <= 6));
  assert.equal(chat[0].total, chat[0].dice.reduce((sum, die) => sum + die, -2));
  assert.equal(chat[1].total, Math.max(...chat[1].dice) + 4);
  assert.equal(chat[2].total, Math.min(...chat[2].dice) + 4);
  assert.deepEqual((await request(player, board)).chat, chat.slice(0, 2));
  assert.deepEqual((await request(visitor, board)).chat, chat.slice(0, 1));
});

test("attack rolls preserve shot effects and use the same chat visibility as stat rolls", async t => {
  const { request } = await fixture(t);
  const { id } = await request(seaMaster, campaigns, { body: { name: "Attack Fleet" }, status: 201 });
  const campaign = campaigns + "/" + id;
  const { invite } = await request(seaMaster, campaign);
  for (const account of [player, visitor]) await request(account, invites + "/join", { body: { token: invite.token } });
  await request(player, saves, { body: { character: { name: "Avery", endurance: 9 } }, status: 201 });
  const { characters: [character] } = await request(player, campaign + "/characters");
  const { id: assignmentId } = await request(player, campaign + "/assignments", {
    body: { characterId: character.id }, status: 201,
  });
  await request(seaMaster, campaign + "/assignments/" + assignmentId + "/permissions", {
    body: { playerId: visitor.username.toLowerCase(), access: "view" },
  });
  const board = campaign + "/board";
  const roll = {
    assignmentId, check: "attack", label: "Cutlass", mode: "advantage", modifier: 8, audience: "secret",
    attack: { shot: "head", enduranceCost: 3, damageDice: "1d6", damageType: "Slashing", properties: "Sharp" },
  };
  await request(visitor, board + "/rolls", { body: roll, status: 403 });
  await request(player, board + "/rolls", { body: { ...roll, attack: { ...roll.attack, shot: "invalid" } }, status: 400 });
  const receipt = await request(player, board + "/rolls", { body: roll, status: 201 });
  assert.deepEqual(receipt, {});
  const { chat: [headshot] } = await request(seaMaster, board);
  assert.equal(headshot.label, "Cutlass");
  assert.equal(headshot.check, "attack");
  assert.equal(headshot.modifier, 3);
  assert.equal(headshot.total, Math.max(...headshot.dice) + 3);
  assert.deepEqual(headshot.attack, { ...roll.attack, damageMultiplier: 2 });
  assert.deepEqual((await request(player, board)).chat, []);
  assert.deepEqual((await request(visitor, board)).chat, []);

  await request(player, board + "/rolls", {
    body: { ...roll, mode: "disadvantage", audience: "everyone", attack: { ...roll.attack, shot: "body" } }, status: 201,
  });
  const { chat: [bodyShot] } = await request(visitor, board);
  assert.equal(bodyShot.modifier, 8);
  assert.equal(bodyShot.total, Math.min(...bodyShot.dice) + 8);
  assert.equal(bodyShot.attack.damageMultiplier, 1);
});

test("damage rolls attach to their attack once and inherit its audience without doubling headshots", async t => {
  const { request, start, stop } = await fixture(t);
  const { id } = await request(seaMaster, campaigns, { body: { name: "Damage Fleet" }, status: 201 });
  const campaign = campaigns + "/" + id;
  const { invite } = await request(seaMaster, campaign);
  for (const account of [player, visitor]) await request(account, invites + "/join", { body: { token: invite.token } });
  await request(player, saves, { body: { character: { name: "Avery" } }, status: 201 });
  const { characters: [character] } = await request(player, campaign + "/characters");
  const { id: assignmentId } = await request(player, campaign + "/assignments", {
    body: { characterId: character.id }, status: 201,
  });
  const board = campaign + "/board";
  const attack = {
    assignmentId, check: "attack", label: "Cutlass", mode: "normal", modifier: 4, audience: "gm",
    attack: { shot: "head", enduranceCost: 2, damageDice: "2D6 + 3", damageType: "Slashing", properties: "" },
  };
  await request(player, board + "/rolls", { body: attack, status: 201 });
  const { chat: [headshot] } = await request(player, board);
  assert.equal(headshot.canRollDamage, true);
  const headDamage = board + "/chat/" + headshot.id + "/damage";
  await request(visitor, headDamage, { body: {}, status: 404 });
  const { damageRoll } = await request(player, headDamage, { body: {}, status: 201 });
  assert.equal(damageRoll.expression, "2d6+3");
  assert.equal(damageRoll.dice.length, 2);
  assert.ok(damageRoll.dice.every(die => die >= 1 && die <= 6));
  assert.equal(damageRoll.total, damageRoll.dice[0] + damageRoll.dice[1] + 3);
  assert.deepEqual(await request(seaMaster, headDamage, { body: {} }), { damageRoll });
  const { chat: [resolved] } = await request(seaMaster, board);
  assert.equal(resolved.id, headshot.id);
  assert.equal(resolved.attack.shot, "head");
  assert.deepEqual(resolved.damageRoll, damageRoll);
  assert.equal(resolved.canRollDamage, undefined);
  assert.deepEqual((await request(visitor, board)).chat, []);

  await request(player, board + "/rolls", {
    body: { ...attack, audience: "everyone", attack: { ...attack.attack, shot: "body", damageDice: "5" } },
    status: 201,
  });
  const { chat: [bodyShot] } = await request(visitor, board);
  assert.equal(bodyShot.canRollDamage, undefined);
  const bodyDamage = board + "/chat/" + bodyShot.id + "/damage";
  await request(visitor, bodyDamage, { body: {}, status: 403 });
  await request(seaMaster, bodyDamage, { body: {}, status: 201 });
  await stop();
  await start();
  assert.deepEqual((await request(visitor, board)).chat[0].damageRoll, {
    expression: "5", dice: [], modifier: 5, total: 5,
  });

  await request(player, board + "/rolls", { body: { ...attack, audience: "secret" }, status: 201 });
  const secret = (await request(seaMaster, board)).chat.at(-1);
  const secretDamage = board + "/chat/" + secret.id + "/damage";
  await request(player, secretDamage, { body: {}, status: 404 });
  await request(seaMaster, secretDamage, { body: {}, status: 201 });
  assert.ok((await request(player, board)).chat.every(message => message.id !== secret.id));
});

test("token conditions sync with linked character sheets and stay per instance for NPCs", async t => {
  const { request, start, stop } = await fixture(t);
  const { id } = await request(seaMaster, campaigns, { body: { name: "Conditions Fleet" }, status: 201 });
  const campaign = campaigns + "/" + id;
  const board = campaign + "/board";
  const { invite } = await request(seaMaster, campaign);
  for (const member of [player, visitor]) await request(member, invites + "/join", { body: { token: invite.token } });
  await request(player, saves, { body: { character: { name: "Avery", crew: "Spindrift" } }, status: 201 });
  const { characters: [character] } = await request(player, campaign + "/characters");
  const { id: assigned } = await request(player, campaign + "/assignments", { body: { characterId: character.id }, status: 201 });
  const sheet = campaign + "/assignments/" + assigned;
  const initial = await request(player, sheet);
  const { npcs: [template] } = await request(seaMaster, campaign + "/npc-library");
  const { npcs: [npc] } = await request(seaMaster, campaign + "/npcs", { body: { npcIds: [template.id] }, status: 201 });
  const { id: sceneId } = await request(seaMaster, board + "/scenes", { body: { name: "Harbor" }, status: 201 });
  const scene = board + "/scenes/" + sceneId;
  await request(seaMaster, scene + "/activate", { body: {} });
  const create = async (type, id) => (await request(seaMaster, scene + "/tokens", {
    body: { x: 0.5, y: 0.5, link: { type, id } }, status: 201,
  })).id;
  const [first, second] = [await create("character", assigned), await create("character", assigned)];
  const [npcFirst, npcSecond] = [await create("npc", npc.id), await create("npc", npc.id)];
  const route = token => scene + "/tokens/" + token + "/conditions";
  const { activeRevision, conditionOptions } = await request(player, board);
  assert.equal(conditionOptions.find(condition => condition.name === "Improvement").hasStack, true);
  const body = { operation: "add", name: "Bleeding", stacks: 2, activeRevision };
  await request(visitor, route(first), { body, status: 403 });
  await request(player, route(first), { body: { ...body, activeRevision: "stale" }, status: 409 });
  await request(player, route(first), { body: { ...body, stacks: -2 }, status: 400 });
  await request(player, route(first), { body });
  const masterRead = await request(seaMaster, sheet);
  const [bleeding] = masterRead.character.activeConditions;
  assert.equal(bleeding.stacks, 2);
  assert.equal(masterRead.character.crew, "Spindrift");
  assert.notEqual(masterRead.etag, initial.etag);
  await request(player, sheet, { body: { character: initial.character }, ifMatch: initial.etag, status: 412 });
  const edit = { operation: "edit", id: bleeding.id, stacks: 4 };
  await request(visitor, sheet + "/conditions", { body: edit, status: 404 });
  await request(player, sheet + "/conditions", { body: edit });
  await request(seaMaster, route(npcFirst), { body: { operation: "add", name: "Restrained", source: "Net" } });
  const remote = await request(visitor, board);
  assert.equal(remote.scenes[0].tokens.find(token => token.id === npcFirst).conditions[0].source, undefined);
  assert.equal(remote.scenes[0].tokens.find(token => token.id === first).canEditConditions, false);

  await stop();
  await start();
  const { tokens } = (await request(seaMaster, board)).scenes[0];
  const conditions = tokenId => tokens.find(token => token.id === tokenId).conditions;
  assert.deepEqual(conditions(first), conditions(second));
  assert.equal(conditions(first)[0].stacks, 4);
  assert.equal(conditions(npcFirst)[0].source, "Net");
  assert.deepEqual(conditions(npcSecond), []);
  await request(seaMaster, route(second), { body: { operation: "remove", id: bleeding.id } });
  assert.deepEqual((await request(player, sheet)).character.activeConditions, []);
});

test("campaign ships are assigned from private saves and share combat with their crew", async t => {
  const { request, start, stop } = await fixture(t);
  const library = "/pirate-system/ship-saves";
  const { id } = await request(seaMaster, campaigns, { body: { name: "Ship Fleet" }, status: 201 });
  const campaign = campaigns + "/" + id;
  const { invite } = await request(seaMaster, campaign);
  await request(player, invites + "/join", { body: { token: invite.token } });
  const ship = {
    name: "Spindrift", type: "Sloop", health: 48, speed: 70, turnSpeed: 30, toughness: 3,
    damageThreshold: 5, cargoCapacity: 2.5, cargoUnit: "tons", passengerCapacity: 12, length: 20, recommendedCrew: 3,
    weapons: [{ name: "Cannon", damage: "3d6", shotsPerRound: 1 }], abilities: [{ name: "Full Sail", cost: 4 }],
  };
  await request(player, library, { body: { ship: { ...ship, health: 0 } }, status: 400 });
  const saved = await request(player, library, { body: { ship }, status: 201 });
  assert.equal(saved.ship.cargoCapacity, 2.5);
  await request(seaMaster, library + "/" + saved.id, { status: 404 });
  assert.deepEqual((await request(seaMaster, campaign + "/ship-library")).ships, []);
  await request(seaMaster, campaign + "/ships", { body: { shipIds: [saved.id] }, status: 404 });
  await request(visitor, campaign + "/ships", { body: { shipIds: [saved.id] }, status: 404 });
  const { ships: [assigned] } = await request(player, campaign + "/ships", { body: { shipIds: [saved.id, saved.id] }, status: 201 });
  const assignedPath = campaign + "/ships/" + assigned.id;
  assert.equal((await request(player, campaign + "/ship-library")).ships[0].assigned, true);
  assert.equal((await request(player, assignedPath)).canEdit, false);
  await request(player, assignedPath, { body: { ship }, status: 403 });
  const latest = await request(seaMaster, assignedPath);
  await request(seaMaster, assignedPath, { body: { ship }, ifMatch: '"old"', status: 412 });
  await request(seaMaster, assignedPath, { body: { ship: { ...ship, name: "Campaign Spindrift" } }, ifMatch: latest.etag });
  assert.equal((await request(player, library + "/" + saved.id)).ship.name, "Spindrift");
  await request(player, library + "/" + saved.id, { method: "DELETE" });
  assert.equal((await request(player, assignedPath)).ship.name, "Campaign Spindrift");

  await request(player, saves, { body: { character: { name: "Avery", level1: ["Noble", "Noble", "Noble"],
    levels: [null, "Noble", "Noble"], currentLevel: 3 } }, status: 201 });
  const { characters: [character] } = await request(player, campaign + "/characters");
  const assignment = await request(player, campaign + "/assignments", { body: { characterId: character.id }, status: 201 });
  const { npcs: [template] } = await request(seaMaster, campaign + "/npc-library");
  const { npcs: [npc] } = await request(seaMaster, campaign + "/npcs", { body: { npcIds: [template.id] }, status: 201 });
  const crew = { active: true, size: 3, camaraderie: 15, characters: [assignment.id], npcs: [{ id: npc.id, count: 2 }] };
  await request(player, assignedPath + "/crew", { body: crew, status: 403 });
  await request(seaMaster, assignedPath + "/crew", { body: { ...crew, camaraderie: 16 }, status: 400 });
  await request(seaMaster, assignedPath + "/crew", { body: { ...crew, npcs: [{ id: npc.id, count: 3 }] }, status: 400 });
  await request(seaMaster, assignedPath + "/crew", { body: crew });
  const command = campaign + "/ship-combat";
  await request(player, command, { body: { operation: "start" }, status: 403 });
  await request(seaMaster, command, { body: { operation: "start" } });
  const board = campaign + "/board";
  const { shipCombat } = await request(player, board);
  const { combat } = shipCombat;
  const round = combat.ships[assigned.id];
  assert.equal(combat.current, assigned.id);
  assert.deepEqual(round.crew.map(member => member.canAct), [true, false, false]);
  assert.deepEqual(round.crew.map(member => member.name), ["Avery", template.name + " #1", template.name + " #2"]);
  assert.equal(round.rolls[0].total, Math.max(round.rolls[0].die, 5) + 2);
  assert.equal(round.sap, 15 + round.rolls.reduce((sum, die) => sum + die.total, 0));
  assert.equal(shipCombat.roster, undefined);
  await request(visitor, command, { status: 404 });
  const action = { operation: "action", shipId: assigned.id, revision: combat.revision, action: "drop-anchor" };
  await request(player, command, { body: { ...action, memberId: round.crew[1].id }, status: 403 });
  await request(player, command, { body: { ...action, memberId: round.crew[0].id } });
  await request(player, command, { body: { ...action, memberId: round.crew[0].id }, status: 409 });
  await request(seaMaster, assignedPath + "/crew", { body: crew, status: 409 });
  await stop();
  await start();
  const reloaded = (await request(player, board)).shipCombat;
  assert.equal(reloaded.ships[0].status.anchored, true);
  assert.equal(reloaded.combat.ships[assigned.id].sap, round.sap - 5);
  await request(seaMaster, command, { body: { operation: "end", revision: reloaded.combat.revision } });
  assert.equal((await request(player, command)).combat.ships[assigned.id].sap, 0);
});

test("the public Ship Compendium protects writes and campaigns can assign public or local ships", async t => {
  const { request, stop, start } = await fixture(t);
  const compendium = "/pirate-system/ship-compendium";
  const library = "/pirate-system/ship-saves";
  const owner = { username: "Publisher", role: "owner" };
  const basicShip = { name: "Lantern", type: "Sloop", health: 33 };
  await request(player, compendium, { body: { ship: basicShip }, status: 403 });
  const published = await request(owner, compendium, { body: { ship: basicShip }, status: 201 });
  const publishedPath = compendium + "/" + published.id;
  assert.equal((await request(player, compendium)).ships[0].name, basicShip.name);
  assert.equal((await request(player, publishedPath)).canEdit, false);
  await request(player, publishedPath, { body: { ship: basicShip }, ifMatch: published.etag, status: 403 });
  await request(owner, publishedPath, { body: { ship: basicShip }, ifMatch: '"wrong"', status: 412 });
  assert.deepEqual((await request(owner, library)).ships, []);

  const { id } = await request(seaMaster, campaigns, { body: { name: "Library Fleet" }, status: 201 });
  const campaign = campaigns + "/" + id;
  const { invite } = await request(seaMaster, campaign);
  await request(player, invites + "/join", { body: { token: invite.token } });
  const { ships: [visible] } = await request(player, campaign + "/ship-library");
  assert.equal(visible.source, "Compendium");
  assert.equal(visible.assigned, false);
  const local = { id: "local:00000000-0000-0000-0000-000000000001", ship: { name: "Local Gull", type: "Cutter" } };
  const add = (member, body, status = 201) => request(member, campaign + "/ships", { body, status });
  await add(player, { shipIds: [local.id] }, 404);
  await add(player, { shipIds: [visible.id], localShips: [local] }, 400);
  await add(player, { shipIds: [local.id], localShips: [{ ...local, ship: { name: "" } }] }, 400);
  const { ships: [publicCopy, localCopy] } = await add(player, { shipIds: [visible.id, local.id], localShips: [local] });
  await request(owner, publishedPath, { body: { ship: { ...basicShip, name: "Revised Lantern" } }, ifMatch: published.etag });
  await stop();
  await start();
  assert.equal((await request(player, publishedPath)).ship.name, "Revised Lantern");
  assert.equal((await request(seaMaster, campaign + "/ships/" + publicCopy.id)).ship.name, "Lantern");
  assert.equal((await request(seaMaster, campaign + "/ships/" + localCopy.id)).ship.name, "Local Gull");
  const mine = await request(player, campaign + "/ship-library");
  assert.equal(mine.ships[0].assigned, true);
  assert.deepEqual(mine.assignedLocalIds, [local.id]);
  assert.deepEqual((await request(seaMaster, campaign + "/ship-library")).assignedLocalIds, []);
  assert.deepEqual((await request(player, library)).ships, []);
});

test("ship rounds alternate, spend crew actions, apply assist and prepared actions, and track naval movement", () => {
  const combat = emptyShipCombat();
  const create = (id, length, speed) => ({
    id, active: true, ship: { name: id, length, speed, turnSpeed: 35, weapons: [{ name: "Cannon", shotsPerRound: 1 }], abilities: [] },
    crew: { camaraderie: 10, sapAdjustment: 0 }, status: { heading: 15, anchored: false, rigging: 0, fires: 1 },
  });
  const ships = [create("Wind", 30, 100), create("Tide", 20, 85)];
  const crew = ["first", "second", "third"].map(id => ({ id, name: id }));
  const byId = (...classes) => crewShipAbilities({ currentLevel: classes.length, levels: classes });
  const getCrew = ship => ship.id === "Wind" ? [{ ...crew[0], effects: byId(...Array(5).fill("Navigator")) }, crew[1], crew[2]] : crew;
  const pair = shipPair("Wind", "Tide");
  combat.distances[pair] = 30;
  beginShipRound(combat, ships, getCrew, () => 10);
  assert.equal(combat.current, "Wind");
  const action = (shipId, memberId, id, extra = {}) => takeShipAction(combat, ships,
    { shipId, memberId, action: id, revision: combat.revision, ...extra }, () => true);
  action("Wind", "first", "assist", { crewTarget: "second" });
  assert.equal(combat.current, "Tide");
  action("Tide", "first", "tender", { targetId: "Wind" });
  assert.equal(combat.lines[pair], 5);
  action("Wind", "second", "fire", { targetId: "Tide", weaponIndex: 0 });
  assert.equal(combat.ships.Wind.sap, 28);
  action("Tide", "second", "prepare", { preparedAction: "extinguish" });
  assert.throws(() => action("Wind", "third", "fire", { targetId: "Tide", weaponIndex: 0 }), /all its shots/);
  action("Wind", "third", "prepare", { preparedAction: "turn", amount: 30 });
  action("Tide", "third", "skip");
  assert.equal(combat.phase, "between");
  assert.equal(combat.ships.Wind.unspent, 8);
  beginShipRound(combat, ships, getCrew, () => 10);
  assert.equal(combat.ships.Tide.movement.distance, 100);
  assert.throws(() => action("Wind", "first", "turn", { amount: 10 }), /prepared actions first/);
  action("Wind", "third", "prepared");
  assert.equal(ships[0].status.heading, 45);
  assert.equal(combat.ships.Wind.sap, 40);
  action("Tide", "second", "prepared");
  assert.equal(ships[1].status.fires, 0);
  action("Wind", "first", "turn", { amount: 10 });
  assert.equal(combat.ships.Wind.sap, 32);
});

test("chat damage applies to a chosen character or NPC token and preserves private audiences", async t => {
  const { request, stop, start } = await fixture(t);
  const { id } = await request(seaMaster, campaigns, { body: { name: "Target Fleet" }, status: 201 });
  const campaign = campaigns + "/" + id;
  const { invite } = await request(seaMaster, campaign);
  for (const account of [player, visitor]) await request(account, invites + "/join", { body: { token: invite.token } });
  await request(player, saves, { body: { character: { name: "Avery", health: 10, endurance: 3 } }, status: 201 });
  const { characters: [character] } = await request(player, campaign + "/characters");
  const { id: assignmentId } = await request(player, campaign + "/assignments", {
    body: { characterId: character.id }, status: 201,
  });
  const { id: privateNpc } = await request(seaMaster, "/pirate-system/npc-saves", {
    body: { npc: { name: "Guard", sideStats: { Health: 9, Endurance: 2, Toughness: 5 } } }, status: 201,
  });
  const { npcs: [{ id: npcId }] } = await request(seaMaster, campaign + "/npcs", {
    body: { npcIds: ["private:" + privateNpc] }, status: 201,
  });
  const board = campaign + "/board";
  const { id: sceneId } = await request(seaMaster, board + "/scenes", { body: { name: "Pier" }, status: 201 });
  const scene = board + "/scenes/" + sceneId;
  await request(seaMaster, scene + "/activate", { body: {} });
  const { activeRevision } = await request(player, board);
  async function place(id, type, x) {
    return request(seaMaster, scene + "/tokens", { body: { link: { id, type }, x, y: 0.5 }, status: 201 });
  }
  const { id: characterToken } = await place(assignmentId, "character", 0.25);
  const { id: npcToken } = await place(npcId, "npc", 0.5);
  const { id: otherNpc } = await place(npcId, "npc", 0.75);
  await request(seaMaster, scene + "/tokens/" + npcToken + "/indicators", {
    body: { scope: "sheet", indicators: [{ stat: "health" }, { stat: "endurance" }, null, null] },
  });
  await request(player, board + "/rolls", {
    body: {
      assignmentId, check: "attack", label: "Cutlass", mode: "normal", modifier: 5, audience: "gm",
      attack: { shot: "head", enduranceCost: 0, damageDice: "5", damageType: "Slashing", properties: "" },
    }, status: 201,
  });
  const attack = (await request(player, board)).chat[0];
  await request(player, board + "/chat/" + attack.id + "/damage", { body: {}, status: 201 });
  const apply = board + "/chat/" + attack.id + "/apply-damage";
  const target = tokenId => ({ sceneId, tokenId, activeRevision });
  await request(visitor, apply, { body: target(characterToken), status: 404 });
  await request(player, apply, { body: target(npcToken), status: 403 });
  await request(seaMaster, scene + "/tokens/" + npcToken + "/control", {
    body: { playerId: player.username.toLowerCase(), canMove: true },
  });
  const { scenes: [{ tokens: playerTokens }] } = await request(player, board);
  assert.deepEqual(playerTokens.find(token => token.id === npcToken).damageTarget, { health: 9, endurance: 2 });
  assert.equal(playerTokens.find(token => token.id === npcToken).link, undefined);
  assert.equal(playerTokens.find(token => token.id === otherNpc).damageTarget, undefined);
  await request(player, apply, { body: target(otherNpc), status: 403 });
  await request(player, apply, { body: { ...target(characterToken), activeRevision: "old" }, status: 409 });
  assert.deepEqual(await request(player, apply, { body: target(characterToken), status: 201 }), { healthLost: 7, enduranceLost: 3 });
  await request(seaMaster, apply, { body: target(characterToken), status: 409 });
  await request(seaMaster, apply, { body: { ...target(npcToken), defense: "brace", useShield: true }, status: 400 });
  assert.deepEqual(await request(player, apply, {
    body: { ...target(npcToken), defense: "brace" }, status: 201,
  }), { healthLost: 5, enduranceLost: 0 });
  const { character: saved } = await request(player, campaign + "/assignments/" + assignmentId);
  assert.deepEqual([saved.health, saved.endurance], [3, 0]);
  await stop();
  await start();
  const { scenes: [{ tokens }], chat } = await request(seaMaster, board);
  const damagedNpc = tokens.find(token => token.id === npcToken);
  assert.deepEqual(damagedNpc.damageTarget, { health: 4, endurance: 2 });
  assert.deepEqual(damagedNpc.indicators.slice(0, 2).map(indicator => indicator.value), [4, 2]);
  assert.deepEqual(tokens.find(token => token.id === otherNpc).damageTarget, { health: 9, endurance: 2 });
  assert.equal(chat[0].damageRoll.total, 5);
  assert.deepEqual(chat.slice(1).map(message => [message.character, message.damage.healthLost]), [["Avery", 7], ["Guard", 5]]);
  assert.deepEqual((await request(player, board)).chat, chat);
  assert.deepEqual((await request(visitor, board)).chat, []);
});

test("Brute Toughness requires armor or an equipped shield", () => {
  const unarmored = { name: "No Armor", toughness: 0 };
  const noShield = { name: "No Shield", toughness: 0 };
  const leather = { name: "Leather Armor", toughness: 2 };
  const buckler = { name: "Buckler", toughness: 4 };
  assert.equal(effectiveToughness({ brute: true }), 0);
  assert.equal(effectiveToughness({ brute: true, armor: unarmored, shield: noShield }), 0);
  assert.equal(effectiveToughness({ brute: true, armor: leather }), 12);
  assert.equal(effectiveToughness({ brute: true, armor: unarmored, shield: buckler }), 14);
  assert.equal(effectiveToughness({ brute: true, armor: unarmored, shield: buckler, useShield: false }), 10);
  assert.equal(effectiveToughness({ brute: true, armor: leather, shield: buckler }), 16);
  assert.equal(effectiveToughness({ armor: leather, shield: buckler }), 6);
});

test("chat Take Damage accepts edits to the attack and applies the selected defense", async t => {
  const { request } = await fixture(t);
  const { id } = await request(seaMaster, campaigns, { body: { name: "Defending Fleet" }, status: 201 });
  const campaign = campaigns + "/" + id;
  const { invite } = await request(seaMaster, campaign);
  await request(player, invites + "/join", { body: { token: invite.token } });
  await request(player, saves, { body: {
    character: { name: "Avery", armor: "Leather Armor", shield: "Round Shield", useShield: false,
      level1: ["Brute"], health: 10, endurance: 2 },
  }, status: 201 });
  const { characters: [character] } = await request(player, campaign + "/characters");
  const { id: assignmentId } = await request(player, campaign + "/assignments", {
    body: { characterId: character.id }, status: 201,
  });
  const { id: privateNpc } = await request(seaMaster, "/pirate-system/npc-saves", {
    body: { npc: {
      name: "Guard", sideStats: { Health: 20, Endurance: 2, Toughness: 5 },
      selectedArmorName: "Leather Armor", selectedShieldName: "Round Shield",
      selectedWeaponNames: ["Hook"], customWeapons: [{ name: "Hook", enduranceCost: 3 }],
    } }, status: 201,
  });
  const { npcs: [{ id: npcId }] } = await request(seaMaster, campaign + "/npcs", {
    body: { npcIds: ["private:" + privateNpc] }, status: 201,
  });
  const board = campaign + "/board";
  const { id: sceneId } = await request(seaMaster, board + "/scenes", { body: { name: "Pier" }, status: 201 });
  const scene = board + "/scenes/" + sceneId;
  await request(seaMaster, scene + "/activate", { body: {} });
  const place = (link, x) => request(seaMaster, scene + "/tokens", {
    body: { link, x, y: 0.5 }, status: 201,
  });
  const { id: pcToken } = await place({ id: assignmentId, type: "character" }, 0.25);
  const { id: npcToken } = await place({ id: npcId, type: "npc" }, 0.5);
  const { id: npcWithoutShield } = await place({ id: npcId, type: "npc" }, 0.75);
  const { scenes: [{ tokens }] } = await request(seaMaster, board);
  const { damageDefenses } = tokens.find(token => token.id === pcToken);
  assert.equal(damageDefenses.braceCost, 1);
  assert.equal(damageDefenses.shieldByDefault, false);
  assert.equal(damageDefenses.shielded.toughnessByType.fire, 19);
  assert.equal(damageDefenses.unshielded.toughnessByType.fire, 12);
  assert.deepEqual(tokens.find(token => token.id === npcToken).damageDefenses.parryWeapons, [{ name: "Hook", cost: 3 }]);
  await request(player, board + "/rolls", {
    body: {
      assignmentId, check: "attack", label: "Cutlass", mode: "normal", modifier: 5, audience: "everyone",
      attack: { shot: "body", enduranceCost: 0, damageDice: "12", damageType: "Slashing", properties: "" },
    }, status: 201,
  });
  const { chat: [attack] } = await request(seaMaster, board);
  const path = board + "/chat/" + attack.id;
  await request(seaMaster, path + "/damage", { body: {}, status: 201 });
  const apply = (tokenId, defense, choices = {}, status = 201) => request(seaMaster, path + "/apply-damage", {
    body: { sceneId, tokenId, defense, ...choices }, status,
  });
  await apply(npcToken, "parry", { parryWeapon: "Unequipped" }, 400);
  await apply(pcToken, "brace", { incomingDamage: -1 }, 400);
  await apply(pcToken, "brace", { damageType: "Unknown" }, 400);
  const choices = { incomingDamage: 9, damageType: "Fire", headshot: true, useShield: true };
  assert.deepEqual(await apply(pcToken, "brace", choices), { healthLost: 4, enduranceLost: 1 });
  assert.deepEqual(await apply(npcToken, "parry", { parryWeapon: "Hook" }), { healthLost: 13, enduranceLost: 2 });
  assert.deepEqual(await apply(npcWithoutShield, "brace", { useShield: false }), { healthLost: 9, enduranceLost: 0 });
  const { chat } = await request(seaMaster, board);
  assert.deepEqual(chat[1].damage, { ...choices, defense: "brace", armorPiercing: false, enduranceLost: 1, healthLost: 4 });
  assert.equal(chat[2].damage.defense, "parry");
  assert.equal(chat[2].damage.parryWeapon, "Hook");
  assert.equal(chat[3].damage.useShield, false);
});

test("damage taken summaries are public and require edit access to the character", async t => {
  const { request } = await fixture(t);
  const { id } = await request(seaMaster, campaigns, { body: { name: "Defense Fleet" }, status: 201 });
  const campaign = campaigns + "/" + id;
  const { invite } = await request(seaMaster, campaign);
  for (const account of [player, visitor]) await request(account, invites + "/join", { body: { token: invite.token } });
  await request(player, saves, { body: { character: { name: "Avery", health: 3, endurance: 2 } }, status: 201 });
  const { characters: [character] } = await request(player, campaign + "/characters");
  const { id: assignmentId } = await request(player, campaign + "/assignments", {
    body: { characterId: character.id }, status: 201,
  });
  const board = campaign + "/board";
  const path = board + "/damage-taken";
  const damage = {
    incomingDamage: 8, damageType: "Fire", defense: "parry", headshot: true, armorPiercing: false,
    enduranceLost: 2, healthLost: 3,
  };
  const body = { assignmentId, ...damage };
  await request(visitor, path, { body, status: 404 });
  await request(seaMaster, campaign + "/assignments/" + assignmentId + "/permissions", {
    body: { playerId: visitor.username.toLowerCase(), access: "view" },
  });
  await request(visitor, path, { body, status: 403 });
  await request(player, path, { body: { ...body, healthLost: -1 }, status: 400 });
  const receipt = await request(player, path, { body, status: 201 });
  const { chat: [message] } = await request(visitor, board);
  assert.equal(message.id, receipt.id);
  assert.equal(message.type, "damage-taken");
  assert.equal(message.character, "Avery");
  assert.equal(message.sender, player.username);
  assert.deepEqual(message.damage, damage);
  assert.deepEqual((await request(seaMaster, board)).chat, [message]);
});

test("ability and condition cards post to campaign chat from sheets the sender can view", async t => {
  const { request } = await fixture(t);
  const { id } = await request(seaMaster, campaigns, { body: { name: "Ability Fleet" }, status: 201 });
  const campaign = campaigns + "/" + id;
  const { invite } = await request(seaMaster, campaign);
  for (const account of [player, visitor]) {
    await request(account, invites + "/join", { body: { token: invite.token } });
  }
  await request(player, saves, { body: { character: { name: "Avery" } }, status: 201 });
  const { characters: [character] } = await request(player, campaign + "/characters");
  const { id: assignmentId } = await request(player, campaign + "/assignments", {
    body: { characterId: character.id }, status: 201,
  });
  const board = campaign + "/board";
  const ability = {
    name: "Grapple", source: "General · Rank 1", description: "Perform a Brawn Contest.",
    costs: [{ label: "Action Cost", value: "2" }, { label: "Endurance", value: "2" }],
  };
  const post = board + "/abilities";
  const conditions = board + "/conditions";
  const condition = { name: "Bleeding", description: "Take extra damage.", source: "Cutlass", stacks: 2 };
  await request(visitor, post, { body: { assignmentId, ...ability }, status: 404 });
  await request(visitor, conditions, { body: { assignmentId, ...condition }, status: 404 });
  await request(player, conditions, { body: { assignmentId, ...condition, stacks: 0 }, status: 400 });
  await request(player, post, { body: { assignmentId, ...ability, costs: [{ label: "Invalid", value: "2" }] }, status: 400 });
  const receipt = await request(player, post, { body: { assignmentId, ...ability }, status: 201 });
  const { chat: [message] } = await request(visitor, board);
  assert.equal(message.id, receipt.id);
  assert.equal(message.type, "ability");
  assert.equal(message.sender, player.username);
  assert.equal(message.character, "Avery");
  assert.deepEqual(message.ability, ability);
  await request(seaMaster, campaign + "/assignments/" + assignmentId + "/permissions", {
    body: { playerId: visitor.username.toLowerCase(), access: "view" },
  });
  await request(visitor, post, { body: { assignmentId, ...ability }, status: 201 });
  assert.deepEqual((await request(seaMaster, board)).chat.map(entry => entry.sender), [player.username, visitor.username]);
  const sentCondition = await request(visitor, conditions, { body: { assignmentId, ...condition }, status: 201 });
  const shared = (await request(seaMaster, board)).chat.at(-1);
  assert.equal(shared.id, sentCondition.id);
  assert.equal(shared.type, "condition");
  assert.equal(shared.character, "Avery");
  assert.deepEqual(shared.condition, condition);
});

test("performing an ability posts the cost and spends Endurance on the intended NPC", async t => {
  const { request } = await fixture(t);
  const { id } = await request(seaMaster, campaigns, { body: { name: "Action Fleet" }, status: 201 });
  const campaign = campaigns + "/" + id;
  const { invite } = await request(seaMaster, campaign);
  await request(player, invites + "/join", { body: { token: invite.token } });
  await request(player, saves, { body: { character: { name: "Avery", endurance: 2 } }, status: 201 });
  const { characters: [character] } = await request(player, campaign + "/characters");
  const { id: assignmentId } = await request(player, campaign + "/assignments", {
    body: { characterId: character.id }, status: 201,
  });
  const { id: privateNpc } = await request(seaMaster, "/pirate-system/npc-saves", {
    body: { npc: { name: "Guard", sideStats: { Health: 10, Endurance: 3 } } }, status: 201,
  });
  const { npcs: [{ id: npcId }] } = await request(seaMaster, campaign + "/npcs", {
    body: { npcIds: ["private:" + privateNpc] }, status: 201,
  });
  const board = campaign + "/board";
  const { id: sceneId } = await request(seaMaster, board + "/scenes", { body: { name: "Pier" }, status: 201 });
  const scene = board + "/scenes/" + sceneId;
  const place = x => request(seaMaster, scene + "/tokens", {
    body: { link: { id: npcId, type: "npc" }, x, y: 0.5 }, status: 201,
  });
  const { id: tokenId } = await place(0.25);
  const { id: siblingId } = await place(0.5);
  const path = board + "/perform-action";
  const ability = {
    name: "Grapple", description: "Perform a Brawn Contest.", source: "General",
    costs: [{ label: "Endurance", value: "2" }], cost: 2,
  };
  await request(player, path, { body: { ...ability, assignmentId, endurance: 1 }, status: 409 });
  assert.deepEqual(await request(player, path, { body: { ...ability, assignmentId, endurance: 2 }, status: 201 }), { endurance: 0 });
  const targetAction = { ...ability, npcId, target: { sceneId, tokenId }, endurance: 3 };
  assert.deepEqual(await request(seaMaster, path, { body: targetAction, status: 201 }), { endurance: 1 });
  await request(seaMaster, path, { body: targetAction, status: 409 });
  await request(seaMaster, path, { body: { ...targetAction, endurance: 1 }, status: 409 });
  assert.deepEqual(await request(seaMaster, path, { body: { ...ability, npcId, endurance: 3 }, status: 201 }), { endurance: 1 });
  assert.equal((await request(seaMaster, campaign + "/npcs/" + npcId)).combatEndurance, 1);
  const { scenes: [{ tokens }], chat } = await request(seaMaster, board);
  assert.equal(tokens.find(token => token.id === tokenId).damageTarget.endurance, 1);
  assert.equal(tokens.find(token => token.id === siblingId).damageTarget.endurance, 3);
  assert.deepEqual(chat.map(message => [message.character, message.performed.cost]), [["Avery", 2], ["Guard", 2], ["Guard", 2]]);
});

test("Catch a Breather rolls the right bonuses and only restores lost Endurance", async t => {
  const { request } = await fixture(t);
  const { id } = await request(seaMaster, campaigns, { body: { name: "Recovery Fleet" }, status: 201 });
  const campaign = campaigns + "/" + id;
  const { invite } = await request(seaMaster, campaign);
  await request(player, invites + "/join", { body: { token: invite.token } });
  await request(player, saves, {
    body: { character: { name: "Avery", currentLevel: 4, endurance: 2, levelStats: [{ Grit: 3 }], settings: { enduranceMax: 30 } } },
    status: 201,
  });
  const { characters: [character] } = await request(player, campaign + "/characters");
  const { id: assignmentId } = await request(player, campaign + "/assignments", {
    body: { characterId: character.id }, status: 201,
  });
  const board = campaign + "/board";
  const perform = (actions, endurance, breather) => request(player, board + "/perform-action", {
    body: { assignmentId, name: `Catch a Breather (${actions} Action)`, source: "General", description: "",
      costs: [{ label: "Action Cost", value: String(actions) }], cost: 0, endurance, breather },
    status: 201,
  });
  const two = await perform(2, 2);
  assert.ok(two.recovery.die >= 1 && two.recovery.die <= 10);
  assert.equal(two.recovery.level, 0);
  assert.equal(two.recovery.total, two.recovery.die + 3);
  assert.equal(two.endurance, 2 + two.recovery.total);
  const draft = { grit: 5, level: 6, maxEndurance: 30 };
  const three = await perform(3, 2, draft);
  assert.ok(three.recovery.die >= 1 && three.recovery.die <= 10);
  assert.equal(three.recovery.total, three.recovery.die + 5 + 6);
  assert.equal(three.endurance, 2 + three.recovery.total);
  const capped = await perform(3, 29, draft);
  assert.equal(capped.endurance, 30);
  assert.equal(capped.recovery.regained, 1);
  const { chat } = await request(player, board);
  assert.deepEqual(chat.map(message => message.performed.recovery), [two.recovery, three.recovery, capped.recovery]);
});

test("scene turn order shares sheet and custom entries and advances without losing the active turn", async t => {
  const { request, stop, start } = await fixture(t);
  const { id } = await request(seaMaster, campaigns, { body: { name: "Initiative Fleet" }, status: 201 });
  const campaign = campaigns + "/" + id;
  const { invite } = await request(seaMaster, campaign);
  await request(player, invites + "/join", { body: { token: invite.token } });
  await request(player, saves, { body: { character: { name: "Avery" } }, status: 201 });
  const { characters: [character] } = await request(player, campaign + "/characters");
  const { id: assignmentId } = await request(player, campaign + "/assignments", {
    body: { characterId: character.id }, status: 201,
  });
  const { id: template } = await request(seaMaster, "/pirate-system/npc-saves", {
    body: { npc: { name: "Guard" } }, status: 201,
  });
  const { npcs: [{ id: npcId }] } = await request(seaMaster, campaign + "/npcs", {
    body: { npcIds: ["private:" + template] }, status: 201,
  });
  const board = campaign + "/board";
  const { id: sceneId } = await request(seaMaster, board + "/scenes", { body: { name: "Pier" }, status: 201 });
  const scene = board + "/scenes/" + sceneId;
  const { id: otherScene } = await request(seaMaster, board + "/scenes", { body: { name: "Ship" }, status: 201 });
  await request(seaMaster, scene + "/activate", { body: {} });
  const makeToken = x => request(seaMaster, scene + "/tokens", {
    body: { link: { id: npcId, type: "npc" }, x, y: 0.5 }, status: 201,
  });
  const { id: tokenId } = await makeToken(0.25);
  const { id: sibling } = await makeToken(0.5);
  await request(seaMaster, scene + "/tokens/" + sibling + "/rename", { body: { label: "First Mate" } });
  const order = scene + "/turn-order";
  const add = (account, body, status = 201) => request(account, order, { body, status });
  await add(player, { title: "Storm", value: 6 }, 403);
  await add(player, { npcId, tokenId, value: 4 }, 404);
  const { id: guard } = await add(seaMaster, { npcId, tokenId, value: 4 });
  const { id: firstMate } = await add(seaMaster, { npcId, tokenId: sibling, value: 4 });
  const { id: avery } = await add(player, { assignmentId, value: 12 });
  assert.deepEqual(await add(player, { assignmentId, value: 14 }, 200), { id: avery });
  const { id: storm } = await add(seaMaster, { title: "Storm", value: 6 });
  const view = async () => (await request(player, board)).scenes[0].turnOrder;
  assert.deepEqual((await view()).entries.map(({ title, value }) => [title, value]),
    [["Avery", 14], ["Storm", 6], ["Guard", 4], ["First Mate", 4]]);
  assert.deepEqual((await view()).entries.map(({ tokenIds }) => tokenIds),
    [[], undefined, [tokenId, sibling], [tokenId, sibling]]);
  assert.equal((await view()).activeId, avery);
  const advance = (account, activeId, direction = 1, status = 200) =>
    request(account, order + "/advance", { body: { direction, activeId }, status });
  await advance(player, avery, 1, 403);
  assert.equal((await advance(seaMaster, avery)).activeId, storm);
  await advance(seaMaster, avery, 1, 409);
  assert.equal((await advance(seaMaster, storm)).activeId, guard);
  assert.equal((await advance(seaMaster, guard)).activeId, firstMate);
  assert.equal((await advance(seaMaster, firstMate)).activeId, avery);
  assert.equal((await advance(seaMaster, avery, -1)).activeId, firstMate);
  await request(player, order + "/" + firstMate, { method: "DELETE", status: 404 });
  await request(seaMaster, order + "/" + firstMate, { method: "DELETE" });
  assert.equal((await view()).activeId, avery);
  await request(player, order + "/" + avery, { method: "DELETE" });
  assert.equal((await view()).activeId, storm);
  const edit = (account, turn, body, status = 200) => request(account, order + "/" + turn, { body, status });
  await edit(player, storm, { position: 2 }, 403);
  await edit(seaMaster, storm, { position: 0 }, 400);
  await edit(seaMaster, storm, { position: 3 }, 400);
  await edit(seaMaster, storm, { position: 2 });
  assert.deepEqual((await view()).entries.map(({ id, value }) => [id, value]), [[guard, 4], [storm, 6]]);
  const { id: fog } = await add(seaMaster, { title: "Fog", value: 3 });
  assert.deepEqual((await view()).entries.map(entry => entry.id), [guard, storm, fog]);
  await edit(seaMaster, fog, { value: 12 });
  assert.deepEqual((await view()).entries.map(({ id, value }) => [id, value]), [[fog, 12], [guard, 4], [storm, 6]]);
  assert.equal((await view()).activeId, storm);
  assert.deepEqual((await request(seaMaster, board)).scenes.find(scene => scene.id === otherScene).turnOrder,
    { activeId: null, entries: [] });
  await request(seaMaster, scene + "/lighting/walls", {
    body: { a: { x: 0.375, y: 0 }, b: { x: 0.375, y: 1 } }, status: 201,
  });
  await request(seaMaster, scene + "/tokens/" + tokenId + "/vision", {
    body: { playerId: player.username.toLowerCase(), canSee: true },
  });
  await request(seaMaster, scene + "/lighting", { body: { enabled: true } });
  assert.deepEqual((await view()).entries.find(entry => entry.id === guard).tokenIds, [tokenId]);
  await stop();
  await start();
  assert.equal((await view()).activeId, storm);
  assert.deepEqual((await view()).entries.map(entry => entry.id), [fog, guard, storm]);
  assert.equal((await advance(seaMaster, storm)).activeId, fog);
});

test("shared measurements are scoped to their audience and accessible scene", { timeout: 10_000 }, async t => {
  const { request, fetchAs } = await fixture(t);
  const { id } = await request(seaMaster, campaigns, { body: { name: "Ruler Fleet" }, status: 201 });
  const campaign = campaigns + "/" + id;
  const board = campaign + "/board";
  const { invite } = await request(seaMaster, campaign);
  for (const account of [player, visitor]) {
    await request(account, invites + "/join", { body: { token: invite.token } });
  }
  const { id: sceneId } = await request(seaMaster, board + "/scenes", { body: { name: "Harbor" }, status: 201 });
  const { id: inactive } = await request(seaMaster, board + "/scenes", { body: { name: "Ship" }, status: 201 });
  await request(seaMaster, board + "/scenes/" + sceneId + "/activate", { body: {} });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 7500);
  const path = board + "/measurement";
  const points = [{ x: 0.25, y: 0.5 }, { x: 0.75, y: 0.75 }];
  const ruler = { sceneId, points, name: player.username };
  let reader;
  try {
    const stream = await fetchAs(seaMaster, board + "/events", { signal: controller.signal });
    reader = stream.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";
    async function nextEvent() {
      while (!buffer.includes("\n\n")) {
        const chunk = await reader.read();
        assert.equal(chunk.done, false);
        buffer += chunk.value;
      }
      const end = buffer.indexOf("\n\n");
      const message = JSON.parse(buffer.slice(6, end));
      buffer = buffer.slice(end + 2);
      return message;
    }
    assert.equal((await nextEvent()).activeSceneId, sceneId);
    await request(player, path, { body: { sceneId, audience: "sea-master", points } });
    assert.deepEqual(await nextEvent(), { measurements: [ruler] });
    assert.deepEqual((await request(visitor, board)).measurements, []);
    assert.deepEqual((await request(player, board)).measurements, []);

    await request(player, path, { body: { sceneId, audience: "everyone", points } });
    assert.deepEqual((await request(visitor, board)).measurements, [ruler]);
    await request(player, path, { body: { sceneId: inactive, audience: "everyone", points }, status: 404 });
    await request(player, path, { body: { sceneId, audience: "you", points }, status: 400 });
    await request(player, path, { body: { sceneId, audience: "everyone", points: [{ x: 2, y: 0 }] }, status: 400 });
    const circle = { ...ruler, shape: "circle", origin: "center" };
    await request(player, path, { body: { ...circle, audience: "sea-master" } });
    assert.deepEqual(await nextEvent(), { measurements: [circle] });
    assert.deepEqual((await request(visitor, board)).measurements, []);
    await request(player, path, { body: {
      sceneId, audience: "everyone", points: [...points, points[0]], shape: "square", origin: "edge",
    }, status: 400 });
    const square = { ...ruler, shape: "square", origin: "edge" };
    await request(player, path, { body: { ...square, audience: "everyone" } });
    assert.deepEqual(await nextEvent(), { measurements: [square] });
    assert.deepEqual((await request(visitor, board)).measurements, [square]);
    await request(player, path, { body: { points: [] } });
    assert.deepEqual(await nextEvent(), { measurements: [] });
    assert.deepEqual((await request(visitor, board)).measurements, []);
  } finally {
    clearTimeout(timer);
    controller.abort();
    await reader?.cancel().catch(() => {});
  }
});

test("board pings broadcast only to campaign members with access to the scene", { timeout: 10_000 }, async t => {
  const { request, fetchAs } = await fixture(t);
  const { id } = await request(seaMaster, campaigns, { body: { name: "Ping Fleet" }, status: 201 });
  const campaign = campaigns + "/" + id;
  const { invite } = await request(seaMaster, campaign);
  await request(player, invites + "/join", { body: { token: invite.token } });
  const board = campaign + "/board";
  const { id: pier } = await request(seaMaster, board + "/scenes", { body: { name: "Pier" }, status: 201 });
  const { id: ship } = await request(seaMaster, board + "/scenes", { body: { name: "Ship" }, status: 201 });
  const scene = id => board + "/scenes/" + id;
  const send = (account, id, body, status = 201) => request(account, scene(id) + "/ping", { body, status });
  await request(seaMaster, scene(pier) + "/activate", { body: {} });
  const { activeRevision } = await request(player, board);
  const point = { x: 0.35, y: 0.65 };
  await send(visitor, pier, point, 404);
  await send(player, ship, { ...point, activeRevision }, 404);
  await send(player, pier, { ...point, activeRevision: "stale" }, 409);
  await send(player, pier, { ...point, x: 2, activeRevision }, 400);

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 7500);
  async function subscribe(account) {
    const stream = await fetchAs(account, board + "/events", { signal: controller.signal });
    const reader = stream.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";
    return async () => {
      while (!buffer.includes("\n\n")) {
        const chunk = await reader.read();
        assert.equal(chunk.done, false);
        buffer += chunk.value;
      }
      const end = buffer.indexOf("\n\n");
      const event = JSON.parse(buffer.slice(6, end));
      buffer = buffer.slice(end + 2);
      return event;
    };
  }
  try {
    const gmEvent = await subscribe(seaMaster);
    const playerEvent = await subscribe(player);
    assert.equal((await gmEvent()).activeSceneId, pier);
    assert.equal((await playerEvent()).activeSceneId, pier);
    assert.deepEqual(await gmEvent(), { activeAccounts: [
      { id: seaMaster.username.toLowerCase(), name: seaMaster.username, isSeaMaster: true },
      { id: player.username.toLowerCase(), name: player.username, isSeaMaster: false },
    ] });
    await send(player, pier, { ...point, activeRevision });
    assert.deepEqual(await gmEvent(), { ping: { sceneId: pier, ...point } });
    assert.deepEqual(await playerEvent(), { ping: { sceneId: pier, ...point } });
    await send(seaMaster, ship, point);
    assert.deepEqual(await gmEvent(), { ping: { sceneId: ship, ...point } });
    await send(seaMaster, pier, point);
    assert.deepEqual(await playerEvent(), { ping: { sceneId: pier, ...point } });
    assert.equal((await request(player, board)).ping, undefined);
  } finally {
    clearTimeout(timeout);
    controller.abort();
  }
});

test("kept measurements survive new previews and can be deleted individually by their creator", async t => {
  const { request, stop, start } = await fixture(t);
  const { id } = await request(seaMaster, campaigns, { body: { name: "Kept Rulers" }, status: 201 });
  const campaign = campaigns + "/" + id;
  const board = campaign + "/board";
  const path = board + "/measurement";
  const { invite } = await request(seaMaster, campaign);
  for (const account of [player, visitor]) {
    await request(account, invites + "/join", { body: { token: invite.token } });
  }
  const { id: sceneId } = await request(seaMaster, board + "/scenes", { body: { name: "Harbor" }, status: 201 });
  const { id: ship } = await request(seaMaster, board + "/scenes", { body: { name: "Ship" }, status: 201 });
  const activate = scene => request(seaMaster, board + "/scenes/" + scene + "/activate", { body: {} });
  await activate(sceneId);
  const points = [{ x: 0.25, y: 0.5 }, { x: 0.75, y: 0.75 }];
  const keep = audience => request(player, path, { body: { sceneId, points, audience, retain: true }, status: 201 });
  const { id: everyone } = await keep("everyone");
  const { id: gm } = await keep("sea-master");
  const { id: privateId } = await keep("you");
  await request(player, path, { body: { sceneId, points, audience: "everyone" } });
  await request(player, path, { body: { points: [] } });
  const visible = async account => (await request(account, board)).measurements.map(({ id, canDelete }) => [id, canDelete]);
  assert.deepEqual(await visible(player), [[everyone, true], [gm, true], [privateId, true]]);
  assert.deepEqual(await visible(visitor), [[everyone, false]]);
  assert.deepEqual(await visible(seaMaster), [[everyone, false], [gm, false]]);
  await activate(ship);
  assert.deepEqual(await visible(player), []);
  await activate(sceneId);
  await stop();
  await start();
  assert.deepEqual(await visible(player), [[everyone, true], [gm, true], [privateId, true]]);
  await request(visitor, path + "/" + everyone, { method: "DELETE", status: 404 });
  await request(player, path + "/" + everyone, { method: "DELETE" });
  assert.deepEqual(await visible(player), [[gm, true], [privateId, true]]);
  assert.deepEqual(await visible(visitor), []);
});

test("Sea Master pieces stay private and retain their state when moved between layers", async t => {
  const { request, fetchAs, stop, start } = await fixture(t);
  const { id } = await request(seaMaster, campaigns, { body: { name: "Private layer" }, status: 201 });
  const campaign = campaigns + "/" + id;
  const board = campaign + "/board";
  const { invite } = await request(seaMaster, campaign);
  await request(player, invites + "/join", { body: { token: invite.token } });
  const { id: sceneId } = await request(seaMaster, board + "/scenes", { body: { name: "Hold" }, status: 201 });
  const scene = board + "/scenes/" + sceneId;
  await request(seaMaster, scene + "/activate", { body: {} });
  await request(seaMaster, scene + "/lighting", { body: { enabled: true } });
  await request(player, saves, { body: { character: { name: "Avery" } }, status: 201 });
  const { characters: [character] } = await request(player, campaign + "/characters");
  const { id: assignment } = await request(player, campaign + "/assignments", { body: { characterId: character.id }, status: 201 });
  const { activeRevision } = await request(player, board);
  const read = async account => (await request(account, board)).scenes[0];
  const link = { type: "character", id: assignment };
  const tokenDraft = { x: 0.5, y: 0.5, link, activeRevision };
  await request(player, scene + "/tokens", { body: { ...tokenDraft, layer: "sea-master" }, status: 403 });
  const { id: tokenId } = await request(player, scene + "/tokens", { body: tokenDraft, status: 201 });
  const token = scene + "/tokens/" + tokenId;
  await request(player, token + "/light", { body: { radius: 6, activeRevision } });
  assert.equal((await read(player)).lighting.tokenLights[0].tokenId, tokenId);
  const [{ revision }] = (await read(seaMaster)).tokens;
  await request(player, token + "/layer", { body: { layer: "sea-master", revision }, status: 403 });
  const hidden = await request(seaMaster, token + "/layer", { body: { layer: "sea-master", revision } });
  await request(seaMaster, token + "/layer", { body: { layer: "map", revision }, status: 409 });
  await request(player, token + "/image", { status: 404 });
  await request(player, token + "/move", { body: { x: 0.2, y: 0.2, revision: hidden.revision, activeRevision }, status: 404 });
  const hiddenFromPlayer = await read(player);
  assert.deepEqual([hiddenFromPlayer.tokens, hiddenFromPlayer.carriedTokens,
    hiddenFromPlayer.lighting.visionSources, hiddenFromPlayer.lighting.tokenLights], [[], [], [], []]);

  const imageRoot = scene + "/map-images";
  const imageUpload = await fetchAs(seaMaster, imageRoot + "/sea-master", {
    method: "POST",
    headers: { "Content-Type": "image/png", "X-Compendium-Filename": "Hidden.png" },
    body: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jkKAAAAAASUVORK5CYII=", "base64"),
  });
  assert.equal(imageUpload.status, 201);
  const { id: imageId } = await imageUpload.json();
  const image = imageRoot + "/" + imageId;
  await request(player, image + "/content", { status: 404 });
  assert.deepEqual((await read(player)).mapImages, []);

  const textDraft = { kind: "text", text: "Secret note", points: [{ x: 0.2, y: 0.2 }], color: "#ffffff", fontSize: 26, layer: "sea-master" };
  await request(player, scene + "/drawings", { body: { ...textDraft, activeRevision }, status: 403 });
  const text = await request(seaMaster, scene + "/drawings", { body: textDraft, status: 201 });
  const textPath = scene + "/drawings/" + text.id;
  await request(player, textPath, { body: { text: "Changed", revision: text.revision, activeRevision }, status: 403 });
  assert.deepEqual((await read(player)).drawings, []);
  assert.equal((await fetchAs(seaMaster, image + "/content")).status, 200);

  const opacity = scene + "/sea-master-opacity";
  await request(player, opacity, { body: { opacity: 25 }, status: 403 });
  await request(seaMaster, opacity, { body: { opacity: 101 }, status: 400 });
  await request(seaMaster, opacity, { body: { opacity: 25 } });
  await stop();
  await start();
  const gmScene = await read(seaMaster);
  assert.equal(gmScene.seaMasterOpacity, 25);
  assert.equal((await read(player)).seaMasterOpacity, undefined);
  assert.deepEqual(gmScene.tokens[0].link, link);
  assert.equal(gmScene.mapImages[0].layer, "sea-master");
  assert.equal(gmScene.drawings[0].text, "Secret note");

  const movedToken = await request(seaMaster, token + "/layer", { body: { layer: "map", revision: hidden.revision } });
  await request(seaMaster, image + "/layer", { body: { layer: "tokens", revision: gmScene.mapImages[0].revision } });
  await request(seaMaster, textPath + "/layer", { body: { layer: "map", revision: text.revision } });
  const publicScene = await read(player);
  assert.equal(publicScene.tokens[0].layer, "map");
  assert.equal(publicScene.tokens[0].canMove, false);
  assert.equal(publicScene.mapImages[0].layer, "tokens");
  assert.equal(publicScene.drawings[0].layer, "map");
  assert.equal(publicScene.drawings[0].text, "Secret note");
  assert.equal((await fetchAs(player, image + "/content")).status, 200);
  await request(seaMaster, token + "/layer", { body: { layer: "tokens", revision: movedToken.revision } });
  const restored = await read(player);
  assert.equal(restored.tokens[0].canMove, true);
  assert.equal(restored.lighting.tokenLights[0].tokenId, tokenId);
  await request(seaMaster, image + "/order", { body: { direction: "front" } });
  await request(seaMaster, token + "/order", { body: { direction: "front" } });
  const stacked = await read(seaMaster);
  assert.ok(stacked.tokens[0].stackOrder > stacked.mapImages[0].stackOrder);
});

test("the Sea Master can reuse cloud images across scenes without sharing the image library", async t => {
  const { request, fetchAs, stop, start } = await fixture(t);
  const { id } = await request(seaMaster, campaigns, { body: { name: "Image Library" }, status: 201 });
  const campaign = campaigns + "/" + id;
  const board = campaign + "/board";
  const library = board + "/images";
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jkKAAAAAASUVORK5CYII=", "base64");
  const upload = (account, body) => fetchAs(account, library, {
    method: "POST", body, headers: { "Content-Type": "image/png", "X-Compendium-Filename": "Crow%27s%20Nest.png" },
  });
  const { invite } = await request(seaMaster, campaign);
  await request(player, invites + "/join", { body: { token: invite.token } });
  assert.equal((await upload(player, png)).status, 403);
  assert.equal((await upload(seaMaster, Buffer.from("wrong format"))).status, 415);
  const uploaded = await upload(seaMaster, png);
  assert.equal(uploaded.status, 201);
  const asset = await uploaded.json();
  assert.equal(asset.label, "Crow's Nest");
  const content = library + "/" + asset.id + "/content";
  assert.deepEqual((await request(seaMaster, board)).images, [asset]);
  assert.equal((await request(player, board)).images, undefined);
  await request(player, content, { status: 403 });
  assert.deepEqual(Buffer.from(await (await fetchAs(seaMaster, content)).arrayBuffer()), png);

  const scenes = board + "/scenes";
  const { id: deck } = await request(seaMaster, scenes, { body: { name: "Deck" }, status: 201 });
  const { id: shore } = await request(seaMaster, scenes, { body: { name: "Shore" }, status: 201 });
  const scene = scenes + "/" + deck;
  const place = scene + "/map-images/place";
  await request(seaMaster, scene + "/activate", { body: {} });
  await request(seaMaster, scene + "/grid", { body: { enabled: true, columns: 10, rows: 10 } });
  const placement = { imageId: asset.id, x: 0.2, y: 0.3, layer: "tokens" };
  await request(player, place, { body: placement, status: 403 });
  await request(seaMaster, place, { body: { ...placement, layer: "lighting" }, status: 400 });
  const tokenArt = await request(seaMaster, place, { body: placement, status: 201 });
  const mapArt = await request(seaMaster, place, { body: { ...placement, layer: "map" }, status: 201 });
  const secretArt = await request(seaMaster, place, { body: { ...placement, layer: "sea-master" }, status: 201 });
  assert.equal(new Set([tokenArt.id, mapArt.id, secretArt.id]).size, 3);
  const { scenes: [visible] } = await request(player, board);
  assert.deepEqual(visible.tokens, []);
  assert.deepEqual(visible.mapImages.map(piece => [piece.id, piece.layer]), [[tokenArt.id, "tokens"], [mapArt.id, undefined]]);
  assert.equal(visible.mapImages[0].width, 0.1);
  const pieceContent = subject => scene + "/map-images/" + subject.id + "/content";
  assert.deepEqual(Buffer.from(await (await fetchAs(player, pieceContent(tokenArt))).arrayBuffer()), png);
  await request(player, pieceContent(secretArt), { status: 404 });
  await request(seaMaster, scene + "/background/from-library", { body: { imageId: asset.id } });
  const { scenes: [withBackground] } = await request(player, board);
  assert.deepEqual(Buffer.from(await (await fetchAs(player, scene + "/background/" + withBackground.background)).arrayBuffer()), png);

  for (const piece of [tokenArt, mapArt, secretArt]) {
    await request(seaMaster, scene + "/map-images/" + piece.id, { method: "DELETE" });
  }
  await request(seaMaster, scene + "/background", { method: "DELETE" });
  await stop();
  await start();
  assert.deepEqual((await request(seaMaster, board)).images, [asset]);
  const reused = await request(seaMaster, scenes + "/" + shore + "/map-images/place", { body: { ...placement, layer: "map" }, status: 201 });
  assert.deepEqual(Buffer.from(await (await fetchAs(seaMaster, scenes + "/" + shore + "/map-images/" + reused.id + "/content")).arrayBuffer()), png);
});

test("map images are separate movable pieces with scene-scoped access", async t => {
  const { request, fetchAs, stop, start } = await fixture(t);
  const { id } = await request(seaMaster, campaigns, { body: { name: "Map layers" }, status: 201 });
  const campaign = campaigns + "/" + id;
  const board = campaign + "/board";
  const { invite } = await request(seaMaster, campaign);
  await request(player, invites + "/join", { body: { token: invite.token } });
  const { id: scene } = await request(seaMaster, board + "/scenes", { body: { name: "Pier" }, status: 201 });
  const images = board + "/scenes/" + scene + "/map-images";
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jkKAAAAAASUVORK5CYII=", "base64");
  const upload = (account, path, name) => fetchAs(account, path, {
    method: "POST", body: png, headers: { "Content-Type": "image/png", "X-Compendium-Filename": name },
  });
  const first = await upload(seaMaster, images, "Pier%20Boards.png");
  assert.equal(first.status, 201);
  const { id: pier } = await first.json();
  const second = await upload(seaMaster, images, "Crates.png");
  assert.equal(second.status, 201);
  const { id: crates } = await second.json();
  const background = await upload(seaMaster, board + "/scenes/" + scene + "/background", "Water.png");
  assert.equal(background.status, 200);
  const content = images + "/" + pier + "/content";
  await request(player, content, { status: 404 });
  await request(seaMaster, board + "/scenes/" + scene + "/activate", { body: {} });
  const { scenes: [asPlayer] } = await request(player, board);
  assert.deepEqual(asPlayer.mapImages.map(piece => [piece.id, piece.label, piece.canMove]), [
    [pier, "Pier Boards", false], [crates, "Crates", false],
  ]);
  const image = await fetchAs(player, content);
  assert.equal(image.headers.get("content-type"), "image/png");
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), png);
  await request(visitor, content, { status: 404 });
  assert.equal((await upload(player, images, "Unauthorized.png")).status, 403);
  const move = { x: 0.2, y: 0.7, revision: asPlayer.mapImages[0].revision };
  const piece = images + "/" + pier;
  await request(player, piece + "/move", { body: move, status: 403 });
  await request(player, piece + "/transform", { body: { rotation: 90, revision: move.revision }, status: 403 });
  await request(player, piece, { method: "DELETE", status: 403 });
  const moved = await request(seaMaster, piece + "/move", { body: move });
  await request(seaMaster, piece + "/move", { body: move, status: 409 });
  await request(seaMaster, piece + "/resize", { body: { width: 1.2, revision: moved.revision }, status: 400 });
  const resized = await request(seaMaster, piece + "/resize", { body: { width: 0.53, revision: moved.revision } });
  await request(seaMaster, piece + "/transform", { body: { width: 0.01, revision: resized.revision }, status: 400 });
  await request(seaMaster, piece + "/transform", { body: { width: 0.61, rotation: -90, revision: resized.revision } });
  await request(seaMaster, piece + "/transform", { body: { rotation: 180, revision: resized.revision }, status: 409 });
  await stop();
  await start();
  const { scenes: [reloaded] } = await request(player, board);
  assert.deepEqual(reloaded.mapImages.map(({ x, y, width, rotation }) => [x, y, width, rotation]),
    [[0.2, 0.7, 0.61, 270], [0.525, 0.525, 0.3, 0]]);
  assert.equal(reloaded.background, asPlayer.background);
  await request(seaMaster, piece, { method: "DELETE" });
  await request(player, content, { status: 404 });
  assert.deepEqual((await request(player, board)).scenes[0].mapImages.map(item => item.id), [crates]);
});

test("token artwork can be set by the Sea Master and granted controllers", async t => {
  const { request, fetchAs, stateFile, stop, start } = await fixture(t);
  const { id } = await request(seaMaster, campaigns, { body: { name: "Artwork" }, status: 201 });
  const campaign = campaigns + "/" + id;
  const board = campaign + "/board";
  const { invite } = await request(seaMaster, campaign);
  await request(player, invites + "/join", { body: { token: invite.token } });
  const { id: scene } = await request(seaMaster, board + "/scenes", { body: { name: "Pier" }, status: 201 });
  const tokens = board + "/scenes/" + scene + "/tokens";
  const { id: token } = await request(seaMaster, tokens, { body: { label: "Crew", x: 0.5, y: 0.5 }, status: 201 });
  const imagePath = tokens + "/" + token + "/image";
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jkKAAAAAASUVORK5CYII=", "base64");
  const upload = (who, name, bytes = png) => fetchAs(who, imagePath, {
    method: "POST", body: bytes, headers: { "Content-Type": "image/png", "X-Compendium-Filename": name },
  });
  const readToken = async account => (await request(account, board)).scenes[0].tokens[0];
  const { revision } = await readToken(seaMaster);
  assert.equal((await upload(seaMaster, "first.png", Buffer.from("bad image"))).status, 415);
  const first = await upload(seaMaster, "first.png");
  assert.equal(first.status, 200);
  const { image: firstAsset } = await first.json();
  await request(player, imagePath, { status: 404 });
  await request(seaMaster, board + "/scenes/" + scene + "/activate", { body: {} });
  const visible = await fetchAs(player, imagePath);
  assert.deepEqual(Buffer.from(await visible.arrayBuffer()), png);
  assert.equal((await upload(player, "denied.png")).status, 403);
  await request(visitor, imagePath, { status: 404 });
  const control = canMove => request(seaMaster, tokens + "/" + token + "/control", {
    body: { playerId: player.username.toLowerCase(), canMove },
  });
  await control(true);
  const replacement = await upload(player, "replacement.png");
  assert.equal(replacement.status, 200);
  const { image: replacementAsset } = await replacement.json();
  assert.notEqual(firstAsset, replacementAsset);
  await assert.rejects(readFile(new URL("board-images/" + firstAsset, stateFile)), { code: "ENOENT" });
  assert.equal((await readToken(player)).revision, revision);
  const { activeRevision } = await request(player, board);
  const transform = tokens + "/" + token + "/transform";
  const edits = { revision, activeRevision, width: 0.09, rotation: 72, x: 0.52, y: 0.48 };
  await request(player, transform, { body: { ...edits, activeRevision: "previous-scene" }, status: 409 });
  await request(player, transform, { body: edits });
  const edited = await readToken(seaMaster);
  assert.deepEqual([edited.width, edited.rotation, edited.x, edited.y], [0.09, 72, 0.52, 0.48]);
  await stop();
  await start();
  assert.equal((await readToken(player)).image, replacementAsset);
  await control(false);
  await request(player, transform, { body: { rotation: 90, activeRevision, revision: edited.revision }, status: 403 });
  await request(player, imagePath, { method: "DELETE", status: 403 });
  await request(seaMaster, imagePath, { method: "DELETE" });
  assert.equal((await readToken(player)).image, null);
  await request(player, imagePath, { status: 404 });
  await assert.rejects(readFile(new URL("board-images/" + replacementAsset, stateFile)), { code: "ENOENT" });
});

test("the token roster uses sheet permissions, names, and artwork", async t => {
  const { request, fetchAs, stop, start } = await fixture(t);
  const master = { ...seaMaster, role: "owner" };
  const { id } = await request(master, campaigns, { body: { name: "Portrait Fleet" }, status: 201 });
  const campaign = campaigns + "/" + id;
  const { invite } = await request(master, campaign);
  for (const account of [player, visitor]) await request(account, invites + "/join", { body: { token: invite.token } });
  const { slot } = await request(player, saves, { body: { character: { name: "Avery" } }, status: 201 });
  const save = saves + "/" + slot;
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jkKAAAAAASUVORK5CYII=", "base64");
  async function upload(account, path, status = 200) {
    const response = await fetchAs(account, path, {
      method: "POST", body: png, headers: { "Content-Type": "image/png", "X-Compendium-Filename": "Portrait.png" },
    });
    const data = await response.json();
    assert.equal(response.status, status, JSON.stringify(data));
    return data.image;
  }
  const characterImage = await upload(player, save + "/token-artwork");
  await request(player, save, { body: { character: { name: "Captain Avery" } } });
  const { characters: [character] } = await request(player, campaign + "/characters");
  const sheet = await request(player, campaign + "/assignments", { body: { characterId: character.id }, status: 201 });
  const characterPath = campaign + "/assignments/" + sheet.id;
  const characterArtwork = characterPath + "/token-artwork";
  assert.equal((await request(master, characterArtwork)).image, characterImage);
  await request(visitor, characterArtwork, { status: 404 });
  await request(visitor, characterArtwork + "/content", { status: 404 });

  const { npcs: [template] } = await request(master, campaign + "/npc-library");
  const libraryArtwork = "/pirate-system/npc-compendium/token-artwork/" + encodeURIComponent(template.id);
  await upload(player, libraryArtwork, 403);
  const templateImage = await upload(master, libraryArtwork);
  const { npcs: [npc] } = await request(master, campaign + "/npcs", { body: { npcIds: [template.id] }, status: 201 });
  const npcPath = campaign + "/npcs/" + npc.id;
  const npcArtwork = npcPath + "/token-artwork";
  assert.equal((await request(master, npcArtwork)).image, templateImage);

  const board = campaign + "/board";
  const { id: scene } = await request(master, board + "/scenes", { body: { name: "Dock" }, status: 201 });
  const scenePath = board + "/scenes/" + scene;
  await request(master, scenePath + "/activate", { body: {} });
  const getRoster = async account => (await request(account, board)).sheets;
  assert.deepEqual(await getRoster(master), [
    { id: sheet.id, type: "character", name: "Captain Avery", image: characterImage, folderId: null, canPlace: true },
    { id: npc.id, type: "npc", name: template.name, image: templateImage, folderId: null, canPlace: true },
  ]);
  assert.deepEqual((await getRoster(player)).map(item => item.id), [sheet.id]);
  assert.deepEqual(await getRoster(visitor), []);

  const tokens = scenePath + "/tokens";
  const drop = (type, id, label) => request(master, tokens, {
    body: { link: { type, id }, label, x: 0.42, y: 0.63 }, status: 201,
  });
  const first = await drop("character", sheet.id, "Manual label");
  await drop("character", sheet.id);
  const third = await drop("npc", npc.id);
  const readTokens = async account => (await request(account, board)).scenes[0].tokens;
  assert.deepEqual((await readTokens(visitor)).map(({ label, image, link }) => [label, image, link]), [
    ["Captain Avery", characterImage, undefined], ["Captain Avery", characterImage, undefined],
    [template.name, templateImage, undefined],
  ]);
  const image = await fetchAs(visitor, tokens + "/" + first.id + "/image");
  assert.equal(image.headers.get("content-type"), "image/png");
  assert.deepEqual(Buffer.from(await image.arrayBuffer()), png);

  const grant = (path, access) => request(master, path + "/permissions", {
    body: { playerId: player.username.toLowerCase(), access },
  });
  await grant(npcPath, "view");
  assert.equal((await getRoster(player)).at(-1).image, templateImage);
  await upload(player, npcArtwork, 403);
  await grant(npcPath, "edit");
  const npcImage = await upload(player, npcArtwork);
  assert.notEqual(npcImage, templateImage);
  assert.equal((await readTokens(player)).at(-1).image, npcImage);
  assert.equal((await request(master, libraryArtwork)).image, templateImage);

  const { etag } = await request(master, characterPath);
  await request(master, characterPath, { body: { character: { name: "Admiral Avery" } }, ifMatch: etag });
  const replacement = await upload(master, characterArtwork);
  await stop();
  await start();
  assert.deepEqual((await readTokens(master)).slice(0, 2).map(({ label, image }) => [label, image]), [
    ["Admiral Avery", replacement], ["Admiral Avery", replacement],
  ]);
  await request(master, tokens + "/" + first.id, { method: "DELETE" });
  assert.equal((await fetchAs(player, characterArtwork + "/content")).status, 200);
  await request(player, npcArtwork, { method: "DELETE" });
  await request(visitor, tokens + "/" + third.id + "/image", { status: 404 });
  assert.equal((await request(master, libraryArtwork)).image, templateImage);
  const { activeRevision } = await request(player, board);
  const placement = { x: 0.4, y: 0.7, link: { type: "character", id: sheet.id }, activeRevision };
  await request(visitor, tokens, { body: placement, status: 403 });
  assert.equal((await getRoster(player)).find(item => item.id === npc.id).canPlace, false);
  await request(player, tokens, { body: { ...placement, link: { type: "npc", id: npc.id } }, status: 403 });
  await request(player, tokens, { body: { ...placement, activeRevision: "outdated" }, status: 409 });
  const playerToken = await request(player, tokens, { body: placement, status: 201 });
  const placed = (await readTokens(player)).find(item => item.id === playerToken.id);
  assert.equal(placed.canMove, true);
  assert.equal(placed.image, replacement);
  assert.equal((await readTokens(visitor)).find(item => item.id === placed.id).canMove, false);
  await request(player, tokens + "/" + placed.id + "/transform", {
    body: { rotation: 45, revision: placed.revision, activeRevision },
  });
  await request(player, tokens + "/" + placed.id, { method: "DELETE", status: 403 });
});

test("private NPC saves and images are account scoped and optionally copied into campaigns", async t => {
  const { request, fetchAs, stateFile, stop, start } = await fixture(t);
  const saves = "/pirate-system/npc-saves";
  const npc = {
    name: "Private Pearl", npcType: "Human", difficulty: "2", stats: { Brawn: 6 }, sideStats: { Health: 20 },
    speed: { normalMove: 3, dashMove: 9 }, selectedArmorName: "Coat", selectedShieldName: "Buckler",
    selectedWeaponNames: ["Cutlass"], selectedActionAbilityNames: ["Parry"], selectedPassiveAbilityNames: ["Steady"],
  };
  const saved = await request(seaMaster, saves, { body: { npc }, status: 201 });
  const path = saves + "/" + saved.id;
  const artwork = path + "/token-artwork";
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jkKAAAAAASUVORK5CYII=", "base64");
  async function upload(account, path) {
    const response = await fetchAs(account, path, {
      method: "POST", headers: { "Content-Type": "image/png", "X-Compendium-Filename": "Pearl.png" }, body: png,
    });
    return { status: response.status, ...(await response.json()) };
  }
  assert.deepEqual((await request(seaMaster, saves)).npcs, [{ id: saved.id, ...npc }]);
  assert.deepEqual((await request(player, saves)).npcs, []);
  await request(player, path, { status: 404 });
  await request(player, path, { body: { npc }, ifMatch: saved.etag, status: 404 });
  assert.equal((await upload(player, artwork)).status, 404);
  const image = await upload(seaMaster, artwork);
  assert.equal(image.status, 200);
  assert.equal((await fetchAs(player, artwork + "/content")).status, 404);
  assert.deepEqual(Buffer.from(await (await fetchAs(seaMaster, artwork + "/content")).arrayBuffer()), png);
  assert(!(await request(player, "/pirate-system/npc-compendium/data")).npcs.some(entry => entry.name === npc.name));
  const updated = await request(seaMaster, path, {
    body: { npc: { ...npc, name: "Renamed Pearl" } }, ifMatch: saved.etag,
  });
  await request(seaMaster, path, { body: { npc }, ifMatch: saved.etag, status: 412 });
  assert.equal((await request(seaMaster, artwork)).image, image.image);
  await stop();
  await start();
  assert.equal((await request(seaMaster, path)).npc.name, "Renamed Pearl");

  const privateKey = "private:" + saved.id;
  const foreign = await request(player, campaigns, { body: { name: "Another Fleet" }, status: 201 });
  const otherCampaign = campaigns + "/" + foreign.id;
  assert(!(await request(player, otherCampaign + "/npc-library")).npcs.some(entry => entry.id === privateKey));
  await request(player, otherCampaign + "/npcs", { body: { npcIds: [privateKey] }, status: 404 });
  const own = await request(seaMaster, campaigns, { body: { name: "Pearl Fleet" }, status: 201 });
  const campaign = campaigns + "/" + own.id;
  const choice = (await request(seaMaster, campaign + "/npc-library")).npcs.find(entry => entry.id === privateKey);
  assert.deepEqual([choice.name, choice.source, choice.assigned], ["Renamed Pearl", "private", false]);
  const { npcs: [assigned] } = await request(seaMaster, campaign + "/npcs", { body: { npcIds: [privateKey] }, status: 201 });
  const sheet = campaign + "/npcs/" + assigned.id;
  const scene = await request(seaMaster, campaign + "/board/scenes", { body: { name: "Dock" }, status: 201 });
  const token = await request(seaMaster, campaign + "/board/scenes/" + scene.id + "/tokens", {
    body: { x: 0.5, y: 0.5, link: { type: "npc", id: assigned.id } }, status: 201,
  });
  const content = campaign + "/board/scenes/" + scene.id + "/tokens/" + token.id + "/image";
  assert.equal((await fetchAs(seaMaster, content)).status, 200);

  const replacement = await upload(seaMaster, artwork);
  assert.equal(replacement.status, 200);
  assert.notEqual(replacement.image, image.image);
  assert.equal((await request(seaMaster, sheet + "/token-artwork")).image, image.image);
  await request(seaMaster, path, { method: "DELETE", ifMatch: updated.etag });
  await request(seaMaster, path, { status: 404 });
  assert.equal((await fetchAs(seaMaster, content)).status, 200);
  await assert.rejects(readFile(new URL("board-images/" + replacement.image, stateFile)), { code: "ENOENT" });
  await request(seaMaster, sheet, { method: "DELETE" });
  await assert.rejects(readFile(new URL("board-images/" + image.image, stateFile)), { code: "ENOENT" });
});

test("the Sea Master can rename and copy a token without changing its linked sheet", async t => {
  const { request, fetchAs } = await fixture(t);
  const { id } = await request(seaMaster, campaigns, { body: { name: "Token Actions" }, status: 201 });
  const campaign = campaigns + "/" + id;
  const { invite } = await request(seaMaster, campaign);
  await request(player, invites + "/join", { body: { token: invite.token } });
  await request(player, saves, { body: { character: { name: "Avery" } }, status: 201 });
  const { characters: [character] } = await request(player, campaign + "/characters");
  const sheet = await request(player, campaign + "/assignments", { body: { characterId: character.id }, status: 201 });
  const board = campaign + "/board";
  const { id: scene } = await request(seaMaster, board + "/scenes", { body: { name: "Pier" }, status: 201 });
  const path = board + "/scenes/" + scene;
  await request(seaMaster, path + "/activate", { body: {} });
  await request(seaMaster, path + "/grid", { body: { enabled: true, columns: 10, rows: 8 } });
  const { id: token } = await request(seaMaster, path + "/tokens", {
    body: { x: 0.25, y: 0.25, link: { type: "character", id: sheet.id } }, status: 201,
  });
  const tokenPath = path + "/tokens/" + token;
  await request(player, tokenPath + "/rename", { body: { label: "Diver" }, status: 403 });
  await request(player, tokenPath + "/copy", { body: {}, status: 403 });
  await request(seaMaster, tokenPath + "/rename", { body: { label: "  Diver  " } });
  assert.equal((await request(player, board)).scenes[0].tokens[0].label, "Diver");
  assert.equal((await request(player, campaign + "/assignments/" + sheet.id)).character.name, "Avery");
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jkKAAAAAASUVORK5CYII=", "base64");
  const uploaded = await fetchAs(seaMaster, tokenPath + "/image", {
    method: "POST", headers: { "Content-Type": "image/png", "X-Compendium-Filename": "Diver.png" }, body: png,
  });
  assert.equal(uploaded.status, 200);
  const { id: copyId } = await request(seaMaster, tokenPath + "/copy", { body: {}, status: 201 });
  const [original, copy] = (await request(seaMaster, board)).scenes[0].tokens;
  assert.deepEqual([copy.id, copy.label, copy.width, copy.height, copy.image, copy.link], [
    copyId, original.label, original.width, original.height, original.image, original.link,
  ]);
  assert.deepEqual([copy.x, copy.y], [original.x + 1 / 10, original.y + 1 / 8]);
  await request(seaMaster, tokenPath, { method: "DELETE" });
  const copyPath = path + "/tokens/" + copyId;
  const copiedImage = await fetchAs(player, copyPath + "/image");
  assert.deepEqual(Buffer.from(await copiedImage.arrayBuffer()), png);
  await request(seaMaster, copyPath + "/rename", { body: { label: "" } });
  assert.equal((await request(player, board)).scenes[0].tokens[0].label, "Avery");
});

test("bringing pieces forward and sending them back preserves separate layer order", async t => {
  const { request, fetchAs, stop, start } = await fixture(t);
  const { id } = await request(seaMaster, campaigns, { body: { name: "Layer Order" }, status: 201 });
  const campaign = campaigns + "/" + id;
  const { invite } = await request(seaMaster, campaign);
  await request(player, invites + "/join", { body: { token: invite.token } });
  const board = campaign + "/board";
  const { id: scene } = await request(seaMaster, board + "/scenes", { body: { name: "Pier" }, status: 201 });
  const path = board + "/scenes/" + scene;
  await request(seaMaster, path + "/activate", { body: {} });
  const { activeRevision } = await request(player, board);
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jkKAAAAAASUVORK5CYII=", "base64");
  async function addImage() {
    const response = await fetchAs(seaMaster, path + "/map-images", {
      method: "POST", headers: { "Content-Type": "image/png", "X-Compendium-Filename": "Pier.png" }, body: png,
    });
    assert.equal(response.status, 201);
    return (await response.json()).id;
  }
  const backMap = await addImage();
  const frontMap = await addImage();
  const { id: backToken } = await request(seaMaster, path + "/tokens", { body: { label: "Crew", x: 0.5, y: 0.5 }, status: 201 });
  const { id: frontToken } = await request(seaMaster, path + "/tokens", { body: { label: "Guard", x: 0.5, y: 0.5 }, status: 201 });
  const order = (account, layer, id, direction, status = 200) => request(account, `${path}/${layer}/${id}/order`, {
    body: { direction, activeRevision }, status,
  });
  await order(player, "map-images", backMap, "front", 403);
  await order(player, "tokens", backToken, "front", 403);
  await order(seaMaster, "map-images", backMap, "front");
  await request(seaMaster, path + "/tokens/" + backToken + "/control", {
    body: { playerId: player.username.toLowerCase(), canMove: true },
  });
  await order(player, "tokens", backToken, "front");
  await order(seaMaster, "tokens", backToken, "sideways", 400);
  const stack = async () => {
    const { scenes: [current] } = await request(player, board);
    return [current.mapImages.map(item => item.id), current.tokens.map(item => item.id)];
  };
  assert.deepEqual(await stack(), [[frontMap, backMap], [frontToken, backToken]]);
  await order(seaMaster, "map-images", backMap, "back");
  assert.deepEqual(await stack(), [[backMap, frontMap], [frontToken, backToken]]);
  await stop();
  await start();
  assert.deepEqual(await stack(), [[backMap, frontMap], [frontToken, backToken]]);
});

test("token indicators track sheet stats and support independent token overrides", async t => {
  const { request, stop, start } = await fixture(t);
  const { id } = await request(seaMaster, campaigns, { body: { name: "Stat Indicators" }, status: 201 });
  const campaign = campaigns + "/" + id;
  const { invite } = await request(seaMaster, campaign);
  for (const account of [player, visitor]) await request(account, invites + "/join", { body: { token: invite.token } });
  const draft = {
    name: "Avery", health: 35, endurance: 40, currentLevel: 2,
    levelStats: [{ Finesse: 2 }, { Finesse: 4 }], armor: "No Armor",
    shield: "Buckler", useShield: false, settings: { toughnessOverride: 7, healthMax: 45, enduranceMax: 60 },
  };
  await request(player, saves, { body: { character: draft }, status: 201 });
  const { characters: [character] } = await request(player, campaign + "/characters");
  const sheet = await request(player, campaign + "/assignments", { body: { characterId: character.id }, status: 201 });
  const sheetPath = campaign + "/assignments/" + sheet.id;
  const board = campaign + "/board";
  const { id: pier } = await request(seaMaster, board + "/scenes", { body: { name: "Pier" }, status: 201 });
  const { id: cove } = await request(seaMaster, board + "/scenes", { body: { name: "Cove" }, status: 201 });
  const scenePath = scene => board + "/scenes/" + scene;
  await request(seaMaster, scenePath(pier) + "/activate", { body: {} });
  const place = async scene => (await request(seaMaster, scenePath(scene) + "/tokens", {
    body: { x: 0.4, y: 0.5, link: { type: "character", id: sheet.id } }, status: 201,
  })).id;
  const first = await place(pier);
  const second = await place(pier);
  const configure = (account, scope, indicators, status = 200) => request(account,
    scenePath(pier) + "/tokens/" + first + "/indicators", { body: { scope, indicators }, status });
  const defaults = ["health", "endurance", "evasion", "toughness"].map(stat => ({ stat }));
  const indicators = async (account, id) => (await request(account, board)).scenes
    .flatMap(scene => scene.tokens).find(token => token.id === id)?.indicators;
  const readings = async (account, id) => (await indicators(account, id))?.map(slot => slot?.value ?? null);
  assert.deepEqual(await readings(player, second), [35, 40, 19, 7]);
  assert.equal(await readings(visitor, second), undefined);
  const setVisitorAccess = access => request(seaMaster, sheetPath + "/permissions", {
    body: { playerId: visitor.username.toLowerCase(), access },
  });
  await setVisitorAccess("edit");
  const { scenes: [{ tokens }] } = await request(visitor, board);
  const editable = tokens.find(token => token.id === second);
  assert.equal(editable.canMove, false);
  assert.deepEqual(editable.indicators.map(({ stat, value, max }) => [stat, value, max]),
    [["health", 35, 45], ["endurance", 40, 60], ["evasion", 19, undefined], ["toughness", 7, undefined]]);
  assert.ok(editable.indicators.every(slot => slot.canAdjust));
  await configure(seaMaster, "token", [null, null, null, null]);
  assert.deepEqual(await indicators(visitor, first), [null, null, null, null]);
  await setVisitorAccess("none");
  await configure(player, "sheet", defaults, 403);
  await configure(seaMaster, "sheet", [{ stat: "name" }, ...defaults.slice(1)], 400);
  await configure(seaMaster, "sheet", defaults);
  const future = await place(cove);
  assert.deepEqual(await readings(player, second), [35, 40, 19, 7]);
  assert.deepEqual((await indicators(player, second)).map(slot => slot.max), [45, 60, undefined, undefined]);
  assert.deepEqual(await readings(seaMaster, future), [35, 40, 19, 7]);
  assert.equal(await readings(visitor, second), undefined);
  await configure(seaMaster, "token", [{ value: 3, max: 0 }, "inherit", null, "inherit"], 400);
  await configure(seaMaster, "token", [{ stat: "health", value: 12, max: 24 }, "inherit", { value: 3, max: 6 }, "inherit"]);
  const { etag } = await request(player, sheetPath);
  await request(player, sheetPath, {
    body: { character: { ...draft, health: 21, endurance: 18, settings: { toughnessOverride: 7 } } }, ifMatch: etag,
  });
  assert.deepEqual(await readings(player, first), [12, 18, 3, 7]);
  assert.deepEqual(await readings(player, second), [21, 18, 19, 7]);
  assert.deepEqual(await indicators(player, first), [
    { stat: "health", value: 12, max: 24, canAdjust: true }, { stat: "endurance", value: 18, max: 10, canAdjust: true },
    { value: 3, max: 6, canAdjust: true }, { stat: "toughness", value: 7, canAdjust: true },
  ]);
  assert.deepEqual((await indicators(player, second)).slice(0, 2).map(slot => slot.max), [15, 10]);
  await request(seaMaster, sheetPath + "/permissions", {
    body: { playerId: visitor.username.toLowerCase(), access: "view" },
  });
  assert.deepEqual(await readings(visitor, first), [12, 18, 3, 7]);
  await stop();
  await start();
  assert.deepEqual(await readings(seaMaster, future), [21, 18, 19, 7]);
  const { activeRevision } = await request(player, board);
  const adjust = (account, token, index, expression, status = 200) => request(account,
    scenePath(pier) + "/tokens/" + token + "/indicator-value", { body: { index, expression, activeRevision }, status });
  await adjust(visitor, second, 0, "-1", 403);
  await adjust(player, second, 0, "2*3", 400);
  await adjust(player, second, 0, "-10");
  await Promise.all([adjust(player, second, 0, "+ 1"), adjust(seaMaster, second, 0, "+1")]);
  assert.equal((await request(player, sheetPath)).character.health, 13);
  assert.deepEqual(await readings(player, second), [13, 18, 19, 7]);
  await adjust(player, first, 2, "+2");
  await adjust(seaMaster, first, 2, "=-3");
  assert.equal((await readings(player, first))[2], -3);
  assert.equal((await readings(player, second))[2], 19);
  assert.deepEqual(await adjust(player, second, 0, "+9"), { value: 15, cappedAtMax: true });
  assert.equal((await request(player, sheetPath)).character.health, 15);
  assert.deepEqual(await adjust(player, first, 2, "8"), { value: 8 });
  assert.deepEqual((await indicators(player, first))[2], { value: 8, max: 6, canAdjust: true });

  await setVisitorAccess("none");
  const controlPath = scenePath(pier) + "/tokens/" + second + "/control";
  const playerId = visitor.username.toLowerCase();
  await request(seaMaster, controlPath, { body: { playerId, canMove: true } });
  assert.equal((await indicators(visitor, second))[0].canAdjust, true);
  assert.equal(await indicators(visitor, first), undefined);
  await adjust(visitor, first, 0, "-1", 403);
  await adjust(visitor, second, 0, "-1");
  assert.equal((await request(player, sheetPath)).character.health, 14);
  await request(seaMaster, controlPath, { body: { playerId, canMove: false } });
  assert.equal(await indicators(visitor, second), undefined);
  await adjust(visitor, second, 0, "-1", 403);

  const { npcs: [npc] } = await request(seaMaster, campaign + "/npcs", {
    body: { npcIds: ["bartholomew"] }, status: 201,
  });
  const npcToken = async () => (await request(seaMaster, scenePath(pier) + "/tokens", {
    body: { x: 0.6, y: 0.5, link: { type: "npc", id: npc.id } }, status: 201,
  })).id;
  const npcFirst = await npcToken();
  const npcSecond = await npcToken();
  const npcPermissions = campaign + "/npcs/" + npc.id + "/permissions";
  assert.equal(await indicators(visitor, npcFirst), undefined);
  for (const access of ["view", "edit"]) {
    await request(seaMaster, npcPermissions, { body: { playerId: visitor.username.toLowerCase(), access } });
    const { scenes: [{ tokens }] } = await request(visitor, board);
    const token = tokens.find(piece => piece.id === npcFirst);
    assert.equal(token.canMove, false);
    assert.deepEqual(token.indicators.map(slot => slot.stat), ["health", "endurance", "evasion", "toughness"]);
    assert.ok(token.indicators.slice(0, 2).every(slot => slot.value === slot.max && slot.max > 0));
  }
  await request(seaMaster, scenePath(pier) + "/tokens/" + npcFirst + "/indicators", {
    body: { indicators: [{ stat: "health" }, null, null, null], scope: "sheet" },
  });
  const initialHealth = (await readings(seaMaster, npcFirst))[0];
  await adjust(seaMaster, npcFirst, 0, "-5");
  assert.equal((await readings(seaMaster, npcFirst))[0], initialHealth - 5);
  assert.equal((await readings(visitor, npcFirst))[0], initialHealth - 5);
  assert.equal((await indicators(seaMaster, npcFirst))[0].max, initialHealth);
  assert.equal((await readings(seaMaster, npcSecond))[0], initialHealth);
});

test("Sea Master token defaults follow the linked sheet into future placements", async t => {
  const { request, stop, start } = await fixture(t);
  const { id } = await request(seaMaster, campaigns, { body: { name: "Token Defaults" }, status: 201 });
  const campaign = campaigns + "/" + id;
  const { invite } = await request(seaMaster, campaign);
  for (const account of [player, visitor]) await request(account, invites + "/join", { body: { token: invite.token } });
  await request(player, saves, { body: { character: { name: "Avery", health: 11 } }, status: 201 });
  const { characters: [character] } = await request(player, campaign + "/characters");
  const assignment = await request(player, campaign + "/assignments", {
    body: { characterId: character.id }, status: 201,
  });
  const { npcs: [npc] } = await request(seaMaster, campaign + "/npcs", {
    body: { npcIds: ["bartholomew"] }, status: 201,
  });
  const board = campaign + "/board";
  const { id: pier } = await request(seaMaster, board + "/scenes", { body: { name: "Pier" }, status: 201 });
  const { id: cove } = await request(seaMaster, board + "/scenes", { body: { name: "Cove" }, status: 201 });
  const pierTokens = `${board}/scenes/${pier}/tokens`;
  const coveTokens = `${board}/scenes/${cove}/tokens`;
  const link = { type: "character", id: assignment.id };
  const place = async (path, account = seaMaster, options = {}) => (await request(account, path, {
    body: { x: 0.4, y: 0.5, link, ...options }, status: 201,
  })).id;
  const read = async (id, account = seaMaster) => (await request(account, board)).scenes
    .flatMap(scene => scene.tokens).find(token => token.id === id);
  const source = await place(pierTokens);
  const existing = await place(pierTokens);
  const sourcePath = pierTokens + "/" + source;
  const playerId = visitor.username.toLowerCase();
  await request(seaMaster, sourcePath + "/control", { body: { playerId, canMove: true } });
  await request(seaMaster, sourcePath + "/vision", { body: { playerId, canSee: true } });
  await request(seaMaster, sourcePath + "/vision-ranges", { body: { normal: 30, night: 10 } });
  await request(seaMaster, sourcePath + "/light", { body: { radius: 15, fade: 35 } });
  await request(seaMaster, sourcePath + "/indicators", {
    body: { scope: "token", indicators: [{ stat: "health", value: 3, max: 18 }, null, { value: 2, max: 6 }, "inherit"] },
  });
  const defaultsPath = sourcePath + "/defaults";
  await request(seaMaster, `${board}/scenes/${pier}/activate`, { body: {} });
  await request(player, defaultsPath, { body: {}, status: 403 });
  await request(seaMaster, defaultsPath, { body: {} });
  assert.equal((await read(source)).hasTokenDefaults, true);
  assert.deepEqual((await read(existing)).controllers, []);
  assert.equal((await read(existing)).lightRadius, 0);
  await request(seaMaster, sourcePath + "/light", { body: { radius: 2 } });

  await stop();
  await start();
  await request(seaMaster, `${board}/scenes/${cove}/activate`, { body: {} });
  const { activeRevision } = await request(player, board);
  const future = await place(coveTokens, player, { activeRevision });
  const placed = await read(future);
  assert.deepEqual(placed.controllers, [playerId]);
  assert.deepEqual(placed.visionPlayers, [player.username.toLowerCase(), playerId]);
  assert.deepEqual(placed.vision, { normal: 30, night: 10 });
  assert.deepEqual([placed.lightRadius, placed.lightFade], [15, 35]);
  assert.deepEqual(placed.tokenIndicators, [{ stat: "health", max: 18 }, null, { value: 2, max: 6 }, "inherit"]);
  assert.equal(placed.indicators[0].value, 11);
  const visitorView = await read(future, visitor);
  assert.equal(visitorView.canMove, true);
  assert.equal(visitorView.canSeeFrom, true);
  assert.equal(visitorView.hasTokenDefaults, undefined);

  const npcToken = await place(coveTokens, seaMaster, { link: { type: "npc", id: npc.id } });
  assert.equal((await read(npcToken)).lightRadius, 0);
  await request(seaMaster, campaign + "/members/player-" + encodeURIComponent(playerId), { method: "DELETE" });
  await request(visitor, invites + "/join", { body: { token: invite.token } });
  const afterRejoin = await read(await place(coveTokens));
  assert.deepEqual(afterRejoin.controllers, []);
  assert.deepEqual(afterRejoin.visionPlayers, [player.username.toLowerCase()]);
  await request(seaMaster, defaultsPath, { method: "DELETE" });
  const afterClear = await read(await place(coveTokens));
  assert.equal(afterClear.hasTokenDefaults, false);
  assert.equal(afterClear.lightRadius, 0);
  assert.equal((await read(future)).lightRadius, 15);
});

test("drawing moves snap the entire mark and keep it inside the scene", () => {
  const points = [{ x: 0.25, y: 0.25 }, { x: 0.5, y: 0.375 }];
  const box = drawingBounds({ kind: "rectangle", points }, 960, 600);
  const start = { x: 0.375, y: 0.3125 };
  const grid = { enabled: true, columns: 8, rows: 8, alignment: "edge" };
  assert.deepEqual(moveDrawing(points, box, start, { x: 0.52, y: 0.43 }, grid), [
    { x: 0.375, y: 0.375 }, { x: 0.625, y: 0.5 },
  ]);
  assert.deepEqual(moveDrawing(points, box, start, { x: 1, y: 1 }, grid), [
    { x: 0.75, y: 0.875 }, { x: 1, y: 1 },
  ]);
});

test("scene drawings persist and players can edit or erase only their own marks", async t => {
  const { request, stop, start } = await fixture(t);
  const { id } = await request(seaMaster, campaigns, { body: { name: "Drawing Fleet" }, status: 201 });
  const campaign = campaigns + "/" + id;
  const { invite } = await request(seaMaster, campaign);
  await request(player, invites + "/join", { body: { token: invite.token } });
  const board = campaign + "/board";
  const { id: harborId } = await request(seaMaster, board + "/scenes", { body: { name: "Harbor" }, status: 201 });
  const { id: shipId } = await request(seaMaster, board + "/scenes", { body: { name: "Ship" }, status: 201 });
  const harbor = board + "/scenes/" + harborId;
  const ship = board + "/scenes/" + shipId;
  await request(seaMaster, harbor + "/activate", { body: {} });
  const { activeRevision } = await request(player, board);
  const points = [{ x: 0.25, y: 0.2 }, { x: 0.6, y: 0.7 }];
  const mark = { color: "#ff8800", width: 5, points, activeRevision };
  const { id: pen } = await request(player, harbor + "/drawings", { body: { ...mark, kind: "pen" }, status: 201 });
  const { id: square } = await request(seaMaster, harbor + "/drawings", { body: { ...mark, kind: "square" }, status: 201 });
  const rectangle = await request(player, harbor + "/drawings", { body: { ...mark, kind: "rectangle" }, status: 201 });
  await request(seaMaster, ship + "/drawings", { body: { ...mark, kind: "circle" }, status: 201 });
  await request(player, ship + "/drawings", { body: { ...mark, kind: "circle" }, status: 404 });
  await request(player, harbor + "/drawings", { body: { ...mark, activeRevision: "stale", kind: "pen" }, status: 409 });
  await request(player, harbor + "/drawings", { body: { ...mark, kind: "circle", points: [points[0]] }, status: 400 });
  const squareMark = (await request(seaMaster, board)).scenes[0].drawings.find(item => item.id === square);
  await request(player, harbor + "/drawings/" + square, {
    body: { activeRevision, revision: squareMark.revision, points }, status: 403,
  });
  const resized = [{ x: 0.25, y: 0.2 }, { x: 0.7, y: 0.8 }];
  const edit = { activeRevision, revision: rectangle.revision, points: resized };
  const updated = await request(player, harbor + "/drawings/" + rectangle.id, { body: edit });
  assert.deepEqual(updated.points, resized);
  assert.notEqual(updated.revision, rectangle.revision);
  await request(player, harbor + "/drawings/" + rectangle.id, { body: edit, status: 409 });
  await request(player, harbor + "/drawings/erase", { body: { ids: [pen, square], activeRevision }, status: 403 });
  assert.deepEqual((await request(player, board)).scenes[0].drawings.map(({ id, canErase }) => [id, canErase]),
    [[pen, true], [square, false], [rectangle.id, true]]);
  await request(player, harbor + "/drawings/erase", { body: { ids: [pen], activeRevision } });
  await stop();
  await start();
  const { scenes: [saved] } = await request(player, board);
  assert.deepEqual(saved.drawings.map(mark => mark.id), [square, rectangle.id]);
  assert.deepEqual(saved.drawings[1].points, resized);
  await request(seaMaster, harbor + "/drawings/erase", { body: { ids: [square, rectangle.id] } });
  const { scenes } = await request(seaMaster, board);
  assert.deepEqual(scenes.find(scene => scene.id === harborId).drawings, []);
  assert.equal(scenes.find(scene => scene.id === shipId).drawings[0].kind, "circle");
});

test("drawings and text share a persistent stacking order within each layer", async t => {
  const { request, stop, start } = await fixture(t);
  const { id } = await request(seaMaster, campaigns, { body: { name: "Drawing Order" }, status: 201 });
  const campaign = campaigns + "/" + id;
  const { invite } = await request(seaMaster, campaign);
  await request(player, invites + "/join", { body: { token: invite.token } });
  const board = campaign + "/board";
  const { id: sceneId } = await request(seaMaster, board + "/scenes", { body: { name: "Deck" }, status: 201 });
  const scene = board + "/scenes/" + sceneId;
  await request(seaMaster, scene + "/activate", { body: {} });
  const { activeRevision } = await request(player, board);
  const text = { kind: "text", text: "Crew only", color: "#ffffff", fontSize: 30, points: [{ x: 0.4, y: 0.4 }] };
  const rectangle = { kind: "rectangle", color: "#ff6600", width: 3, points: [{ x: 0.35, y: 0.35 }, { x: 0.65, y: 0.65 }] };
  const draw = (account, body) => request(account, scene + "/drawings", { body: { ...body, activeRevision }, status: 201 });
  const first = await draw(player, text);
  const second = await draw(seaMaster, rectangle);
  const privateText = await draw(seaMaster, { ...text, layer: "sea-master" });
  const order = (account, drawing, direction, status = 200) => request(account, scene + "/drawings/" + drawing.id + "/order", {
    body: { direction, activeRevision }, status,
  });
  const read = async (account, layer) => (await request(account, board)).scenes[0].drawings
    .filter(mark => mark.layer === layer).map(mark => mark.id);

  assert.deepEqual(await read(player), [first.id, second.id]);
  await order(player, second, "back", 403);
  await order(player, first, "sideways", 400);
  await order(player, first, "front");
  assert.deepEqual(await read(player), [second.id, first.id]);
  const third = await draw(seaMaster, rectangle);
  assert.deepEqual(await read(player), [second.id, first.id, third.id]);
  await order(seaMaster, third, "back");
  assert.deepEqual(await read(player), [third.id, second.id, first.id]);
  assert.deepEqual(await read(player, "sea-master"), []);
  assert.deepEqual(await read(seaMaster, "sea-master"), [privateText.id]);
  await stop();
  await start();
  assert.deepEqual(await read(seaMaster), [third.id, second.id, first.id]);
});

test("board text is shared and saved with drawing permissions and locks", async t => {
  const { request, stop, start } = await fixture(t);
  const { id } = await request(seaMaster, campaigns, { body: { name: "Map Notes" }, status: 201 });
  const campaign = campaigns + "/" + id;
  const { invite } = await request(seaMaster, campaign);
  for (const account of [player, visitor]) {
    await request(account, invites + "/join", { body: { token: invite.token } });
  }
  const board = campaign + "/board";
  const { id: scene } = await request(seaMaster, board + "/scenes", { body: { name: "Harbor" }, status: 201 });
  const scenePath = board + "/scenes/" + scene;
  await request(seaMaster, scenePath + "/activate", { body: {} });
  const { activeRevision } = await request(player, board);
  const drawings = scenePath + "/drawings";
  const note = { kind: "text", color: "#ff8800", points: [{ x: 0.25, y: 0.2 }], fontSize: 28, activeRevision };
  const create = (text, status) => request(player, drawings, { body: { ...note, text }, status });
  await create("   ", 400);
  await create("a".repeat(241), 400);
  const created = await create("  Harbor\r\nThe old pier  ", 201);
  assert.equal(created.text, "Harbor\nThe old pier");
  const notePath = drawings + "/" + created.id;
  const points = [{ x: 0.3, y: 0.45 }];
  await request(visitor, notePath, { body: { points, revision: created.revision, activeRevision }, status: 403 });
  const moved = await request(player, notePath, { body: { points, revision: created.revision, activeRevision } });
  assert.equal(moved.text, created.text);
  const bounds = [...points, { x: 0.55, y: 0.51 }];
  const edited = await request(seaMaster, notePath, {
    body: { points: bounds, revision: moved.revision, text: "Crows' Nest", fontSize: 36, color: "#112233",
      fill: "#445566", fillOpacity: 0.45, strokeOpacity: 0.75 },
  });
  const { revision } = await request(seaMaster, notePath + "/lock", { body: { revision: edited.revision, locked: true } });
  await request(player, notePath, { body: { points, revision, text: "New note", activeRevision }, status: 409 });
  await request(seaMaster, notePath, { body: { revision, fillOpacity: 0 }, status: 409 });
  await stop();
  await start();
  const { scenes: [{ drawings: [saved] }] } = await request(visitor, board);
  assert.deepEqual([saved.text, saved.color, saved.fontSize, saved.points, saved.canErase],
    ["Crows' Nest", "#112233", 36, bounds, false]);
  assert.deepEqual([saved.fill, saved.fillOpacity, saved.strokeOpacity], ["#445566", 0.45, 0.75]);
  await request(player, drawings + "/erase", { body: { ids: [saved.id], activeRevision } });
  assert.deepEqual((await request(visitor, board)).scenes[0].drawings, []);
});

test("drawing styles and independent shape dimensions preserve older drawing geometry", async t => {
  const { request } = await fixture(t);
  const { id } = await request(seaMaster, campaigns, { body: { name: "Ship Maps" }, status: 201 });
  const board = campaigns + "/" + id + "/board";
  const { id: scene } = await request(seaMaster, board + "/scenes", { body: { name: "Deck" }, status: 201 });
  const drawings = board + "/scenes/" + scene + "/drawings";
  const points = [{ x: 0.2, y: 0.2 }, { x: 0.5, y: 0.5 }];
  const original = await request(seaMaster, drawings, {
    body: { kind: "circle", color: "#ffffff", width: 5, points }, status: 201,
  });
  const route = drawings + "/" + original.id;
  await request(seaMaster, route, { body: { revision: original.revision, fillOpacity: 1.5 }, status: 400 });
  const styled = await request(seaMaster, route, {
    body: { revision: original.revision, color: "#111111", fill: "#888888", fillOpacity: 0.6, strokeOpacity: 0.25 },
  });
  assert.deepEqual(styled.points, points);
  assert(drawingBounds(styled, 1000, 625).right < 0.49);
  const stretched = await request(seaMaster, route, {
    body: { revision: styled.revision, stretched: true, points: [points[0], { ...points[1], x: 0.7 }] },
  });
  assert.deepEqual(drawingBounds(stretched, 1000, 625), { left: 0.2, top: 0.2, right: 0.7, bottom: 0.5 });
  assert.deepEqual([stretched.color, stretched.fill, stretched.fillOpacity, stretched.strokeOpacity], ["#111111", "#888888", 0.6, 0.25]);
});

test("lighting geometry blocks walls and preserves open routes and grid snaps", () => {
  const walls = [{ a: { x: 0.5, y: 0 }, b: { x: 0.5, y: 0.75 } }];
  const from = { x: 0.25, y: 0.5 };
  const across = { x: 0.75, y: 0.5 };
  assert.equal(canSeePoint(walls, from, across), false);
  assert.equal(crossesWall(walls, from, across), true);
  assert.equal(canSeePoint(walls, from, { x: 0.75, y: 1 }), false);
  assert.equal(crossesWall(walls, { x: 0.25, y: 0.9 }, { x: 0.75, y: 0.9 }), false);
  assert.equal(crossesWall(walls, from, stopAtWall(walls, from, across)), false);
  assert.deepEqual(stopAtWall(walls, from, across, { enabled: true, columns: 8, rows: 5, alignment: "center" }),
    { x: 0.4375, y: 0.5 });
  const partition = [{ a: { x: 0.5, y: 0 }, b: { x: 0.5, y: 1 } }];
  assert(visionPolygon(partition, from).every(point => point.x <= 0.5001));
  assert(visionPolygon(partition, across).every(point => point.x >= 0.4999));
});

test("scene lighting persists walls and scopes token vision independently from movement permissions", async t => {
  const { request, stop, start } = await fixture(t);
  const { id } = await request(seaMaster, campaigns, { body: { name: "Lantern Fleet" }, status: 201 });
  const campaign = campaigns + "/" + id;
  const { invite } = await request(seaMaster, campaign);
  for (const account of [player, visitor]) await request(account, invites + "/join", { body: { token: invite.token } });
  await request(player, saves, { body: { character: { name: "Avery" } }, status: 201 });
  const { characters: [character] } = await request(player, campaign + "/characters");
  const { id: assignment } = await request(player, campaign + "/assignments", { body: { characterId: character.id }, status: 201 });
  const board = campaign + "/board";
  const { id: pier } = await request(seaMaster, board + "/scenes", { body: { name: "Pier" }, status: 201 });
  const scene = board + "/scenes/" + pier;
  await request(seaMaster, scene + "/activate", { body: {} });
  const { activeRevision } = await request(player, board);
  const { id: owned } = await request(seaMaster, scene + "/tokens", {
    body: { link: { type: "character", id: assignment }, x: 0.25, y: 0.5 }, status: 201,
  });
  const { id: other } = await request(seaMaster, scene + "/tokens", { body: { label: "Lookout", x: 0.75, y: 0.5 }, status: 201 });
  const lighting = scene + "/lighting";
  const wall = { a: { x: 0.5, y: 0 }, b: { x: 0.5, y: 1 } };
  await request(player, lighting + "/walls", { body: wall, status: 403 });
  await request(seaMaster, lighting + "/walls", { body: { ...wall, b: wall.a }, status: 400 });
  const { id: wallId } = await request(seaMaster, lighting + "/walls", { body: wall, status: 201 });
  const read = async account => (await request(account, board)).scenes[0];
  assert.equal((await read(player)).tokens.length, 2);
  await request(seaMaster, lighting, { body: { enabled: true } });
  assert.deepEqual((await read(player)).tokens.map(token => [token.id, token.canSeeFrom]), [[owned, true]]);
  assert.deepEqual((await read(visitor)).tokens, []);
  assert.deepEqual((await read(seaMaster)).lighting.visionSources.map(source => source.id), [owned]);
  const otherPath = scene + "/tokens/" + other;
  const playerId = player.username.toLowerCase();
  await request(player, otherPath + "/vision", { body: { playerId, canSee: true }, status: 403 });
  await request(seaMaster, otherPath + "/vision", { body: { playerId, canSee: true } });
  assert.deepEqual((await read(seaMaster)).lighting.visionSources.map(source => source.id), [owned, other]);
  assert.deepEqual((await read(player)).tokens.map(token => [token.id, token.canSeeFrom, token.canMove]),
    [[owned, true, true], [other, true, false]]);
  const ownedPath = scene + "/tokens/" + owned;
  const move = { x: 0.7, y: 0.5, revision: (await read(player)).tokens[0].revision, activeRevision };
  await request(player, ownedPath + "/move", { body: move, status: 409 });
  await request(seaMaster, ownedPath + "/transform", { body: { ...move, rotation: 15 }, status: 409 });
  const acrossWall = await request(seaMaster, ownedPath + "/move", { body: move });
  assert.equal(acrossWall.x, 0.7);
  assert.equal((await read(player)).tokens.find(token => token.id === owned).x, 0.7);
  await request(player, ownedPath + "/move", { body: { ...move, x: 0.25, revision: acrossWall.revision }, status: 409 });
  const returned = await request(seaMaster, ownedPath + "/move", { body: { ...move, x: 0.25, revision: acrossWall.revision } });
  await request(seaMaster, ownedPath + "/vision", { body: { playerId, canSee: false } });
  assert.deepEqual((await read(player)).tokens.map(token => token.id), [owned, other]);
  assert.deepEqual((await read(seaMaster)).lighting.visionSources.map(source => source.id), [other]);
  await stop();
  await start();
  assert.deepEqual((await read(seaMaster)).lighting.walls, [{ id: wallId, ...wall }]);
  assert.equal((await read(seaMaster)).lighting.enabled, true);
  await request(seaMaster, lighting + "/walls/" + wallId, { method: "DELETE" });
  assert.deepEqual((await read(player)).tokens.map(token => token.id), [owned, other]);
  await request(player, ownedPath + "/move", { body: { ...move, revision: returned.revision } });
});

test("lighting drawings turn shape outlines and open strokes into wall segments", () => {
  const shapes = ["line", "pen", "rectangle", "square", "circle"];
  const points = [{ x: 0.3, y: 0.2 }, { x: 0.7, y: 0.7 }];
  const edges = (kind, layer = "lighting") => lightingWallSegments({ drawings: [{ kind, layer, points }] });
  assert.deepEqual(shapes.map(kind => edges(kind).length), [1, 1, 4, 4, 48]);
  assert.equal(edges("rectangle", "artwork").length, 0);
  assert.equal(crossesWall(edges("circle"), { x: 0.1, y: 0.45 }, { x: 0.5, y: 0.45 }), true);
  assert.equal(canSeePoint(edges("rectangle"), { x: 0.1, y: 0.45 }, { x: 0.5, y: 0.45 }), false);
  assert.equal(crossesWall(edges("rectangle"), { x: 0.4, y: 0.45 }, { x: 0.6, y: 0.45 }), false);
});

test("lighting shapes are editable by the Sea Master and block player movement and sight", async t => {
  const { request, stop, start } = await fixture(t);
  const { id } = await request(seaMaster, campaigns, { body: { name: "Shape Walls" }, status: 201 });
  const campaign = campaigns + "/" + id;
  const { invite } = await request(seaMaster, campaign);
  await request(player, invites + "/join", { body: { token: invite.token } });
  const board = campaign + "/board";
  const { id: sceneId } = await request(seaMaster, board + "/scenes", { body: { name: "Harbor" }, status: 201 });
  const scene = board + "/scenes/" + sceneId;
  await request(seaMaster, scene + "/activate", { body: {} });
  const { activeRevision } = await request(player, board);
  const { id: lookout } = await request(seaMaster, scene + "/tokens", { body: { label: "Lookout", x: 0.2, y: 0.5 }, status: 201 });
  const { id: cargo } = await request(seaMaster, scene + "/tokens", { body: { label: "Cargo", x: 0.5, y: 0.5 }, status: 201 });
  const token = scene + "/tokens/" + lookout;
  const playerId = player.username.toLowerCase();
  await request(seaMaster, token + "/control", { body: { playerId, canMove: true } });
  await request(seaMaster, token + "/vision", { body: { playerId, canSee: true } });
  await request(seaMaster, scene + "/lighting", { body: { enabled: true } });
  const draw = scene + "/drawings";
  const read = async account => (await request(account, board)).scenes[0];
  const box = { kind: "rectangle", color: "#ff8800", width: 3, points: [{ x: 0.4, y: 0.3 }, { x: 0.6, y: 0.7 }] };
  const artwork = await request(seaMaster, draw, { body: box, status: 201 });
  const addWall = { ...box, layer: "lighting" };
  await request(player, draw, { body: { ...addWall, activeRevision }, status: 403 });
  assert.deepEqual((await read(player)).tokens.map(item => item.id), [lookout, cargo]);
  const wall = await request(seaMaster, draw, { body: addWall, status: 201 });
  const old = await request(seaMaster, scene + "/lighting/walls", {
    body: { a: { x: 0.8, y: 0.1 }, b: { x: 0.8, y: 0.2 } }, status: 201,
  });
  const state = await read(player);
  assert.deepEqual(state.tokens.map(item => item.id), [lookout]);
  assert.deepEqual(state.drawings.map(item => item.id), [artwork.id]);
  assert.equal(state.lighting.walls.length, 5);
  const move = { activeRevision, x: 0.5, y: 0.5, revision: state.tokens[0].revision };
  await request(player, token + "/move", { body: move, status: 409 });
  await request(player, draw + "/erase", { body: { activeRevision, ids: [wall.id, old.id] }, status: 403 });
  const edited = await request(seaMaster, draw + "/" + wall.id, {
    body: { revision: wall.revision, points: [{ x: 0.4, y: 0.7 }, { x: 0.6, y: 0.9 }] },
  });
  assert.equal(edited.layer, "lighting");
  await request(player, token + "/move", { body: move });
  await stop();
  await start();
  const gm = await read(seaMaster);
  assert.deepEqual(gm.drawings.find(item => item.id === old.id).points, [old.a, old.b]);
  assert.equal(gm.lighting.walls.length, 5);
  await request(seaMaster, draw + "/erase", { body: { ids: [wall.id, old.id] } });
  assert.deepEqual((await read(player)).lighting.walls, []);
});

test("wall types share sight and illumination rules while keeping movement independent", () => {
  const wall = (x, type, reversed) => ({ a: { x, y: 0 }, b: { x, y: 1 }, type, reversed });
  const left = { x: 0.2, y: 0.5 };
  const right = { x: 0.8, y: 0.5 };
  const transparent = [wall(0.5, "transparent")];
  const curtain = [wall(0.5, "curtain")];
  assert.equal(canSeePoint(transparent, left, right), true);
  assert.equal(crossesWall(transparent, left, right), true);
  assert.equal(canSeePoint(curtain, left, right), false);
  assert.deepEqual(stopAtWall(curtain, left, right), right);
  const oneWay = [wall(0.5, "one-way")];
  assert.equal(canSeePoint(oneWay, left, right), false);
  assert.equal(canSeePoint(oneWay, right, left), true);
  assert.equal(crossesWall(oneWay, right, left), true);
  assert.equal(canSeePoint([wall(0.5, "one-way", true)], left, right), true);
  assert(visionPolygon(oneWay, left).every(point => point.x <= 0.5001));
  assert(visionPolygon(oneWay, right).some(point => point.x < 0.1));
  const environment = [wall(0.7, "environmental"), wall(0.4, "environmental"), wall(0.4, "environmental")];
  assert.equal(canSeePoint(environment, left, { x: 0.6, y: 0.5 }), true);
  assert.equal(canSeePoint(environment, left, right), false);
  assert.equal(crossesWall(environment, left, right), false);
  assert(visionPolygon(environment, left).every(point => point.x <= 0.7001));
  assert(visionPolygon(environment, left).some(point => point.x > 0.69));
  const scene = { lighting: { darkness: 100 } };
  const light = [{ ...left, radius: 10000 }];
  assert.equal(canSeeInLighting(transparent, [right], light, right, scene), true);
  assert.equal(canSeeInLighting(oneWay, [right], light, right, scene), false);
  assert.equal(canSeeInLighting([wall(0.5, "one-way", true)], [right], light, right, scene), true);
  const rectangle = { kind: "rectangle", layer: "lighting", wallType: "one-way",
    points: [{ x: 0.75, y: 0.75 }, { x: 0.25, y: 0.25 }] };
  const box = lightingWallSegments({ drawings: [rectangle] });
  assert.equal(canSeePoint(box, left, { x: 0.5, y: 0.5 }), true);
  assert.equal(canSeePoint(box, { x: 0.5, y: 0.5 }, left), false);
});

test("player drags can follow a route around a wall while blocked segments still fail", async t => {
  const { request } = await fixture(t);
  const { id } = await request(seaMaster, campaigns, { body: { name: "Cabin Corners" }, status: 201 });
  const campaign = campaigns + "/" + id;
  const { invite } = await request(seaMaster, campaign);
  await request(player, invites + "/join", { body: { token: invite.token } });
  const board = campaign + "/board";
  const { id: sceneId } = await request(seaMaster, board + "/scenes", { body: { name: "Cabin" }, status: 201 });
  const scene = board + "/scenes/" + sceneId;
  const grid = { enabled: true, columns: 10, rows: 10, alignment: "center" };
  await request(seaMaster, scene + "/grid", { body: grid });
  await request(seaMaster, scene + "/lighting", { body: { enabled: true } });
  await request(seaMaster, scene + "/activate", { body: {} });
  await request(seaMaster, scene + "/drawings", { body: {
    kind: "line", layer: "lighting", color: "#ffffff", width: 3, points: [{ x: 0.5, y: 0 }, { x: 0.5, y: 0.6 }],
  }, status: 201 });
  const start = { x: 0.35, y: 0.35 };
  const end = { x: 0.65, y: 0.35 };
  const turns = [{ x: 0.35, y: 0.75 }, { x: 0.65, y: 0.75 }];
  const { id: tokenId } = await request(seaMaster, scene + "/tokens", { body: { ...start, label: "Scout" }, status: 201 });
  const token = scene + "/tokens/" + tokenId;
  await request(seaMaster, token + "/control", { body: { playerId: player.username.toLowerCase(), canMove: true } });
  const { activeRevision } = await request(player, board);
  const { scenes: [{ lighting: { walls }, tokens: [{ revision }] }] } = await request(seaMaster, board);
  const route = [start];
  assert.deepEqual(advanceTokenDrag(walls, route, end, grid), { x: 0.45, y: 0.35 });
  for (const point of [...turns, end]) assert.deepEqual(advanceTokenDrag(walls, route, point, grid), point);
  assert.deepEqual(route, [start, ...turns, end]);

  const body = { ...end, activeRevision, revision };
  await request(player, token + "/move", { body, status: 409 });
  await request(player, token + "/move", { body: { ...body, waypoints: [turns[0], { x: 1.5, y: 0.75 }] }, status: 400 });
  await request(player, token + "/move", { body: { ...body, waypoints: [turns[1]] }, status: 409 });
  const moved = await request(player, token + "/move", { body: { ...body, waypoints: route.slice(1, -1) } });
  assert.deepEqual({ x: moved.x, y: moved.y }, end);
  assert.equal(moved.waypoints, undefined);
  await request(player, token + "/move", { body: { ...body, waypoints: turns }, status: 409 });
});

test("campaign walls persist their type and direction and enforce sight and movement per player", async t => {
  const { request, stop, start } = await fixture(t);
  const { id } = await request(seaMaster, campaigns, { body: { name: "Typed Walls" }, status: 201 });
  const campaign = campaigns + "/" + id;
  const { invite } = await request(seaMaster, campaign);
  await request(player, invites + "/join", { body: { token: invite.token } });
  const board = campaign + "/board";
  const { id: sceneId } = await request(seaMaster, board + "/scenes", { body: { name: "Dock" }, status: 201 });
  const scene = board + "/scenes/" + sceneId;
  await request(seaMaster, scene + "/activate", { body: {} });
  await request(seaMaster, scene + "/lighting", { body: { enabled: true } });
  const { activeRevision } = await request(player, board);
  const createToken = (label, x) => request(seaMaster, scene + "/tokens", { body: { label, x, y: 0.5 }, status: 201 });
  const { id: lookout } = await createToken("Lookout", 0.2);
  const { id: cargo } = await createToken("Cargo", 0.8);
  const token = scene + "/tokens/" + lookout;
  const playerId = player.username.toLowerCase();
  await request(seaMaster, token + "/control", { body: { playerId, canMove: true } });
  await request(seaMaster, token + "/vision", { body: { playerId, canSee: true } });
  const draw = scene + "/drawings";
  const line = { kind: "line", color: "#ff8800", width: 3, points: [{ x: 0.5, y: 0 }, { x: 0.5, y: 1 }] };
  await request(seaMaster, draw, { body: { ...line, wallType: "curtain" }, status: 400 });
  await request(seaMaster, draw, { body: { ...line, layer: "lighting", wallType: "invalid" }, status: 400 });
  let wall = await request(seaMaster, draw, { body: { ...line, layer: "lighting", wallType: "transparent" }, status: 201 });
  const read = async account => (await request(account, board)).scenes[0];
  const playerSeesCargo = async () => (await read(player)).tokens.some(item => item.id === cargo);
  const move = { x: 0.8, y: 0.5, activeRevision, revision: (await read(player)).tokens.find(item => item.id === lookout).revision };
  const edit = body => request(seaMaster, draw + "/" + wall.id, { body: { revision: wall.revision, ...body } });
  assert.equal(await playerSeesCargo(), true);
  await request(player, token + "/move", { body: move, status: 409 });
  await request(player, draw + "/" + wall.id, { body: { activeRevision, revision: wall.revision, wallType: "curtain" }, status: 403 });
  wall = await edit({ wallType: "one-way" });
  assert.equal(await playerSeesCargo(), false);
  wall = await edit({ wallReversed: true });
  assert.equal(await playerSeesCargo(), true);
  await stop();
  await start();
  assert.equal((await read(seaMaster)).drawings[0].wallReversed, true);
  assert.equal((await read(player)).lighting.walls[0].reversed, true);
  wall = await edit({ wallType: "environmental" });
  assert.equal(wall.wallReversed, undefined);
  assert.equal(await playerSeesCargo(), true);
  await request(seaMaster, draw, { body: { ...line, points: line.points.map(point => ({ ...point, x: 0.65 })),
    layer: "lighting", wallType: "environmental" }, status: 201 });
  assert.equal(await playerSeesCargo(), false);
  wall = await edit({ wallType: "curtain" });
  assert.equal(await playerSeesCargo(), false);
  await request(player, token + "/move", { body: move });
});

test("doors share their state, cut openings in walls, and respect sight, secrecy, and locks", async t => {
  const { request, stop, start } = await fixture(t);
  const { id } = await request(seaMaster, campaigns, { body: { name: "Doors" }, status: 201 });
  const campaign = campaigns + "/" + id;
  const { invite } = await request(seaMaster, campaign);
  for (const account of [player, visitor]) await request(account, invites + "/join", { body: { token: invite.token } });
  const board = campaign + "/board";
  const { id: sceneId } = await request(seaMaster, board + "/scenes", { body: { name: "Cabin" }, status: 201 });
  const scene = board + "/scenes/" + sceneId;
  await request(seaMaster, scene + "/activate", { body: {} });
  const { activeRevision } = await request(player, board);
  await request(seaMaster, scene + "/lighting", { body: { enabled: true } });
  const token = (await request(seaMaster, scene + "/tokens", { body: { label: "Scout", x: 0.25, y: 0.5 }, status: 201 })).id;
  const cargo = (await request(seaMaster, scene + "/tokens", { body: { label: "Cargo", x: 0.75, y: 0.5 }, status: 201 })).id;
  const tokenPath = scene + "/tokens/" + token;
  const playerId = player.username.toLowerCase();
  await request(seaMaster, tokenPath + "/vision", { body: { playerId, canSee: true } });
  await request(seaMaster, tokenPath + "/control", { body: { playerId, canMove: true } });
  await request(seaMaster, scene + "/drawings", { body: {
    kind: "line", layer: "lighting", color: "#ff8800", width: 3, points: [{ x: 0.5, y: 0 }, { x: 0.5, y: 1 }],
  }, status: 201 });
  const mark = { kind: "door", layer: "lighting", color: "#ff8800", width: 3,
    points: [{ x: 0.5, y: 0.4 }, { x: 0.5, y: 0.6 }], door: { secret: false, locked: false, open: false } };
  await request(player, scene + "/drawings", { body: { ...mark, activeRevision }, status: 403 });
  await request(seaMaster, scene + "/drawings", { body: { ...mark, points: [mark.points[0], mark.points[0]] }, status: 400 });
  await request(seaMaster, scene + "/drawings", { body: { ...mark, door: { ...mark.door, locked: "false" } }, status: 400 });
  let saved = await request(seaMaster, scene + "/drawings", { body: mark, status: 201 });
  const edit = scene + "/drawings/" + saved.id;
  const toggle = (account, open, status = 200, revision = saved.revision) => request(account, edit + "/door", {
    body: { open, activeRevision, revision }, status,
  });
  const read = async account => (await request(account, board)).scenes[0];
  const doors = async account => (await read(account)).lighting.doors;
  const seesCargo = async () => (await read(player)).tokens.some(item => item.id === cargo);
  const move = { activeRevision, revision: (await read(player)).tokens.find(item => item.id === token).revision, x: 0.75, y: 0.5 };
  assert.equal((await doors(player))[0].id, saved.id);
  assert.equal((await doors(player))[0].secret, undefined);
  assert.equal(await seesCargo(), false);
  assert.deepEqual(await doors(visitor), []);
  await toggle(visitor, true, 404);
  await request(player, tokenPath + "/move", { body: move, status: 409 });
  await request(player, edit, { body: { activeRevision, revision: saved.revision, door: { ...mark.door, open: true } }, status: 403 });
  await toggle(player, true, 409, "stale");
  saved = { ...saved, ...await toggle(player, true) };
  assert.equal(await seesCargo(), true);
  const opening = (await read(player)).lighting.walls;
  assert.equal(crossesWall(opening, { x: 0.25, y: 0.5 }, { x: 0.75, y: 0.5 }), false);
  assert.equal(crossesWall(opening, { x: 0.25, y: 0.7 }, { x: 0.75, y: 0.7 }), true);
  await request(player, tokenPath + "/move", { body: move });
  saved = { ...saved, ...await toggle(player, false) };
  saved = await request(seaMaster, edit, { body: { revision: saved.revision, door: { ...mark.door, locked: true } } });
  await toggle(player, true, 403);
  saved = { ...saved, ...await toggle(seaMaster, true) };
  saved = await request(seaMaster, edit, {
    body: { revision: saved.revision, door: { secret: true, locked: false, open: false },
      points: [mark.points[0], { x: 0.5, y: 0.65 }] },
  });
  assert.deepEqual(await doors(player), []);
  await toggle(player, true, 404);
  assert(!(await read(player)).drawings.some(item => item.id === saved.id));
  const wallSegments = (await read(player)).lighting.walls;
  assert(wallSegments.every(item => item.id !== saved.id && !Object.hasOwn(item, "door")));
  assert(crossesWall(wallSegments, { x: 0.25, y: 0.5 }, { x: 0.75, y: 0.5 }));
  await stop();
  await start();
  assert.equal((await doors(seaMaster))[0].secret, true);
  assert.deepEqual((await doors(seaMaster))[0].points, saved.points);
  assert.deepEqual(await doors(player), []);
  await request(seaMaster, scene + "/lighting", { body: { enabled: false } });
  const updatedToken = (await read(player)).tokens.find(item => item.id === token);
  await request(player, tokenPath + "/move", { body: { ...move, x: 0.25, revision: updatedToken.revision }, status: 409 });
  await request(seaMaster, scene + "/drawings/erase", { body: { ids: [saved.id] }, status: 400 });
  await request(player, edit, { method: "DELETE", status: 403 });
  assert.equal((await doors(seaMaster))[0].id, saved.id);
  await request(seaMaster, edit, { method: "DELETE" });
  assert.deepEqual(await doors(seaMaster), []);
  assert(!(await read(seaMaster)).drawings.some(drawing => drawing.id === saved.id));
  assert(crossesWall((await read(seaMaster)).lighting.walls, { x: 0.25, y: 0.5 }, { x: 0.75, y: 0.5 }));
  await request(seaMaster, edit, { method: "DELETE", status: 404 });
});

test("lighting intersects sight ranges and illumination in scene units", () => {
  const scene = { grid: { columns: 10, rows: 8 }, scale: { distance: 5 }, lighting: { darkness: 100 } };
  const source = { x: 0.2, y: 0.5, vision: { normal: 20, night: 5 } };
  const point = { x: 0.5, y: 0.5 };
  const light = { ...point, radius: 5 };
  const wall = { a: { x: 0.4, y: 0 }, b: { x: 0.4, y: 1 } };
  assert.equal(canSeeInLighting([], [source], [], point, scene), false);
  assert.equal(canSeeInLighting([], [source], [light], point, scene), true);
  assert.equal(canSeeInLighting([wall], [source], [light], point, scene), false);
  assert.equal(canSeeInLighting([], [source], [light], { x: 0.55, y: 0.5 }, scene), true);
  assert.equal(canSeeInLighting([], [source], [light], { x: 0.7, y: 0.5 }, scene), false);
  assert.equal(canSeeInLighting([], [source], [], { x: 0.2, y: 0.625 }, scene), true);
  const outside = { x: 0.485, y: 0.5 };
  assert.equal(canSeeInLighting([{ a: { x: 0.49, y: 0 }, b: { x: 0.49, y: 1 } }], [source], [light], outside, scene), false);
});

test("scene darkness, vision ranges, static lights, and carried lights are shared with role enforcement", async t => {
  const { request, stop, start } = await fixture(t);
  const { id } = await request(seaMaster, campaigns, { body: { name: "Night Watch" }, status: 201 });
  const campaign = campaigns + "/" + id;
  const { invite } = await request(seaMaster, campaign);
  for (const account of [player, visitor]) await request(account, invites + "/join", { body: { token: invite.token } });
  await request(player, saves, { body: { character: { name: "Avery" } }, status: 201 });
  const { characters: [character] } = await request(player, campaign + "/characters");
  const { id: assignment } = await request(player, campaign + "/assignments", { body: { characterId: character.id }, status: 201 });
  const board = campaign + "/board";
  const { id: harbor } = await request(seaMaster, board + "/scenes", { body: { name: "Harbor" }, status: 201 });
  const scene = board + "/scenes/" + harbor;
  const path = scene + "/lighting";
  await request(seaMaster, scene + "/grid", { body: { columns: 10, rows: 10 } });
  await request(seaMaster, scene + "/scale", { body: { distance: 5, unit: "ft" } });
  await request(seaMaster, scene + "/activate", { body: {} });
  const { activeRevision } = await request(player, board);
  const { id: owned } = await request(seaMaster, scene + "/tokens", {
    body: { link: { type: "character", id: assignment }, x: 0.15, y: 0.5 }, status: 201,
  });
  const { id: near } = await request(seaMaster, scene + "/tokens", { body: { label: "Near", x: 0.35, y: 0.5 }, status: 201 });
  const { id: far } = await request(seaMaster, scene + "/tokens", { body: { label: "Far", x: 0.65, y: 0.5 }, status: 201 });
  const tokenPath = scene + "/tokens/" + owned;
  const read = async account => (await request(account, board)).scenes[0];
  const visible = async () => (await read(player)).tokens.map(token => token.id);
  await request(player, path, { body: { darkness: 100 }, status: 403 });
  await request(player, tokenPath + "/vision-ranges", { body: { normal: 20, night: 0 }, status: 403 });
  await request(seaMaster, path, { body: { enabled: true, darkness: 100 } });
  await request(seaMaster, tokenPath + "/vision-ranges", { body: { normal: 20, night: 0 } });
  assert.deepEqual(await visible(), [owned]);
  assert.equal((await read(player)).tokens[0].isOwned, true);
  assert.deepEqual((await read(visitor)).tokens, []);
  const unlit = (await read(player)).tokens[0];
  const movedInDark = await request(player, tokenPath + "/move", {
    body: { x: 0.16, y: 0.5, revision: unlit.revision, activeRevision },
  });
  assert.equal((await read(player)).tokens[0].x, 0.16);
  await request(player, tokenPath + "/move", {
    body: { x: 0.15, y: 0.5, revision: movedInDark.revision, activeRevision },
  });
  assert.deepEqual((await read(player)).carriedTokens, [{ id: owned, label: "Avery", lightRadius: 0 }]);
  assert.deepEqual((await read(player)).lighting.visionSources[0].vision, { normal: 20, night: 0 });
  const { id: lamp } = await request(seaMaster, path + "/lights", { body: { x: 0.35, y: 0.5, radius: 4 }, status: 201 });
  await request(seaMaster, path + "/lights/" + lamp, { body: { fade: 101 }, status: 400 });
  await request(seaMaster, path + "/lights/" + lamp, { body: { fade: 50 } });
  await request(player, path + "/lights/" + lamp, { body: { x: 0.36, y: 0.5 }, status: 403 });
  await request(seaMaster, path + "/lights/" + lamp, { body: { x: 0.36 }, status: 400 });
  assert.deepEqual(await request(seaMaster, path + "/lights/" + lamp, { body: { x: 0.36, y: 0.5 } }),
    { id: lamp, x: 0.36, y: 0.5, radius: 4, fade: 50 });
  await request(seaMaster, path + "/lights/" + lamp, { body: { radius: 25 } });
  assert.equal((await read(player)).lighting.lights[0].fade, 50);
  assert.deepEqual(await visible(), [owned, near]);
  await request(seaMaster, path + "/lights/" + lamp, { method: "DELETE" });
  assert.deepEqual(await visible(), [owned]);
  await request(visitor, tokenPath + "/light", { body: { radius: 12, activeRevision }, status: 403 });
  await request(player, tokenPath + "/light", { body: { radius: 12, activeRevision, fade: 40 } });
  assert.deepEqual(await visible(), [owned, near]);
  const source = (await read(player)).lighting.tokenLights[0];
  assert.deepEqual([source.tokenId, source.x, source.y, source.radius, source.fade], [owned, 0.15, 0.5, 12, 40]);
  const move = (await read(player)).tokens[0];
  await request(player, tokenPath + "/move", { body: { x: 0.45, y: 0.5, revision: move.revision, activeRevision } });
  assert.equal((await read(player)).lighting.tokenLights[0].x, 0.45);
  assert.deepEqual(await visible(), [owned, near, far]);
  await request(seaMaster, tokenPath + "/vision-ranges", { body: { normal: 0, night: 6 } });
  await request(player, tokenPath + "/light", { body: { radius: 0, activeRevision } });
  assert.deepEqual(await visible(), [owned, near]);
  await stop();
  await start();
  const { lighting, tokens } = await read(player);
  assert.equal(lighting.darkness, 100);
  assert.deepEqual(lighting.tokenLights, []);
  assert.deepEqual(tokens[0].vision, { normal: 0, night: 6 });
  assert.equal((await read(player)).carriedTokens[0].lightFade, 40);
});

test("board piece locks persist and block geometry changes until unlocked", async t => {
  const { request, fetchAs, stop, start } = await fixture(t);
  const { id } = await request(seaMaster, campaigns, { body: { name: "Locked Fleet" }, status: 201 });
  const campaign = campaigns + "/" + id;
  const { invite } = await request(seaMaster, campaign);
  await request(player, invites + "/join", { body: { token: invite.token } });
  const board = campaign + "/board";
  const { id: scene } = await request(seaMaster, board + "/scenes", { body: { name: "Harbor" }, status: 201 });
  const path = board + "/scenes/" + scene;
  await request(seaMaster, path + "/activate", { body: {} });
  await request(seaMaster, path + "/tokens", { body: { label: "Crew", x: 0.5, y: 0.5 }, status: 201 });
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jkKAAAAAASUVORK5CYII=", "base64");
  const upload = await fetchAs(seaMaster, path + "/map-images", {
    method: "POST", body: png, headers: { "Content-Type": "image/png", "X-Compendium-Filename": "Harbor.png" },
  });
  assert.equal(upload.status, 201);
  const points = [{ x: 0.25, y: 0.2 }, { x: 0.6, y: 0.7 }];
  const { activeRevision, scenes: [initial] } = await request(player, board);
  const drawing = await request(player, path + "/drawings", {
    body: { kind: "rectangle", color: "#ff8800", width: 5, points, activeRevision }, status: 201,
  });
  const [token] = initial.tokens;
  const [image] = initial.mapImages;
  const tokenPath = path + "/tokens/" + token.id;
  const imagePath = path + "/map-images/" + image.id;
  const drawPath = path + "/drawings/" + drawing.id;
  await request(player, tokenPath + "/lock", { body: { activeRevision, revision: token.revision, locked: true }, status: 403 });
  await request(player, imagePath + "/lock", { body: { activeRevision, revision: image.revision, locked: true }, status: 403 });
  await request(seaMaster, tokenPath + "/control", { body: { playerId: player.username.toLowerCase(), canMove: true } });
  const lockedToken = await request(player, tokenPath + "/lock", { body: { activeRevision, revision: token.revision, locked: true } });
  const lockedImage = await request(seaMaster, imagePath + "/lock", { body: { revision: image.revision, locked: true } });
  const lockedDrawing = await request(player, drawPath + "/lock", { body: { activeRevision, revision: drawing.revision, locked: true } });
  await stop();
  await start();
  const { scenes: [saved] } = await request(player, board);
  assert.deepEqual([saved.tokens[0].locked, saved.mapImages[0].locked, saved.drawings[0].locked], [true, true, true]);
  for (const [url, revision] of [[tokenPath, lockedToken.revision], [imagePath, lockedImage.revision]]) {
    await request(seaMaster, url + "/move", { body: { revision, x: 0.3, y: 0.3 }, status: 409 });
    await request(seaMaster, url + "/transform", { body: { revision, rotation: 15 }, status: 409 });
  }
  const movedPoints = [{ x: 0.3, y: 0.25 }, { x: 0.65, y: 0.75 }];
  await request(player, drawPath, { body: { revision: lockedDrawing.revision, activeRevision, points: movedPoints }, status: 409 });
  const unlockedToken = await request(seaMaster, tokenPath + "/lock", { body: { revision: lockedToken.revision, locked: false } });
  const unlockedImage = await request(seaMaster, imagePath + "/lock", { body: { revision: lockedImage.revision, locked: false } });
  const unlockedDrawing = await request(seaMaster, drawPath + "/lock", { body: { revision: lockedDrawing.revision, locked: false } });
  await request(player, tokenPath + "/move", { body: { activeRevision, revision: unlockedToken.revision, x: 0.3, y: 0.3 } });
  await request(seaMaster, imagePath + "/transform", { body: { revision: unlockedImage.revision, rotation: 15 } });
  const movedDrawing = await request(player, drawPath, { body: { revision: unlockedDrawing.revision, activeRevision, points: movedPoints } });
  assert.deepEqual(movedDrawing.points, movedPoints);
});

test("scene colors are saved separately for each map and visible to players", async t => {
  const { request, stop, start } = await fixture(t);
  const { id } = await request(seaMaster, campaigns, { body: { name: "Scene Colors" }, status: 201 });
  const campaign = campaigns + "/" + id;
  const { invite } = await request(seaMaster, campaign);
  await request(player, invites + "/join", { body: { token: invite.token } });
  const board = campaign + "/board";
  const { id: pier } = await request(seaMaster, board + "/scenes", { body: { name: "Pier" }, status: 201 });
  const { id: deck } = await request(seaMaster, board + "/scenes", { body: { name: "Deck" }, status: 201 });
  const pierPath = board + "/scenes/" + pier;
  await request(seaMaster, pierPath + "/activate", { body: {} });
  const colors = pierPath + "/colors";
  await request(player, colors, { body: { background: "#123456" }, status: 403 });
  await request(seaMaster, colors, { body: { grid: "#fff" }, status: 400 });
  await request(seaMaster, colors, { body: { background: "#1A2830" } });
  const { colors: saved } = await request(seaMaster, colors, { body: { grid: "#DB6030" } });
  assert.deepEqual(saved, { background: "#1a2830", grid: "#db6030" });
  assert.deepEqual((await request(player, board)).scenes[0].colors, saved);
  assert.equal((await request(player, board)).scenes[0].grid.enabled, false);
  await stop();
  await start();
  assert.deepEqual((await request(player, board)).scenes[0].colors, saved);
  assert.deepEqual((await request(seaMaster, board)).scenes.find(scene => scene.id === deck).colors,
    { background: "#bc9e76", grid: "#806341" });
});

test("snap to grid is scene-specific and applies to saved moves and image widths", async t => {
  const { request, fetchAs, stop, start } = await fixture(t);
  const { id } = await request(seaMaster, campaigns, { body: { name: "Grid Fleet" }, status: 201 });
  const campaign = campaigns + "/" + id;
  const { invite } = await request(seaMaster, campaign);
  await request(player, invites + "/join", { body: { token: invite.token } });
  const board = campaign + "/board";
  const { id: scene } = await request(seaMaster, board + "/scenes", { body: { name: "Pier" }, status: 201 });
  await request(seaMaster, board + "/scenes", { body: { name: "Ship" }, status: 201 });
  const path = board + "/scenes/" + scene;
  await request(seaMaster, path + "/activate", { body: {} });
  const { id: token } = await request(seaMaster, path + "/tokens", { body: { label: "Crew", x: 0.5, y: 0.5 }, status: 201 });
  const tokenPath = path + "/tokens/" + token;
  await request(seaMaster, tokenPath + "/control", { body: { playerId: player.username.toLowerCase(), canMove: true } });
  await request(player, path + "/grid", { body: { enabled: true }, status: 403 });
  await request(seaMaster, path + "/grid", { body: { enabled: true, rows: 0 }, status: 400 });
  assert.deepEqual((await request(seaMaster, path + "/grid", { body: { enabled: true, rows: 12 } })).grid,
    { enabled: true, columns: 24, rows: 12, alignment: "center" });
  const active = await request(player, board);
  assert.equal(active.scenes[0].grid.enabled, true);
  assert.equal(active.scenes[0].tokens[0].x, 0.5);
  const moved = await request(player, tokenPath + "/move", {
    body: { x: 0.25, y: 0.99, revision: active.scenes[0].tokens[0].revision, activeRevision: active.activeRevision },
  });
  assert.deepEqual([moved.x, moved.y], [6.5 / 24, 11.5 / 12]);
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jkKAAAAAASUVORK5CYII=", "base64");
  const upload = await fetchAs(seaMaster, path + "/map-images", {
    method: "POST", body: png, headers: { "Content-Type": "image/png", "X-Compendium-Filename": "Pier.png" },
  });
  assert.equal(upload.status, 201);
  const [image] = (await request(player, board)).scenes[0].mapImages;
  assert.equal(image.width, 7 / 24);
  const imagePath = path + "/map-images/" + image.id + "/transform";
  const resized = await request(seaMaster, imagePath, { body: { width: 0.37, x: 0.3, y: 0.8, revision: image.revision } });
  assert.deepEqual([resized.width, resized.x, resized.y], [9 / 24, 7.5 / 24, 9.5 / 12]);
  await stop();
  await start();
  assert.deepEqual((await request(seaMaster, board)).scenes.map(item => item.grid.enabled), [true, false]);
  assert.equal((await request(player, board)).scenes[0].mapImages[0].width, 9 / 24);
  await request(player, path + "/grid", { body: { columns: 100, rows: 20 }, status: 403 });
  await request(seaMaster, path + "/grid", { body: { columns: 121, rows: 20 }, status: 400 });
  const changedGrid = await request(seaMaster, path + "/grid", { body: { columns: 100, rows: 20 } });
  assert.deepEqual(changedGrid.grid, { enabled: true, columns: 100, rows: 20, alignment: "center" });
  assert.equal((await request(player, board)).scenes[0].mapImages[0].width, 9 / 24);
  const resizedOnNewGrid = await request(seaMaster, imagePath, { body: { width: 0.01, x: 0.3, y: 0.8, revision: resized.revision } });
  assert.deepEqual([resizedOnNewGrid.width, resizedOnNewGrid.x, resizedOnNewGrid.y], [1 / 100, 30.5 / 100, 16.5 / 20]);
  await request(seaMaster, path + "/grid", { body: { enabled: false } });
  const free = await request(seaMaster, imagePath, { body: { width: 0.37, x: 0.3, y: 0.8, revision: resizedOnNewGrid.revision } });
  assert.deepEqual([free.width, free.x, free.y], [0.37, 0.3, 0.8]);
  assert.deepEqual((await request(seaMaster, path + "/grid", { body: { enabled: true, initialRows: 15 } })).grid, changedGrid.grid);
  await request(seaMaster, path + "/grid", { body: { alignment: "invalid" }, status: 400 });
  await request(seaMaster, path + "/grid", { body: { columns: 8, rows: 4, alignment: "edge" } });
  const edgeMove = await request(player, tokenPath + "/move", {
    body: { x: 0.34, y: 0.71, width: 0.3, footprint: { width: 0.3, height: 0.25 },
      revision: moved.revision, activeRevision: active.activeRevision },
  });
  assert.deepEqual([edgeMove.x, edgeMove.y, edgeMove.width], [0.35, 0.625, 0.3]);
  const edgeResize = await request(seaMaster, imagePath, {
    body: { width: 0.375, x: 0.45, y: 0.52, footprint: { width: 0.375, height: 0.5 }, revision: free.revision },
  });
  assert.deepEqual([edgeResize.x, edgeResize.y, edgeResize.width], [0.4375, 0.5, 0.375]);
  assert.equal((await request(player, board)).scenes[0].grid.alignment, "edge");

  const stretched = await request(seaMaster, imagePath, {
    body: { axis: "width", width: 0.52, height: 0.42, x: 0.48, y: edgeResize.y,
      footprint: { width: 0.5, height: 0.42 }, revision: edgeResize.revision },
  });
  assert.deepEqual([stretched.width, stretched.height, stretched.x, stretched.y], [0.5, 0.42, 0.48, edgeResize.y]);
  const horizontal = await request(seaMaster, imagePath, {
    body: { axis: "width", width: 0.64, height: 0.6, revision: stretched.revision },
  });
  assert.equal(horizontal.width, 0.625);
  assert.equal(horizontal.height, undefined);
  const anchoredY = edgeResize.y + (0.75 - stretched.height) / 2;
  const vertical = await request(seaMaster, imagePath, {
    body: { axis: "height", height: 0.75, width: 0.77, x: stretched.x, y: anchoredY, revision: horizontal.revision },
  });
  assert.equal(vertical.height, 0.75);
  assert.equal(vertical.width, undefined);
  assert.equal(vertical.y - vertical.height / 2, stretched.y - stretched.height / 2);
  const currentImage = (await request(player, board)).scenes[0].mapImages[0];
  assert.deepEqual([currentImage.width, currentImage.height], [0.625, 0.75]);
  const resizedToken = await request(player, tokenPath + "/transform", {
    body: { axis: "height", height: 0.3, revision: edgeMove.revision, activeRevision: active.activeRevision },
  });
  assert.equal(resizedToken.height, 0.25);
  assert.equal((await request(player, board)).scenes[0].tokens[0].width, 0.3);

  const cornerWidth = 0.75;
  const cornerHeight = currentImage.height * cornerWidth / currentImage.width;
  const cornerX = currentImage.x + (cornerWidth - currentImage.width) / 2;
  const cornerY = currentImage.y + (cornerHeight - currentImage.height) / 2;
  const corner = await request(seaMaster, imagePath, {
    body: { anchored: true, width: cornerWidth, height: cornerHeight,
      x: cornerX, y: cornerY, revision: currentImage.revision },
  });
  const savedImage = (await request(player, board)).scenes[0].mapImages[0];
  assert.deepEqual([savedImage.x, savedImage.y, savedImage.width, savedImage.height],
    [cornerX, cornerY, cornerWidth, cornerHeight]);
  assert.equal(savedImage.revision, corner.revision);

  const edgeToken = await request(seaMaster, path + "/tokens", {
    body: { label: "Edge Cell", x: 0.99, y: 0.99, width: 0.5 }, status: 201,
  });
  await request(seaMaster, path + "/grid", { body: { columns: 10, rows: 6, alignment: "center" } });
  const centeredToken = await request(seaMaster, path + "/tokens", {
    body: { label: "Centered Cell", x: 0.33, y: 0.45 }, status: 201,
  });
  await request(seaMaster, path + "/grid", { body: { enabled: false } });
  const unsnappedToken = await request(seaMaster, path + "/tokens", {
    body: { label: "Free Placement", x: 0.33, y: 0.45 }, status: 201,
  });
  const { scenes: [savedScene] } = await request(player, board);
  const geometry = ({ id }) => {
    const { x, y, width, height } = savedScene.tokens.find(item => item.id === id);
    return [x, y, width, height];
  };
  assert.deepEqual(geometry(edgeToken), [7.5 / 8, 3.5 / 4, 1 / 8, 1 / 4]);
  assert.deepEqual(geometry(centeredToken), [3.5 / 10, 2.5 / 6, 1 / 10, 1 / 6]);
  assert.deepEqual(geometry(unsnappedToken), [0.33, 0.45, undefined, undefined]);
});
