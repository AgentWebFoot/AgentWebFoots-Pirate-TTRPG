const iconIds = new Set([
  "alarmed", "bleeding", "blinded", "burning", "calm", "concussed", "deafened", "defenseless", "difficulty",
  "grappled", "improvement", "intoxicated", "regeneration", "restoration", "restrained", "poisoned",
  "soaked", "sprained", "staggered", "stunned", "toppled", "unconscious", "winded",
]);

export const conditionKey = name => String(name ?? "").trim().toLowerCase().replace(/^regneration$/, "regeneration");
export const maxConditionStacks = 9999;
const svgNamespace = "http://www.w3.org/2000/svg";

export function conditionIconId(name) {
  const key = conditionKey(name);
  return iconIds.has(key) ? key : "condition";
}

export function conditionIconHref(name) {
  return `/games/PirateSystem/condition-icons.svg#${conditionIconId(name)}`;
}

export function createConditionIcon(name) {
  const icon = document.createElementNS(svgNamespace, "svg");
  icon.classList.add("condition-icon");
  icon.setAttribute("width", "1em");
  icon.setAttribute("height", "1em");
  icon.setAttribute("fill", "currentColor");
  icon.setAttribute("aria-hidden", "true");
  icon.setAttribute("focusable", "false");
  const use = document.createElementNS(svgNamespace, "use");
  use.setAttribute("href", conditionIconHref(name));
  icon.append(use);
  return icon;
}

export function conditionEntries(entries) {
  return (Array.isArray(entries) ? entries : []).flatMap((entry, index) => {
    if (typeof entry?.name !== "string" || !entry.name.trim()) return [];
    return [{
      ...entry,
      id: entry.id ?? `legacy:${index}`,
      hasStack: Boolean(entry.hasStack) || conditionKey(entry.name) === "improvement",
    }];
  });
}

export function conditionStacks(value) {
  const count = Number(value);
  return Number.isFinite(count) ? Math.max(1, Math.trunc(count)) : 1;
}
