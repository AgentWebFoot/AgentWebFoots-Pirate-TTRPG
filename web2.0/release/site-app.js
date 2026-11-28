import { mountPirateCompendium } from "./equipment-compendium.js";
import { migrateLocalCharacters, mountCharacterLibrary } from "./character-library.js";
import { campaignIdPattern, campaignPage, campaignSheetFrameUrl, campaignUrl, mountCampaigns } from "./campaigns.js";
import { mountCampaignBoard } from "./campaign-board.js";
import { mountShipBuilder, shipPage } from "./ships.js";
import { characterSlotPattern } from "./pirate/character-files.js";
import { migrateLocalExpansions } from "./pirate/expansion-saves.js";

const api = "/games/PirateV2/api";
const hub = "/games/PirateV2/index.html";
const characterPage = "/games/PirateV2/characters.html";
const compendiumPage = "/games/PirateV2/compendium.html";
const tools = {
  [characterPage]: ["Character Sheet", "PirateCharacterSheet.html"],
  "/games/PirateV2/npcs.html": ["NPC Builder", "PirateNpcBuilder.html"],
  "/games/PirateV2/expansions.html": ["Expansions", "PirateHomebrewBuilder.html"],
};
const path = location.pathname;
const params = new URLSearchParams(location.search);
const invite = new URLSearchParams(location.hash.slice(1)).get("invite");
const container = document.querySelector("#compendium-preview");
const back = document.querySelector(".pirate-back");

async function request(path, { body, file, signal, raw, headers: extraHeaders, method = file || body !== undefined ? "POST" : "GET" } = {}) {
  const headers = new Headers(extraHeaders);
  if (file) {
    headers.set("Content-Type", file.type);
    headers.set("X-Compendium-Filename", encodeURIComponent(file.name));
  } else if (body !== undefined) headers.set("Content-Type", "application/json");
  const response = await fetch(api + path, {
    headers, method, credentials: "same-origin", body: file ?? JSON.stringify(body), signal,
  });
  if (raw && response.ok) return response;
  const payload = await response.json().catch(() => null);
  if (!response.ok) {
    const error = new Error(payload?.message ?? payload?.error ?? `Request failed (${response.status}).`);
    error.status = response.status;
    throw error;
  }
  return payload;
}

function writerFor(account) {
  if (!account?.canWrite) return;
  const change = (operation, body, signal) => request("/writer/" + operation, { body, signal });
  return {
    saveEntry: body => change("entry", body),
    deleteAbility: reference => change("ability/delete", { reference }),
    changeNavigation: body => change("navigation", body),
    saveTypography: body => change("typography", body),
    uploadImage: file => request("/writer/image", { file }),
    checkSpelling: (text, { signal } = {}) => change("spellcheck", { text }, signal),
  };
}

function openTool(title, url) {
  const frame = document.createElement("iframe");
  frame.className = "pirate-tool";
  frame.title = title;
  frame.src = url;
  container.append(frame);
}

async function migrateLocalSaves(account, migrate) {
  if (!account.canUseCloudSharing) return;
  try {
    await migrate(request);
  } catch {
    const notice = document.createElement("p");
    notice.className = "pirate-install-notice";
    notice.setAttribute("role", "status");
    notice.textContent = "Browser saves could not be moved to Cloud Saves.";
    document.querySelector(".pirate-v2-header").prepend(notice);
  }
}

async function start() {
  back.href = hub;
  back.hidden = path === hub || path === "/games/PirateV2/";
  if (back.hidden) {
    container.replaceChildren(document.querySelector("#pirate-home").content.cloneNode(true));
    return;
  }
  const id = params.get("id");
  const campaign = params.get("campaign");
  const character = params.get("sheet");
  const npc = params.get("npc");
  const slot = params.get("slot");
  const editor = path === characterPage && characterSlotPattern.test(slot);
  const onCampaign = path === campaignPage;
  const openBoard = onCampaign && campaignIdPattern.test(id) && params.get("board") === "1" && !invite;
  if (openBoard) document.body.classList.add("on-campaign-board");
  if (onCampaign && (id || invite)) back.href = openBoard || character || npc ? campaignUrl(id) : campaignPage;
  if (path === shipPage && campaign) back.href = campaignUrl(campaign);
  if (editor) back.href = characterPage;
  const account = await request("/account").catch(error => {
    if (error.status === 401 && (path === compendiumPage || path === characterPage || tools[path] || path === shipPage) && !campaign) {
      return { key: "guest", pirateRole: "viewer", canUseCloudSharing: false };
    }
    throw error;
  });
  container.replaceChildren();
  if (path === compendiumPage) {
    const { configuration } = await request("/compendium");
    container.classList.add("compendium-page");
    mountPirateCompendium(container, configuration, {
      routing: true, stylesheets: ["/games/PirateV2/compendium-theme.css"],
      projectId: `${configuration.id ?? "pirate-ttrpg"}:v2:${account.key}`,
      imageBaseUrl: `${api}/images/`,
      writer: writerFor(account),
    });
  } else if (path === characterPage && !editor) {
    await migrateLocalSaves(account, migrateLocalCharacters);
    mountCharacterLibrary(container, { cloud: account.canUseCloudSharing, request });
  } else if (path === shipPage) {
    await mountShipBuilder(container, { account, campaign, shipId: params.get("ship"), request });
  } else if (openBoard) {
    const close = mountCampaignBoard(container, { request, id, role: account.pirateRole });
    window.addEventListener("pagehide", event => { if (!event.persisted) close(); });
  } else if (onCampaign && campaignIdPattern.test(id) && !invite &&
      (campaignIdPattern.test(character) || campaignIdPattern.test(npc))) {
    const type = campaignIdPattern.test(character) ? "character" : "npc";
    openTool(`Campaign ${type}`, campaignSheetFrameUrl(id, { type, id: type === "character" ? character : npc }, account.pirateRole));
  } else if (onCampaign) {
    await mountCampaigns(container, { account, request, id, token: invite });
  } else if (tools[path]) {
    const [title, file] = tools[path];
    if (file === "PirateHomebrewBuilder.html") await migrateLocalSaves(account, migrateLocalExpansions);
    const query = new URLSearchParams({ apiUrl: location.origin + api, role: account.pirateRole });
    if (editor) {
      query.set("slot", slot);
      if (params.get("storage") === "local") query.set("storage", "local");
    }
    openTool(`Pirate ${title}`, `/games/PirateV2/pirate/${file}?${query}`);
  }
}

if (path === campaignPage) window.addEventListener("hashchange", () => location.reload());
start().catch(error => {
  const notice = document.createElement("p");
  notice.className = "pirate-install-notice";
  notice.setAttribute("role", "alert");
  notice.textContent = error.status === 401 ? "Sign in to Travelers Tavern to open this page." : error.message;
  container.replaceChildren(notice);
  if (error.status === 401) {
    const link = document.createElement("a");
    link.href = "/login";
    link.textContent = "Sign in";
    notice.append(" ", link);
  }
});
