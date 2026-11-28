import { randomUUID } from "node:crypto";
import { beginShipRound, crewShipAbilities, emptyShipCombat, endShipRound, ShipCombatError, takeShipAction } from "./ship-combat.js";
import { bounded, localShipId, maxCrew, shipPair, ShipValidationError, validateShip } from "./ship-rules.js";

const result = (payload, status = 200) => ({ payload, status });
const fail = (status, message) => result({ message }, status);
const unavailable = () => fail(404, "This ship is unavailable to your account.");
const etag = entry => '"' + entry.revision + '"';

function checked(work) {
  try {
    return work();
  } catch (error) {
    if (!(error instanceof ShipCombatError || error instanceof ShipValidationError)) throw error;
    return fail(error.status ?? 400, error.message);
  }
}

function summary(entry) {
  return { id: entry.id, name: entry.ship.name, type: entry.ship.type, health: entry.ship.health, active: entry.active };
}

function details(entry, canEdit, status = 200) {
  return { ...result({ ...summary(entry), ship: entry.ship, canEdit, etag: etag(entry) }, status), etag: etag(entry) };
}

function verifyRevision(entry, ifMatch) {
  if (ifMatch === undefined) return fail(428, "Load the latest ship before saving.");
  if (ifMatch !== etag(entry)) return fail(412, "This ship changed. Load its latest version before saving.");
}

export function createShipLibrary({ getState, update }) {
  return (parts, method, user, body, ifMatch, { publicList = false, canPublish = false } = {}) => {
    const [id] = parts;
    if (parts.length > 1) return unavailable();
    const collection = publicList ? "shipCompendium" : "ships";
    const entries = data => (data[collection] ?? []).filter(entry => publicList || entry.user === user);
    const find = data => entries(data).find(entry => entry.id === id);
    if (method === "GET") {
      if (!id) return result({ ships: entries(getState()).map(summary) });
      const entry = find(getState());
      return entry ? details(entry, !publicList || canPublish) : unavailable();
    }
    if (publicList && method === "POST" && !canPublish) return fail(403, "Only Pirate Writers and Owners can save to the Ship Compendium.");
    if (publicList && method === "DELETE") return unavailable();
    if (!["POST", "DELETE"].includes(method)) return unavailable();
    return update(data => checked(() => {
      if (method === "POST" && !id) {
        const entry = { id: randomUUID(), ...(publicList ? {} : { user }), ship: validateShip(body?.ship), revision: randomUUID() };
        (data[collection] ??= []).push(entry);
        return details(entry, true, 201);
      }
      const entry = find(data);
      if (!entry) return unavailable();
      if (method === "DELETE") {
        data[collection] = data[collection].filter(item => item !== entry);
        return result({});
      }
      const conflict = verifyRevision(entry, ifMatch);
      if (conflict) return conflict;
      entry.ship = validateShip(body?.ship);
      entry.revision = randomUUID();
      return details(entry, true);
    }));
  };
}

