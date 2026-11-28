import { compareRosterSheets, folderAncestors } from "./campaign-roster.js";
import { readLocalShips, shipUrl } from "./ships.js";

export const campaignPage = "/projects/PirateCampaigns";
const api = "/pirate-campaigns";
export const campaignIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

export function campaignUrl(id, sheet, parameter = "sheet") {
  const params = new URLSearchParams({ id });
  if (sheet) params.set(parameter, sheet);
  return campaignPage + "?" + params;
}

export function campaignSheetFrameUrl(campaign, { id, type }, role, compact = false) {
  const npc = type === "npc";
  const params = new URLSearchParams({ apiUrl: window.location.origin, role, campaign });
  params.set(npc ? "npc" : "assignment", id);
  if (compact) params.set("compact", "1");
  return `/games/PirateSystem/${npc ? "PirateNpcBuilder.html" : "PirateCharacterSheet.html"}?${params}`;
}

const template = id => document.getElementById(id).content.cloneNode(true);
const element = (tag, text) => Object.assign(document.createElement(tag), { textContent: text });
const link = (text, href) => Object.assign(element("a", text), { href });
const characterName = character => character.name.trim() || "Untitled Character";
const npcDetails = npc => [npc.npcType, npc.difficulty && `Difficulty ${npc.difficulty}`].filter(Boolean).join(" · ");

function actionButton(text, action) {
  const button = Object.assign(element("button", text), { type: "button" });
  button.addEventListener("click", action);
  return button;
}

function card(list, title, detail, ...actions) {
  const row = document.createElement("li");
  row.append(element("h3", title));
  if (detail) row.append(element("p", detail));
  if (actions.length) {
    const controls = document.createElement("div");
    controls.className = "character-actions";
    controls.append(...actions);
    row.append(controls);
  }
  list.append(row);
  return row;
}

function showEmpty(list, text) {
  if (list.childElementCount) return;
  const message = element("p", text);
  message.className = "character-empty";
  list.before(message);
}

export function attachCampaignFolderEditor(container, { path, request, onSaved }) {
  const dialog = template("campaign-folder-editor").firstElementChild;
  container.append(dialog);
  const heading = dialog.querySelector("h2");
  const form = dialog.querySelector("form");
  const name = form.elements.name;
  const close = form.querySelector("[data-close-folder-editor]");
  const submit = form.querySelector('[type="submit"]');
  const error = dialog.querySelector('[role="alert"]');
  let editing;
  let saving = false;
  close.addEventListener("click", () => dialog.close());
  dialog.addEventListener("cancel", event => {
    if (saving) event.preventDefault();
  });
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (saving) return;
    saving = close.disabled = submit.disabled = name.readOnly = true;
    error.textContent = "";
    let folder;
    try {
      const endpoint = editing ? `${path}/folders/${editing.id}` : `${path}/folders`;
      ({ folder } = await request(endpoint, { body: { name: name.value } }));
    } catch (problem) {
      error.textContent = problem.message;
      return;
    } finally {
      saving = close.disabled = submit.disabled = name.readOnly = false;
    }
    dialog.close();
    await onSaved(folder, Boolean(editing));
  });
  return folder => {
    editing = folder;
    error.textContent = "";
    name.value = folder?.name ?? "";
    heading.textContent = folder ? "Rename Folder" : "New Folder";
    submit.textContent = folder ? "Save Name" : "Create Folder";
    dialog.showModal();
    name.select();
  };
}

