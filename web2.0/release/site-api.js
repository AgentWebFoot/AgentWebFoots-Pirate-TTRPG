import { mkdir, readFile, stat } from "node:fs/promises";
import { isAbsolute, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { createCompendiumStore } from "./data.js";
import { createPirateApi } from "./pirate-api.js";
import { readImage, saveImage } from "./images.js";

const seed = new URL("../compendium.json", import.meta.url);
const guest = { key: "guest", pirateRole: "viewer", canUseCloudSharing: false, canWrite: false };
const pirateApiPath = /^\/pirate-(system|character-sheet|homebrew|campaigns)\//;
const publicReads = new Set([
  "/pirate-system/access", "/pirate-system/rules", "/pirate-system/npc-compendium/data", "/pirate-system/ship-compendium",
]);
const uploads = [
  /^\/pirate-campaigns\/campaigns\/[^/]+\/(?:board\/(?:images|scenes\/[^/]+\/(?:background|map-images(?:\/sea-master)?|tokens\/[^/]+\/image))|(?:assignments|npcs)\/[^/]+\/token-artwork)$/,
  /^\/pirate-character-sheet\/saves\/slot[1-9]\d*\/token-artwork$/,
  /^\/pirate-system\/(?:npc-compendium\/token-artwork\/[^/]+|npc-saves\/[^/]+\/token-artwork)$/,
];
const result = (payload, status = 200) => ({ payload, status });
const fail = (status, message) => result({ message }, status);

function streamBoard(response, subscribe) {
  response.writeHead(200, { "Content-Type": "text/event-stream; charset=utf-8", "X-Accel-Buffering": "no" });
  const stop = subscribe((snapshot, unavailable) => {
    if (response.destroyed || response.writableEnded) return;
    if (response.writableLength > 1_000_000) return response.destroy();
    response.write(`data: ${snapshot}\n\n`);
    if (unavailable) response.end();
  });
  const heartbeat = setInterval(() => {
    if (response.writableLength > 1_000_000) response.destroy();
    else response.write(": heartbeat\n\n");
  }, 15_000);
  // Reconnect periodically so Travelers Tavern revalidates the current sign-in session.
  const sessionCheck = setTimeout(() => response.end(), 120_000);
  heartbeat.unref();
  sessionCheck.unref();
  response.once("close", () => {
    clearInterval(heartbeat);
    clearTimeout(sessionCheck);
    stop();
  });
}

function entryReference(reference) {
  if (typeof reference?.tabId !== "string" || typeof reference.entryId !== "string") throw new TypeError("Choose an entry.");
  return reference;
}

function originAllowed(request, allowedOrigins) {
  try {
    const origin = new URL(request.headers.origin);
    return ["http:", "https:"].includes(origin.protocol) &&
      (origin.host === request.headers.host || allowedOrigins.has(origin.origin));
  } catch {
    return false;
  }
}

export async function createPirateV2Handler({ statePath, getPirateAccess, allowedOrigins = new Set() }) {
  if (!statePath || !isAbsolute(statePath)) throw new Error("Set PIRATE_V2_STATE_DIR to an absolute private data directory.");
  const directory = pathToFileURL(resolve(statePath) + sep);
  await mkdir(directory, { recursive: true });
  const pirateApi = await createPirateApi(directory);
  const imageDirectory = new URL("compendium-images/", directory);
  const store = createCompendiumStore(new URL("compendium.json", directory), {
    loadSeed: async () => JSON.parse((await readFile(seed, "utf8")).replace(/^\uFEFF/, "")),
    getSeedVersion: async () => (await stat(seed)).mtimeMs,
  });
  let spellcheck;
  const writerRoutes = new Map([
    ["entry", ({ reference, values } = {}) => {
      if (!values || typeof values !== "object" || Array.isArray(values)) throw new TypeError("Provide the entry edits.");
      return store.saveCompendiumEntry(entryReference(reference), values);
    }],
    ["navigation", store.saveCompendiumNavigation],
    ["typography", store.saveCompendiumTypography],
    ["ability/add", store.addCompendiumAbility],
    ["ability/delete", ({ reference } = {}) => store.deleteCompendiumAbility(entryReference(reference))],
    ["spellcheck", async ({ text } = {}) => {
      spellcheck ??= import("./spellcheck.js").then(module => module.createCompendiumSpellcheck(store));
      return { issues: await (await spellcheck)(text) };
    }],
  ]);

  async function route(request, path, method) {
    const user = request.authUser;
    if (["POST", "DELETE"].includes(method) && !originAllowed(request, allowedOrigins)) {
      return fail(403, "Use the Travelers Tavern website to make changes.");
    }
    if (!["GET", "POST", "DELETE"].includes(method)) return fail(405, "Method unavailable.");
    const publicRead = method === "GET" && (publicReads.has(path) || path === "/compendium" || path.startsWith("/images/") ||
      /^\/pirate-system\/ship-compendium\/[a-f0-9-]+$/i.test(path));
    if (!user && !publicRead) return fail(401, "Sign in to Travelers Tavern to continue.");
    const access = user && await getPirateAccess(user);
    const active = access ? {
      key: String(user.id), username: user.username, pirateRole: access.role,
      canManageRoles: access.canManageRoles,
      canUseCloudSharing: access.canUseCloudSharing, canWrite: ["writer", "owner"].includes(access.role),
    } : guest;

    if (method === "GET" && path === "/account") return result(active);
    if (method === "GET" && path === "/compendium") return result({ active, configuration: await store.readCompendium() });
    if (method === "GET" && path.startsWith("/images/")) {
      const image = await readImage(imageDirectory, path.slice("/images/".length));
      return image ? { status: 200, image } : fail(404, "Image unavailable.");
    }
    if (path.startsWith("/writer/") && method === "POST") {
      if (!active.canWrite) return fail(403, "Pirate Compendium writer access is required.");
      const action = path.slice("/writer/".length);
      if (action === "image") {
        const { status, ...body } = await saveImage(imageDirectory, request);
        return result(body, status);
      }
      const update = writerRoutes.get(action);
      if (!update) return fail(404, "Route unavailable.");
      const body = await update(request.body);
      return body === null ? fail(404, "Entry unavailable.") : result(body);
    }
    if (!pirateApiPath.test(path) || path.startsWith("/pirate-system/roles/")) return fail(404, "Route unavailable.");
    const upload = method === "POST" && uploads.some(pattern => pattern.test(path)) ? request : undefined;
    return pirateApi(path, method, active, request.body, {
      ifMatch: request.headers["if-match"], endSharing: request.headers["x-end-pirate-sharing"] === "true", upload,
    });
  }

  return async (request, response) => {
    response.setHeader("Cache-Control", "no-store");
    response.setHeader("X-Content-Type-Options", "nosniff");
    try {
      const path = request.url.split("?")[0];
      const method = request.method === "HEAD" ? "GET" : request.method;
      const { status, payload, etag, image, subscribe } = await route(request, path, method);
      if (subscribe && request.method !== "HEAD") return streamBoard(response, subscribe);
      if (image) {
        response.writeHead(200, { "Content-Type": image.type, "Content-Length": image.bytes.length });
        return response.end(request.method === "HEAD" ? undefined : image.bytes);
      }
      if (etag) response.setHeader("ETag", etag);
      response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
      response.end(request.method === "HEAD" ? undefined : JSON.stringify(payload));
    } catch (error) {
      if (response.headersSent) return response.destroy();
      const invalid = error instanceof TypeError || error instanceof SyntaxError || error instanceof URIError;
      if (!invalid) console.error("Pirate Web 2.0:", error);
      response.writeHead(invalid ? 400 : 500, { "Content-Type": "application/json; charset=utf-8" });
      response.end(JSON.stringify({ message: invalid ? "The request could not be read." : "Pirate Web 2.0 could not complete the request." }));
    }
  };
}
