// Everything that uses a proxy besides the Gateway's own traffic, for the one on/off switch of the Proxy
// page and its per-consumer pickers:
//   claude-code  HTTPS_PROXY / HTTP_PROXY / NO_PROXY in the env block of Claude Code's settings.json (read when
//                a claude process starts). Off: the keys get a leading underscore (_HTTPS_PROXY), on: they lose it.
//                A file edited that way by hand counts as off.
//   backends     OPENCLAW_CLI_BACKEND_PROXY (a URL target applies even while proxy.enabled is false). Off: the
//                variable is kept as _OPENCLAW_CLI_BACKEND_PROXY.
//   junie        plugins.entries.acpx.config.agents.junie: env(1) arguments HTTPS_PROXY=${WORKBENCH_JUNIE_PROXY}
//                (the variable is read from .env when the Gateway starts). Off: _HTTPS_PROXY=…; the proxy-pool
//                wrapper gets --no-proxy.
//   judge        WORKBENCH_JUDGE_PROXY in .env, read by judge.py on each run.
//   installer    WORKBENCH_PROXY_URL in .env, read by install.sh on each run.
// WORKBENCH_PROXY_ENABLED=0 in <state>/.env is the switch that judge.py and the installer follow; turning on
// removes the line. Nothing else is deleted, so on restores what off found.
//
// Values may hold credentials: they stay on the server; views return states, flags and listed-proxy ids.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { atomicWrite, envFile, envKey, fileMode, setEnvKeys, stateDir } from "./proxy-profiles.js";
import { parseProxyRules } from "./settings.js";

export const SWITCH_KEY = "WORKBENCH_PROXY_ENABLED";
export const BACKENDS_VAR = "OPENCLAW_CLI_BACKEND_PROXY";
export const PARKED_BACKENDS_VAR = `_${BACKENDS_VAR}`;
/** An env.vars entry that changes when only a restart-only consumer did: the Gateway restarts on it. */
export const RESTART_MARK = "AIWB_PROXY_CHANGED_AT";
export const CONSUMER_KEYS = { "claude-code": "WORKBENCH_CLAUDE_CODE_PROXY", junie: "WORKBENCH_JUNIE_PROXY", judge: "WORKBENCH_JUDGE_PROXY" };
export const PINS_FILE = "fork-settings-proxy-consumers.json";

const URL_NAMES = ["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "https_proxy", "http_proxy", "all_proxy"];
const PROXY_NAMES = [...URL_NAMES, "NO_PROXY", "no_proxy"];
const NO_PROXY_VALUE = "localhost,127.0.0.1,::1";
const isOff = (v) => /^(0|false|no|off)$/i.test(String(v ?? "").trim());
const isDirect = (v) => /^direct$/i.test(String(v ?? "").trim());

// ---- text-preserving edits of the env block of settings.json ----------------------------------------

/** Spans of the members of the object at `at` in valid JSON text: { open, close, members }. */
function objectAt(text, at) {
  const skip = (i) => { while (/\s/.test(text[i] ?? "")) i += 1; return i; };
  const stringEnd = (i) => { for (i += 1; text[i] !== "\""; i += 1) if (text[i] === "\\") i += 1; return i + 1; };
  const valueEnd = (i) => {
    if (text[i] === "\"") return stringEnd(i);
    if (text[i] === "{" || text[i] === "[") {
      let depth = 0;
      for (;;) {
        if (text[i] === "\"") { i = stringEnd(i); continue; }
        if (text[i] === "{" || text[i] === "[") depth += 1;
        if (text[i] === "}" || text[i] === "]") { depth -= 1; if (!depth) return i + 1; }
        i += 1;
      }
    }
    while (i < text.length && !/[\s,}\]]/.test(text[i])) i += 1;
    return i;
  };
  const open = skip(at);
  if (text[open] !== "{") return null;
  const members = [];
  let i = skip(open + 1);
  while (text[i] !== "}") {
    const keyStart = i;
    const keyEnd = stringEnd(i);
    const valStart = skip(skip(keyEnd) + 1);
    const valEnd = valueEnd(valStart);
    members.push({ key: JSON.parse(text.slice(keyStart, keyEnd)), keyStart, keyEnd, valStart, valEnd });
    i = skip(valEnd);
    if (text[i] === ",") i = skip(i + 1);
  }
  return { open, close: i, members };
}

const splice = (text, edits) => [...edits].sort((a, b) => b.start - a.start)
  .reduce((t, e) => t.slice(0, e.start) + e.text + t.slice(e.end), text);