export function createCampaignShips({ update, savedCharacter }) {
  function roster(data, campaign) {
    return {
      characters: campaign.assignments.flatMap(sheet => {
        const character = savedCharacter(data, sheet)?.character;
        if (!character) return [];
        return [{ id: sheet.id, name: character.name?.trim?.() || "Untitled Character", playerId: sheet.playerId, effects: crewShipAbilities(character) }];
      }),
      npcs: (campaign.npcs ?? []).map(item => ({ id: item.id, name: item.npc.name })),
    };
  }

  function getCrew(ship, options) {
    const crew = ship.crew.characters.flatMap(id => {
      const member = options.characters.find(item => item.id === id);
      return member ? [{ ...member, id: "character:" + id, assignmentId: id }] : [];
    });
    for (const { id, count } of ship.crew.npcs) {
      const npc = options.npcs.find(item => item.id === id);
      if (!npc) continue;
      for (let index = 1; index <= count; index++) {
        crew.push({ id: "npc:" + id + ":" + index, name: npc.name + (count > 1 ? " #" + index : "") });
      }
    }
    for (let index = 1; crew.length < ship.crew.size; index++) {
      crew.push({ id: "crew:" + index, name: "Crew member #" + index });
    }
    return crew;
  }

  function canAct(campaign, member, user) {
    return campaign.ownerId === user || Boolean(member.playerId === user &&
      campaign.assignments.some(sheet => sheet.id === member.assignmentId && sheet.playerId === user));
  }

  function forBoard(data, campaign, user) {
    const isSeaMaster = campaign.ownerId === user;
    const ships = campaign.ships ?? [];
    const combat = campaign.shipCombat ?? emptyShipCombat();
    const available = ships.filter(ship => isSeaMaster || ship.active);
    const options = roster(data, campaign);
    const ids = new Set(available.map(ship => ship.id));
    const knownPairs = entries => Object.fromEntries(Object.entries(entries).filter(([key]) => key.split(":").every(id => ids.has(id))));
    return {
      ships: available.map(entry => {
        const crew = getCrew(entry, options).map(({ id, name }) => ({ id, name }));
        return { ...summary(entry), ship: entry.ship, status: entry.status,
          statusRevision: isSeaMaster ? entry.statusRevision ?? entry.revision : undefined,
          crew: { ...entry.crew, members: crew } };
      }),
      combat: {
        ...combat, distances: knownPairs(combat.distances), lines: knownPairs(combat.lines),
        order: combat.order.filter(id => ids.has(id)),
        ships: Object.fromEntries(Object.entries(combat.ships).filter(([id]) => ids.has(id)).map(([id, round]) =>
          [id, { ...round, crew: round.crew.map(({ id, name, effects, ...member }) => ({
            id, name, effects, canAct: canAct(campaign, { ...member, id }, user),
          })) }])),
      },
      ...(isSeaMaster && { roster: {
        characters: options.characters.map(({ id, name }) => ({ id, name })),
        npcs: options.npcs,
      } }),
    };
  }

  function configureCrew(entry, ships, input, options) {
    const { active, size, camaraderie, characters, npcs, sapAdjustment = 0 } = input ?? {};
    if (typeof active !== "boolean" || !bounded(size, 0, maxCrew, true) || (active && !size) ||
      !bounded(camaraderie, -1000000, size * 5, true) || !bounded(sapAdjustment, -1000000, 1000000, true)) {
      return fail(400, "Set a crew size and Camaraderie within the crew’s maximum of five per member.");
    }
    if (!Array.isArray(characters) || new Set(characters).size !== characters.length ||
      characters.some(id => !options.characters.some(character => character.id === id)) ||
      !Array.isArray(npcs) || new Set(npcs.map(item => item?.id)).size !== npcs.length ||
      npcs.some(item => !options.npcs.some(npc => npc.id === item?.id) || !bounded(item?.count, 1, maxCrew, true))) {
      return fail(400, "Choose characters and NPCs attached to this campaign.");
    }
    if (characters.length + npcs.reduce((sum, item) => sum + item.count, 0) > size) {
      return fail(400, "The assigned characters and NPCs exceed the crew size.");
    }
    if (active && ships.some(ship => ship !== entry && ship.active && ship.crew.characters.some(id => characters.includes(id)))) {
      return fail(409, "A character can crew only one active ship at a time.");
    }
    const members = options.characters.filter(item => characters.includes(item.id));
    const minimum = members.some(item => item.effects.strongLeader) ? -size : -1000000;
    entry.active = active;
    entry.crew = {
      size, camaraderie: Math.max(minimum, camaraderie), sapAdjustment, characters,
      npcs: npcs.map(({ id, count }) => ({ id, count })),
    };
    return result({});
  }

  function combatCommand(campaign, data, user, body) {
    const isSeaMaster = campaign.ownerId === user;
    if (!isSeaMaster && body?.operation !== "action") return fail(403, "Only the Sea Master can manage ship combat.");
    const ships = campaign.ships ?? [];
    const combat = campaign.shipCombat ??= emptyShipCombat();
    const operation = body?.operation;
    if (operation === "start") {
      const options = roster(data, campaign);
      beginShipRound(combat, ships, ship => getCrew(ship, options));
    } else if (operation === "end") {
      if (body.revision !== combat.revision) return fail(409, "The ship turn changed. Review the round before ending it.");
      endShipRound(combat);
    } else if (operation === "action") {
      takeShipAction(combat, ships, body, member => canAct(campaign, member, user));
    } else if (operation === "distance" || operation === "lines") {
      const { shipId, targetId, value } = body;
      if (shipId === targetId || ![shipId, targetId].every(id => ships.some(ship => ship.id === id && ship.active))) {
        return fail(400, "Choose two different active ships.");
      }
      const pair = shipPair(shipId, targetId);
      if (operation === "distance") {
        if (!bounded(value, 0, 1000000000)) return fail(400, "Enter a valid distance in meters.");
        combat.distances[pair] = value;
      } else {
        if (!combat.lines[pair] || !bounded(value, 0, combat.lines[pair], true)) return fail(400, "Enter the number of ropes still attached.");
        if (value) combat.lines[pair] = value;
        else delete combat.lines[pair];
      }
      if (combat.phase === "actions") combat.revision = randomUUID();
    } else {
      return fail(400, "Choose a valid ship combat operation.");
    }
    return result({});
  }

  function route({ data, campaign, findCampaign, user, method, resource, id, subresource, body, ifMatch }) {
    const isSeaMaster = campaign.ownerId === user;
    const ships = campaign.ships ?? [];
    const entry = ships.find(item => item.id === id);
    if (resource === "ship-library" && method === "GET" && !id && !subresource) {
      const assigned = new Set(ships.filter(ship => !ship.sourceUser || ship.sourceUser === user).map(ship => ship.sourceId));
      const list = [
        ...(data.ships ?? []).filter(item => item.user === user).map(item => ({ ...summary(item), source: "Cloud" })),
        ...(data.shipCompendium ?? []).map(item => ({ ...summary(item), id: "compendium:" + item.id, source: "Compendium" })),
      ];
      return result({ ships: list.map(item => ({ ...item, assigned: assigned.has(item.id) })),
        assignedLocalIds: [...assigned].filter(id => localShipId.test(id)) });
    }
    if (resource === "ship-combat" && !id && !subresource) {
      if (method === "GET") return result(forBoard(data, campaign, user));
      if (method === "POST") return update(next => checked(() => {
        const current = findCampaign(next);
        return current ? combatCommand(current, next, user, body) : unavailable();
      }));
    }
    if (resource !== "ships") return unavailable();
    if (method === "GET" && !subresource) {
      if (!id) return result({ ships: ships.map(summary) });
      return entry ? details(entry, isSeaMaster) : unavailable();
    }
    if (method === "POST" && !id && !subresource) {
      const ids = body?.shipIds;
      if (!Array.isArray(ids) || !ids.length || ids.length > 100 || ids.some(value => typeof value !== "string")) {
        return fail(400, "Choose one or more ships from My Ships or the Ship Compendium.");
      }
      const local = body.localShips ?? [];
      if (!Array.isArray(local) || local.length > 100 || local.some(item => typeof item?.id !== "string" ||
        !localShipId.test(item.id) || !ids.includes(item.id)) || new Set(local.map(item => item.id)).size !== local.length) {
        return fail(400, "Choose valid local ships from My Ships.");
      }
      return update(next => checked(() => {
        const current = findCampaign(next);
        if (!current) return unavailable();
        const sources = new Map([
          ...(next.ships ?? []).filter(item => item.user === user).map(item => [item.id, item]),
          ...(next.shipCompendium ?? []).map(item => ["compendium:" + item.id, item]),
          ...local.map(item => [item.id, { ship: validateShip(item.ship) }]),
        ]);
        const assigned = current.ships ??= [];
        const added = [];
        for (const sourceId of new Set(ids)) {
          const source = sources.get(sourceId);
          if (!source) return unavailable();
          const sourceUser = localShipId.test(sourceId) ? user : undefined;
          let ship = assigned.find(item => item.sourceId === sourceId && item.sourceUser === sourceUser);
          if (!ship) {
            ship = {
              id: randomUUID(), sourceId, ...(sourceUser && { sourceUser }),
              ship: structuredClone(source.ship), revision: randomUUID(), active: false,
              crew: { size: source.ship.recommendedCrew, camaraderie: 0, characters: [], npcs: [], sapAdjustment: 0 },
              status: { health: source.ship.health, heading: 0, anchored: false, fires: 0, rigging: 0 }, statusRevision: randomUUID(),
            };
            assigned.push(ship);
          }
          added.push(summary(ship));
        }
        return result({ ships: added }, 201);
      }));
    }
    if (!entry || !["POST", "DELETE"].includes(method)) return unavailable();
    if (!isSeaMaster) return fail(403, "Only the Sea Master can manage campaign ships.");
    return update(next => checked(() => {
      const current = findCampaign(next);
      const ship = current?.ships?.find(item => item.id === id);
      if (!ship) return unavailable();
      const combat = current.shipCombat;
      if (method === "POST" && subresource === "status") {
        const { health, heading, anchored, fires, rigging, revision } = body ?? {};
        if (revision !== (ship.statusRevision ?? ship.revision)) {
          return fail(409, "This ship’s status changed. Reopen its status and try again.");
        }
        if (!bounded(health, 0, ship.ship.health, true) || !bounded(heading, 0, 359.999999) ||
          typeof anchored !== "boolean" || !bounded(fires, 0, 1000, true) || !bounded(rigging, 0, 1000000)) {
          return fail(400, "Enter valid hull health, heading, fire count, and rigging values.");
        }
        ship.status = { health, heading, anchored, fires, rigging };
        ship.statusRevision = randomUUID();
        if (combat?.phase === "actions") combat.revision = randomUUID();
        return result({});
      }
      if (combat?.phase === "actions" && (ship.active || subresource === "crew")) {
        return fail(409, "Finish the current ship combat round before changing its roster or ship sheet.");
      }
      if (method === "POST" && subresource === "crew") return configureCrew(ship, current.ships, body, roster(next, current));
      if (subresource) return unavailable();
      if (method === "DELETE") {
        current.ships = current.ships.filter(item => item !== ship);
        if (combat) {
          delete combat.ships[id];
          combat.order = combat.order.filter(shipId => shipId !== id);
          for (const entries of [combat.distances, combat.lines]) {
            for (const pair of Object.keys(entries)) if (pair.split(":").includes(id)) delete entries[pair];
          }
        }
        return result({});
      }
      const conflict = verifyRevision(ship, ifMatch);
      if (conflict) return conflict;
      ship.ship = validateShip(body?.ship);
      ship.status.health = Math.min(ship.status.health, ship.ship.health);
      ship.statusRevision = randomUUID();
      ship.revision = randomUUID();
      // A prepared action may refer to a weapon or ability from the old sheet.
      if (combat?.ships[id]) combat.ships[id].next = {};
      return details(ship, true);
    }));
  }

  return { route, forBoard, list: campaign => (campaign.ships ?? []).map(summary) };
}
