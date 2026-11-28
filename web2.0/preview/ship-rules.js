export const maxCrew = 1000;
export const localShipId = /^local:[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i;

export const shipStats = [
  ["health", "Hull Health", "1", 1],
  ["toughness", "Toughness", "1"],
  ["damageThreshold", "Damage Threshold", "1"],
  ["speed", "Normal Speed (m per round)", "any"],
  ["turnSpeed", "Turning Speed (degrees)", "any"],
  ["cargoCapacity", "Carry Capacity", "any"],
  ["passengerCapacity", "Passenger Capacity", "1"],
  ["length", "Hull Length (m)", "any"],
  ["recommendedCrew", "Recommended Crew", "1"],
];

export const shipActions = {
  assist: ["Assist", 0],
  "drop-anchor": ["Drop Anchor", 5],
  "combat-action": ["Perform a Combat Action", 10],
  turn: ["Turn", 10],
  extinguish: ["Extinguish Fire", 10],
  fire: ["Fire Weapon", 15],
  rigging: ["Adjust Rigging", 15],
  "draw-anchor": ["Draw Anchor", 15],
  tender: ["Tender", 20],
  prepare: ["Prepare", 20],
  skip: ["Skip", 0],
};

export function actionOptions(ship) {
  return [
    ...Object.entries(shipActions).map(([id, [name, cost]]) => ({ id, name, cost })),
    ...ship.abilities.flatMap(({ name, cost }, index) => cost === null ? [] : [{ id: "ability:" + index, name, cost }]),
  ];
}

export function distanceBand(meters) {
  if (meters < 50) return "Boarding";
  if (meters <= 12500) return "Short";
  if (meters <= 25000) return "Medium";
  if (meters <= 50000) return "Long";
  return "Beyond Long";
}

export const shipPair = (first, second) => [first, second].sort().join(":");

export class ShipValidationError extends Error {}

export const bounded = (value, min, max, integer = false) =>
  typeof value === "number" && Number.isFinite(value) && value >= min && value <= max && (!integer || Number.isInteger(value));

function text(value, label, maximum, required = false) {
  const cleaned = typeof value === "string" ? value.trim() : "";
  if ((required && !cleaned) || cleaned.length > maximum) {
    throw new ShipValidationError(label + " must " + (required ? "have 1 to " : "use at most ") + maximum + " characters.");
  }
  return cleaned;
}

export function validateShip(data) {
  const ship = {
    name: text(data?.name, "Ship name", 100, true), type: text(data.type, "Ship type", 100),
    cargoUnit: text(data.cargoUnit, "Cargo unit", 40), notes: text(data.notes, "Notes", 4000),
  };
  for (const [key, label, step, min = 0] of shipStats) {
    const maximum = key === "recommendedCrew" ? maxCrew : key === "turnSpeed" ? 360 : 1000000000;
    const value = data[key] ?? min;
    if (!bounded(value, min, maximum, step === "1")) throw new ShipValidationError("Enter a valid value for " + label + ".");
    ship[key] = value;
  }
  const list = (value, name, convert) => {
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.length > 100) throw new ShipValidationError("Add up to 100 " + name + ".");
    return value.map(convert);
  };
  ship.weapons = list(data.weapons, "weapons", weapon => {
    const shotsPerRound = weapon?.shotsPerRound ?? 1;
    if (!bounded(shotsPerRound, 1, 100, true)) throw new ShipValidationError("Enter 1 to 100 shots per weapon per round.");
    return {
      name: text(weapon?.name, "Weapon name", 100, true),
      attack: text(weapon.attack, "Weapon attack", 100), damage: text(weapon.damage, "Weapon damage", 100),
      notes: text(weapon.notes, "Weapon notes", 1000), shotsPerRound,
    };
  });
  ship.abilities = list(data.abilities, "abilities", ability => {
    const cost = ability?.cost ?? null;
    if (cost !== null && !bounded(cost, 0, 1000, true)) throw new ShipValidationError("Enter a whole SAP cost from 0 to 1,000.");
    return { name: text(ability?.name, "Ability name", 100, true), cost, description: text(ability.description, "Ability description", 2000) };
  });
  return ship;
}