/** The env block of settings.json text: { root, env, block } (block: the parsed object); throws on bad JSON. */
function envBlock(text) {
  const json = JSON.parse(text);
  if (!json || typeof json !== "object" || Array.isArray(json)) throw new SyntaxError("not an object");
  const root = objectAt(text, 0);
  const member = root.members.findLast((m) => m.key === "env");
  if (member && (typeof json.env !== "object" || json.env === null || Array.isArray(json.env))) throw new SyntaxError("env is not an object");
  return { root, env: member ? objectAt(text, member.valStart) : null, block: json.env ?? {} };
}

const filled = (v) => typeof v === "string" && v.trim() !== "";

/** What the env block says: state on / off / none and the proxy URL (server side only). */
export function claudeStateOf(text) {
  const { block } = envBlock(text);
  const active = URL_NAMES.map((n) => block[n]).find(filled);
  const parked = URL_NAMES.map((n) => block[`_${n}`]).find(filled);
  return { state: active ? "on" : parked ? "off" : "none", url: (active ?? parked)?.trim() };
}

/** settings.json text with the proxy keys of its env block switched off (underscored) or on. */
export function flipClaude(text, on) {
  const { env, block } = envBlock(text);
  if (!env) return text;
  const taken = new Set(env.members.map((m) => m.key));
  const edits = [];
  const rename = (from, to) => {
    for (const m of env.members.filter((x) => x.key === from)) edits.push({ start: m.keyStart, end: m.keyEnd, text: JSON.stringify(to) });
    taken.delete(from);
    taken.add(to);
  };
  for (const n of PROXY_NAMES) {
    const u = `_${n}`;
    if (on) {
      if (taken.has(u) && !taken.has(n)) rename(u, n);
    } else if (filled(block[n])) {
      if (taken.has(u)) {
        let spare = `_${u}`;
        while (taken.has(spare)) spare = `_${spare}`;
        rename(u, spare);
      }
      rename(n, u);
    }
  }
  return splice(text, edits);
}

/** settings.json text with the proxy URL set (kept off when off); every URL key already there follows. */
export function setClaudeUrl(text, url, { off = false } = {}) {
  let out = flipClaude(text ?? "{}\n", !off);
  const { root, env } = envBlock(out);
  const p = off ? "_" : "";
  const want = { [`${p}HTTPS_PROXY`]: url, [`${p}HTTP_PROXY`]: url, [`${p}NO_PROXY`]: NO_PROXY_VALUE };
  const edits = [];
  for (const m of env?.members ?? []) {
    if (URL_NAMES.some((n) => m.key === `${p}${n}`)) edits.push({ start: m.valStart, end: m.valEnd, text: JSON.stringify(url) });
  }
  const missing = Object.entries(want).filter(([k]) => !env?.members.some((m) => m.key === k));
  if (missing.length) {
    const target = env ?? root;
    const nl = /\n[ \t]+/.exec(out)?.[0] ?? (env || root.members.length ? "" : "\n  ");
    const pad = nl ? nl.slice(1) : "";
    const line = (k, v, depth) => `${nl ? `\n${pad.repeat(depth)}` : ""}${JSON.stringify(k)}: ${JSON.stringify(v)}`;
    const body = env ? missing.map(([k, v]) => line(k, v, 2)).join(",")
      : `${nl ? `\n${pad}` : ""}"env": {${missing.map(([k, v]) => line(k, v, 2)).join(",")}${nl ? `\n${pad}` : ""}}`;
    const last = target.members.at(-1);
    if (last) edits.push({ start: last.valEnd, end: last.valEnd, text: `,${body}` });
    else edits.push({ start: target.open + 1, end: target.close, text: `${body}${nl ? `\n${env ? pad : ""}` : ""}` });
  }
  out = splice(out, edits);
  JSON.parse(out);
  return out;
}

// ---- files ------------------------------------------------------------------------------------------

export function claudeFile({ env = process.env, home = os.homedir() } = {}) {
  const dir = env.CLAUDE_CONFIG_DIR?.trim();
  return { file: path.join(dir || path.join(home, ".claude"), "settings.json"), label: dir ? "$CLAUDE_CONFIG_DIR/settings.json" : "~/.claude/settings.json" };
}

function readText(file, { read = readFileSync, exists = existsSync }) {
  return exists(file) ? String(read(file, "utf8")) : null;
}

/** Replaces a file's text if it still is `before` (null: missing). Keeps the mode and a symlink (its target is written). */
export function replaceText(file, before, after, deps = {}, write) {
  if (readText(file, deps) !== before) throw new Error("changed meanwhile; reload and try again");
  if (write) return write(file, after);
  let real = file;
  try { real = realpathSync(file); } catch {}
  return atomicWrite(real, after, fileMode(real));
}

