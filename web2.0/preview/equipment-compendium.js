import { mountCompendium } from "/compendium/browser/index.js";
import { createCompendium } from "/compendium/index.js";
import { createConditionIcon } from "/games/PirateSystem/conditions.js";

const tableColumns = {
  weapons: [
    ["name", "Name"], ["type", "Type"], ["attackStats", "Attack Stat"], ["damageDice", "Damage"],
    ["damageType", "Damage Type"], ["enduranceCost", "Evasion Cost"], ["properties", "Properties"], ["cost", "Cost"],
  ],
  armors: [
    ["name", "Name"], ["baseEvasion", "Base Evasion"], ["toughness", "Toughness Bonus"],
    ["dashPenalty", "Dash Penalty"], ["properties", "Properties"], ["cost", "Cost"],
  ],
  shields: [
    ["name", "Name"], ["toughness", "Toughness Bonus"], ["braceCost", "Brace Endurance Cost"],
    ["dashPenalty", "Dash Penalty"], ["properties", "Properties"], ["cost", "Cost"],
  ],
  generalItems: [["name", "Name"], ["description", "Description"], ["amountCharges", "Amount/Charges"], ["cost", "Cost"]],
};

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const propertyName = value => String(value).replace(/\s*\([^)]*\)\s*$/, "").trim();
const list = value => Array.isArray(value) ? value : [];

function element(tag, text = "") {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
}

function referenceFor(node) {
  const key = node.querySelector("[data-favorite-key]")?.dataset.favoriteKey;
  if (!key) return {};
  const [tabId, sectionId, entryId] = JSON.parse(key);
  return { tabId, sectionId, entryId };
}

function comparableTitle(text) {
  return text.normalize("NFKC").toLowerCase().replace(/\bthe\b/g, "").replace(/[^\p{L}\p{N}]/gu, "");
}

function hideRepeatedEntryTitles(content) {
  const focused = content.getRootNode().activeElement;
  for (const article of content.querySelectorAll("article:has(> .prose)")) {
    const title = article.querySelector(":scope > .favorite-block > :is(h3, h4, h5, h6)");
    const block = article.querySelector(":scope > .prose")?.firstElementChild;
    if (!title || !block || block.hasAttribute("data-repeated-entry-title")) continue;
    const heading = block.matches(".prose-title") ? block : block.querySelector(":scope > .prose-title");
    if (!heading || comparableTitle(title.textContent) !== comparableTitle(heading.textContent)) continue;
    // Preserve the passage and its favorite key for links saved before the heading was hidden.
    block.dataset.repeatedEntryTitle = "";
    if (block.contains(focused)) title.parentElement.querySelector("[data-favorite-key]")?.focus({ preventScroll: true });
  }
}

function labelConditionEntries(content) {
  for (const article of content.querySelectorAll("article")) {
    const isCondition = referenceFor(article).tabId === "conditions" ||
      (article.querySelector(".favorite-actions") && article.querySelector(":scope > p")?.textContent === "Conditions");
    if (!isCondition) continue;
    const heading = article.querySelector(":scope > .favorite-block > :is(h3, h4, h5, h6), :scope > h3");
    if (heading && !heading.classList.contains("compendium-condition-title")) {
      heading.classList.add("compendium-condition-title");
      heading.prepend(createConditionIcon(heading.textContent));
    }
  }
}

