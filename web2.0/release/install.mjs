import { cp, lstat, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const [target, ...extra] = args.filter(arg => arg !== "--dry-run");
if (!target || extra.length) throw new Error("Usage: node install.mjs <travelers-tavern-website> [--dry-run]");
const source = fileURLToPath(new URL("./", import.meta.url));
const root = resolve(target);
const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8"));
if (manifest.name !== "travelers-tavern-website") throw new Error("Choose a Travelers Tavern website checkout.");

const backend = join(root, "backend", "pirate-v2");
const publicFiles = join(root, "public", "games", "PirateV2");
for (const directory of [backend, publicFiles]) {
  const existing = await lstat(directory).catch(error => { if (error.code !== "ENOENT") throw error; });
  if (existing) throw new Error(`${directory} already exists. Use a fresh checkout for this installer.`);
}

const files = {
  server: join(root, "backend", "server.js"),
  hub: join(root, "src", "pages", "projects", "Pirate.jsx"),
  nginx: join(root, "deploy", "nginx", "travelers-tavern.conf"),
};
const [server, hub, nginx] = await Promise.all(Object.values(files).map(file => readFile(file, "utf8")));

function insertBefore(contents, anchor, addition) {
  const index = contents.indexOf(anchor);
  if (index < 0 || contents.indexOf(anchor, index + anchor.length) !== -1) {
    throw new Error("Expected one installation point: " + anchor);
  }
  const lineBreak = contents.includes("\r\n") ? "\r\n" : "\n";
  const normalized = addition.replace(/\r?\n/g, lineBreak);
  return contents.slice(0, index) + normalized + contents.slice(index);
}

const serverEdit = insertBefore(server, "app.use('/games', express.static(", `
let pirateV2;
app.use('/games/PirateV2/api', async (req, res, next) => {
  try {
    if (!pirateV2) {
      pirateV2 = import('./pirate-v2/server/site-api.js')
        .then(({ createPirateV2Handler }) => createPirateV2Handler({
          statePath: process.env.PIRATE_V2_STATE_DIR,
          getPirateAccess,
          allowedOrigins,
        }))
        .catch(error => { pirateV2 = undefined; throw error; });
    }
    await (await pirateV2)(req, res);
  } catch (error) {
    next(error);
  }
});

`);
const hubEdit = insertBefore(hub, '        <Link to="/projects/PirateCompendium"', `        <a href="/games/PirateV2/index.html" style={styles.button}>
          Pirate Web 2.0
        </a>
`);
const proxy = await readFile(join(source, "nginx-pirate-v2.conf"), "utf8");
const nginxEdit = insertBefore(nginx, "    location / {", proxy.trimEnd() + "\n\n");

if (dryRun) {
  console.log("Validated the Travelers Tavern installation paths. No files were written.");
} else {
  await cp(join(source, "site"), publicFiles, { recursive: true, errorOnExist: true, force: false });
  await cp(join(source, "backend"), backend, { recursive: true, errorOnExist: true, force: false });
  await writeFile(files.server, serverEdit);
  await writeFile(files.hub, hubEdit);
  await writeFile(files.nginx, nginxEdit);
  console.log("Installed Pirate Web 2.0 source. Follow INSTALL.md to configure storage, install dependencies, and verify it before deployment.");
}
