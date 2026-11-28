import { actionOptions, distanceBand, localShipId, maxCrew, shipPair, shipStats, validateShip } from "./ship-rules.js";

export const shipPage = "/projects/PirateShipBuilder";
const libraryPath = "/pirate-system/ship-saves";
export const shipUrl = (campaign, id) => shipPage + "?" + new URLSearchParams({ campaign, ship: id });

function el(tag, content, className) {
  const node = document.createElement(tag);
  if (content !== undefined) node.textContent = content;
  if (className) node.className = className;
  return node;
}

function button(text, click, type = "button") {
  const node = el("button", text, "board-button");
  node.type = type;
  if (click) node.addEventListener("click", click);
  return node;
}

function field(label, name, { type = "text", value = "", options, ...props } = {}) {
  const wrapper = el("label", label);
  const control = el(type === "textarea" ? "textarea" : options ? "select" : "input");
  control.name = name;
  if (options) control.append(...options.map(([id, name]) => new Option(name, id)));
  else if (type !== "textarea") control.type = type;
  Object.assign(control, props, { value });
  wrapper.append(control);
  return wrapper;
}

const textField = (label, name, maxLength, value, required = false) => field(label, name, { value, maxLength, required });
const numberField = (label, name, value, { step = "1", min = 0, max, required = true } = {}) =>
  field(label, name, { type: "number", value, step, min, ...(max !== undefined && { max }), required });
const selectField = (label, name, options, value = "", required = true) => field(label, name, { options, value, required });
const checkField = (label, name, checked = false, value = "on") => field(label, name, { type: "checkbox", checked, value });
const shipChoices = ships => ships.map(entry => [entry.id, entry.name]);

const compendiumPath = "/pirate-system/ship-compendium";

const localKey = account => "pirate-ttrpg:ship-saves:" + account.key;
function localShipEntries(key) {
  const entries = JSON.parse(localStorage.getItem(key) ?? "[]");
  if (!Array.isArray(entries)) throw new Error("My Ships could not be read from this browser.");
  return entries;
}

export function readLocalShips(account) {
  try {
    return localShipEntries(localKey(account)).filter(entry => localShipId.test(entry?.id) && typeof entry.ship?.name === "string");
  } catch {
    return [];
  }
}

function updateLocalShips(account, change) {
  const key = localKey(account);
  const write = () => {
    const entries = localShipEntries(key);
    const result = change(entries);
    localStorage.setItem(key, JSON.stringify(entries));
    return result;
  };
  return navigator.locks ? navigator.locks.request(key, write) : write();
}

const shipCollator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const sourceLabel = { local: "Local", cloud: "Cloud", compendium: "Compendium" };

