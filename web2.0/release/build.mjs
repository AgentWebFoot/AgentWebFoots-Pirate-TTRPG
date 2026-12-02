import { cp, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const output = process.argv[2];
if (!output) throw new Error("Usage: node web2.0/release/build.mjs <new-output-directory>");
const target = resolve(output);
const project = fileURLToPath(new URL("../", import.meta.url));
const read = file => readFile(resolve(project, file), "utf8");
const write = async (file, text) => {
  const path = resolve(target, file);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text, { flag: "wx" });
};
const base = "/games/PirateSystem";
const apiBase = "/pirate-system/api";
const pages = new Map(Object.entries({
  PirateCharacterSheet: "characters.html", PirateCampaigns: "campaigns.html",
  PirateShipBuilder: "ships.html", PirateNpcBuilder: "npcs.html",
  PirateCustomItem: "expansions.html", PirateCustom: "expansions.html",
  PirateCompendium: "compendium.html", Pirate: "index.html",
}));
const titles = {
  "index.html": "Pirate TTRPG | Travelers Tavern",
  "campaigns.html": "Pirate Campaigns",
  "characters.html": "Pirate Character Sheet",
  "compendium.html": "Pirate Compendium",
  "expansions.html": "Pirate Expansions",
  "npcs.html": "Pirate NPC Builder",
  "ships.html": "Pirate Ship Builder",
};
const browsers = [
  "campaigns.js", "campaign-roster.js", "character-library.js", "campaign-board.js",
  "campaign-board-grid.js", "campaign-board-measure.js", "campaign-board-drawing.js",
  "campaign-board-lighting.js", "campaign-board-indicators.js", "campaign-board-layers.js",
  "equipment-compendium.js", "ships.js", "ship-rules.js", "ship-combat.js",
];
const serverModules = [
  "campaign-api.js", "campaign-board-api.js", "campaign-roster.js", "campaign-board-grid.js",
  "campaign-board-drawing.js", "campaign-board-lighting.js", "campaign-board-indicators.js", "campaign-board-layers.js",
  "data.js", "images.js", "pirate-npc.js", "ship-api.js", "ship-rules.js", "ship-combat.js",
];

function replaceRequired(text, before, after) {
  if (!text.includes(before)) throw new Error("Missing release integration point: " + before);
  return text.replace(before, after);
}

function removeSection(text, first, next, replacement = "") {
  const start = text.indexOf(first);
  const end = start < 0 ? -1 : text.indexOf(next, start + first.length);
  if (end < 0) throw new Error("Missing release section: " + first);
  return text.slice(0, start) + replacement + text.slice(end);
}

function browserPaths(text) {
  text = text.replaceAll("/games/PirateSystem/", base + "/pirate/");
  for (const [page, file] of pages) text = text.replaceAll("/projects/" + page, base + "/" + file);
  for (const file of browsers) text = text.replaceAll(`"/${file}"`, `"./${file}"`);
  return text.replaceAll('"/compendium/', `"${base}/compendium/`)
    .replaceAll('"/compendium-theme.css"', `"${base}/compendium-theme.css"`)
    .replaceAll('"/preview/compendium"', '"/compendium"')
    .replaceAll("characterSheet_", "pirateV2_characterSheet_")
    .replaceAll("pirate-homebrew-builder-v1", "pirate-v2-homebrew-builder-v1")
    .replaceAll("pirate-ttrpg:ship-saves:", "pirate-v2:ship-saves:");
}

await mkdir(dirname(target), { recursive: true });
await mkdir(target);
const sourceHtml = (await read("preview/index.html")).replaceAll("\r\n", "\n");
const html = browserPaths(removeSection(sourceHtml, '  <header class="simulator">', '  <div class="preview-content">',
  '  <header class="pirate-v2-header" aria-label="Pirate Web 2.0"></header>\n'))
  .replace('href="/style.css"', 'href="./style.css"')
  .replace('src="/app.js"', 'src="./site-app.js"');
const homeStart = '  <template id="pirate-home">\n    <section class="pirate-home">';
const homeEnd = "    </section>\n  </template>";
const homeMarkup = html.split(homeStart)[1].split(homeEnd)[0];
const home = removeSection(html, '  <div class="preview-content">', '  <template id="ship-builder">',
  `  <div class="preview-content">
    <a class="pirate-back" href="/projects" aria-label="Back to projects">Projects</a>
    <main id="compendium-preview" class="pirate-home">${homeMarkup}    </main>
  </div>
`).replace('aria-label="Pirate Web 2.0"', 'aria-label="Pirate TTRPG"')
  .replace(">Character</a>", ">Characters</a>")
  .replace(">Campaign</a>", ">Campaigns</a>");
for (const [file, title] of Object.entries(titles)) {
  await write("site/" + file, (file === "index.html" ? home : html).replace("Pirate TTRPG Preview", title));
}