export function loadPins(deps = {}) {
  try {
    const list = JSON.parse(readText(path.join(stateDir(deps.env, deps.home), "workbench", PINS_FILE), deps) ?? "{}").pinned;
    return Array.isArray(list) ? list.filter((id) => id in CONSUMER_KEYS) : [];
  } catch {
    return [];
  }
}

export function savePins(pins, { write = atomicWrite, env, home } = {}) {
  write(path.join(stateDir(env, home), "workbench", PINS_FILE), `${JSON.stringify({ version: 1, pinned: pins })}\n`, 0o600);
}

/** .env text with keys set / removed and lines renamed ({ from: to }; a line already named `to` is dropped for it). */
export function editEnv(text, values = {}, renames = {}) {
  let out = String(text ?? "");
  for (const [from, to] of Object.entries(renames)) {
    if (envKey(out, from) === undefined) continue;
    out = setEnvKeys(out, { [to]: null });
    out = out.split(/(?<=\n)/).map((l) => l.replace(new RegExp(`^(\\s*(?:export\\s+)?)${from}(\\s*=)`), `$1${to}$2`)).join("");
  }
  return setEnvKeys(out, values);
}

// ---- Junie's ACP command ----------------------------------------------------------------------------

export const junieOf = (config) => config?.plugins?.entries?.acpx?.config?.agents?.junie;
const ASSIGN = /^_?(https?|all|no)_proxy=/i;

/** Junie's command by shape: env (env(1) with proxy variables), pool (the proxy-pool wrapper) or plain. */
export function parseJunie(agent) {
  if (!agent || typeof agent.command !== "string") return null;
  const args = Array.isArray(agent.args) ? agent.args.map(String) : [];
  if (/(^|\/)env$/.test(agent.command)) {
    let i = 0;
    while (i < args.length) {
      if (args[i] === "-u") i += 2;
      else if (/^-|^[A-Za-z_][A-Za-z0-9_]*=/.test(args[i])) i += 1;
      else break;
    }
    const url = args.slice(0, i).map((a) => /^_?https_proxy=(.*)$/i.exec(a)?.[1]).find(Boolean);
    const on = args.slice(0, i).some((a) => /^(https?|all)_proxy=./i.test(a));
    return { form: "env", on, url, head: i, bin: args[i], rest: args.slice(i + 1) };
  }
  if (/(^|[\\/])junie-via-pool$/.test(agent.command)) {
    const off = args[0] === "--no-proxy";
    const tail = off ? args.slice(1) : args;
    const named = tail[0] === "--junie";
    return { form: "pool", on: !off, bin: named ? tail[1] : undefined, rest: named ? tail.slice(2) : tail };
  }
  return { form: "plain", on: false, bin: agent.command, rest: args };
}

/** Junie's command with its proxy switched on or off; the same object when nothing changes. */
export function flipJunie(agent, on) {
  const p = parseJunie(agent);
  if (!p || p.form === "plain" || p.on === on) return agent;
  if (p.form === "pool") return { ...agent, args: on ? agent.args.slice(1) : ["--no-proxy", ...agent.args] };
  const args = agent.args.map((a, i) => (i < p.head && ASSIGN.test(a) ? (on ? a.replace(/^_/, "") : a.startsWith("_") ? a : `_${a}`) : a));
  return { ...agent, args };
}

/** Junie's command through env(1) with ${WORKBENCH_JUNIE_PROXY} (as the installer writes it). */
export function junieThroughProxy(agent, { off = false } = {}) {
  const p = parseJunie(agent);
  if (!p?.bin) return null;
  if (p.form === "env" && p.url) return flipJunie(agent, !off);
  const vars = [...["HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy"].map((n) => `${n}=\${WORKBENCH_JUNIE_PROXY}`),
    `NO_PROXY=${NO_PROXY_VALUE}`, `no_proxy=${NO_PROXY_VALUE}`];
  return flipJunie({ ...agent, command: "/usr/bin/env", args: ["-u", "ALL_PROXY", "-u", "all_proxy", ...vars, p.bin, ...p.rest] }, !off);
}

/** Junie's command through the proxy-pool wrapper. */
export function junieThroughPool(agent, wrapper, { off = false } = {}) {
  const p = parseJunie(agent);
  if (!p?.bin) return null;
  if (p.form === "pool") return flipJunie(agent, !off);
  return flipJunie({ ...agent, command: wrapper, args: ["--junie", p.bin, ...p.rest] }, !off);
}

// ---- state ------------------------------------------------------------------------------------------

const hasUrl = (raw) => {
  const parsed = parseProxyRules("backends", raw ?? "");
  return parsed.error ? null : parsed.rules.some((r) => r.target !== "proxy" && r.target !== "direct");
};

