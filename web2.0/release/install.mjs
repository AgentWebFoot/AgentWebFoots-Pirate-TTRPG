import { constants } from "node:fs";
import { copyFile, cp, lstat, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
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
const publicFiles = join(root, "public", "games", "PirateSystem");
const site = join(source, "site");
const inspect = path => lstat(path).catch(error => { if (error.code !== "ENOENT") throw error; });
if (await inspect(backend)) throw new Error(`${backend} already exists. Use a fresh checkout for this installer.`);

// The legacy tools already use the public directory. Check the new assets for collisions.
const existingPublic = await inspect(publicFiles);
if (existingPublic && !existingPublic.isDirectory()) throw new Error(`Expected a directory at ${publicFiles}`);
const siteFiles = [];
for (const entry of await readdir(site, { recursive: true, withFileTypes: true })) {
  const sourceFile = join(entry.parentPath, entry.name);
  const installedFile = join(publicFiles, relative(site, sourceFile));
  const existing = await inspect(installedFile);
  if (existing && !(entry.isDirectory() && existing.isDirectory())) {
    throw new Error(`A Pirate asset already exists at ${installedFile}`);
  }
  if (entry.isFile()) siteFiles.push({ sourceFile, installedFile });
}

const files = {
  server: join(root, "backend", "server.js"),
  app: join(root, "src", "App.jsx"),
  projects: join(root, "src", "pages", "Projects.jsx"),
  login: join(root, "src", "pages", "Login.jsx"),
  vite: join(root, "vite.config.mjs"),
  nginx: join(root, "deploy", "nginx", "travelers-tavern.conf"),
};
const [server, app, projects, login, nginx] = await Promise.all(
  [files.server, files.app, files.projects, files.login, files.nginx].map(file => readFile(file, "utf8")));
const vite = await inspect(files.vite) ? await readFile(files.vite, "utf8") : undefined;
if (vite === undefined && !manifest.dependencies?.["react-scripts"] && !manifest.devDependencies?.["react-scripts"]) {
  throw new Error("Expected a Vite config or a React Scripts website checkout.");
}

function replaceRequired(contents, before, after) {
  const index = contents.indexOf(before);
  if (index < 0 || contents.indexOf(before, index + before.length) !== -1) {
    throw new Error("Expected one installation point: " + before);
  }
  const lineBreak = contents.includes("\r\n") ? "\r\n" : "\n";
  const normalized = after.replace(/\r?\n/g, lineBreak);
  return contents.slice(0, index) + normalized + contents.slice(index + before.length);
}

const insertBefore = (contents, anchor, addition) => replaceRequired(contents, anchor, addition + anchor);

const serverEdit = insertBefore(server, "app.use('/games', express.static(", `
let pirateV2;
app.use(['/pirate-system/api', '/games/piratettrpg/api', '/games/PirateV2/api'], async (req, res, next) => {
  try {
    if (!pirateV2) {
      pirateV2 = import('./pirate-v2/server/site-api.js')
        .then(({ createPirateV2Handler }) => createPirateV2Handler({
          statePath: process.env.PIRATE_V2_STATE_DIR || path.join(defaultDatabaseDirectory, 'pirate-v2'),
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
app.use(['/games/PirateV2', '/games/piratettrpg'], (req, res) => res.redirect(308, \`/games/PirateSystem\${req.url}\`));

`);

const routerImport = /^import \{ [^\r\n]+ \} from 'react-router-dom';(?=\r?$)/m.exec(app)?.[0];
if (!routerImport) throw new Error("Expected the website's router import.");
let appEdit = /\buseLocation\b/.test(routerImport) ? app : replaceRequired(app, routerImport,
  routerImport.replace(" }", ", useLocation }"));
appEdit = appEdit.replace(/^import Pirate from '.+?';\r?\n/m, "");
appEdit = insertBefore(appEdit, "export default function App", `import { useEffect as usePirateRedirectEffect } from 'react';

const pirateRoot = '/games/PirateSystem';
const legacyPirateRoots = ['/games/PirateV2', '/games/piratettrpg'];
const pirateToolRoutes = {
  Pirate: 'index.html',
  PirateCompendium: 'compendium.html',
  PirateCharacterSheet: 'characters.html',
  PirateNpcBuilder: 'npcs.html',
  PirateCustom: 'expansions.html',
  PirateCustomItem: 'expansions.html',
};

function PirateRedirect({ destination }) {
  usePirateRedirectEffect(() => window.location.replace(destination), [destination]);
  return <a href={destination}>Open Pirate TTRPG</a>;
}

function PirateLegacyRedirect() {
  const { pathname, search, hash } = useLocation();
  const page = pathname.split('/').slice(3).join('/');
  return <PirateRedirect destination={\`\${pirateRoot}/\${page}\${search}\${hash}\`} />;
}

`);
const legacyRoutes = /^([ \t]+)<Route path="\/projects\/Pirate"[^\r\n]+(?:\r?\n\1<Route path="\/projects\/Pirate(?:Compendium|CharacterSheet|NpcBuilder|Custom|CustomItem)"[^\r\n]+){5}/m.exec(appEdit);
if (!legacyRoutes) throw new Error("Expected the original Pirate project routes.");
const redirectedRoutes = `        {Object.entries(pirateToolRoutes).map(([name, page]) => (
          <Route key={name} path={\`/projects/\${name}\`} element={<PirateRedirect destination={\`\${pirateRoot}/\${page}\`} />} />
        ))}
        {legacyPirateRoots.map(path => <Route key={path} path={\`\${path}/*\`} element={<PirateLegacyRedirect />} />)}
        <Route path="/projects/Pirate/legacy/compendium" element={<PirateCompendium />} />
        <Route path="/projects/Pirate/legacy/character" element={<PirateCharacterSheet />} />
        <Route path="/projects/Pirate/legacy/npc" element={<PirateNpcBuilder />} />
        <Route path="/projects/Pirate/legacy/homebrew" element={<PirateCustom />} />`;
appEdit = replaceRequired(appEdit, legacyRoutes[0], redirectedRoutes.replace(/^ {8}/gm, legacyRoutes[1]));

let projectsEdit = replaceRequired(projects, "{ to: '/projects/Pirate', label: 'Pirate TTRPG' }",
  "{ to: '/games/PirateSystem/index.html', label: 'Pirate TTRPG', reloadDocument: true }");
projectsEdit = replaceRequired(projectsEdit, "<Link to={item.to} style={styles.link}>",
  "<Link to={item.to} reloadDocument={item.reloadDocument} style={styles.link}>");

const loginAnchor = /        persistUser\(payload.user\);\r?\n        navigate\('\/'\);/.exec(login);
if (!loginAnchor) throw new Error("Expected the sign-in redirect.");
const loginEdit = replaceRequired(login, loginAnchor[0], `        persistUser(payload.user);
        const pirateReturn = new URLSearchParams(window.location.hash.slice(1)).get('pirateReturn');
        if (/^\\/games\\/(?:PirateSystem|piratettrpg|PirateV2)\\/campaigns\\.html(?:[?#]|$)/.test(pirateReturn)) {
          window.location.replace(pirateReturn);
        } else {
          navigate('/');
        }`);

let viteEdit;
if (vite !== undefined) {
  viteEdit = insertBefore(vite, "  return {", "  const pirateProxy = { target: REACT_APP_API_URL || 'http://localhost:5000', changeOrigin: false };\n");
  viteEdit = replaceRequired(viteEdit, "    server: { port: 3000, strictPort: true },", `    server: {
      port: 3000,
      strictPort: true,
      proxy: {
        '/pirate-system/api': pirateProxy,
        '/pirate-system/roles/': pirateProxy,
        '/games/piratettrpg/api': pirateProxy,
        '/games/PirateV2/api': pirateProxy,
      },
    },`);
}

const proxy = await readFile(join(source, "nginx-pirate-v2.conf"), "utf8");
const nginxEdit = insertBefore(nginx, "    location / {", proxy.trimEnd() + "\n\n");

if (dryRun) {
  console.log("Validated the Travelers Tavern installation paths. No files were written.");
} else {
  for (const { sourceFile, installedFile } of siteFiles) {
    await mkdir(dirname(installedFile), { recursive: true });
    await copyFile(sourceFile, installedFile, constants.COPYFILE_EXCL);
  }
  await cp(join(source, "backend"), backend, { recursive: true, errorOnExist: true, force: false });
  await writeFile(files.server, serverEdit);
  await writeFile(files.app, appEdit);
  await writeFile(files.projects, projectsEdit);
  await writeFile(files.login, loginEdit);
  if (viteEdit !== undefined) await writeFile(files.vite, viteEdit);
  await writeFile(files.nginx, nginxEdit);
  console.log("Installed Pirate Web 2.0 source. Follow INSTALL.md to configure storage, install dependencies, and verify it before deployment.");
}