export async function mountShipBuilder(container, { account, campaign, shipId, request }) {
  container.append(document.getElementById("ship-builder").content.cloneNode(true));
  const view = container.lastElementChild;
  const form = view.querySelector("[data-ship-editor]");
  const fields = form.querySelector("[data-ship-fields]");
  const library = view.querySelector("[data-ship-library]");
  const libraryPanel = library.querySelector("#ship-library-panel");
  const libraryToggle = library.querySelector("[data-toggle-ship-library]");
  const minimizeLibrary = library.querySelector("[data-minimize-ship-library]");
  const libraryList = library.querySelector("[data-ship-library-list]");
  const sourceButtons = [...library.querySelectorAll("[data-ship-source]")];
  const search = library.querySelector("[data-ship-search]");
  const sort = library.querySelector("[data-ship-sort]");
  const order = library.querySelector("[data-ship-order]");
  const type = library.querySelector("[data-ship-type]");
  const storage = library.querySelector("[data-ship-storage]");
  const importFile = view.querySelector("[data-ship-import-file]");
  const importButton = view.querySelector("[data-import-ship]");
  const editToggle = view.querySelector("[data-toggle-ship-edit]");
  const remove = view.querySelector("[data-delete-ship]");
  const saveButtons = [...view.querySelectorAll("[data-save-ship]")];
  const error = view.querySelector("[role=alert]");
  const status = form.querySelector("[role=status]");
  const canPublish = ["writer", "owner"].includes(account.pirateRole);
  const campaignPath = campaign ? "/pirate-campaigns/campaigns/" + encodeURIComponent(campaign) + "/ships" : null;
  const sources = { cloud: [], compendium: [] };
  let source = "compendium";
  let current = null;
  let editing = false;
  let dirty = false;
  let busy = false;

  function addPart(kind, data = {}) {
    const row = el("fieldset", undefined, "ship-builder-part");
    const weapon = kind === "weapon";
    row.append(el("legend", weapon ? "Weapon" : "Ability"), textField(weapon ? "Weapon name" : "Ability name", "name", 100, data.name, true));
    if (weapon) {
      row.append(textField("Attack", "attack", 100, data.attack), textField("Damage", "damage", 100, data.damage),
        numberField("Shots per round", "shotsPerRound", data.shotsPerRound ?? 1, { min: 1, max: 100 }),
        field("Weapon notes", "notes", { type: "textarea", maxLength: 1000, rows: 2, value: data.notes ?? "" }));
    } else {
      row.append(numberField("SAP cost (blank for passive)", "cost", data.cost ?? "", { max: 1000, required: false }),
        field("Description", "description", { type: "textarea", maxLength: 2000, rows: 2, value: data.description ?? "" }));
    }
    const removePart = el("div", undefined, "character-actions");
    removePart.append(button("Remove " + kind, () => { row.remove(); dirty = true; }));
    row.append(removePart);
    form.querySelector(weapon ? "[data-ship-weapons]" : "[data-ship-abilities]").append(row);
  }

  function setEditing(enabled) {
    const canEdit = !campaign || current?.canEdit === true;
    editing = canEdit && enabled;
    fields.disabled = !editing;
    editToggle.hidden = !canEdit;
    editToggle.setAttribute("aria-pressed", String(editing));
  }

  function renderEditor(entry, { data = entry?.ship ?? {}, edit = false, draft = false } = {}) {
    current = entry;
    dirty = draft;
    form.querySelector("[data-ship-stats]").replaceChildren(
      textField("Ship name", "name", 100, data.name, true), textField("Ship type", "type", 100, data.type),
      ...shipStats.map(([id, label, step, min = 0]) => numberField(label, id, data[id] ?? min, {
        step, min, max: id === "turnSpeed" ? 360 : id === "recommendedCrew" ? maxCrew : 1000000000,
      })),
      textField("Cargo unit", "cargoUnit", 40, data.cargoUnit),
      field("Notes", "notes", { type: "textarea", maxLength: 4000, rows: 3, value: data.notes ?? "" }),
    );
    form.querySelector("[data-ship-weapons]").replaceChildren();
    form.querySelector("[data-ship-abilities]").replaceChildren();
    for (const weapon of data.weapons ?? []) addPart("weapon", weapon);
    for (const ability of data.abilities ?? []) addPart("ability", ability);
    setEditing(edit);
    importButton.hidden = Boolean(campaign);
    for (const save of saveButtons) {
      const destination = save.dataset.saveShip;
      save.hidden = campaign ? destination !== "campaign" || !entry?.canEdit
        : destination === "campaign" || (destination === "compendium" && !canPublish);
    }
    view.querySelector("h1").textContent = campaign ? data.name ?? "Campaign Ship" : "Ship Builder";
    renderLibrary();
  }

  function availableShips() {
    if (source === "compendium") return sources.compendium;
    const entries = [...readLocalShips(account).map(entry => ({ ...entry, ...entry.ship, origin: "local" })), ...sources.cloud];
    return entries.filter(entry => !storage.value || entry.origin === storage.value);
  }

  function renderLibrary() {
    if (campaign) return;
    remove.hidden = source !== "personal" || !["local", "cloud"].includes(current?.origin);
    for (const tab of sourceButtons) tab.setAttribute("aria-pressed", String(tab.dataset.shipSource === source));
    library.querySelector("[data-ship-storage-field]").hidden = source === "compendium";
    library.querySelector("[data-ship-library-hint]").textContent = source === "personal"
      ? "Local ships are saved in this browser. Cloud ships are private to your account."
      : canPublish ? "Shared with all users." : "Anyone can load ships. Pirate Writers can publish to the Compendium.";
    const list = availableShips();
    const typeFilter = type.value;
    const types = [...new Set(list.map(entry => entry.type).filter(Boolean))].sort(shipCollator.compare);
    type.replaceChildren(new Option("All types", ""), ...types.map(label => new Option(label, label)));
    if (types.includes(typeFilter)) type.value = typeFilter;
    const terms = search.value.trim().toLowerCase().split(/\s+/).filter(Boolean);
    const field = sort.value;
    const multiplier = order.value === "desc" ? -1 : 1;
    const filtered = list.filter(entry =>
      (!type.value || type.value === entry.type) && terms.every(term => (entry.name + " " + (entry.type ?? "")).toLowerCase().includes(term)));
    filtered.sort((first, second) => multiplier * (field === "health" ? first.health - second.health
      : shipCollator.compare(first[field] ?? "", second[field] ?? "")) || shipCollator.compare(first.name, second.name));
    library.querySelector("[data-ship-count]").textContent = filtered.length
      ? filtered.length + (filtered.length === 1 ? " ship" : " ships")
      : list.length ? "No matching ships." : "No saved ships in this list.";
    libraryList.replaceChildren(...filtered.map(entry => {
      const row = el("li");
      const open = button(entry.name, () => {
        if (!canLeave()) return;
        void work(async () => {
          const record = entry.origin === "local" ? readLocalShips(account).find(ship => ship.id === entry.id)
            : await request((entry.origin === "cloud" ? libraryPath : compendiumPath) + "/" + encodeURIComponent(entry.id));
          if (!record) throw new Error("This local ship is no longer available.");
          renderEditor({ ...record, origin: entry.origin });
          status.textContent = entry.name + " loaded from " + sourceLabel[entry.origin] + ".";
        });
      });
      open.setAttribute("aria-current", String(entry.id === current?.id && entry.origin === current?.origin));
      open.append(el("small", [entry.type, entry.health + " Hull Health", source === "personal" && sourceLabel[entry.origin]]
        .filter(Boolean).join(" · ")));
      row.append(open);
      return row;
    }));
  }

  function setLibraryOpen(open) {
    library.classList.toggle("is-open", open);
    libraryPanel.inert = !open;
    libraryToggle.textContent = open ? "Close Ships" : "Open Ships";
    libraryToggle.setAttribute("aria-expanded", String(open));
  }

  function canLeave() {
    return !busy && (!dirty || window.confirm("Discard the unsaved ship changes?"));
  }

  async function work(fn) {
    if (busy) return;
    busy = true;
    form.inert = library.inert = true;
    error.textContent = status.textContent = "";
    try {
      await fn();
    } catch (problem) {
      error.textContent = problem.message;
    } finally {
      busy = form.inert = library.inert = false;
    }
  }

  async function refreshLibraries() {
    const results = await Promise.allSettled([
      request(libraryPath).then(({ ships }) => { sources.cloud = ships.map(entry => ({ ...entry, origin: "cloud" })); }),
      request(compendiumPath).then(({ ships }) => { sources.compendium = ships.map(entry => ({ ...entry, origin: "compendium" })); }),
    ]);
    renderLibrary();
    if (results.some(result => result.status === "rejected")) {
      throw new Error("A cloud ship list could not be loaded. Use Refresh to try again.");
    }
  }

  function readNamed(section) {
    return Object.fromEntries([...section.querySelectorAll("[name]")].map(control => [control.name, control.value]));
  }

  function readDraft() {
    const ship = readNamed(form.querySelector("[data-ship-stats]"));
    for (const [id] of shipStats) ship[id] = Number(ship[id]);
    ship.weapons = [...form.querySelectorAll("[data-ship-weapons] > fieldset")].map(row => {
      const weapon = readNamed(row);
      return { ...weapon, shotsPerRound: Number(weapon.shotsPerRound) };
    });
    ship.abilities = [...form.querySelectorAll("[data-ship-abilities] > fieldset")].map(row => {
      const ability = readNamed(row);
      return { ...ability, cost: ability.cost === "" ? null : Number(ability.cost) };
    });
    return validateShip(ship);
  }

  function findLocalRevision(entries, entry) {
    const index = entries.findIndex(item => item.id === entry.id);
    if (index === -1 || entries[index].etag !== entry.etag) throw new Error("This local ship changed. Reopen it from My Ships.");
    return index;
  }

  async function saveShip(destination) {
    const ship = readDraft();
    if (destination === "personal") destination = account.canUseCloudSharing ? "cloud" : "local";
    let record;
    if (destination !== "local") {
      const existing = current?.origin === destination ? current : null;
      const endpoint = destination === "campaign" ? campaignPath : destination === "cloud" ? libraryPath : compendiumPath;
      try {
        record = await request(existing ? endpoint + "/" + encodeURIComponent(existing.id) : endpoint, {
          body: { ship }, headers: existing ? { "If-Match": existing.etag } : undefined,
        });
      } catch (problem) {
        const serviceUnavailable = problem instanceof TypeError || [502, 503, 504].includes(problem.status);
        if (destination !== "cloud" || !serviceUnavailable) throw problem;
        destination = "local";
      }
    }
    if (destination === "local") {
      const existing = current?.origin === "local" ? current : null;
      record = await updateLocalShips(account, entries => {
        const saved = { id: existing?.id ?? "local:" + crypto.randomUUID(), etag: crypto.randomUUID(), ship };
        if (existing) entries[findLocalRevision(entries, existing)] = saved;
        else entries.push(saved);
        return saved;
      });
    } else if (destination !== "campaign") {
      sources[destination] = [...sources[destination].filter(entry => entry.id !== record.id), { ...record, origin: destination }];
    }
    if (!campaign) {
      source = destination === "compendium" ? "compendium" : "personal";
      storage.value = "";
      type.value = "";
      search.value = "";
      setLibraryOpen(true);
    }
    renderEditor({ ...record, origin: destination }, { edit: editing });
    status.textContent = {
      campaign: "Campaign ship saved.",
      compendium: "Ship saved to the Compendium.",
      cloud: "Ship saved to My Ships in the cloud.",
      local: "Ship saved to My Ships in this browser.",
    }[destination];
  }

  form.addEventListener("submit", event => event.preventDefault());
  form.addEventListener("input", () => { dirty = true; });
  form.querySelector("[data-add-weapon]").addEventListener("click", () => { addPart("weapon"); dirty = true; });
  form.querySelector("[data-add-ability]").addEventListener("click", () => { addPart("ability"); dirty = true; });
  libraryToggle.addEventListener("click", () => {
    const open = !library.classList.contains("is-open");
    setLibraryOpen(open);
    if (open) minimizeLibrary.focus();
  });
  minimizeLibrary.addEventListener("click", () => { setLibraryOpen(false); libraryToggle.focus(); });
  library.querySelector("[data-refresh-ships]").addEventListener("click", () => { void work(refreshLibraries); });
  library.querySelector("[data-new-ship]").addEventListener("click", () => {
    if (!canLeave()) return;
    renderEditor(null, { edit: true });
    status.textContent = "New ship.";
    form.querySelector("[name=name]").focus();
  });
  for (const tab of sourceButtons) tab.addEventListener("click", () => { source = tab.dataset.shipSource; renderLibrary(); });
  search.addEventListener("input", renderLibrary);
  for (const control of [sort, order, type, storage]) control.addEventListener("change", renderLibrary);
  editToggle.addEventListener("click", () => {
    setEditing(!editing);
    status.textContent = editing ? "Edit mode enabled." : "View mode enabled.";
  });
  for (const save of saveButtons) save.addEventListener("click", () => { void work(() => saveShip(save.dataset.saveShip)); });
  view.querySelector("[data-export-ship]").addEventListener("click", () => {
    void work(() => {
      const ship = readDraft();
      const url = URL.createObjectURL(new Blob([JSON.stringify(ship, null, 2)], { type: "application/json" }));
      const download = el("a");
      const fileName = ship.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "ship";
      download.href = url;
      download.download = fileName + "-builder.json";
      view.append(download);
      download.click();
      download.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
      status.textContent = "Ship exported.";
    });
  });
  importButton.addEventListener("click", () => { if (!campaign && canLeave()) importFile.click(); });
  importFile.addEventListener("change", () => {
    const file = importFile.files[0];
    importFile.value = "";
    if (!file || campaign) return;
    void work(async () => {
      if (file.size > 1000000) throw new Error("Choose a ship JSON file under 1 MB.");
      let ship;
      try {
        ship = JSON.parse((await file.text()).replace(/^\uFEFF/, ""));
      } catch {
        throw new Error("Choose a valid ship JSON file.");
      }
      renderEditor(null, { data: validateShip(ship), edit: true, draft: true });
      status.textContent = "Ship imported as a draft.";
    });
  });
  remove.addEventListener("click", () => {
    if (!current || !window.confirm("Delete " + current.ship.name + " from My Ships?")) return;
    void work(async () => {
      if (current.origin === "local") await updateLocalShips(account, entries => entries.splice(findLocalRevision(entries, current), 1));
      else {
        await request(libraryPath + "/" + encodeURIComponent(current.id), { method: "DELETE" });
        sources.cloud = sources.cloud.filter(entry => entry.id !== current.id);
      }
      renderEditor(null);
      status.textContent = "Ship deleted.";
    });
  });

  library.hidden = Boolean(campaign);
  renderEditor(null);
  if (campaign) {
    await work(async () => {
      const entry = await request(campaignPath + "/" + encodeURIComponent(shipId ?? ""));
      renderEditor({ ...entry, origin: "campaign" });
      if (!entry.canEdit) status.textContent = "View only";
    });
  } else {
    await work(refreshLibraries);
  }
}