function createPropertyPreviews(root) {
  const events = new AbortController();
  const { signal } = events;
  let active;
  let closeTimer;
  let nextId = 0;

  function close() {
    clearTimeout(closeTimer);
    if (active?.tooltip.matches(":popover-open")) active.tooltip.hidePopover();
    active = undefined;
  }

  function position() {
    if (!active) return;
    const { chip, tooltip } = active;
    if (!tooltip.matches(":popover-open")) {
      close();
      return;
    }
    const margin = 8;
    const { clientWidth: width, clientHeight: height } = document.documentElement;
    const anchor = chip.getBoundingClientRect();
    const viewport = chip.closest(".table-container").getBoundingClientRect();
    if (anchor.right <= Math.max(0, viewport.left) || anchor.left >= Math.min(width, viewport.right)
      || anchor.bottom <= 0 || anchor.top >= height) {
      close();
      return;
    }
    const box = tooltip.getBoundingClientRect();
    const left = anchor.left + (anchor.width - box.width) / 2;
    const below = anchor.bottom + margin;
    const top = below + box.height <= height - margin ? below : anchor.top - box.height - margin;
    tooltip.style.left = `${Math.max(margin, Math.min(left, width - box.width - margin))}px`;
    tooltip.style.top = `${Math.max(margin, Math.min(top, height - box.height - margin))}px`;
  }

  root.addEventListener("scroll", position, { capture: true, passive: true, signal });
  window.addEventListener("scroll", position, { passive: true, signal });
  window.addEventListener("resize", position, { signal });
  window.addEventListener("keydown", event => {
    if (event.key !== "Escape" || !active) return;
    close();
  }, { signal });

  return {
    add(chip, description) {
      const tooltip = element("span");
      tooltip.className = "equipment-property-preview";
      tooltip.popover = "manual";
      tooltip.setAttribute("role", "tooltip");
      const detail = element("span", description);
      detail.id = `equipment-property-description-${++nextId}`;
      tooltip.append(element("strong", chip.textContent), detail);
      chip.tabIndex = 0;
      chip.setAttribute("aria-describedby", detail.id);

      function show() {
        if (active?.chip === chip) {
          clearTimeout(closeTimer);
          return;
        }
        close();
        active = { chip, tooltip };
        tooltip.showPopover();
        position();
      }

      function leave() {
        if (active?.chip !== chip) return;
        clearTimeout(closeTimer);
        closeTimer = setTimeout(() => {
          if (!chip.matches(":hover, :focus") && !tooltip.matches(":hover")) close();
        }, 160);
      }

      chip.addEventListener("pointerenter", show);
      chip.addEventListener("pointerleave", leave);
      chip.addEventListener("focus", show);
      chip.addEventListener("blur", leave);
      tooltip.addEventListener("pointerenter", () => clearTimeout(closeTimer));
      tooltip.addEventListener("pointerleave", leave);
      return tooltip;
    },
    close,
    destroy() {
      close();
      events.abort();
    },
  };
}

function damageScore(entry) {
  const dice = String(entry.damage?.dice ?? "").match(/^(\d+)d(\d+)(?:\s*([+-])\s*(\d+))?$/i);
  if (!dice) return 0;
  const [, count, sides, operator, modifier = 0] = dice;
  return Number(count) * (Number(sides) + 1) / 2 + (operator === "-" ? -1 : 1) * Number(modifier);
}

function labeledSelect(label, options) {
  const wrapper = element("label", label);
  const select = element("select");
  select.setAttribute("aria-label", label);
  for (const [value, text] of options) select.add(new Option(text, value));
  wrapper.append(select);
  return { wrapper, select };
}

const weaponSorts = [
  ["name", "Name", entry => entry.name],
  ["type", "Weapon Type", entry => list(entry.type).join(", ")],
  ["damageType", "Damage Type", entry => entry.damage?.type],
  ["enduranceCost", "Evasion Cost", entry => entry.enduranceCost],
  ["damage", "Damage Amount", damageScore],
  ["properties", "Properties", entry => list(entry.properties).join(", ")],
];
const weaponFilters = [
  ["Weapon Type", entry => list(entry.type)],
  ["Attack Stat", entry => list(entry.attackStats)],
  ["Damage Type", entry => [entry.damage?.type]],
  ["Evasion Cost", entry => [entry.enduranceCost]],
  ["Damage", entry => [entry.damage?.dice]],
  ["Properties", entry => list(entry.properties).map(propertyName)],
];
const itemSorts = [
  ["name", "Alphabetical", entry => entry.name],
  ["cost", "Cost", entry => {
    const amount = String(entry.cost ?? "").replace(/,/g, "").match(/-?\d+(?:\.\d+)?/);
    return amount ? Number(amount[0]) : Infinity;
  }],
];

