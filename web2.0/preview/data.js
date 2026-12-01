import { randomUUID } from "node:crypto";
import { readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { createCompendium } from "compendium";
import { changeNavigation } from "compendium/navigation";
import { normalizeTypography } from "compendium/typography";

export function createCompendiumStore(compendiumFile, { loadSeed, getSeedVersion }) {
  let pendingSave = Promise.resolve();

  async function readCompendium() {
    try {
      return JSON.parse((await readFile(compendiumFile, "utf8")).replace(/^\uFEFF/, ""));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      return loadSeed();
    }
  }

  async function getCompendiumVersion() {
    try {
      const file = await stat(compendiumFile);
      return `${file.mtimeMs}:${file.size}`;
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      return getSeedVersion();
    }
  }
  function saveCompendium(update) {
    const save = pendingSave.then(async () => {
      const data = await readCompendium();
      const result = update(data);
      if (!result) return null;

      const temp = new URL(`compendium-${randomUUID()}.tmp`, compendiumFile);
      try {
        await writeFile(temp, JSON.stringify(data, null, 2) + "\n", { flag: "wx" });
        await rename(temp, compendiumFile);
      } finally {
        await rm(temp, { force: true });
      }
      return result;
    });
    pendingSave = save.catch(() => {});
    return save;
  }


  function saveCompendiumEntry(reference, values) {
    return saveCompendium(data => {
      const source = createCompendium(data).resolveEntry(reference);
      if (!source) return null;

      for (const [key, value] of Object.entries(values)) {
        if (key === "id" || key === "__proto__" || !Object.hasOwn(source.entry, key)) {
          throw new TypeError(`Invalid entry field: ${key}`);
        }
        if (typeof value !== typeof source.entry[key]
          || Array.isArray(value) !== Array.isArray(source.entry[key])
          || (value === null) !== (source.entry[key] === null)) {
          throw new TypeError(`Keep the original data type for "${key}".`);
        }
        source.entry[key] = value;
      }

      return source.entry;
    });
  }

  function saveCompendiumNavigation(change) {
    return saveCompendium(data => {
      changeNavigation(data, change);
      createCompendium(data);
      return data;
    });
  }

  function addCompendiumAbility({ tabId, classId, name, rank, type, description, actionCost, enduranceCost, cost } = {}) {
    name = typeof name === "string" ? name.trim() : "";
    description = typeof description === "string" ? description.trim() : "";
    if (!name || name.length > 200 || !description || description.length > 16000 || !Number.isInteger(rank) ||
      rank < 1 || rank > 5 || !["Action", "Passive", "Selection"].includes(type)) {
      throw new TypeError("Enter an ability name, rank from 1 to 5, type, and description.");
    }
    const optionalCost = value => {
      if (typeof value === "string" && value.trim().length <= 200) return value.trim();
      throw new TypeError("Enter a valid cost.");
    };
    const entry = { id: randomUUID(), class: classId, rank, name, description, type };
    if (type === "Action") {
      if (!Number.isSafeInteger(actionCost) || actionCost < 0) throw new TypeError("Enter a valid Action Cost.");
      entry.actionCost = actionCost;
      const endurance = optionalCost(enduranceCost ?? "");
      entry.enduranceCost = Number.isFinite(Number(endurance)) && Number(endurance) >= 0 ? Number(endurance) : endurance;
    } else if (type === "Selection") {
      entry.cost = optionalCost(cost ?? "");
    }
    return saveCompendium(data => {
      const tab = data.tabs.find(page => page.id === tabId);
      if (tab?.type !== "classes" || !tab.classPageStructure?.groups?.some(group => group.classes.includes(classId))) {
        throw new TypeError("Choose a class from the Compendium.");
      }
      const collections = data.collections ??= [];
      if (tab.collectionId === undefined) {
        tab.collectionId = `collection-${randomUUID()}`;
        collections.push({ id: tab.collectionId, entries: [] });
      }
      const collection = collections.find(item => item.id === tab.collectionId);
      if (!collection) return null;
      collection.entries.push(entry);
      return { configuration: data, entryId: entry.id };
    });
  }

  function deleteCompendiumAbility(reference) {
    return saveCompendium(data => {
      const source = createCompendium(data).resolveEntry(reference);
      if (!source) return null;
      if (source.section || source.tab.type !== "classes" || typeof source.entry.class !== "string") {
        throw new TypeError("Only class abilities can be deleted here.");
      }
      const collection = data.collections.find(item => item.id === source.tab.collectionId);
      collection.entries = collection.entries.filter(entry => entry.id !== reference.entryId);
      return data;
    });
  }

  function saveCompendiumTypography(settings) {
    return saveCompendium(data => {
      const typography = normalizeTypography(settings);
      if (Object.keys(typography).length) data.typography = typography;
      else delete data.typography;
      return data;
    });
  }

  return { readCompendium, getCompendiumVersion, saveCompendiumEntry, saveCompendiumNavigation,
    addCompendiumAbility, deleteCompendiumAbility, saveCompendiumTypography };
}