function labeledStats(items) {
  const list = el("dl", undefined, "ship-status-stats");
  for (const [label, value] of items) {
    const item = el("div");
    item.append(el("dt", label), el("dd", value));
    list.append(item);
  }
  return list;
}

export function mountShipCombat(panel, { request, path }) {
  const content = panel.querySelector("[data-ship-combat-content]");
  const error = panel.querySelector("[data-ship-combat-error]");
  let data;
  let renderKey;
  let isSeaMaster;
  let pair = [];
  let pending = false;

  async function send(body, url = path + "/ship-combat", control, showError = error) {
    if (pending) return false;
    pending = true;
    if (control) control.disabled = true;
    showError.textContent = "";
    try {
      await request(url, { body });
      return true;
    } catch (problem) {
      showError.textContent = problem.message;
      return false;
    } finally {
      pending = false;
      if (control) control.disabled = false;
    }
  }

  function configure(entry, statusOnly = false) {
    const { roster } = data;
    const dialog = el("dialog", undefined, "ship-config-dialog");
    const form = el("form", undefined, "board-tools board-control-stack");
    const title = el("h2", entry.name + (statusOnly ? " Status" : " Crew"));
    title.id = "ship-config-title";
    dialog.setAttribute("aria-labelledby", title.id);
    form.append(title);
    const error = el("p", undefined, "character-error");
    error.setAttribute("role", "alert");
    const fields = el("fieldset", undefined, "board-control-stack");
    if (statusOnly) {
      fields.append(numberField("Current Hull Health", "health", entry.status.health, { max: entry.ship.health }),
        numberField("Heading (degrees)", "heading", entry.status.heading, { step: "any", max: 359.999999 }),
        numberField("Fires", "fires", entry.status.fires, { max: 1000 }),
        numberField("Rigging speed bonus (m per round)", "rigging", entry.status.rigging, { step: "any", max: 1000000 }),
        checkField("Anchored", "anchored", entry.status.anchored));
    } else {
      const { crew } = entry;
      fields.append(checkField("Active in ship combat", "active", entry.active),
        numberField("Crew size", "size", crew.size, { max: maxCrew }),
        numberField("Camaraderie", "camaraderie", crew.camaraderie, { min: -1000000, max: crew.size * 5 }),
        numberField("Other SAP modifiers", "sapAdjustment", crew.sapAdjustment, { min: -1000000, max: 1000000 }));
      const groups = el("div", undefined, "ship-crew-options board-control-stack");
      groups.append(el("h3", "Assigned Characters"));
      for (const character of roster.characters) {
        groups.append(checkField(character.name, "character", crew.characters.includes(character.id), character.id));
      }
      if (!roster.characters.length) groups.append(el("p", "No assigned characters.", "board-hint"));
      groups.append(el("h3", "Assigned NPCs"));
      for (const npc of roster.npcs) {
        const quantity = numberField(npc.name, "npc:" + npc.id, crew.npcs.find(item => item.id === npc.id)?.count ?? 0, { max: maxCrew });
        groups.append(quantity);
      }
      if (!roster.npcs.length) groups.append(el("p", "No assigned NPCs.", "board-hint"));
      const preview = el("p", undefined, "board-hint");
      const refresh = () => {
        const size = form.elements.size.valueAsNumber || 0;
        const count = form.querySelectorAll('[name="character"]:checked').length +
          roster.npcs.reduce((sum, npc) => sum + (form.elements["npc:" + npc.id].valueAsNumber || 0), 0);
        form.elements.camaraderie.max = size * 5;
        preview.textContent = count > size ? "Assigned crew exceed the crew size by " + (count - size) + "."
          : (size - count) + " unnamed crew · " + size * 5 + " maximum Camaraderie";
      };
      fields.append(groups, preview);
      form.addEventListener("input", refresh);
      form.append(fields);
      refresh();
    }
    if (!fields.parentNode) form.append(fields);
    const footer = el("div", undefined, "ship-button-row");
    const save = button(statusOnly ? "Save Status" : "Save Crew", undefined, "submit");
    footer.append(button("Cancel", () => dialog.close()), save);
    form.append(error, footer);
    dialog.append(form);
    panel.append(dialog);
    dialog.addEventListener("close", () => dialog.remove(), { once: true });
    form.addEventListener("submit", async event => {
      event.preventDefault();
      const values = new FormData(form);
      const number = name => Number(values.get(name));
      const body = statusOnly ? {
        health: number("health"), heading: number("heading"), fires: number("fires"), rigging: number("rigging"),
        anchored: values.has("anchored"), revision: entry.statusRevision,
      } : {
        active: values.has("active"), size: number("size"), camaraderie: number("camaraderie"), sapAdjustment: number("sapAdjustment"),
        characters: values.getAll("character"), npcs: roster.npcs.flatMap(npc =>
          number("npc:" + npc.id) ? [{ id: npc.id, count: number("npc:" + npc.id) }] : []),
      };
      if (await send(body, path + "/ships/" + entry.id + "/" + (statusOnly ? "status" : "crew"), save, error)) dialog.close();
    });
    dialog.showModal();
  }

  function showDistances(active) {
    const details = el("details", undefined, "ship-combat-entry");
    details.dataset.shipDetails = "distances";
    details.append(el("summary", "Distances and Tender Lines"));
    const form = el("form", undefined, "board-tools board-control-stack");
    const fallback = pair.every(id => active.some(item => item.id === id)) && pair.length === 2;
    const source = selectField("Ship", "shipId", shipChoices(active), fallback ? pair[0] : active[0].id);
    const target = selectField("Other ship", "targetId", []);
    const measurement = numberField("Distance (m)", "distance", "", { step: "any", max: 1000000000 });
    const meters = measurement.querySelector("input");
    const info = el("p", undefined, "board-hint");
    const ropes = numberField("Ropes remaining (0 to untie)", "ropes", 0, { max: 5, required: false });
    const ropeInput = ropes.querySelector("input");
    const save = button("Set Distance", undefined, "submit");
    const cut = button("Update Ropes", () => send({
      operation: "lines", shipId: form.elements.shipId.value, targetId: form.elements.targetId.value, value: ropeInput.valueAsNumber,
    }, undefined, cut));
    const refresh = () => {
      const key = shipPair(form.elements.shipId.value, form.elements.targetId.value);
      pair = [form.elements.shipId.value, form.elements.targetId.value];
      const distance = data.combat.distances[key];
      const count = data.combat.lines[key] ?? 0;
      meters.value = distance ?? "";
      info.textContent = [distance === undefined ? "Distance unset" : distanceBand(distance) + " Distance", count && count + " ropes attached"].filter(Boolean).join(" · ");
      ropes.hidden = cut.hidden = !count;
      ropeInput.max = count;
      ropeInput.value = count;
    };
    function updateTargets() {
      const select = form.elements.targetId;
      const others = active.filter(item => item.id !== form.elements.shipId.value);
      const selected = others.find(item => item.id === pair[1]);
      select.replaceChildren(...others.map(item => new Option(item.name, item.id)));
      select.value = selected?.id ?? others[0].id;
      refresh();
    }
    form.append(source, target, info, measurement, save, ropes, cut);
    source.addEventListener("change", updateTargets);
    target.addEventListener("change", refresh);
    meters.addEventListener("input", () => {
      if (meters.valueAsNumber >= 0) info.textContent = distanceBand(meters.valueAsNumber) + " Distance";
    });
    form.addEventListener("submit", event => {
      event.preventDefault();
      void send({ operation: "distance", shipId: form.elements.shipId.value, targetId: form.elements.targetId.value, value: meters.valueAsNumber }, undefined, save);
    });
    details.append(form);
    updateTargets();
    return details;
  }

  function shipCard(entry, open) {
    const { ship, status, crew } = entry;
    const round = data.combat.ships[entry.id];
    const card = el("details", undefined, "ship-combat-entry");
    card.dataset.shipDetails = entry.id;
    card.open = open;
    card.append(el("summary", entry.name + (entry.active ? "" : " · Inactive")));
    card.append(labeledStats([
      ["Hull", status.health + " / " + ship.health], ["Toughness", ship.toughness], ["Threshold", ship.damageThreshold],
      ["Heading", status.heading + "°"], ["Speed", status.anchored ? "Anchored" : ship.speed + status.rigging + " m"],
      ["Fires", status.fires], ["Crew", crew.size], ["Camaraderie", crew.camaraderie + " / " + crew.size * 5],
    ]));
    if (round) {
      const diceTotal = round.rolls.reduce((sum, roll) => sum + roll.total, 0);
      card.append(el("p", data.combat.phase === "actions"
        ? "SAP " + round.sap + " / " + Math.max(0, round.startSap) + " · " + (round.crew.length - round.used.length) + " crew actions left"
        : "Last round · " + (round.unspent ?? 0) + " SAP expired"));
      const roll = el("details", undefined, "ship-roll-breakdown");
      roll.append(el("summary", "Crew rolls " + diceTotal + " + Camaraderie " + round.camaraderie +
        (round.sapAdjustment ? " · Adjustment " + round.sapAdjustment : "")));
      const list = el("ul", undefined, "ship-combat-rolls");
      round.crew.forEach((member, index) => {
        const die = round.rolls[index];
        list.append(el("li", member.name + " · " + die.die + (die.die === die.total ? "" : " → " + die.total)));
      });
      roll.append(list);
      card.append(roll, el("p", "Round movement " + round.movement.distance + " m at " + round.movement.heading + "°", "board-hint"));
    } else if (crew.members.length) {
      const list = el("details", undefined, "ship-roll-breakdown");
      const members = el("ul", undefined, "ship-combat-rolls");
      members.append(...crew.members.map(member => el("li", member.name)));
      list.append(el("summary", "Crew Roster"), members);
      card.append(list);
    }
    if (ship.weapons.length) {
      const weapons = el("ul", undefined, "ship-combat-rolls");
      ship.weapons.forEach((weapon, index) => weapons.append(el("li",
        [weapon.name, weapon.attack && "Attack " + weapon.attack, weapon.damage && "Damage " + weapon.damage,
          (round?.fired[index] ?? 0) + " / " + weapon.shotsPerRound + " shots used", weapon.notes].filter(Boolean).join(" · "))));
      card.append(el("h3", "Weapons"), weapons);
    }
    if (ship.abilities.length) {
      const abilities = el("ul", undefined, "ship-combat-rolls");
      ship.abilities.forEach(ability => abilities.append(el("li",
        [ability.name, ability.cost === null ? "Passive" : ability.cost + " SAP", ability.description].filter(Boolean).join(" · "))));
      card.append(el("h3", "Abilities"), abilities);
    }
    if (isSeaMaster) {
      const controls = el("div", undefined, "ship-button-row");
      const crewButton = button("Set Crew", () => configure(entry));
      crewButton.disabled = data.combat.phase === "actions";
      controls.append(crewButton, button("Set Status", () => configure(entry, true)));
      card.append(controls);
    }
    return card;
  }

  function actionForm(entry, active) {
    const { combat } = data;
    const round = combat.ships[entry.id];
    const pendingPrepared = Object.keys(round.held).length > 0;
    const crew = round.crew.filter(member => member.canAct && !round.used.includes(member.id) && (!pendingPrepared || round.held[member.id]));
    if (!crew.length) return el("p", "Waiting for an eligible crew member to act.", "board-hint");
    const options = actionOptions(entry.ship);
    const form = el("form", undefined, "board-tools board-control-stack ship-action-form");
    const crewField = selectField("Crew member", "memberId", crew.map(member => [member.id, member.name]), crew[0].id);
    const action = selectField("Ship Action", "action", []);
    const args = el("div", undefined, "board-control-stack");
    const cost = el("p", undefined, "board-hint");
    const submit = button("Take Action", undefined, "submit");

    function updateFields() {
      const select = form.elements.action;
      const member = crew.find(item => item.id === form.elements.memberId.value);
      const action = select.value;
      const chosen = options.find(item => item.id === action);
      const assist = ["skip", "combat-action"].includes(action) ? 0 : round.assists[member.id] ?? 0;
      const discount = member.effects?.discounts[action] ?? 0;
      const price = Math.max(0, (chosen?.cost ?? 0) - assist - discount);
      cost.textContent = action ? price + " SAP" + (chosen && price < chosen.cost ? " (normally " + chosen.cost + ")" : "") : "";
      submit.disabled = !action || price > round.sap;
      args.replaceChildren();
      const parameters = el("div", undefined, "board-control-stack");
      function showParameters(action) {
        parameters.replaceChildren();
        if (action === "assist") parameters.append(selectField("Assist", "crewTarget", [
          ["", "Choose a crew member"], ...round.crew.filter(item => item.id !== member.id &&
            (select.value === "prepare" || !round.used.includes(item.id))).map(member => [member.id, member.name]),
        ]));
        if (["turn", "rigging"].includes(action)) parameters.append(numberField(
          action === "turn" ? "Turn in degrees (negative for port)" : "Speed increase set by Sea Master (m per round)",
          "amount", "", { step: "any", min: action === "turn" ? -entry.ship.turnSpeed : 0, max: action === "turn" ? entry.ship.turnSpeed : 1000000 },
        ));
        if (["fire", "tender"].includes(action)) {
          const targets = active.filter(ship => ship.id !== entry.id).map(ship => {
            const distance = combat.distances[shipPair(entry.id, ship.id)];
            const range = distance === undefined ? "distance unset" : distance + " m · " + distanceBand(distance);
            return [ship.id, ship.name + " · " + range];
          });
          parameters.append(selectField("Target ship", "targetId", [["", "Choose an active ship"], ...targets]));
        }
        if (action === "fire") parameters.append(selectField("Weapon", "weaponIndex", [
          ["", "Choose a weapon"], ...entry.ship.weapons.map((weapon, index) => [index, weapon.name]),
        ]));
      }
      if (action === "prepare") {
        const field = selectField("Action to prepare", "preparedAction", [["", "Choose an action"],
          ...options.filter(item => item.cost < 20 && item.id !== "skip").map(item => [item.id, item.name]),
        ]);
        args.append(field, parameters);
        field.addEventListener("change", () => showParameters(form.elements.preparedAction.value));
      } else {
        args.append(parameters);
        showParameters(action);
      }
    }
    function updateChoices() {
      const select = form.elements.action;
      const held = round.held[form.elements.memberId.value];
      const available = held ? [["prepared", "Resolve " + (options.find(item => item.id === held.action)?.name ?? "prepared action")],
        ["skip", "Skip"]] : [["", "Choose an action"], ...options.map(item => [item.id, item.name])];
      const previous = select.value;
      select.replaceChildren(...available.map(([id, name]) => new Option(name, id)));
      if (available.some(([id]) => id === previous)) select.value = previous;
      updateFields();
    }
    form.append(crewField, action, args, cost, submit);
    crewField.addEventListener("change", updateChoices);
    action.addEventListener("change", updateFields);
    form.addEventListener("submit", event => {
      event.preventDefault();
      const inputs = new FormData(form);
      const body = { ...Object.fromEntries(inputs), operation: "action", shipId: entry.id, revision: combat.revision };
      if (inputs.has("amount")) body.amount = Number(inputs.get("amount"));
      if (inputs.has("weaponIndex")) body.weaponIndex = Number(inputs.get("weaponIndex"));
      void send(body, undefined, submit);
    });
    updateChoices();
    return form;
  }

  return function render(snapshot, manager) {
    if (!snapshot) return;
    const key = JSON.stringify([snapshot, manager]);
    if (key === renderKey) return;
    renderKey = key;
    data = snapshot;
    isSeaMaster = manager;
    const { ships, combat } = data;
    const active = ships.filter(ship => ship.active);
    const current = active.find(ship => ship.id === combat.current);
    const opened = new Map([...content.querySelectorAll("[data-ship-details]")].map(details => [details.dataset.shipDetails, details.open]));
    content.replaceChildren();
    const heading = el("h2", combat.round ? "Round " + combat.round : "Ship Combat");
    content.append(heading);
    if (current) {
      content.append(el("p", current.name + " acts next", "ship-current-turn"), actionForm(current, active));
    } else {
      content.append(el("p", active.length ? "Ready for the next ship combat round."
        : manager ? "Add ships on the campaign page, then set their crews and activate them here." : "No ships are active in combat.", "board-hint"));
    }
    if (manager) {
      const controls = el("div", undefined, "ship-button-row");
      const start = button(current ? "End Round" : "Start Round", () => {
        if (current && !window.confirm("End the round and skip remaining crew actions?")) return;
        void send({ operation: current ? "end" : "start", revision: combat.revision }, undefined, start);
      });
      start.disabled = !active.length;
      controls.append(start);
      content.append(controls);
      if (active.length > 1) {
        const distances = showDistances(active);
        distances.open = opened.get("distances") ?? false;
        content.append(distances);
      }
    }
    const ordered = combat.order.map(id => ships.find(ship => ship.id === id)).filter(Boolean);
    for (const ship of [...ordered, ...ships.filter(ship => !ordered.includes(ship))]) {
      content.append(shipCard(ship, ship.id === current?.id || (opened.get(ship.id) ?? false)));
    }
    if (combat.log.length) {
      const log = el("details", undefined, "ship-combat-entry");
      log.dataset.shipDetails = "log";
      log.open = opened.get("log") ?? false;
      const list = el("ol", undefined, "ship-combat-rolls");
      list.append(...[...combat.log].reverse().map(({ round, text }) => el("li", "R" + round + " · " + text)));
      log.append(el("summary", "Action Log"), list);
      content.append(log);
    }
  };
}
