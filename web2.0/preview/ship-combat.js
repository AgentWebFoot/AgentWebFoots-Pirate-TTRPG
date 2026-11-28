import { randomInt, randomUUID } from "node:crypto";
import { actionOptions, shipPair } from "./ship-rules.js";

export class ShipCombatError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

const requireRule = (ok, message, status) => {
  if (!ok) throw new ShipCombatError(message, status);
};

export function crewShipAbilities(character) {
  const savedLevel = Number(character?.currentLevel);
  const level = Number.isInteger(savedLevel) && savedLevel >= 1 && savedLevel <= 20 ? savedLevel : 1;
  const classes = [
    ...(Array.isArray(character?.level1) ? character.level1 : []),
    ...(Array.isArray(character?.levels) ? character.levels.slice(0, level) : []),
  ];
  const rank = name => classes.filter(item => item === name).length;
  const noble = rank("Noble");
  const navigator = rank("Navigator") >= 5;
  return {
    bonus: Number(noble >= 2) + Number(noble >= 4),
    minimum: noble >= 5 ? 5 : 1,
    strongLeader: noble >= 5,
    discounts: {
      ...(navigator && { turn: 2, rigging: 2 }),
      ...(rank("Fisherman") >= 5 && { tender: 2 }),
      ...(rank("Grenadier") >= 5 && { fire: 2 }),
    },
  };
}

export function emptyShipCombat() {
  return { round: 0, phase: "between", order: [], ships: {}, distances: {}, lines: {}, log: [] };
}

function logAction(combat, text) {
  combat.log.push({ round: combat.round, text });
  if (combat.log.length > 150) combat.log.shift();
}

function relativeSpeed(ship) {
  return ship.status.anchored ? 0 : ship.ship.speed + ship.status.rigging;
}

function fleetMovement(ships, lines) {
  const connected = new Map(ships.map(ship => [ship.id, []]));
  for (const [pair, count] of Object.entries(lines)) {
    const [first, second] = pair.split(":");
    if (!count || !connected.has(first) || !connected.has(second)) continue;
    connected.get(first).push(second);
    connected.get(second).push(first);
  }
  const byId = new Map(ships.map(ship => [ship.id, ship]));
  const movement = new Map();
  for (const ship of ships) {
    if (movement.has(ship.id)) continue;
    const groupIds = new Set([ship.id]);
    for (const id of groupIds) for (const neighbor of connected.get(id)) groupIds.add(neighbor);
    const group = [...groupIds].map(id => byId.get(id));
    const length = Math.max(...group.map(entry => entry.ship.length));
    const leaders = group.filter(entry => entry.ship.length === length);
    const speed = group.some(entry => entry.status.anchored) ? 0 : Math.min(...leaders.map(relativeSpeed)) / (leaders.length > 1 ? 2 : 1);
    for (const entry of group) movement.set(entry.id, { distance: speed, heading: leaders[0].status.heading });
  }
  return movement;
}

export function beginShipRound(combat, ships, getCrew, rollDie = () => randomInt(1, 11)) {
  requireRule(combat.phase !== "actions", "Finish the current round first.", 409);
  const active = ships.filter(ship => ship.active);
  requireRule(active.length > 0, "Activate at least one campaign ship.");
  const movement = fleetMovement(active, combat.lines);
  const roundShips = {};
  for (const ship of active) {
    const crew = getCrew(ship);
    requireRule(crew.length, "Set a crew size for " + ship.ship.name + " before starting.");
    const maximum = crew.length * 5;
    const minimum = crew.some(member => member.effects?.strongLeader) ? -crew.length : -Infinity;
    const camaraderie = Math.max(minimum, Math.min(maximum, ship.crew.camaraderie));
    const rolls = crew.map(member => {
      const die = rollDie();
      return { die, total: Math.max(die, member.effects?.minimum ?? 1) + (member.effects?.bonus ?? 0) };
    });
    const startSap = camaraderie + rolls.reduce((sum, roll) => sum + roll.total, 0) + ship.crew.sapAdjustment;
    const carried = combat.ships[ship.id]?.next ?? {};
    roundShips[ship.id] = {
      crew, rolls, camaraderie, sapAdjustment: ship.crew.sapAdjustment, startSap, sap: Math.max(0, startSap),
      used: [], assists: {}, fired: {}, held: Object.fromEntries(crew.flatMap(member =>
        Object.hasOwn(carried, member.id) ? [[member.id, carried[member.id]]] : [])), next: {},
      movement: movement.get(ship.id),
    };
  }
  combat.round += 1;
  combat.phase = "actions";
  combat.ships = roundShips;
  combat.order = active.map(ship => ship.id).sort((left, right) => roundShips[right].startSap - roundShips[left].startSap);
  combat.current = combat.order[0];
  combat.revision = randomUUID();
  logAction(combat, "Round " + combat.round + " began.");
}

export function endShipRound(combat) {
  requireRule(combat.phase === "actions", "There is no round in progress.", 409);
  for (const round of Object.values(combat.ships)) {
    round.unspent = round.sap;
    round.sap = 0;
  }
  combat.current = null;
  combat.phase = "between";
  combat.revision = randomUUID();
  logAction(combat, "Round " + combat.round + " ended. Unspent SAP expired.");
}