/**
 * Every consumer with its state (on, off, none = no proxy set for it, unknown) and, server side, its URL.
 * deps: { config, env, configVars, home, read, exists }; managed: managedProxy(config, env).
 */
export function consumersState(deps, managed) {
  const env = deps.env ?? process.env;
  const vars = deps.configVars ?? {};
  const dotenv = readSafe(envFile(deps), deps);
  const fileKey = (k) => envKey(dotenv.text ?? "", k)?.trim() || "";
  const key = (k) => fileKey(k) || env[k]?.trim() || "";
  const switchedOff = isOff(fileKey(SWITCH_KEY));
  const out = [];

  const info = managed.info;
  const foreign = !info.active && URL_NAMES.some((n) => filled(env[n]));
  out.push({ id: "gateway", url: managed.url,
    state: foreign ? "on" : info.active || info.enabled ? "on" : info.configured ? "off" : "none",
    ...(info.active !== info.enabled ? { pending: true } : {}),
    ...(foreign ? { error: "HTTP(S)_PROXY is set in the environment the Gateway was started with; the page cannot change it" } : {}) });

  const { file, label } = claudeFile(deps);
  const settings = readSafe(file, deps);
  let claude = { state: "none" };
  if (settings.error) claude = { state: "unknown", error: `${label} is not readable` };
  else if (settings.text !== null) {
    try { claude = claudeStateOf(settings.text); } catch { claude = { state: "unknown", error: `${label} is not valid JSON` }; }
  }
  out.push({ id: "claude-code", label, ...claude, direct: isDirect(fileKey(CONSUMER_KEYS["claude-code"])) });

  const raw = env[BACKENDS_VAR]?.trim() ? env[BACKENDS_VAR] : vars[BACKENDS_VAR];
  const parkedRaw = vars[PARKED_BACKENDS_VAR] ?? fileKey(PARKED_BACKENDS_VAR);
  const active = hasUrl(raw);
  const inFile = fileKey(BACKENDS_VAR) !== "";
  out.push({ id: "backends", state: active ? "on" : raw && active === null ? "unknown" : hasUrl(parkedRaw) ? "off" : "none",
    ...(active && !inFile && vars[BACKENDS_VAR] === undefined ? { error: `${BACKENDS_VAR} is set in the environment the Gateway was started with; the page cannot change it` } : {}),
    ...(raw && active === null ? { error: `${BACKENDS_VAR} is invalid; the fork ignores it` } : {}), inFile });

  const junie = parseJunie(junieOf(deps.config));
  if (junie) {
    const url = junie.form === "env" ? (fileKey(CONSUMER_KEYS.junie) && !isDirect(fileKey(CONSUMER_KEYS.junie)) ? fileKey(CONSUMER_KEYS.junie) : /^https?:/i.test(junie.url ?? "") ? junie.url : undefined) : undefined;
    out.push({ id: "junie", state: junie.on ? "on" : junie.form === "plain" ? "none" : "off", form: junie.form, url, direct: isDirect(fileKey(CONSUMER_KEYS.junie)) });
  }
  const judge = key(CONSUMER_KEYS.judge);
  out.push({ id: "judge", state: judge && !isDirect(judge) ? (switchedOff ? "off" : "on") : "none", url: isDirect(judge) ? undefined : judge || undefined, direct: isDirect(judge) });
  const inst = fileKey("WORKBENCH_PROXY_URL");
  const keys = [inst, fileKey("WORKBENCH_PROXY_ROUTES"), ...Object.values(CONSUMER_KEYS).map(fileKey)].some((v) => v && !isDirect(v));
  out.push({ id: "installer", state: keys ? (switchedOff ? "off" : "on") : "none", url: inst || undefined });

  if (dotenv.error) for (const c of out) if (c.id === "judge" || c.id === "installer") Object.assign(c, { state: "unknown", error: ".env is not readable" });
  const live = out.filter((c) => c.state !== "none");
  const overall = !live.length ? "none" : live.every((c) => c.state === "off") ? "off" : live.every((c) => c.state === "on" || c.direct) ? "on" : "partial";
  return { list: out, overall, switchedOff, dotenv, settings, file, label, pins: loadPins(deps),
    fingerprint: JSON.stringify([switchedOff, claude.state, claude.url ?? null, claude.error ?? null, parkedRaw ?? null, junieOf(deps.config) ?? null,
      ["WORKBENCH_PROXY_URL", ...Object.values(CONSUMER_KEYS), BACKENDS_VAR].map(fileKey), loadPins(deps)]) };
}

function readSafe(file, deps) {
  try { return { text: readText(file, deps) }; } catch { return { text: null, error: true }; }
}