function addTableControls(table, rows, isWeapons) {
  const sorts = isWeapons ? weaponSorts : itemSorts;
  const toolbar = element("div");
  toolbar.className = "equipment-toolbar";
  const { wrapper: sortLabel, select: sort } = labeledSelect("Sort", sorts);
  const panel = element("div");
  panel.className = "equipment-filters";
  panel.id = "equipment-weapon-filters";
  panel.hidden = true;
  const filters = isWeapons ? weaponFilters.map(([label, values]) => {
    const options = [...new Set(rows.flatMap(({ entry }) => values(entry))
      .filter(value => value != null && value !== "").map(String))].sort(collator.compare);
    const { wrapper, select } = labeledSelect(label, [["", "All"], ...options.map(value => [value, value])]);
    panel.append(wrapper);
    return { select, values };
  }) : [];
  const empty = element("p", "No weapons match these filters.");
  empty.hidden = true;
  empty.setAttribute("role", "status");

  function updateRows() {
    const readSort = sorts.find(([key]) => key === sort.value)[2];
    const ordered = [...rows].sort(({ entry: a }, { entry: b }) => {
      const left = readSort(a);
      const right = readSort(b);
      const comparison = typeof left === "number" && typeof right === "number"
        ? left - right : collator.compare(left ?? "", right ?? "");
      return comparison || collator.compare(a.name, b.name);
    });
    const body = table.tBodies[0];
    let visible = 0;
    for (const { row, entry } of ordered) {
      row.hidden = filters.some(({ select, values }) => select.value && !values(entry).map(String).includes(select.value));
      if (!row.hidden) {
        row.classList.toggle("equipment-row-alt", visible % 2 === 1);
        visible += 1;
      }
      body.append(row);
    }
    empty.hidden = visible > 0;
  }

  if (isWeapons) {
    const toggle = element("button", "Show Filters");
    toggle.type = "button";
    toggle.setAttribute("aria-controls", panel.id);
    toggle.setAttribute("aria-expanded", "false");
    toggle.addEventListener("click", () => {
      panel.hidden = !panel.hidden;
      toggle.textContent = panel.hidden ? "Show Filters" : "Hide Filters";
      toggle.setAttribute("aria-expanded", String(!panel.hidden));
    });
    const clear = element("button", "Clear");
    clear.type = "button";
    clear.addEventListener("click", () => {
      for (const { select } of filters) select.value = "";
      updateRows();
    });
    toolbar.append(toggle, sortLabel, clear);
    panel.addEventListener("change", updateRows);
  } else {
    toolbar.append(sortLabel);
  }
  sort.addEventListener("change", updateRows);
  const wrapper = table.parentElement;
  wrapper.before(toolbar, panel);
  wrapper.after(empty);
  updateRows();
}

function enhanceTable(table, model, section, properties, previews) {
  const active = table.getRootNode().activeElement;
  const columns = tableColumns[section.id];
  const originalKeys = section.columns?.length
    ? section.columns.map(({ key }) => key)
    : [...new Set(section.entries.flatMap(Object.keys))].filter(key => key !== "id");
  const headers = table.tHead.rows[0];
  const favoriteHeader = headers.lastElementChild;
  favoriteHeader.classList.add("equipment-favorite-cell");
  favoriteHeader.setAttribute("aria-label", "Favorite");
  favoriteHeader.textContent = "★";
  headers.replaceChildren(favoriteHeader, ...columns.map(([, label]) => {
    const cell = element("th", label);
    cell.scope = "col";
    return cell;
  }));

  const rows = [...table.tBodies[0].rows].map(row => {
    const { entry } = model.resolveEntry(referenceFor(row));
    const cells = [...row.cells];
    const actions = cells.pop();
    actions.classList.add("equipment-favorite-cell");
    const byKey = new Map(originalKeys.map((key, index) => [key, cells[index]]));
    row.replaceChildren(actions, ...columns.map(([key]) => {
      const cell = byKey.get(key) ?? element("td");
      if (key === "damageDice") cell.textContent = entry.damage?.dice ?? "";
      if (key === "damageType") cell.textContent = entry.damage?.type ?? "";
      if (key === "cost" && entry.cost != null && String(entry.cost).trim()) {
        cell.textContent = `Db ${entry.cost}`;
        cell.title = "Doubloons";
      }
      if (key === "properties") {
        const tags = element("div");
        tags.className = "equipment-property-list";
        for (const property of list(entry.properties).filter(Boolean).map(String)) {
          const chip = element("span", property);
          chip.className = "equipment-property-chip";
          const base = propertyName(property).toLowerCase();
          const description = properties.get(property.trim().toLowerCase())
            ?? properties.get(base) ?? properties.get(`${base} (x)`);
          tags.append(chip);
          if (description) tags.append(previews.add(chip, description));
        }
        cell.replaceChildren(tags);
      }
      return cell;
    }));
    return { row, entry };
  });
  table.classList.add("equipment-table", `equipment-table-${section.id}`);
  rows.forEach(({ row }, index) => row.classList.toggle("equipment-row-alt", index % 2 === 1));
  if (section.id === "weapons" || section.id === "generalItems") {
    addTableControls(table, rows, section.id === "weapons");
  }
  if (table.contains(active)) active.focus();
}

