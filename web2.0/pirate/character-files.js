export const characterSlotPattern = /^slot[1-9]\d*$/;
export const characterStats = {
  Brawn: ["Rigging", "Lifting", "Pinning", "Swimming"],
  Finesse: ["Acrobatics", "Skulduggery", "Sneaking"],
  Grit: ["Nausea", "Resilience", "Tolerance"],
  Awareness: ["Fishing", "Investigation", "Intuition", "Tracking"],
  Brains: ["History", "Learning", "Tinkering"],
  Swagger: ["Infamy", "Influence", "Negotiation"],
};
export const maxRollModifier = 99999;
export const headshotAttackPenalty = 5;
export const headshotDamageMultiplier = 2;
const supportedVersions = new Set([1.1, 1.2, 1.3, 1.4, 1.5, 1.6, 1.7]);
const isRecord = value => Boolean(value) && typeof value === "object" && !Array.isArray(value);

export function typedToughness(stats, damageType) {
  if (!stats) return 0;
  const normalize = value => String(value || "").trim().toLowerCase();
  const requested = normalize(damageType);
  const entries = Array.isArray(stats.toughnessEntries) ? stats.toughnessEntries : [];
  const exact = entries.find(entry => normalize(entry?.type) === requested);
  if (exact) return Number(exact.amount) || 0;
  if (!["physical", "bludgeoning", "piercing", "slashing"].includes(requested)) return 0;
  const physical = entries.find(entry => normalize(entry?.type) === "physical");
  return Number(physical ? physical.amount : stats.toughness) || 0;
}

export function bleedingDamage(conditions) {
  return (Array.isArray(conditions) ? conditions : []).reduce((total, condition) => {
    const name = String(condition?.name || "").trim().toLowerCase();
    if (name !== "bleed" && name !== "bleeding") return total;
    return total + Math.max(0, condition?.hasStack ? Number(condition.stacks) || 0 : 1);
  }, 0);
}

export function defenseEnduranceCost(defense, shield, weapon) {
  if (defense === "brace") return Number(shield?.braceCost) || 0;
  if (defense === "parry") return Number(weapon?.enduranceCost) || 0;
  return 0;
}

export function resolveIncomingDamage({
  incoming, toughness, armorBreaker = 0, armorPiercing, headshot, bleed = 0, enduranceCost = 0,
  health, endurance, minHealth = 0, minEndurance = 0, maxHealth = Infinity, maxEndurance = Infinity,
}) {
  const mitigatedToughness = Math.max(0, toughness - armorBreaker) / (armorPiercing ? 2 : 1);
  const baseDamage = Math.max(0, incoming - mitigatedToughness);
  const totalDamage = baseDamage * (headshot ? headshotDamageMultiplier : 1) + bleed + enduranceCost;
  const availableEndurance = Math.max(0, endurance - minEndurance);
  const nextEndurance = Math.max(minEndurance, Math.min(endurance - Math.min(availableEndurance, totalDamage), maxEndurance));
  const nextHealth = Math.max(minHealth, Math.min(health - Math.max(0, totalDamage - availableEndurance), maxHealth));
  return {
    mitigatedToughness, baseDamage, totalDamage, availableEndurance, nextHealth, nextEndurance,
    healthLost: Math.max(0, health - nextHealth), enduranceLost: Math.max(0, endurance - nextEndurance),
  };
}

export function characterProtection({ settings = {}, finesse, armor, shield, useShield }) {
  const armorBreaker = Math.max(0, Number(settings.armorBreaker) || 0);
  const baseToughness = Number(armor?.toughness ?? 0) + (useShield ? Number(shield?.toughness ?? 0) : 0);
  return {
    evasion: settings.evasionOverride ?? Number(armor?.baseEvasion ?? 16) + Math.floor(finesse / 2),
    toughness: settings.toughnessOverride ?? Math.max(0, baseToughness - armorBreaker),
  };
}

export function characterResourceMaxima(stats, level, settings) {
  const otherStats = [stats.Brawn, stats.Finesse, stats.Awareness, stats.Brains, stats.Swagger];
  const [first, second] = otherStats.sort((a, b) => b - a);
  const endurance = Math.round((first + second + stats.Grit) / 2 * level);
  return {
    health: settings.healthMax ?? 15 + stats.Grit,
    endurance: settings.enduranceMax ?? Math.max(10, endurance),
  };
}

export function npcResourceMaxima(stats, difficulty) {
  const grit = Number(stats.Grit) || 0;
  const highest = Object.keys(characterStats).filter(stat => stat !== "Grit")
    .map(stat => Number(stats[stat]) || 0).sort((a, b) => b - a).slice(0, 2);
  const level = Math.max(1, Number(difficulty) || 1);
  return {
    health: 15 + grit,
    endurance: Math.floor((Math.floor(grit / 2) + highest.reduce((sum, value) => sum + value, 0)) * level),
  };
}

export function nextCharacterSlot(slots) {
  const occupied = new Set(slots);
  let number = 1;
  while (occupied.has(`slot${number}`)) number += 1;
  return `slot${number}`;
}

export function withLocalCharacterSaves(action) {
  return navigator.locks ? navigator.locks.request("pirate-character-saves", action) : action();
}

export function characterSummary(slot, character, updatedAt) {
  return {
    slot,
    name: typeof character.name === "string" ? character.name : "",
    crew: typeof character.crew === "string" ? character.crew : "",
    currentLevel: character.currentLevel,
    updatedAt,
  };
}

export async function readCharacterFile(file) {
  if (file.size > 990_000) throw new Error("Choose a character file smaller than 990 KB.");
  let character;
  try {
    character = JSON.parse((await file.text()).replace(/^\uFEFF/, ""));
  } catch {
    throw new Error("Choose a valid character JSON file.");
  }
  if (!isRecord(character) || !supportedVersions.has(character.version)) {
    throw new Error("Choose a supported Pirate character export (version 1.1–1.7).");
  }
  for (const key of ["__proto__", "constructor", "prototype"]) delete character[key];
  delete character.keepLocal;
  const arrayFields = ["levels", "level1", "levelStats", "levelSkills", "activeConditions", "equippedWeapons", "inventoryWeapons", "items", "inventoryItems", "expansions"];
  if (arrayFields.some(key => character[key] != null && !Array.isArray(character[key]))
    || ["levelStats", "levelSkills", "activeConditions", "equippedWeapons", "inventoryWeapons", "items", "inventoryItems"]
      .some(key => character[key]?.some(item => !isRecord(item)))) {
    throw new Error("This file contains invalid character data.");
  }
  return character;
}

export function downloadCharacter(character) {
  const { items, timestamp, keepLocal, ...data } = character;
  if (items !== undefined) data.inventoryItems = items;
  data.version ??= 1.7;
  const name = String(data.name ?? "").trim().replace(/[<>:"/\\|?*\x00-\x1F]/g, "");
  const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = `${name || "character"}.json`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
