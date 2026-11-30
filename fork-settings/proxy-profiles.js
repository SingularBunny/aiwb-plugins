// Named proxies for the Proxy page, in the shape of browser proxy switchers (SwitchyOmega, FoxyProxy):
// a list of proxies, one of them in use as the default (OpenClaw's managed proxy, proxy.proxyUrl), an
// on/off switch (proxy.enabled) and per-host / per-backend rules that pick the default proxy, direct or
// any listed proxy (sites: only on a Gateway whose fork routes a site through its own proxy URL, the
// `proxy-route-urls` fork feature; CLI backends: always).
//
// Storage: <state>/workbench/fork-settings-proxies.json (mode 600), `{ version: 1, proxies: [{ id, name,
// url }] }`. The installer does not touch it. A proxy URL in use that is not in the file (proxy.proxyUrl,
// OPENCLAW_PROXY_URL, a URL target of a rule) is listed as well (`stored: false`, id `u-<hmac>`); the
// first write from the page stores every listed proxy, so switching the default never loses one.
//
// Proxy URLs may hold credentials: nothing here returns one. The page sees an id, a name and
// scheme://host:port; rules refer to a proxy as `profile:<id>`.
//
// The installer rewrites proxy.proxyUrl and env.vars.OPENCLAW_PROXY_ROUTES from WORKBENCH_PROXY_URL /
// _HOSTS / _ROUTES in <state>/.env on each install. When it does (WORKBENCH_PROXY_URL or _ROUTES set),
// every change made here also writes WORKBENCH_PROXY_URL and WORKBENCH_PROXY_ROUTES there (only those
// lines; other lines, comments and the file mode kept; atomic rename), so the next install keeps it.
import { createHmac, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { parseProxyRules } from "./settings.js";

export const PROFILES_FILE = "fork-settings-proxies.json";
export const MAX_PROFILES = 20;
export const MAX_NAME = 40;
const STORED_ID = /^p-[0-9a-f]{8,32}$/;
const IMPLICIT_ID = /^u-[0-9a-f]{12}$/;

const idKey = randomBytes(32);

export const stateDir = (env = process.env, home = os.homedir()) => env.OPENCLAW_STATE_DIR || path.join(home, ".openclaw");
export const profilesFile = ({ env = process.env, home = os.homedir() } = {}) => path.join(stateDir(env, home), "workbench", PROFILES_FILE);
export const envFile = ({ env = process.env, home = os.homedir() } = {}) => path.join(stateDir(env, home), ".env");

function httpUrl(text) {
  try {
    const url = new URL(String(text).trim());
    return (url.protocol === "http:" || url.protocol === "https:") && url.hostname ? url : null;
  } catch {
    return null;
  }
}

/** Same proxy URL (normalized href). */
export const sameUrl = (a, b) => Boolean(a && b && httpUrl(a) && httpUrl(b) && httpUrl(a).href === httpUrl(b).href);

/** scheme://host:port (no credentials, path or query). */
export function addressOf(raw) {
  const url = httpUrl(raw ?? "");
  if (!url) return null;
  return `${url.protocol}//${url.hostname}:${url.port || (url.protocol === "https:" ? "443" : "80")}`;
}

/** Whether a URL carries a user name or password (shown as a flag, never as text). */
export const hasCredentials = (raw) => Boolean(httpUrl(raw ?? "")?.username || httpUrl(raw ?? "")?.password);

/**
 * Checks a proxy URL typed on the page: http(s), a host, no path beyond `/`, no query or fragment,
 * no spaces or quotes (it is also written to .env). `;` (the rule separator) and `$` (config and .env
 * substitution) are percent-encoded, so a password may hold them. Returns { url } or { error }
 * (the error never quotes the URL).
 */
export function validateProxyUrl(raw) {
  const text = typeof raw === "string" ? raw.trim() : "";
  if (!text) return { error: "the proxy address is required (http://host:port or https://user:password@host:port)" };
  if (text.length > 2048) return { error: "the proxy address is too long" };
  if (/[\s'"`\\]/.test(text)) return { error: "the proxy address may not contain spaces, quotes or backslashes" };
  const url = httpUrl(text);
  if (!url) return { error: "the proxy address must be an http:// or https:// URL with a host, e.g. http://127.0.0.1:3128" };
  if ((url.pathname && url.pathname !== "/") || url.search || url.hash) return { error: "the proxy address takes no path, query or fragment" };
  return { url: text.replaceAll(";", "%3B").replaceAll("$", "%24") };
}

/** Checks a proxy name: 1..MAX_NAME printable characters, unique (any case) among `others`. */
export function validateName(raw, others = []) {
  const name = typeof raw === "string" ? raw.trim().replace(/\s+/g, " ") : "";
  if (!name) return { error: "the name is required" };
  if (name.length > MAX_NAME) return { error: `the name is longer than ${MAX_NAME} characters` };
  if (/[\u0000-\u001f\u007f]/.test(name)) return { error: "the name has control characters" };
  if (others.some((n) => n.toLowerCase() === name.toLowerCase())) return { error: `a proxy named ${name} already exists` };
  return { name };
}

/** The stored proxies: { text, proxies, error? }. A missing file is an empty list. */
export function loadProfiles({ read = readFileSync, exists = existsSync, ...where } = {}) {
  const file = profilesFile(where);
  if (!exists(file)) return { text: "", proxies: [] };
  let text;
  try {
    text = String(read(file, "utf8"));
  } catch {
    return { text: "", proxies: [], error: "not readable" };
  }
  try {
    const list = JSON.parse(text)?.proxies;
    const proxies = [];
    for (const p of Array.isArray(list) ? list : []) {
      if (!p || !STORED_ID.test(p.id) || typeof p.name !== "string" || !validateProxyUrl(p.url).url) continue;
      if (proxies.some((q) => q.id === p.id)) continue;
      proxies.push({ id: p.id, name: p.name.trim().slice(0, MAX_NAME) || p.id, url: p.url.trim() });
    }
    return { text, proxies };
  } catch {
    return { text, proxies: [], error: "not valid JSON" };
  }
}

/** Writes a file atomically (temporary file + rename) with the given mode. */
export function atomicWrite(file, text, mode = 0o600) {
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, text, { mode });
  chmodSync(tmp, mode);
  renameSync(tmp, file);
}

/** Mode of an existing file (permission bits), or the fallback. */
export function fileMode(file, fallback = 0o600) {
  try {
    return statSync(file).mode & 0o777;
  } catch {
    return fallback;
  }
}

export function saveProfiles(proxies, { write = atomicWrite, ...where } = {}) {
  const text = `${JSON.stringify({ version: 1, proxies: proxies.map(({ id, name, url }) => ({ id, name, url })) }, null, 2)}\n`;
  write(profilesFile(where), text, 0o600);
  return text;
}

export const newProfileId = () => `p-${randomBytes(6).toString("hex")}`;
const implicitId = (url) => `u-${createHmac("sha256", idKey).update(httpUrl(url).href).digest("hex").slice(0, 12)}`;

/**
 * Every proxy the page lists: the stored ones, then each URL in use that is not stored (the managed
 * proxy first, then URL targets of the backend and route rules). uses: [{ url, kind: managed|backend|route|model|consumer,
 * key }]. Returns [{ id, name, url, stored }].
 */
export function proxyRegistry({ stored = [], uses = [], managedSource = null }) {
  const list = stored.map((p) => ({ ...p, stored: true }));
  let n = 0;
  for (const use of uses) {
    if (!httpUrl(use.url) || list.some((p) => sameUrl(p.url, use.url))) continue;
    const names = list.map((p) => p.name);
    let name = use.kind === "managed" ? (managedSource === "OPENCLAW_PROXY_URL" ? "Default (OPENCLAW_PROXY_URL)" : "Default") : "";
    while (!name || names.some((x) => x.toLowerCase() === name.toLowerCase())) name = `Proxy ${(n += 1)}`;
    list.push({ id: implicitId(use.url), name, url: use.url.trim(), stored: false });
  }
  return list;
}

export const findById = (registry, id) => registry.find((p) => p.id === id);
export const findByUrl = (registry, url) => registry.find((p) => sameUrl(p.url, url));
export const isProfileId = (id) => typeof id === "string" && (STORED_ID.test(id) || IMPLICIT_ID.test(id));

/** URL targets of a routes / backends value as uses ({ url, kind, key }). */
export function ruleUses(kind, raw) {
  const parsed = parseProxyRules(kind, raw ?? "");
  if (parsed.error) return [];
  return parsed.rules.filter((r) => r.target !== "proxy" && r.target !== "direct")
    .flatMap((r) => r.keys.map((key) => ({ url: r.target, kind: kind === "routes" ? "route" : kind === "models" ? "model" : "backend", key })));
}

/**
 * Replaces URL targets equal to `from` in a routes / backends value with `to` (a URL, `proxy` or
 * `direct`). Returns the new value, or the old one when nothing matched or it does not parse.
 */
export function retarget(kind, raw, from, to) {
  if (!raw) return raw;
  const parsed = parseProxyRules(kind, raw);
  if (parsed.error) return raw;
  let changed = false;
  const rules = parsed.rules.map((r) => {
    if (r.target !== "proxy" && r.target !== "direct" && sameUrl(r.target, from)) {
      changed = true;
      return { ...r, target: to };
    }
    return r;
  });
  return changed ? rules.map((r) => `${r.keys.join(",")}=${r.target}`).join(";") : raw;
}

// ---- installer keys in <state>/.env ---------------------------------------------------------------

/** A .env value as the installer writes it: quoted when a shell would split or expand it. */
export function envValue(v) {
  if (/^[\w@%+=:,./~-]*$/.test(v)) return v;
  return v.includes("'") ? `"${v}"` : `'${v}'`;
}

/**
 * .env text with the given keys set (string) or removed (null). Every line of such a key (also
 * `export KEY=`) is replaced by one `KEY=value` line at the first one's place; a new key is appended.
 * All other lines are kept as they are.
 */
export function setEnvKeys(text, values) {
  const lines = String(text ?? "").split(/(?<=\n)/);
  const done = new Set();
  const out = [];
  for (const line of lines) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=/.exec(line);
    if (m && Object.hasOwn(values, m[1])) {
      if (!done.has(m[1]) && values[m[1]] !== null && values[m[1]] !== undefined) {
        out.push(`${m[1]}=${envValue(values[m[1]])}${line.endsWith("\n") ? "\n" : ""}`);
      }
      done.add(m[1]);
      continue;
    }
    out.push(line);
  }
  let result = out.join("");
  for (const [k, v] of Object.entries(values)) {
    if (done.has(k) || v === null || v === undefined) continue;
    result += `${result && !result.endsWith("\n") ? "\n" : ""}${k}=${envValue(v)}\n`;
  }
  return result;
}

/** Value of a key in .env text (quotes removed, last one wins as in dotenv), or undefined. */
export function envKey(text, key) {
  let value;
  for (const line of String(text ?? "").split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (m && m[1] === key) value = m[2].trim().replace(/^(["'`])(.*)\1$/, "$2");
  }
  return value;
}

/**
 * WORKBENCH_PROXY_ROUTES for the installer from the stored OPENCLAW_PROXY_ROUTES. keepUrls (a Gateway
 * whose fork routes sites through their own proxy URL, and an installer that passes such URLs through):
 * URL targets are kept as they are; otherwise they become `proxy` (one proxy URL, WORKBENCH_PROXY_URL).
 * Unset routes become `*=proxy` (everything through the proxy, as unset). null when the value does not parse.
 */
export function installerRoutes(raw, { keepUrls = false } = {}) {
  const text = String(raw ?? "").trim();
  if (!text) return "*=proxy";
  const parsed = parseProxyRules("routes", text);
  if (parsed.error) return null;
  const target = (t) => (t === "direct" || t === "proxy" ? t : keepUrls ? t : "proxy");
  return parsed.rules.map((r) => `${r.keys.join(",")}=${target(r.target)}`).join(";");
}

/**
 * Brings the installer keys in <state>/.env in line with what the page saved, when the installer
 * rewrites the proxy on install (WORKBENCH_PROXY_URL or WORKBENCH_PROXY_ROUTES set). want: { url?, routes?,
 * siteProxies? } (routes: the stored OPENCLAW_PROXY_ROUTES; siteProxies: keep URL targets, see installerRoutes).
 * A kept URL target may hold credentials; .env already holds secrets (the installer keeps it mode 600). Returns { updated: [keys] } (keys only, never values),
 * { skipped: reason } or { error }. dryRun: reports the keys it would write.
 */
export function syncInstallerEnv(want, { read = readFileSync, exists = existsSync, writeEnv, dryRun = false, ...where } = {}) {
  const file = envFile(where);
  if (!exists(file)) return { skipped: "no .env" };
  let text;
  try {
    text = String(read(file, "utf8"));
  } catch {
    return { error: ".env is not readable" };
  }
  const has = (k) => Boolean(envKey(text, k)?.trim());
  if (!has("WORKBENCH_PROXY_URL") && !has("WORKBENCH_PROXY_ROUTES")) return { skipped: "the installer does not manage the proxy" };
  const values = {};
  if (want.url !== undefined && want.url !== null && envKey(text, "WORKBENCH_PROXY_URL") !== want.url) values.WORKBENCH_PROXY_URL = want.url;
  if (want.routes !== undefined) {
    const routes = installerRoutes(want.routes, { keepUrls: want.siteProxies === true });
    if (routes !== null && envKey(text, "WORKBENCH_PROXY_ROUTES") !== routes) values.WORKBENCH_PROXY_ROUTES = routes;
  }
  const updated = Object.keys(values);
  if (!updated.length || dryRun) return { updated, ...(dryRun ? { dryRun: true } : {}) };
  try {
    (writeEnv ?? ((f, t) => atomicWrite(f, t, fileMode(f))))(file, setEnvKeys(text, values));
  } catch (error) {
    return { error: `.env not written: ${error?.code || "error"}` };
  }
  return { updated };
}