export function mountPirateCompendium(container, configuration, options) {
  let model = createCompendium(configuration);
  const writer = { ...options.writer };
  if (writer.saveEntry) {
    const saveEntry = writer.saveEntry;
    writer.saveEntry = async changes => {
      const updated = await saveEntry(changes);
      const source = model.resolveEntry(changes.reference);
      if (source && updated) Object.assign(source.entry, updated);
      return updated;
    };
  }
  for (const key of ["changeNavigation", "deleteAbility", "saveTypography"]) {
    const action = writer[key];
    if (!action) continue;
    writer[key] = async (...args) => {
      const updated = await action(...args);
      model = createCompendium(updated);
      return updated;
    };
  }
  if (writer.addAbility) {
    const addAbility = writer.addAbility;
    writer.addAbility = async ability => {
      const result = await addAbility(ability);
      model = createCompendium(result.configuration);
      return result;
    };
  }

  const compendium = mountCompendium(container, configuration, { ...options, writer });
  const root = container.firstElementChild.shadowRoot;
  const content = root.querySelector("#content");
  const previews = createPropertyPreviews(root);
  function enhanceEquipment() {
    previews.close();
    hideRepeatedEntryTitles(content);
    labelConditionEntries(content);
    const { tabId, sectionId } = referenceFor(content);
    const equipment = tabId === "equipment" && !content.querySelector(".full-compendium");
    content.classList.toggle("equipment-content", equipment);
    content.classList.toggle("equipment-properties", equipment && sectionId === "equipmentProperties");
    if (!equipment) return;
    const page = model.tabs.find(tab => tab.id === "equipment");
    const definitions = page?.sections.find(section => section.id === "equipmentProperties")?.entries ?? [];
    const properties = new Map(definitions.map(({ name, description }) => [name.trim().toLowerCase(), description]));
    for (const table of content.querySelectorAll(".table-container > table:not(.equipment-table)")) {
      const section = model.resolveEntry(referenceFor(table))?.section;
      if (section && Object.hasOwn(tableColumns, section.id)) enhanceTable(table, model, section, properties, previews);
    }
  }

  // The shared Compendium replaces this container when navigation or editing renders a page.
  const observer = new MutationObserver(enhanceEquipment);
  observer.observe(content, { childList: true });
  enhanceEquipment();
  return {
    destroy() {
      observer.disconnect();
      previews.destroy();
      compendium.destroy();
    },
  };
}