export function attachCampaignFolderDragging(container, { getFolders, onMove }) {
  const rootTarget = container.querySelector("[data-folder-drop-root]");
  const dragType = "application/x-pirate-folder";
  let draggedId;
  let marker;

  function mark(target) {
    if (target === marker) return;
    marker?.removeAttribute("data-folder-drop-active");
    marker = target;
    marker?.setAttribute("data-folder-drop-active", "");
  }

  function finish() {
    draggedId = undefined;
    rootTarget.hidden = true;
    mark();
  }

  function destination(event) {
    if (!draggedId || !event.dataTransfer.types.includes(dragType)) return;
    const zone = event.target.closest("[data-folder-id], [data-folder-drop-root]");
    if (!zone) return;
    const folders = new Map(getFolders().map(folder => [folder.id, folder]));
    const source = folders.get(draggedId);
    const parentId = zone.dataset.folderId ?? null;
    if (!source || (source.parentId ?? null) === parentId ||
      folderAncestors(folders, parentId).some(folder => folder.id === draggedId)) return;
    return { target: parentId ? zone.querySelector(":scope > summary") : zone, parentId };
  }

  container.addEventListener("dragstart", event => {
    const source = event.target.closest("[data-folder-drag]");
    if (!source) return;
    const folder = getFolders().find(item => item.id === source.dataset.folderDrag);
    if (!folder) return;
    draggedId = folder.id;
    event.dataTransfer.setData(dragType, draggedId);
    event.dataTransfer.effectAllowed = "move";
    rootTarget.hidden = !folder.parentId;
    source.addEventListener("dragend", finish, { once: true });
  });
  container.addEventListener("dragover", event => {
    if (!draggedId) return;
    const drop = destination(event);
    mark(drop?.target);
    if (!drop) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "move";
  });
  container.addEventListener("dragleave", event => {
    if (!marker?.contains(event.relatedTarget)) mark();
  });
  container.addEventListener("drop", event => {
    const drop = destination(event);
    if (!drop || event.dataTransfer.getData(dragType) !== draggedId) return;
    event.preventDefault();
    const id = draggedId;
    finish();
    onMove(id, drop.parentId);
  });
}

export async function* campaignBoardEvents(request, endpoint, signal) {
  const response = await request(endpoint + "/events", { raw: true, signal });
  let buffer = "";
  for await (const text of response.body.pipeThrough(new TextDecoderStream())) {
    buffer += text;
    let end;
    while ((end = buffer.indexOf("\n\n")) !== -1) {
      const message = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      if (message.startsWith("data: ")) yield JSON.parse(message.slice(6));
    }
  }
}

function folderLayoutSignature(folders, sheets, ships = []) {
  const byId = (left, right) => left[0].localeCompare(right[0]);
  return JSON.stringify([
    folders.map(folder => [folder.id, folder.name, folder.parentId ?? null]).sort(byId),
    sheets.map(sheet => [sheet.id, sheet.folderId ?? null, sheet.rosterOrder ?? null]).sort(byId),
    ships.map(ship => [ship.id, ship.name, ship.type, ship.health, ship.active]).sort(byId),
  ]);
}