function actionParameters(action, data, ship, ships, combat, round, member, preparing = false) {
  if (action.id === "assist") {
    const target = round.crew.find(item => item.id === data.crewTarget);
    requireRule(target && target.id !== member.id && (preparing || !round.used.includes(target.id)), "Choose another crew member who can still act.");
    return { args: { crewTarget: target.id }, detail: target.name,
      apply() { round.assists[target.id] = (round.assists[target.id] ?? 0) + 3; } };
  }
  if (action.id === "turn" || action.id === "rigging") {
    const amount = data.amount;
    const turning = action.id === "turn";
    requireRule(typeof amount === "number" && Number.isFinite(amount) &&
      (turning ? amount !== 0 && Math.abs(amount) <= ship.ship.turnSpeed : amount > 0 && ship.status.rigging + amount <= 1000000),
    turning ? "Enter a turn in degrees within the ship’s Turning Speed." : "Enter the speed increase set by the Sea Master.");
    return { args: { amount }, detail: turning ? amount + "°" : "+" + amount + " m per round",
      apply() {
        if (turning) ship.status.heading = ((ship.status.heading + amount) % 360 + 360) % 360;
        else ship.status.rigging += amount;
      } };
  }
  if (action.id === "fire" || action.id === "tender") {
    const target = ships.find(item => item.id === data.targetId && item.active && item.id !== ship.id);
    requireRule(target, "Choose another active ship as the target.");
    const pair = shipPair(ship.id, target.id);
    const distance = combat.distances[pair];
    requireRule(preparing || (Number.isFinite(distance) && (action.id === "fire" ? distance <= 12500 : distance < 50)),
      action.id === "fire" ? "Set a target distance within 12,500 m." : "Set a target within Boarding Distance (under 50 m).");
    if (action.id === "tender") {
      requireRule(preparing || !combat.lines[pair], "These ships are already tied together.");
      return { args: { targetId: target.id }, detail: target.ship.name,
        apply() { combat.lines[pair] = 5; } };
    }
    const weapon = Number.isInteger(data.weaponIndex) && ship.ship.weapons[data.weaponIndex];
    requireRule(weapon, "Choose a ship weapon.");
    requireRule(preparing || (round.fired[data.weaponIndex] ?? 0) < weapon.shotsPerRound,
      "This weapon has used all its shots for the round.");
    return { args: { targetId: target.id, weaponIndex: data.weaponIndex }, detail: weapon.name + " at " + target.ship.name,
      apply() { round.fired[data.weaponIndex] = (round.fired[data.weaponIndex] ?? 0) + 1; } };
  }
  if (action.id === "drop-anchor" || action.id === "draw-anchor") {
    const drop = action.id === "drop-anchor";
    requireRule(preparing || ship.status.anchored !== drop, drop ? "The anchor is already down." : "The anchor is already raised.");
    return { apply() { ship.status.anchored = drop; } };
  }
  if (action.id === "extinguish") {
    requireRule(preparing || ship.status.fires > 0, "This ship has no fires to extinguish.");
    return { apply() { ship.status.fires -= 1; } };
  }
  if (action.id === "combat-action") return { detail: "3 action points for " + member.name };
  return {};
}

export function takeShipAction(combat, ships, body, canAct) {
  requireRule(combat.phase === "actions" && combat.current === body.shipId && combat.revision === body.revision,
    "The ship turn changed. Review the current turn and try again.", 409);
  const ship = ships.find(item => item.id === combat.current);
  const round = combat.ships[ship.id];
  const member = round.crew.find(item => item.id === body.memberId);
  requireRule(member && !round.used.includes(member.id), "Choose a crew member who has not acted this round.", 409);
  requireRule(canAct(member), "You can only act for your own character.", 403);
  const held = round.held[member.id];
  if (Object.keys(round.held).length) {
    requireRule(held && ["prepared", "skip"].includes(body.action), "Resolve or skip the prepared actions first.");
  }
  const options = actionOptions(ship.ship);
  const action = options.find(option => option.id === (body.action === "prepared" ? held?.action : body.action));
  requireRule(action, "Choose an available Ship Action.");
  let params;
  let cost = 0;
  if (action.id === "prepare") {
    const next = options.find(option => option.id === body.preparedAction);
    requireRule(next && next.cost < 20 && next.id !== "skip", "Choose an action that costs less than 20 SAP.");
    const { args } = actionParameters(next, body, ship, ships, combat, round, member, true);
    params = { detail: next.name, apply() { round.next[member.id] = { action: next.id, ...args }; } };
  } else {
    params = actionParameters(action, body.action === "prepared" ? held : body, ship, ships, combat, round, member);
  }
  if (body.action !== "prepared" && action.id !== "skip") {
    const assist = action.id === "combat-action" ? 0 : round.assists[member.id] ?? 0;
    cost = Math.max(0, action.cost - (member.effects?.discounts[action.id] ?? 0) - assist);
  }
  requireRule(cost <= round.sap, "This ship does not have enough SAP for that action.");
  params.apply?.();
  if (action.id !== "prepare" && ["turn", "rigging", "drop-anchor", "draw-anchor", "extinguish"].includes(action.id)) {
    ship.statusRevision = randomUUID();
  }
  round.sap -= cost;
  round.used.push(member.id);
  delete round.held[member.id];
  const name = body.action === "prepared" ? "Prepared " + action.name : action.name;
  logAction(combat, ship.ship.name + " · " + member.name + " · " + name + (params.detail ? " (" + params.detail + ")" : "") + " · " + cost + " SAP");
  const index = combat.order.indexOf(ship.id);
  for (let offset = 1; offset <= combat.order.length; offset++) {
    const id = combat.order[(index + offset) % combat.order.length];
    const candidate = combat.ships[id];
    if (candidate.used.length >= candidate.crew.length) continue;
    combat.current = id;
    combat.revision = randomUUID();
    return;
  }
  endShipRound(combat);
}