export function mountBoardCompendium(panel, configuration, accountKey, sendSection) {
  const container = panel.querySelector("[data-compendium-content]");
  const scroller = panel.querySelector(".board-compendium-scroll");
  const search = panel.querySelector("[data-compendium-search]");
  const results = panel.querySelector("[data-compendium-matches]");
  const favoritesToggle = panel.querySelector("[data-compendium-favorites]");
  const fullToggle = panel.querySelector("[data-compendium-full]");
  const compendium = mountPirateCompendium(container, configuration, {
    stylesheets: ["/compendium-theme.css"],
    projectId: `${configuration.id ?? "pirate-ttrpg"}:${accountKey}`,
    imageBaseUrl: "/images/",
  });
  const root = container.firstElementChild.shadowRoot;
  const content = root.querySelector("#content");
  const tabButtons = [...root.querySelectorAll("#tabs button")];
  const favoritesButton = tabButtons.find(button => button.textContent.startsWith("Favorites ("));
  const fullButton = tabButtons.find(button => button.textContent === "Full Compendium");
  const fullView = () => content.querySelector(".full-compendium");
  const headings = () => [...(fullView()?.querySelectorAll("h3, h4, h5, h6") ?? [])];
  const tableRows = () => [...(fullView()?.querySelectorAll(".table-container tbody tr") ?? [])];
  const style = element("style", `
    main { width: 100%; margin: 0; }
    main > header, #tab-navigation { display: none; }
    #subtabs:empty { display: none; }
    #content { color: var(--board-text); }
    #content :is(h2, h3, h4, h5, h6):not(article *, table *) { color: var(--board-text) !important; }
    .full-compendium :focus:where(h3, h4, h5, h6, tr, [data-compendium-target]) {
      outline: 2px solid var(--compendium-gold);
      outline-offset: 3px;
    }
    .compendium-share { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; margin-block: 4px 8px; }
    .compendium-share button { font-size: .75rem; padding: 2px 6px; }
    .compendium-share small:empty { display: none; }
  `);
  root.append(style);
  fullButton.click();
  hideRepeatedEntryTitles(content);

  const full = fullView();
  function trailFor(node) {
    const ancestors = [];
    for (let parent = node.parentElement; parent && parent !== full; parent = parent.parentElement) {
      const label = parent.querySelector(":scope > h3, :scope > h4, :scope > h5, :scope > h6");
      if (label && label !== node) ancestors.unshift(label.textContent.trim());
    }
    return ancestors.join(" / ");
  }

  const occurrences = new Map();
  const sections = headings().map((heading, index) => {
    const title = heading.textContent.trim();
    const trail = trailFor(heading);
    const key = JSON.stringify([title, trail]);
    const occurrence = occurrences.get(key) ?? 0;
    occurrences.set(key, occurrence + 1);
    const repeated = Boolean(heading.closest("[data-repeated-entry-title]"));
    return { index, title, trail, occurrence, repeated, level: Number(heading.tagName[1]) };
  }).filter(section => section.title);
  const entries = tableRows().map((row, index) => ({
    index,
    title: row.querySelector("[data-favorite-key]")?.getAttribute("aria-label")?.replace(/^Favorite: /, ""),
    trail: trailFor(row),
    level: 7,
    row: true,
  })).filter(entry => entry.title);
  const events = new AbortController();
  const { signal } = events;

  function focusReference(target) {
    if (!target) return false;
    hideRepeatedEntryTitles(content);
    if (target.closest("[data-repeated-entry-title]")) {
      target = target.closest("article").querySelector(":scope > .favorite-block > :is(h3, h4, h5, h6)");
    }
    search.value = "";
    searchSections();
    target.dataset.compendiumTarget = "";
    target.tabIndex = -1;
    target.focus({ preventScroll: true });
    scroller.scrollTop += target.getBoundingClientRect().top - scroller.getBoundingClientRect().top - 8;
    return true;
  }

  function jumpTo(section) {
    if (!fullView()) fullButton.click();
    return focusReference((section.row ? tableRows() : headings())[section.index]);
  }

  function linkFavoritesToFull() {
    if (favoritesButton.getAttribute("aria-pressed") !== "true") return;
    for (const button of content.querySelectorAll(".favorite-actions button:first-child")) {
      if (button.textContent !== "Open source") continue;
      button.textContent = "Open in Full Compendium";
      button.addEventListener("click", () => {
        // Open source resolves the saved entry or passage and focuses its favorite control.
        const key = root.activeElement?.dataset.favoriteKey;
        if (!key) return;
        fullButton.click();
        const star = [...fullView().querySelectorAll("[data-favorite-key]")]
          .find(control => control.dataset.favoriteKey === key);
        focusReference(star?.closest("tr, .favorite-block"));
      }, { signal });
    }
  }

  function sectionExcerpt(heading) {
    const header = heading.parentElement.matches(".favorite-block") ? heading.parentElement : heading;
    for (let next = header.nextElementSibling; next; next = next.nextElementSibling) {
      if (next.matches(".compendium-share, .ability-meta")) continue;
      const paragraph = next.matches("p") ? next : next.matches(".prose") ? next.querySelector("p") : null;
      const text = paragraph?.textContent.trim().replace(/\s+/g, " ") ?? "";
      return text.length > 240 ? text.slice(0, 239).trimEnd() + "…" : text;
    }
    return "";
  }

  function addShareButtons() {
    const current = headings();
    for (const { index, title, trail, occurrence, repeated } of sections) {
      const heading = current[index];
      if (!heading?.closest("article") || repeated) continue;
      const header = heading.parentElement.matches(".favorite-block") ? heading.parentElement : heading;
      const controls = element("div");
      controls.className = "compendium-share";
      const button = element("button", "Send to Chat");
      button.type = "button";
      button.setAttribute("aria-label", `Send ${title} to chat`);
      const status = element("small");
      status.setAttribute("role", "status");
      button.addEventListener("click", async () => {
        button.disabled = true;
        status.textContent = "";
        try {
          await sendSection({ title, trail, occurrence, excerpt: sectionExcerpt(heading) });
          status.textContent = "Sent to chat";
        } catch (problem) {
          status.textContent = problem.message;
        } finally {
          button.disabled = false;
        }
      });
      controls.append(button, status);
      header.after(controls);
    }
  }

  function searchSections() {
    const query = search.value.trim().toLowerCase();
    results.replaceChildren();
    results.hidden = !query;
    if (!query) return;
    const words = query.split(/\s+/);
    const matches = [...sections, ...entries].flatMap(section => {
      if (section.repeated) return [];
      const title = section.title.toLowerCase();
      const path = `${section.trail.toLowerCase()} ${title}`;
      if (!words.every(word => path.includes(word))) return [];
      const score = title === query ? 0 : title.startsWith(query) ? 1 : title.includes(query) ? 2 : 3;
      return [{ ...section, score }];
    }).sort((a, b) => a.score - b.score || a.level - b.level || a.index - b.index).slice(0, 12);
    if (!matches.length) {
      const empty = element("p", "No matching sections or entries.");
      empty.setAttribute("role", "status");
      results.append(empty);
      return;
    }
    for (const match of matches) {
      const button = element("button", match.title);
      button.type = "button";
      button.className = "board-button";
      if (match.trail) button.append(element("small", match.trail));
      button.addEventListener("click", () => jumpTo(match));
      results.append(button);
    }
  }

  search.disabled = false;
  search.addEventListener("input", searchSections, { signal });
  search.addEventListener("keydown", event => {
    if (event.key !== "Enter" || event.isComposing || results.hidden) return;
    event.preventDefault();
    results.querySelector("button")?.click();
  }, { signal });
  const views = [[favoritesToggle, favoritesButton], [fullToggle, fullButton]];
  for (const [toggle, tab] of views) {
    toggle.disabled = false;
    toggle.addEventListener("click", () => {
      if (tab.getAttribute("aria-pressed") === "true") return;
      tab.click();
      scroller.scrollTop = 0;
    }, { signal });
  }
  function syncViews() {
    for (const [toggle, tab] of views) toggle.setAttribute("aria-pressed", tab.getAttribute("aria-pressed"));
  }
  syncViews();
  addShareButtons();
  const observer = new MutationObserver(() => {
    syncViews();
    addShareButtons();
    linkFavoritesToFull();
  });
  observer.observe(content, { childList: true });
  return {
    openSection({ title, trail, occurrence }) {
      if (title === "The Forst Twin Seas") title = "The Frost Twin Seas";
      const section = sections.find(item => item.title === title && item.trail === trail && item.occurrence === occurrence);
      return Boolean(section && jumpTo(section));
    },
    destroy() {
      observer.disconnect();
      events.abort();
      results.replaceChildren();
      compendium.destroy();
    },
  };
}