export async function mountCampaigns(container, { account, request, id, token }) {
  container.append(template("campaigns"));
  const view = container.lastElementChild;
  const heading = view.querySelector("h1");
  const status = view.querySelector('[role="status"]');
  const error = view.querySelector('[role="alert"]');
  const content = view.querySelector("[data-campaign-content]");
  const path = api + "/campaigns/" + id;
  const expandedFolders = new Set();
  const stream = new AbortController();
  let displayedFolders;
  let latestFolders;
  let syncingFolders = false;

  async function run(action) {
    const focus = document.activeElement;
    error.textContent = status.textContent = "";
    content.inert = true;
    try {
      status.textContent = await action() ?? "";
    } catch (problem) {
      error.textContent = problem.message;
    } finally {
      content.inert = false;
      if (focus && content.contains(focus)) focus.focus();
      syncFolders();
    }
  }

  async function showList() {
    const { campaigns } = await request(api + "/campaigns");
    content.replaceChildren(template("campaign-list"));
    const form = content.querySelector("form");
    form.addEventListener("submit", event => {
      event.preventDefault();
      run(async () => {
        const campaign = await request(api + "/campaigns", { body: { name: form.elements.name.value } });
        window.location.assign(campaignUrl(campaign.id));
      });
    });
    const owned = content.querySelector("[data-owned-campaigns]");
    const joined = content.querySelector("[data-joined-campaigns]");
    for (const campaign of campaigns) {
      card(campaign.isSeaMaster ? owned : joined, campaign.name,
        campaign.isSeaMaster ? "" : "Sea Master: " + campaign.seaMaster,
        link("Open Campaign", campaignUrl(campaign.id)));
    }
    showEmpty(owned, "You haven’t created a campaign yet.");
    showEmpty(joined, "Open an invite from your Sea Master to join a campaign.");
  }

  async function showInvite() {
    heading.textContent = "Campaign invite";
    const { id, name, seaMaster, joined } = await request(api + "/invites/preview", { body: { token } });
    heading.textContent = name;
    content.append(element("p", "Sea Master: " + seaMaster));
    const actions = document.createElement("div");
    actions.className = "character-actions campaign-form";
    actions.append(joined ? link("Open Campaign", campaignUrl(id)) : actionButton("Join Campaign", () => run(async () => {
      const campaign = await request(api + "/invites/join", { body: { token } });
      window.location.replace(campaignUrl(campaign.id));
    })));
    content.append(actions);
  }

  function wireAssignmentPicker(section, resource) {
    const isNpc = resource === "npcs";
    const isShip = resource === "ships";
    const noun = isNpc ? "NPC" : isShip ? "Ship" : "Character";
    const plural = isNpc ? "NPCs" : isShip ? "ships" : "characters";
    const collection = isNpc ? "npc-library" : isShip ? "ship-library" : "characters";
    const idField = isNpc ? "npcIds" : isShip ? "shipIds" : "characterIds";
    const open = section.querySelector("[data-open-assignment-picker]");
    section.append(template("campaign-assignment-picker"));
    const dialog = section.querySelector("dialog");
    const title = dialog.querySelector("h2");
    title.id = `campaign-${resource}-picker-title`;
    title.textContent = "Add " + noun;
    dialog.setAttribute("aria-labelledby", title.id);
    const close = dialog.querySelector("[data-close-picker]");
    const form = dialog.querySelector("form");
    const choices = form.querySelector("[data-picker-choices]");
    const pickerStatus = dialog.querySelector("[data-picker-status]");
    const pickerError = dialog.querySelector("[data-picker-error]");
    const fields = form.querySelector("fieldset");
    const submit = form.querySelector("button");
    fields.querySelector("legend").textContent = isNpc ? "My NPCs and Compendium" : isShip ? "My Ships and Ship Compendium" : "Your Cloud Saves";
    submit.textContent = "Add Selected " + noun + "s";
    dialog.querySelector(".campaign-character-help").hidden = isNpc || isShip;
    let loading;
    let saving = false;
    let localShips = [];

    close.addEventListener("click", () => dialog.close());
    dialog.addEventListener("close", () => {
      if (!dialog.open) loading?.abort();
    });
    dialog.addEventListener("cancel", event => {
      if (saving) event.preventDefault();
    });
    open.addEventListener("click", async () => {
      choices.replaceChildren();
      form.hidden = submit.disabled = true;
      pickerStatus.textContent = pickerError.textContent = "";
      dialog.showModal();
      if (!isNpc && !isShip && !account.canUseCloudSharing) {
        pickerStatus.textContent = "You need Pirate cloud access to add a character.";
        return;
      }

      loading?.abort();
      const { signal } = loading = new AbortController();
      pickerStatus.textContent = `Loading ${plural}…`;
      try {
        const library = await request(path + "/" + collection, { signal });
        const items = library[isNpc || isShip ? resource : "characters"];
        if (signal.aborted || !dialog.open) return;
        if (isShip) {
          const assigned = new Set(library.assignedLocalIds);
          localShips = readLocalShips(account);
          items.push(...localShips.map(({ id, ship }) => ({ id, name: ship.name, type: ship.type, source: "Local", assigned: assigned.has(id) })));
          items.sort((left, right) => left.name.localeCompare(right.name));
        }
        for (const sheet of items) {
          const label = document.createElement("label");
          const checkbox = Object.assign(document.createElement("input"), {
            type: "checkbox", name: idField, value: sheet.id, disabled: sheet.assigned,
          });
          const name = isShip ? [sheet.name, sheet.type, sheet.source].filter(Boolean).join(" · ")
            : isNpc ? [sheet.name, sheet.source === "private" && "My NPCs", npcDetails(sheet)].filter(Boolean).join(" · ")
            : `${characterName(sheet)} · ${sheet.slot}`;
          label.append(checkbox, element("span", sheet.assigned ? name + " · Already added" : name));
          choices.append(label);
        }
        form.hidden = !items.length;
        if (!items.length) {
          pickerStatus.textContent = isShip ? "Save a ship in Ship Builder first." : isNpc ? "No NPCs are available to add." : "You don’t have any characters in Cloud Saves yet.";
        } else if (items.every(sheet => sheet.assigned)) {
          pickerStatus.textContent = isShip ? "All available ships are already in this campaign."
            : isNpc ? "All available NPCs are already in this campaign." : "All your Cloud Saves are already in this campaign.";
        } else {
          pickerStatus.textContent = `Select one or more ${plural} to add.`;
        }
      } catch (problem) {
        if (!signal.aborted && dialog.open) {
          pickerStatus.textContent = "";
          pickerError.textContent = problem.message;
        }
      }
    });

    form.addEventListener("change", () => {
      submit.disabled = !choices.querySelector(":checked");
    });
    form.addEventListener("submit", async event => {
      event.preventDefault();
      if (saving) return;
      const ids = new FormData(form).getAll(idField);
      if (!ids.length) return;
      saving = fields.disabled = submit.disabled = close.disabled = true;
      pickerError.textContent = "";
      try {
        const body = { [idField]: ids };
        if (isShip) body.localShips = localShips.filter(ship => ids.includes(ship.id)).map(({ id, ship }) => ({ id, ship }));
        await request(path + "/" + resource, { body });
      } catch (problem) {
        pickerError.textContent = problem.message;
        return;
      } finally {
        saving = fields.disabled = submit.disabled = close.disabled = false;
      }
      dialog.close();
      await run(async () => {
        await showDetail();
        return ids.length === 1 ? `${noun} added.` : `${ids.length} ${plural} added.`;
      });
      content.querySelector(`#${section.id} [data-open-assignment-picker]`)?.focus();
    });
  }

  function sheetPermissions(campaign, sheet, name, resource) {
    const peers = campaign.members.filter(player => !player.isSeaMaster && player.id !== sheet.playerId);
    if (!campaign.isSeaMaster || !peers.length) return null;
    const permissions = document.createElement("details");
    permissions.className = "campaign-sheet-permissions";
    permissions.append(element("summary", "Sheet Permissions"));
    const url = `${path}/${resource}/${sheet.id}/permissions`;
    for (const player of peers) {
      const label = element("label", player.name);
      label.className = "campaign-permission";
      const select = document.createElement("select");
      select.setAttribute("aria-label", `Access to ${name} for ${player.name}`);
      select.add(new Option("No access", "none"));
      select.add(new Option("View only", "view"));
      select.add(new Option("View and edit", "edit"));
      let access = sheet.permissions.find(grant => grant.playerId === player.id)?.access ?? "none";
      select.value = access;
      select.addEventListener("change", () => run(async () => {
        try {
          const updated = await request(url, { body: { playerId: player.id, access: select.value } });
          access = updated.access;
          return `Updated ${player.name}’s access to ${name}.`;
        } finally {
          select.value = access;
        }
      }));
      label.append(select);
      permissions.append(label);
    }
    return permissions;
  }

  function showFolders(campaign) {
    const lists = new Map();
    if (!campaign.isSeaMaster && !campaign.folders.length) return lists;
    const section = content.querySelector("[data-campaign-folders-section]");
    const newFolder = section.querySelector("[data-new-folder]");
    const folders = section.querySelector("[data-campaign-folders]");
    section.hidden = false;
    if (campaign.isSeaMaster) section.querySelector("[data-folder-controls]").hidden = false;
    const editFolder = campaign.isSeaMaster ? attachCampaignFolderEditor(section, {
      path, request,
      async onSaved(folder, renamed) {
        expandedFolders.add(folder.id);
        for (const ancestor of folderAncestors(folderIndex, folder.parentId)) expandedFolders.add(ancestor.id);
        await run(async () => {
          await showDetail();
          return renamed ? "Folder renamed." : "Folder created.";
        });
        document.getElementById("folder-" + folder.id)?.querySelector("summary").focus();
      },
    }) : null;
    const folderIndex = new Map(campaign.folders.map(folder => [folder.id, folder]));
    if (editFolder) {
      newFolder.addEventListener("click", () => editFolder());
      attachCampaignFolderDragging(section, {
        getFolders: () => campaign.folders,
        onMove: (folderId, parentId) => run(async () => {
          await request(`${path}/folders/${folderId}/parent`, { body: { parentId } });
          for (const folder of folderAncestors(folderIndex, parentId)) expandedFolders.add(folder.id);
          await showDetail();
          return "Folder moved.";
        }),
      });
    }
    const branches = new Map();
    for (const folder of campaign.folders) {
      const details = document.createElement("details");
      details.className = "campaign-folder";
      details.id = "folder-" + folder.id;
      details.dataset.folderId = folder.id;
      details.open = expandedFolders.has(folder.id);
      details.addEventListener("toggle", () => {
        if (!details.isConnected) return;
        if (details.open) expandedFolders.add(folder.id);
        else expandedFolders.delete(folder.id);
      });
      const summary = element("summary", folder.name);
      details.append(summary);
      if (editFolder) {
        summary.draggable = true;
        summary.dataset.folderDrag = folder.id;
        summary.title = "Drag to move folder";
        const controls = document.createElement("div");
        controls.className = "character-actions";
        const rename = actionButton("Rename", () => editFolder(folder));
        rename.setAttribute("aria-label", "Rename folder " + folder.name);
        const remove = actionButton("Delete Folder", async () => {
          if (!window.confirm(`Delete “${folder.name}”? Its sheets and subfolders will move up one level.`)) return;
          await run(async () => {
            await request(`${path}/folders/${folder.id}`, { method: "DELETE" });
            expandedFolders.delete(folder.id);
            await showDetail();
            return "Folder deleted.";
          });
          content.querySelector("[data-new-folder]")?.focus();
        });
        remove.setAttribute("aria-label", "Delete folder " + folder.name);
        controls.append(rename, remove);
        details.append(controls);
      }
      const list = document.createElement("ul");
      list.className = "character-grid";
      list.setAttribute("aria-label", folder.name);
      lists.set(folder.id, list);
      details.append(list);
      const children = document.createElement("div");
      children.className = "campaign-subfolders";
      details.append(children);
      branches.set(folder.id, { details, children });
    }
    for (const folder of campaign.folders) {
      const parent = branches.get(folder.parentId)?.children ?? folders;
      parent.append(branches.get(folder.id).details);
    }
    if (!lists.size) folders.append(element("p", "No folders yet."));
    return lists;
  }

  function folderPicker(campaign, sheet, name, resource) {
    if (!campaign.isSeaMaster || !campaign.folders.length) return null;
    const label = element("label", "Folder");
    label.className = "campaign-permission campaign-folder-select";
    const select = document.createElement("select");
    select.id = `campaign-folder-${sheet.id}`;
    select.setAttribute("aria-label", "Folder for " + name);
    select.add(new Option("Unfiled", ""));
    const folderIndex = new Map(campaign.folders.map(folder => [folder.id, folder]));
    const options = campaign.folders.map(folder => ({
      id: folder.id, name: folderAncestors(folderIndex, folder.id).reverse().map(item => item.name).join(" / "),
    })).sort((left, right) => left.name.localeCompare(right.name));
    for (const folder of options) select.add(new Option(folder.name, folder.id));
    let previous = sheet.folderId ?? "";
    select.value = previous;
    select.addEventListener("change", async () => {
      const selected = select.value;
      await run(async () => {
        try {
          await request(`${path}/${resource}/${sheet.id}/folder`, { body: { folderId: selected || null } });
          previous = selected;
          for (const folder of folderAncestors(folderIndex, selected)) expandedFolders.add(folder.id);
          await showDetail();
          return selected ? "Moved to " + campaign.folders.find(folder => folder.id === selected).name + "." : "Moved to Unfiled.";
        } finally {
          select.value = previous;
        }
      });
      document.getElementById(select.id)?.focus();
    });
    label.append(select);
    return label;
  }

  function showNpcs(campaign, folderLists, rows) {
    if (!campaign.isSeaMaster && !campaign.npcs.length) return;
    const section = content.querySelector("#campaign-npcs");
    section.hidden = !campaign.isSeaMaster && campaign.npcs.every(npc => npc.folderId);
    const list = section.querySelector("[data-campaign-npcs]");
    for (const npc of campaign.npcs) {
      const action = npc.canEdit ? "Edit" : "View";
      const open = link(action + " NPC", campaignUrl(id, npc.id, "npc"));
      open.setAttribute("aria-label", action + " NPC " + npc.name);
      const actions = [open];
      if (campaign.isSeaMaster) {
        const remove = actionButton("Remove NPC", () => {
          if (!window.confirm(`Remove ${npc.name} from this campaign?`)) return;
          run(async () => {
            await request(`${path}/npcs/${npc.id}`, { method: "DELETE" });
            await showDetail();
            return `${npc.name} was removed from the campaign.`;
          });
        });
        remove.setAttribute("aria-label", "Remove " + npc.name + " from the campaign");
        actions.push(remove);
      }
      const permissions = sheetPermissions(campaign, npc, npc.name, "npcs");
      if (permissions) actions.push(permissions);
      const move = folderPicker(campaign, npc, npc.name, "npcs");
      if (move) actions.push(move);
      const folderList = folderLists.get(npc.folderId);
      const row = card(folderList ?? list, npc.name, folderList ? ["NPC", npcDetails(npc)].filter(Boolean).join(" · ") : npcDetails(npc), ...actions);
      rows.set(npc.id, row);
    }
    if (campaign.isSeaMaster) {
      showEmpty(list, campaign.npcs.length ? "No unfiled NPCs." : "No NPCs assigned yet.");
      section.querySelector("[data-npc-controls]").hidden = false;
      wireAssignmentPicker(section, "npcs");
    }
  }

  async function showDetail() {
    if (!campaignIdPattern.test(id)) throw new Error("This campaign link is invalid.");
    const campaign = await request(path);
    heading.textContent = campaign.name;
    content.replaceChildren(template("campaign-detail"));
    content.querySelector("[data-sea-master]").textContent = "Sea Master: " + campaign.seaMaster;
    content.querySelector("[data-campaign-board]").href = campaignUrl(id, "1", "board");

    const inviteTools = content.querySelector("[data-invite-tools]");
    if (campaign.isSeaMaster) {
      inviteTools.hidden = false;
      const linkField = inviteTools.querySelector("#campaign-invite-link");
      const field = linkField.querySelector("input");
      const toggle = inviteTools.querySelector("[data-toggle-invite]");
      const copy = inviteTools.querySelector("[data-copy-invite]");
      const replace = inviteTools.querySelector("[data-replace-invite]");
      if (campaign.invite) {
        const url = new URL(campaignPage, window.location.origin);
        url.hash = new URLSearchParams({ invite: campaign.invite.token });
        field.value = url.href;
        function showInviteLink(visible) {
          linkField.hidden = !visible;
          toggle.setAttribute("aria-expanded", String(visible));
          toggle.textContent = visible ? "Hide Invite Link" : "Show Invite Link";
        }
        toggle.addEventListener("click", () => showInviteLink(linkField.hidden));
        inviteTools.querySelector("[data-invite-expiry]").textContent =
          "Expires " + new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" })
            .format(new Date(campaign.invite.expiresAt)) + ".";
        copy.addEventListener("click", async () => {
          try {
            await navigator.clipboard.writeText(field.value);
            status.textContent = "Invite link copied.";
          } catch {
            showInviteLink(true);
            field.focus();
            field.select();
            status.textContent = "Select and copy the invite link.";
          }
        });
      } else {
        toggle.hidden = copy.hidden = true;
        replace.textContent = "Create Invite Link";
        inviteTools.querySelector("[data-invite-expiry]").textContent = "The previous invite link expired.";
      }
      replace.addEventListener("click", () => {
        if (campaign.invite && !window.confirm("Replace the invite link? The current link will stop working.")) return;
        run(async () => {
          await request(path + "/invite", { body: {} });
          await showDetail();
          return "New invite link ready.";
        });
      });
    }

    const roster = content.querySelector("[data-campaign-roster]");
    for (const player of campaign.members) {
      const actions = [];
      if (campaign.isSeaMaster && player.id !== account.key) {
        const playerPath = path + "/members/player-" + encodeURIComponent(player.id);
        const remove = actionButton("Remove Player", () => {
          if (!window.confirm(`Remove ${player.name} and their assigned characters from this campaign?`)) return;
          run(async () => {
            await request(playerPath, { method: "DELETE" });
            await showDetail();
            return `${player.name} was removed.`;
          });
        });
        remove.setAttribute("aria-label", "Remove " + player.name);
        actions.push(remove);
      }
      card(roster, player.name, player.isSeaMaster ? "Sea Master" : "Player", ...actions);
    }

    renderCampaignSheets(campaign);
  }

  function renderCampaignSheets(campaign) {
    displayedFolders = folderLayoutSignature(campaign.folders, [...campaign.assignments, ...campaign.npcs], campaign.ships);
    campaign.folders.sort((left, right) => left.name.localeCompare(right.name));
    const folderLists = showFolders(campaign);
    const rows = new Map();
    const assignments = content.querySelector("[data-campaign-characters]");
    for (const sheet of campaign.assignments) {
      const name = characterName(sheet);
      const owner = campaign.members.find(player => player.id === sheet.playerId).name;
      const action = sheet.canEdit ? "Edit" : "View";
      const open = link(action + " Sheet", campaignUrl(id, sheet.id));
      open.setAttribute("aria-label", action + " sheet for " + name);
      const actions = [open];
      if (campaign.isSeaMaster || sheet.playerId === account.key) {
        const remove = actionButton("Remove Character", () => run(async () => {
          await request(path + "/assignments/" + sheet.id, { method: "DELETE" });
          await showDetail();
          return name + " was removed from the roster.";
        }));
        remove.setAttribute("aria-label", "Remove " + name + " from the campaign");
        actions.push(remove);
      }
      const permissions = sheetPermissions(campaign, sheet, name, "assignments");
      if (permissions) actions.push(permissions);
      const move = folderPicker(campaign, sheet, name, "assignments");
      if (move) actions.push(move);
      const folderList = folderLists.get(sheet.folderId);
      rows.set(sheet.id, card(folderList ?? assignments, name, folderList ? "Character · " + owner : owner, ...actions));
    }
    showEmpty(assignments, campaign.assignments.length ? "No unfiled characters." : "There are no assigned characters you can open yet.");
    wireAssignmentPicker(content.querySelector("#campaign-characters"), "assignments");
    showNpcs(campaign, folderLists, rows);
    showShips(campaign);
    const ordered = [...campaign.assignments, ...campaign.npcs].map(sheet => ({ ...sheet, name: characterName(sheet) }))
      .sort(compareRosterSheets);
    for (const sheet of ordered) {
      const row = rows.get(sheet.id);
      if (row) row.parentElement.append(row);
    }
    for (const list of folderLists.values()) {
      if (!list.nextElementSibling.childElementCount) showEmpty(list, "This folder is empty.");
    }
  }

  function showShips(campaign) {
    const section = content.querySelector("#campaign-ships");
    const list = section.querySelector("[data-campaign-ships]");
    for (const ship of campaign.ships ?? []) {
      const actions = [link(campaign.isSeaMaster ? "Edit Ship" : "View Ship", shipUrl(id, ship.id))];
      if (campaign.isSeaMaster) {
        actions.push(actionButton("Remove Ship", () => {
          if (!window.confirm(`Remove ${ship.name} from this campaign?`)) return;
          void run(async () => {
            await request(`${path}/ships/${ship.id}`, { method: "DELETE" });
            await showDetail();
            return ship.name + " was removed.";
          });
        }));
      }
      card(list, ship.name, [ship.type, ship.health + " Hull Health", ship.active && "Active in combat"].filter(Boolean).join(" · "), ...actions);
    }
    showEmpty(list, "No ships assigned yet.");
    wireAssignmentPicker(section, "ships");
  }

  async function syncFolders() {
    if (stream.signal.aborted || syncingFolders || latestFolders === undefined ||
      latestFolders === displayedFolders || content.inert || content.querySelector("dialog[open]")) return;
    const expected = latestFolders;
    const previous = displayedFolders;
    syncingFolders = true;
    try {
      const campaign = await request(path, { signal: stream.signal });
      if (stream.signal.aborted || content.inert || content.querySelector("dialog[open]") || displayedFolders !== previous) return;
      const focusedId = document.activeElement?.id;
      content.querySelector("[data-campaign-sheets]").replaceWith(template("campaign-detail").querySelector("[data-campaign-sheets]"));
      renderCampaignSheets(campaign);
      if (focusedId) document.getElementById(focusedId)?.focus();
    } catch (problem) {
      if (!stream.signal.aborted) error.textContent = problem.message;
    } finally {
      syncingFolders = false;
      if (latestFolders !== expected) syncFolders();
    }
  }

  async function watchFolders() {
    while (!stream.signal.aborted) {
      try {
        for await (const snapshot of campaignBoardEvents(request, path + "/board", stream.signal)) {
          if (snapshot.unavailable) {
            stream.abort();
            content.replaceChildren();
            error.textContent = "This campaign is unavailable to your account.";
            return;
          }
          if (!snapshot.folders) continue;
          latestFolders = folderLayoutSignature(snapshot.folders, snapshot.sheets, snapshot.campaignShips);
          syncFolders();
        }
      } catch (problem) {
        if (stream.signal.aborted) return;
        if ([401, 403, 404].includes(problem.status)) {
          stream.abort();
          content.replaceChildren();
          error.textContent = problem.message;
          return;
        }
      }
      if (!stream.signal.aborted) await new Promise(resolve => setTimeout(resolve, 1000));
    }
  }

  content.addEventListener("close", syncFolders, true);
  try {
    if (token !== null) await showInvite();
    else if (id !== null) {
      await showDetail();
      watchFolders();
    }
    else await showList();
  } catch (problem) {
    error.textContent = problem.message;
  } finally {
    status.textContent = "";
  }
  return () => stream.abort();
}