let css = removeSection(await read("preview/style.css"), ".simulator {", ".preview-content {");
css = removeSection(css, ".on-campaign-board .simulator {", ".campaign-board {");
css = replaceRequired(css, "padding-inline: 90px 82px;", "padding-inline: 90px 48px;");
css = replaceRequired(css, ".preview-content:has(.pirate-home), #compendium-preview:has(.pirate-home) {", ".preview-content:has(.pirate-home) {");
css = replaceRequired(css, "\n.pirate-home {", `
.preview-content:has(.pirate-home) .pirate-back {
  position: absolute;
  inset-block-start: 0;
  inset-inline-start: 0;
  z-index: 1;
}
.pirate-home {`);
await write("site/style.css", css + `
.pirate-v2-header { display: flex; justify-content: flex-end; padding: 5px 10px; background: #21160d; }
.on-campaign-board .pirate-v2-header { position: absolute; z-index: 4; top: 11px; right: 10px; padding: 0; background: transparent; }
.pirate-install-notice { margin: 24px 12px; }
.pirate-install-notice a { color: inherit; }
`);
await write("site/compendium-theme.css", await read("preview/compendium-theme.css"));
await cp(resolve(project, "preview/parchment-grain.png"), resolve(target, "site/parchment-grain.png"));
for (const file of ["site-app.js", "pirate-settings.js"]) {
  await write("site/" + file, await read("release/" + file));
}
for (const module of browsers) {
  let text = browserPaths(await read("preview/" + module));
  if (module === "campaigns.js") text = replaceRequired(text, "apiUrl: window.location.origin, role, campaign",
    `apiUrl: window.location.origin + "${apiBase}", role, campaign`);
  if (module === "equipment-compendium.js") {
    text = text.replace("}:${accountKey}", "}:v2:${accountKey}")
      .replace('imageBaseUrl: "/images/"', `imageBaseUrl: "${apiBase}/images/"`);
  }
  await write("site/" + module, text);
}

await mkdir(resolve(target, "site/pirate"));
for (const file of await readdir(resolve(project, "pirate"))) {
  if (/\.(?:png|json|svg)$/i.test(file)) {
    await cp(resolve(project, "pirate", file), resolve(target, "site/pirate", file));
  } else if (/\.(?:js|css|html)$/.test(file)) {
    let text = browserPaths(await read("pirate/" + file));
    if (file.endsWith(".html")) {
      text = replaceRequired(text, 'src="/pirate-frame.js"', 'src="site-frame.js"');
      text = text.replaceAll('src="/vendor/', 'src="../vendor/');
    }
    if (file === "PirateCharacterSheet.bundle.js") {
      text = replaceRequired(text, "const API_URL = CAMPAIGN_VIEW ? window.location.origin : getDefaultApiUrl();",
        "const API_URL = getDefaultApiUrl();");
    }
    if (file === "PirateNpcBuilder.bundle.js") {
      text = replaceRequired(text, "const API_URL = CAMPAIGN_NPC_PATH ? window.location.origin : getDefaultApiUrl();",
        "const API_URL = getDefaultApiUrl();");
      text = replaceRequired(text, "fetch(CAMPAIGN_NPC_PATH,", "fetch(API_URL + CAMPAIGN_NPC_PATH,");
    }
    if (file === "campaign-sheet-chat.js") {
      text = replaceRequired(text, 'const board = "/pirate-campaigns/', `const board = "${apiBase}/pirate-campaigns/`);
    }
    if (file === "bug-report.js") text = replaceRequired(text, 'document.querySelector(".simulator")', 'document.querySelector(".pirate-v2-header")');
    if (file === "bug-report.css") text = text.split(".simulator .pirate-bug-report")[0];
    await write("site/pirate/" + file, text);
  }
}

await write("site/pirate/site-frame.js", `(() => {
  const url = new URL(location.href);
  const scopedApi = location.origin + "${apiBase}";
  if (url.searchParams.get("apiUrl") !== scopedApi) {
    url.searchParams.set("apiUrl", scopedApi);
    history.replaceState(history.state, "", url);
  }
})();
`);
await mkdir(resolve(target, "site/vendor"));
for (const name of ["react", "react-dom"]) {
  await cp(resolve(project, `node_modules/${name}/umd/${name}.production.min.js`), resolve(target, `site/vendor/${name}.js`));
  await cp(resolve(project, `node_modules/${name}/LICENSE`), resolve(target, `site/vendor/${name}-LICENSE.txt`));
}
await cp(resolve(project, "node_modules/compendium/src"), resolve(target, "site/compendium"), { recursive: true });
await cp(resolve(project, "compendium"), resolve(target, "site/compendium"), { recursive: true });

for (const file of serverModules) await write("backend/server/" + file, await read("preview/" + file));
let api = await read("preview/pirate-api.js");
api = replaceRequired(api, 'import { resolvePirateRole } from "./accounts.js";', "");
api = replaceRequired(api, "createPirateApi(stateDirectory, accounts)", "createPirateApi(stateDirectory)");
api = removeSection(api, '    if (method === "POST" && path.startsWith("/pirate-system/roles/")) {',
  '    if (method === "POST" && ["/pirate-system/npc-compendium/add-ability"');
await write("backend/server/pirate-api.js", api);
await write("backend/server/site-api.js", await read("release/site-api.js"));
await write("backend/server/spellcheck.js", (await read("preview/spellcheck.js")).replace("createPreviewSpellcheck", "createCompendiumSpellcheck"));
for (const file of ["character-files.js", "expansion-saves.js", "conditions.js", "rules.json", "NPCCompendium.JSON"]) {
  await write("backend/pirate/" + file, await read("pirate/" + file));
}
await write("backend/compendium.json", await read("compendium.json"));
await cp(resolve(project, "compendium-0.1.0.tgz"), resolve(target, "backend/compendium-0.1.0.tgz"));
const manifest = JSON.parse(await read("package.json"));
manifest.name = "pirate-ttrpg-web2";
delete manifest.scripts;
const lock = JSON.parse(await read("package-lock.json"));
lock.name = lock.packages[""].name = manifest.name;
await write("backend/package.json", JSON.stringify(manifest, null, 2) + "\n");
await write("backend/package-lock.json", JSON.stringify(lock, null, 2) + "\n");
for (const file of ["INSTALL.md", "install.mjs", "nginx-pirate-v2.conf"]) await write(file, await read("release/" + file));
console.log("Built Travelers Tavern installation bundle at " + target);
