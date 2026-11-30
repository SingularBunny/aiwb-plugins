// Gateway side of aiwb-fork-settings: methods and the Proxy page descriptor. Separate from index.js
// so tests can register it against a fake api without the OpenClaw SDK.
//
//   openclaw gateway call aiwb-fork-settings.effective --json
//   openclaw gateway call aiwb-fork-settings.set --params '{"name":"OPENCLAW_SESSION_OBSERVER_MIN_INTERVAL_MS","value":90000}' --json
//   openclaw gateway call aiwb-fork-settings.unset --params '{"name":"OPENCLAW_SESSION_OBSERVER_MIN_INTERVAL_MS"}' --json
//   openclaw gateway call aiwb-fork-settings.proxy --json
//   openclaw gateway call aiwb-fork-settings.proxyCheck --params '{"hosts":["example.com"],"via":"<proxy id>"}' --json
//   openclaw gateway call aiwb-fork-settings.proxyUse --params '{"revision":"<from proxy>","enabled":false}' --json
//   openclaw gateway call aiwb-fork-settings.proxyProfile --params '{"revision":"<from proxy>","action":"add","name":"Office","url":"http://host:3128"}' --json
//   openclaw gateway call aiwb-fork-settings.chatFiles --json
//   openclaw gateway call aiwb-fork-settings.checkFolder --params '{"path":"~/Downloads"}' --json
//   openclaw gateway call aiwb-fork-settings.proxyConsumer --params '{"revision":"<from proxy>","id":"claude-code","target":"direct"}' --json
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  BACKENDS, acpAgentsIn, KIND_OF, MODELS, ROUTES, baseValue, checkHosts, checkList, composeRules, createTransport, editableRules,
  gatewaySupportsModelProxy, gatewaySupportsAcpModelProxy, gatewaySupportsSiteProxies, installerProxyKeys, loadUndici, proxyOverview, proxyState, restartMode, revisionOf, routeFor, routesState,
} from "./proxy.js";
import {
  BACKENDS_VAR, CONSUMER_KEYS, PARKED_BACKENDS_VAR, RESTART_MARK, SWITCH_KEY, editEnv, flipClaude, flipJunie, junieOf,
  junieThroughPool, junieThroughProxy, replaceText, savePins, setClaudeUrl,
} from "./proxy-consumers.js";
import {
  MAX_PROFILES, atomicWrite, envFile, envKey, findById, isProfileId, newProfileId, retarget, ruleUses, sameUrl, saveProfiles, syncInstallerEnv,
  validateName, validateProxyUrl,
} from "./proxy-profiles.js";
import { CHAT_FILES, INSTALLER_CHAT_FILES_KEY, chatFilesOverview, checkFolder, folderProblems } from "./chat-files.js";
import { changeSetting, effectiveSettings, redactProxyRules, summaryLine, validateSettingValue } from "./settings.js";

export const PLUGIN_ID = "aiwb-fork-settings";
export const TAB_ID = "proxy";
export const CHAT_FILES_TAB_ID = "chat-files";
export const METHODS = {
  effective: `${PLUGIN_ID}.effective`,
  set: `${PLUGIN_ID}.set`,
  unset: `${PLUGIN_ID}.unset`,
  proxy: `${PLUGIN_ID}.proxy`,
  proxyCheck: `${PLUGIN_ID}.proxyCheck`,
  proxyUse: `${PLUGIN_ID}.proxyUse`,
  proxyProfile: `${PLUGIN_ID}.proxyProfile`,
  proxyConsumer: `${PLUGIN_ID}.proxyConsumer`,
  chatFiles: `${PLUGIN_ID}.chatFiles`,
  checkFolder: `${PLUGIN_ID}.checkFolder`,
};

function forkPackage(env) {
  const mark = path.join(env.OPENCLAW_STATE_DIR || path.join(os.homedir(), ".openclaw"), "workbench", "openclaw-package.sha256");
  return existsSync(mark) ? readFileSync(mark, "utf8").trim() : null;
}

const invalid = (message, code = "INVALID_REQUEST") => [false, undefined, { code, message }];

/**
 * opts (tests): env, home, read, exists (file access for the Claude Code, installer and proxy list reads),
 * write(file, text, mode) for the proxy list and writeEnv(file, text) for .env (atomic renames by default),
 * makeTransport({ proxyUrl, proxyCa }) for the check, now, siteProxies (boolean: whether the Gateway's fork
 * routes a site through its own proxy URL; default: the fork feature `proxy-route-urls` of this process),
 * modelProxy (the same for per-model proxies, `model-proxy`), writeSettings(file, text) for Claude Code's settings.json.
 */
export function registerForkSettings(api, opts = {}) {
  const env = opts.env ?? process.env;
  const files = { home: opts.home ?? os.homedir(), read: opts.read ?? readFileSync, exists: opts.exists ?? existsSync,
    ...(opts.fs ? { fs: opts.fs } : {}) };
  const writeProfiles = opts.write ?? atomicWrite;
  const config = () => api.runtime.config.current() || {};
  const configVars = () => config()?.env?.vars || {};
  const current = () => effectiveSettings({ env, configVars: configVars() });
  /** A site may use any listed proxy only when the fork routes it through that URL (an older fork drops such rules). */
  const siteProxies = () => (typeof opts.siteProxies === "boolean" ? opts.siteProxies : gatewaySupportsSiteProxies());
  const modelProxy = () => (typeof opts.modelProxy === "boolean" ? opts.modelProxy : gatewaySupportsModelProxy());
  const acpModelProxy = () => (typeof opts.acpModelProxy === "boolean" ? opts.acpModelProxy : gatewaySupportsAcpModelProxy());
  const NO_ACP_MODEL_PROXY = "this Gateway's OpenClaw fork has no proxies per ACP model (fork feature acp-model-proxy); update the fork to use them";
  const NO_MODEL_PROXY = "this Gateway's OpenClaw fork has no per-model proxies (fork feature model-proxy); update the fork to use them";
  api.logger?.info?.(summaryLine(current()));

  api.registerGatewayMethod(METHODS.effective, async ({ respond }) => {
    respond(true, { fork: forkPackage(env), pid: process.pid, settings: current() }, undefined);
  }, { scope: "operator.read" });

  const deps = () => ({ mutateConfigFile: (p) => api.runtime.config.mutateConfigFile(p), env, configVars: configVars() });
  const state = () => proxyState({ config: config(), env, configVars: configVars(), ...files });

  /** What a .env sync did, for an answer: the keys written (never values) or why nothing was written. */
  const installerAnswer = (synced) => {
    if (synced.error) return { installerNote: `${synced.error}; the next install may set the old proxy settings again` };
    if (synced.updated?.length) return { installerEnv: synced.updated, ...(synced.dryRun ? { installerEnvDryRun: true } : {}) };
    return {};
  };

  /**
   * The installer rewrites some settings from <state>/.env on each install. Routes: the .env keys are
   * brought in line (syncInstallerEnv), the answer names them. Chat files: the answer says so.
   */
  const withInstallerNote = (answer, name, dryRun = false, routesRaw = undefined) => {
    if (!answer[0]) return answer;
    if (name === ROUTES) {
      const routes = answer[1].unset ? "" : routesRaw ?? configVars()[ROUTES] ?? "";
      const synced = syncInstallerEnv({ routes, siteProxies: siteProxies() }, { env, ...files, writeEnv: opts.writeEnv, dryRun });
      return [true, { ...answer[1], ...installerAnswer(synced) }, undefined];
    }
    if (name === CHAT_FILES && chatFilesOverview({ env, configVars: configVars(), ...files }).installer.rewrites) {
      return [true, { ...answer[1], installerNote: `${INSTALLER_CHAT_FILES_KEY} in ~/.openclaw/.env sets the folders again on the next install; update the .env key too to keep this change` }, undefined];
    }
    return answer;
  };

  /** Chat file folders are checked on disk: `/` and the home folder are refused, others reported. */
  const checkChatFolders = (params) => {
    const problems = folderProblems(params?.value, { env, ...files });
    const refused = problems.find((p) => p.status === "root" || p.status === "home" || p.status === "relative" || p.status === "separator");
    if (refused) return { error: invalid(`${CHAT_FILES}: ${refused.entry}: ${refused.text}`) };
    return { problems };
  };

  async function set(params) {
    const name = typeof params?.name === "string" ? params.name.trim() : "";
    const dryRun = params?.dryRun === true;
    if (name === MODELS && !modelProxy()) return invalid(NO_MODEL_PROXY);
    if (name === MODELS && typeof params?.value === "string" && acpAgentsIn(params.value).length && !acpModelProxy()) return invalid(NO_ACP_MODEL_PROXY);
    if (params?.rules !== undefined) {
      let acpAdded = [];
      const kind = KIND_OF[name];
      if (!kind) return invalid(`rules apply only to ${Object.keys(KIND_OF).join(" and ")}`);
      const base = baseValue(name, { env, configVars: configVars() });
      if (params.revision !== revisionOf(base)) {
        return invalid(`${name} changed since it was read; reload and edit again`, "CONFLICT");
      }
      const { urls, error } = editableRules(kind, base);
      if (error && Array.isArray(params.rules?.entries) && params.rules.entries.some((e) => /^url:/i.test(String(e?.target)))) {
        return invalid(`${name}: the stored value is invalid, so it has no URL to keep`);
      }
      const now = state();
      const resolveProfile = (id, k) => {
        const p = findById(now.registry, id);
        if (!p) return { error: "no such proxy in the list (reload the page)" };
        if (k === "routes") {
          if (now.defaultProfile?.id === p.id) return { value: "proxy" };
          // A fork with per-site proxy URLs sends the site through this proxy; an older one would drop every rule.
          return siteProxies() ? { value: p.url }
            : { error: `${p.name} is not the default proxy; this Gateway routes its own traffic through one proxy, so a site can use the default proxy or direct (make ${p.name} the default to route through it, or update the OpenClaw fork)` };
        }
        return { value: p.url };
      };
      const composed = composeRules(kind, params.rules, urls, { resolveProfile });
      if (composed.error) return invalid(`${name}: ${composed.error}`);
      if (name === MODELS) {
        // Rules already stored may stay; an older fork ignores them and the page must not add more.
        const had = acpAgentsIn(base);
        const added = acpAgentsIn(composed.raw).filter((agent) => !had.includes(agent));
        if (added.length && !acpModelProxy()) return invalid(NO_ACP_MODEL_PROXY);
        acpAdded = added;
      }
      // While everything is switched off the CLI backend proxy is kept under its underscored name.
      if (name === BACKENDS && (now.consumers.switchedOff || (configVars()[PARKED_BACKENDS_VAR] !== undefined && configVars()[BACKENDS] === undefined))) {
        if (!dryRun) {
          await mutate((draft) => {
            draft.env ??= {};
            draft.env.vars ??= {};
            delete draft.env.vars[BACKENDS];
            if (composed.raw) draft.env.vars[PARKED_BACKENDS_VAR] = composed.raw;
            else delete draft.env.vars[PARKED_BACKENDS_VAR];
          });
        }
        return [true, { name, path: `env.vars.${PARKED_BACKENDS_VAR}`, parked: true, restart: restartMode(now.config), ...(dryRun ? { dryRun: true } : {}),
          ...(composed.raw ? { stored: redactProxyRules("backends", composed.raw) } : { unset: true }) }, undefined];
      }
      if (!composed.raw) return withInstallerNote(await changeSetting({ name }, deps(), { dryRun }), name, dryRun);
      const answer = withInstallerNote(await changeSetting({ name, value: composed.raw }, deps(), { dryRun }), name, dryRun, composed.raw);
      return answer[0] && acpAdded.length ? [true, { ...answer[1], acpAgents: acpAdded }, undefined] : answer;
    }
    if (params?.value === undefined || params?.value === null) {
      return invalid("value is required; use aiwb-fork-settings.unset to return to the default");
    }
    if (name === CHAT_FILES) {
      const checked = checkChatFolders(params);
      if (checked.error) return checked.error;
      const answer = withInstallerNote(await changeSetting(params, deps(), { dryRun }), name);
      // The fork skips missing folders and files in their place; say which.
      return answer[0] && checked.problems.length ? [true, { ...answer[1], problems: checked.problems }, undefined] : answer;
    }
    const raw = name === ROUTES ? validateSettingValue(ROUTES, params.value).raw : undefined;
    return withInstallerNote(await changeSetting(params, deps(), { dryRun }), name, dryRun, raw);
  }

  api.registerGatewayMethod(METHODS.set, async ({ params, respond }) => {
    respond(...(await set(params)));
  }, { scope: "operator.admin" });
  api.registerGatewayMethod(METHODS.unset, async ({ params, respond }) => {
    respond(...withInstallerNote(await changeSetting({ name: params?.name }, deps(), { dryRun: params?.dryRun === true }), params?.name, params?.dryRun === true));
  }, { scope: "operator.admin" });

  api.registerGatewayMethod(METHODS.proxy, async ({ respond }) => {
    try {
      respond(true, { generatedAt: Date.now(), fork: Boolean(forkPackage(env)), ...proxyOverview({ config: config(), env, configVars: configVars(), siteProxies: siteProxies(), modelProxy: modelProxy(), acpModelProxy: acpModelProxy(), ...files }) }, undefined);
    } catch (error) {
      respond(false, undefined, { code: "UNAVAILABLE", message: String(error?.message || error) });
    }
  }, { scope: "operator.read" });

  api.registerGatewayMethod(METHODS.chatFiles, async ({ respond }) => {
    try {
      respond(true, { generatedAt: Date.now(), fork: Boolean(forkPackage(env)), ...chatFilesOverview({ config: config(), env, configVars: configVars(), ...files }) }, undefined);
    } catch (error) {
      respond(false, undefined, { code: "UNAVAILABLE", message: String(error?.message || error) });
    }
  }, { scope: "operator.read" });

  // Whether a folder exists is a fact about the Gateway's disk: admin only, like saving the list.
  api.registerGatewayMethod(METHODS.checkFolder, async ({ params, respond }) => {
    if (typeof params?.path !== "string" || !params.path.trim() || params.path.length > 4096) {
      respond(...invalid("path is required"));
      return;
    }
    respond(true, checkFolder(params.path, { env, ...files }), undefined);
  }, { scope: "operator.admin" });

  const makeTransport = opts.makeTransport ?? (async ({ proxyUrl, proxyCa }) =>
    createTransport({ undici: await loadUndici(), proxyUrl, proxyCa }));

  async function check(params) {
    const now = state();
    const { managed } = now;
    const routes = routesState(env[ROUTES], managed.url, { siteProxies: siteProxies() });
    const base = editableRules("routes", now.routesBase);
    const list = checkList({ routeHosts: [...base.entries.map((e) => e.key), ...(routes.rules || []).flatMap((r) => r.keys.filter((k) => k !== "*"))],
      extra: params?.hosts ?? [] });
    if (list.error) return invalid(list.error);
    // Through the proxy picked on the page, else the default one (also while the proxy is switched off:
    // the column then shows what turning it on would give).
    const picked = params?.via === undefined || params?.via === null || params?.via === "" ? now.defaultProfile : findById(now.registry, params.via);
    if (!picked && params?.via) return invalid("no such proxy in the list (reload the page)");
    let proxyCa;
    if (managed.caFile && picked && picked === now.defaultProfile) {
      try {
        proxyCa = files.read(managed.caFile);
      } catch {}
    }
    const transport = await makeTransport({ proxyUrl: picked?.url ?? null, proxyCa });
    const route = (host) => (!managed.info.active ? "direct" : routes.state === "active" ? routeFor(routes.rules, host) : "proxy");
    try {
      const results = await checkHosts({ hosts: list.hosts, transport, route, ...(opts.now ? { now: opts.now } : {}) });
      return [true, { checkedAt: Date.now(), proxy: managed.info, routesState: routes.state,
        via: picked ? { id: picked.id, name: picked.name, default: picked === now.defaultProfile } : null,
        ...(list.truncated ? { truncated: true } : {}), results }, undefined];
    } finally {
      await transport.close?.();
    }
  }

  const mutate = (change) => api.runtime.config.mutateConfigFile({ afterWrite: { mode: "auto" }, mutate: change });
  const CONSUMER_NAMES = { "claude-code": "Claude Code", junie: "Junie", judge: "answer judge" };
  const consumer = (now, id) => now.consumers.list.find((c) => c.id === id);
  const errorText = (error) => String(error?.message || error).slice(0, 200);

  /** Writes .env with the given edit; returns whether it changed. create: make the file when it is missing. */
  function writeDotenv(now, values, renames, { dryRun, create = false }) {
    const { text, error } = now.consumers.dotenv;
    if (error) throw new Error(".env is not readable");
    if (text === null && !create) return false;
    const next = editEnv(text ?? "", values, renames);
    if (next === (text ?? "")) return false;
    if (!dryRun) replaceText(envFile({ env, home: files.home }), text, next, files, opts.writeEnv);
    return true;
  }

  /** Writes Claude Code's settings.json through `change(text)`; returns whether it changed. */
  function writeClaude(now, change, { dryRun }) {
    const { text, error } = now.consumers.settings;
    if (error) throw new Error(`${now.consumers.label} is not readable`);
    let next;
    try {
      next = change(text);
    } catch {
      throw new Error(`${now.consumers.label} is not valid JSON; not changed`);
    }
    if (next === null || next === text) return false;
    if (!dryRun) replaceText(now.consumers.file, text, next, files, opts.writeSettings);
    return true;
  }

  // ---- named proxies: on/off, the default proxy, add / rename / change address / remove -------------

  const conflict = () => invalid("the proxy settings changed since they were read; reload and try again", "CONFLICT");
  /** Every listed proxy as stored entries (the ones only in use get stored too). */
  const materialized = (now) => now.registry.map(({ id, name, url, stored }) => ({ id: stored ? id : newProfileId(), name, url }));
  const usesOf = (now, p) => {
    const vars = now.configVars;
    const out = [];
    for (const [kind, name] of [["backends", BACKENDS], ["backends", PARKED_BACKENDS_VAR], ["routes", ROUTES]]) {
      for (const value of new Set([vars[name], env[name]].filter((v) => typeof v === "string"))) {
        const before = retarget(kind, value, p.url, "direct");
        if (before !== value) out.push(kind === "routes" ? "proxy routes" : "CLI backend proxy");
      }
    }
    for (const u of [...ruleUses("models", now.modelsBase), ...ruleUses("models", env[MODELS])]) {
      if (sameUrl(u.url, p.url)) out.push(`model ${u.key}`);
    }
    for (const c of now.consumers.list) if (c.id in CONSUMER_KEYS && !c.direct && sameUrl(c.url, p.url)) out.push(CONSUMER_NAMES[c.id]);
    return [...new Set(out)];
  };

  /**
   * One config write for a proxy change. edit: { url?: new default URL, enabled?: boolean, retarget?: [from,
   * toRoutes, toOther], backends?: park|restore, junie?: (authored agent) => agent, mark?: restart marker }.
   */
  async function writeConfig(edit) {
    let junieError;
    await mutate((draft, context) => {
      if (edit.url !== undefined || edit.enabled !== undefined) draft.proxy ??= {};
      if (edit.url !== undefined) draft.proxy.proxyUrl = edit.url;
      if (edit.enabled !== undefined) draft.proxy.enabled = edit.enabled;
      const vars = draft.env?.vars ?? {};
      if (edit.retarget) {
        const [from, toRoutes, toOther] = edit.retarget;
        for (const [kind, name, to] of [["routes", ROUTES, toRoutes], ["backends", BACKENDS, toOther],
          ["backends", PARKED_BACKENDS_VAR, toOther], ["models", MODELS, toOther]]) {
          if (typeof vars[name] === "string") {
            const next = retarget(kind, vars[name], from, to);
            if (next !== vars[name]) vars[name] = next;
          }
        }
      }
      if (edit.backends) {
        const [from, to] = edit.backends === "park" ? [BACKENDS, PARKED_BACKENDS_VAR] : [PARKED_BACKENDS_VAR, BACKENDS];
        if (vars[from] !== undefined) {
          vars[to] = vars[from];
          delete vars[from];
        }
      }
      if (edit.junie) {
        // The authored command: it holds ${WORKBENCH_JUNIE_PROXY}, the draft may hold the URL itself.
        const authored = junieOf(context?.snapshot?.parsed);
        if (!authored) junieError = "Junie's command is not in openclaw.json itself (an include?); change it there";
        else {
          const next = edit.junie(authored);
          if (next) draft.plugins.entries.acpx.config.agents.junie = next;
        }
      }
      if (edit.mark) {
        draft.env ??= {};
        draft.env.vars ??= {};
        draft.env.vars[RESTART_MARK] = new Date(opts.clock?.() ?? Date.now()).toISOString();
      }
    });
    if (junieError) throw Object.assign(new Error(junieError), { junie: true });
  }

  const routesAfter = (now, from, to) => {
    const value = now.configVars[ROUTES];
    return typeof value === "string" ? retarget("routes", value, from, to) : value ?? "";
  };

  /**
   * Switches every consumer (off: nothing is deleted; on: what off found), settings.json and .env before the
   * config write, which restarts the Gateway. A consumer that fails does not stop the others: the answer lists
   * every result. edit: the config edit to extend. Returns { results, restart }.
   */
  function switchFiles(now, on, edit, { dryRun }) {
    const results = [];
    let restart = false;
    const step = (id, work) => {
      try {
        const changed = work();
        results.push({ id, result: changed ? "changed" : "unchanged" });
        return changed;
      } catch (error) {
        results.push({ id, result: "error", error: errorText(error) });
        return false;
      }
    };
    const inFile = consumer(now, "backends").inFile || envKey(now.consumers.dotenv.text ?? "", PARKED_BACKENDS_VAR) !== undefined;
    const backendsState = consumer(now, "backends").state;
    const renames = !inFile ? {} : on ? { [PARKED_BACKENDS_VAR]: BACKENDS_VAR } : backendsState === "on" ? { [BACKENDS_VAR]: PARKED_BACKENDS_VAR } : {};
    step("installer", () => writeDotenv(now, { [SWITCH_KEY]: on ? null : "0" }, renames, { dryRun }));
    if (Object.keys(renames).length && results.at(-1).result === "changed") restart = true;
    if (consumer(now, "judge").state !== "none") results.push({ ...results[0], id: "judge" });
    if (step("claude-code", () => writeClaude(now, (text) => {
      if (text === null) return null;
      if (!on) return flipClaude(text, false);
      if (consumer(now, "claude-code").direct) return null;
      const flipped = flipClaude(text, true);
      const own = envKey(now.consumers.dotenv.text ?? "", CONSUMER_KEYS["claude-code"])?.trim();
      return consumer(now, "claude-code").state === "none" && own && !validateProxyUrl(own).error ? setClaudeUrl(flipped, own) : flipped;
    }, { dryRun }))) restart = true;
    const claude = results.at(-1);
    if (consumer(now, "claude-code").state === "unknown" && claude.result === "unchanged") Object.assign(claude, { result: "error", error: consumer(now, "claude-code").error });
    const vars = now.configVars;
    if (on ? vars[PARKED_BACKENDS_VAR] !== undefined && vars[BACKENDS] === undefined : backendsState === "on" && vars[BACKENDS] !== undefined) edit.backends = on ? "restore" : "park";
    if (consumer(now, "backends").error && backendsState === "on" && !on) results.push({ id: "backends", result: "error", error: consumer(now, "backends").error });
    else if (edit.backends || Object.keys(renames).length) results.push({ id: "backends", result: "changed" });
    const junie = consumer(now, "junie");
    if (junie && (on ? junie.state === "off" && !junie.direct : junie.state === "on")) {
      edit.junie = (agent) => flipJunie(agent, on);
      results.push({ id: "junie", result: "changed" });
    }
    if (consumer(now, "gateway").error && !on) results.push({ id: "gateway", result: "error", error: consumer(now, "gateway").error });
    return { results, restart };
  }

  /** Claude Code, Junie and the judge move with a proxy address: those at `from` (pinned ones too when all). */
  function moveConsumers(now, from, to, { all, dryRun }) {
    const moved = now.consumers.list.filter((c) => c.id in CONSUMER_KEYS && !c.direct && sameUrl(c.url, from) && (all || !now.consumers.pins.includes(c.id)));
    if (!moved.length) return { moved: [], errors: [], restart: false };
    const errors = [];
    const done = [];
    const values = {};
    for (const c of moved) if (sameUrl(envKey(now.consumers.dotenv.text ?? "", CONSUMER_KEYS[c.id])?.trim(), from)) values[CONSUMER_KEYS[c.id]] = to;
    try {
      writeDotenv(now, values, {}, { dryRun });
    } catch (error) {
      return { moved: [], errors: moved.map((c) => ({ id: c.id, result: "error", error: errorText(error) })), restart: false };
    }
    if (!dryRun) now.consumers.dotenv = { text: readDotenv() };
    for (const c of moved) {
      try {
        if (c.id !== "claude-code" && !(CONSUMER_KEYS[c.id] in values)) throw new Error(`its address is not in ${CONSUMER_KEYS[c.id]} of .env; change it where it is set`);
        if (c.id === "claude-code") writeClaude(now, (text) => setClaudeUrl(text, to, { off: c.state === "off" }), { dryRun });
        done.push(c.id);
      } catch (error) {
        errors.push({ id: c.id, result: "error", error: errorText(error) });
      }
    }
    return { moved: done, errors, restart: done.length > 0 };
  }
  const readDotenv = () => {
    const file = envFile({ env, home: files.home });
    return files.exists(file) ? String(files.read(file, "utf8")) : null;
  };

  async function use(params) {
    const now = state();
    if (params?.revision !== now.revision) return conflict();
    const dryRun = params?.dryRun === true;
    const hasEnabled = typeof params?.enabled === "boolean";
    const hasDefault = typeof params?.defaultId === "string" && params.defaultId !== "";
    if (!hasEnabled && !hasDefault && params?.restart !== true) return invalid("enabled (true or false), defaultId or restart is required");
    const target = hasDefault ? findById(now.registry, params.defaultId) : now.defaultProfile;
    if (hasDefault && !target) return invalid("no such proxy in the list (reload the page)");
    if (hasEnabled && params.enabled && !target) return invalid("add a proxy first: there is no proxy address to turn on");
    const oldUrl = now.managed.url;
    const edit = {};
    const changed = [];
    if (hasDefault && now.config?.proxy?.proxyUrl !== target.url) {
      edit.url = target.url;
      changed.push("proxy.proxyUrl");
      // Route rules that name the old default by URL would no longer match proxy.proxyUrl: make them `proxy`.
      if (oldUrl && !sameUrl(oldUrl, target.url)) edit.retarget = [oldUrl, "proxy", oldUrl];
    }
    if (hasEnabled && (params.enabled ? now.config?.proxy?.enabled === false : now.managed.info.configured && now.config?.proxy?.enabled !== false)) {
      edit.enabled = params.enabled;
      changed.push("proxy.enabled");
    }
    const restart = restartMode(now.config);
    // Store every listed proxy first: the old default stays in the list after the switch.
    if (!dryRun && now.registry.some((p) => !p.stored)) saveProfiles(materialized(now), { env, home: files.home, write: writeProfiles });
    const syncWant = edit.url !== undefined
      ? { url: edit.url, routes: edit.retarget ? routesAfter(now, oldUrl, "proxy") : now.configVars[ROUTES] ?? "", siteProxies: siteProxies() } : null;
    let results = [];
    let mark = params?.restart === true;
    if (edit.url !== undefined && oldUrl && !sameUrl(oldUrl, edit.url)) {
      const m = moveConsumers(now, oldUrl, edit.url, { all: false, dryRun });
      results.push(...m.moved.map((id) => ({ id, result: "changed" })), ...m.errors);
      mark ||= m.restart;
      if (!dryRun && (m.moved.length || m.errors.length)) Object.assign(now, { consumers: state().consumers });
    }
    if (hasEnabled) {
      const f = switchFiles(now, params.enabled, edit, { dryRun });
      results = [...results.filter((r) => !f.results.some((x) => x.id === r.id)), ...f.results];
      mark ||= f.restart;
    }
    if (changed.length) results.push({ id: "gateway", result: "changed" });
    // proxy.* restarts the Gateway by itself; otherwise a marker does, when a value is only read at a process start.
    edit.mark = mark && !changed.length;
    const writesConfig = changed.length || edit.backends || edit.junie || edit.mark;
    const answer = () => ({
      enabled: hasEnabled ? params.enabled : now.managed.info.enabled,
      defaultId: target?.id ?? null,
      changed,
      consumers: results,
      complete: !results.some((r) => r.result === "error"),
      restart: changed.length || mark || edit.backends ? restart : "none",
      ...(dryRun ? { dryRun: true } : {}),
    });
    if (!writesConfig && results.every((r) => r.result === "unchanged")) return [true, { ...answer(), unchanged: true }, undefined];
    if (dryRun) return [true, { ...answer(), ...(syncWant ? installerAnswer(syncInstallerEnv(syncWant, { env, ...files, dryRun: true })) : {}) }, undefined];
    if (writesConfig) {
      try {
        await writeConfig(edit);
      } catch (error) {
        // The files are already switched: report what is not, so the page never shows off while something is on.
        const ids = error?.junie ? ["junie"] : [...(changed.length ? ["gateway"] : []), ...(edit.backends ? ["backends"] : []), ...(edit.junie ? ["junie"] : [])];
        if (!ids.length) throw error;
        results = [...results.filter((r) => !ids.includes(r.id)), ...ids.map((id) => ({ id, result: "error", error: errorText(error) }))];
      }
    }
    const synced = syncWant ? syncInstallerEnv(syncWant, { env, ...files, writeEnv: opts.writeEnv }) : {};
    return [true, { ...answer(), ...installerAnswer(synced) }, undefined];
  }

  /** The proxy of one consumer (Claude Code, Junie, the judge): target default, direct, pool (Junie) or profile:<id>. */
  async function pick(params) {
    const now = state();
    if (params?.revision !== now.revision) return conflict();
    const dryRun = params?.dryRun === true;
    const id = params?.id;
    const c = Object.hasOwn(CONSUMER_KEYS, id ?? "") ? consumer(now, id) : null;
    if (!c) return invalid("id must be claude-code, junie or judge (and be set up here)");
    const t = String(params?.target ?? "");
    const pid = /^profile:(.+)$/.exec(t)?.[1];
    const p = t === "default" ? now.defaultProfile : pid ? findById(now.registry, pid) : null;
    const pool = t === "pool" && id === "junie";
    if (!p && t !== "direct" && !pool) return invalid(t === "default" ? "there is no default proxy" : "no such proxy in the list (reload the page)");
    const wrapper = fileURLToPath(new URL("../proxy-pool/bin/junie-via-pool", import.meta.url));
    if (pool && !(opts.exists ?? existsSync)(wrapper)) return invalid("the proxy pool plugin is not installed next to this one");
    const bad = p ? validateProxyUrl(p.url).error : null;
    if (bad) return invalid(bad);
    const off = now.consumers.overall === "off" || now.consumers.switchedOff;
    const value = p ? p.url : t === "direct" ? "direct" : null;
    const edit = { mark: true };
    if (id === "junie") {
      edit.junie = (agent) => (pool ? junieThroughPool(agent, wrapper, { off }) : p ? junieThroughProxy(agent, { off }) : flipJunie(agent, false));
      const probe = edit.junie(junieOf(now.config));
      if (!probe) return invalid("Junie's command has a shape this page does not know; change it in openclaw.json");
    }
    const name = CONSUMER_NAMES[id];
    const answer = { id, target: t, name, restart: restartMode(now.config), off, ...(dryRun ? { dryRun: true } : {}) };
    // The file a process reads first, then its installer key, then the config write that restarts the Gateway.
    if (id === "claude-code") {
      writeClaude(now, (text) => (p ? setClaudeUrl(text ?? "{}\n", p.url, { off }) : text === null ? null : flipClaude(text, false)), { dryRun });
    }
    writeDotenv(now, { [CONSUMER_KEYS[id]]: value }, {}, { dryRun, create: true });
    if (dryRun) return [true, answer, undefined];
    if (now.registry.some((x) => !x.stored)) saveProfiles(materialized(now), { env, home: files.home, write: writeProfiles });
    savePins([...now.consumers.pins.filter((x) => x !== id), ...(pid ? [id] : [])], { env, home: files.home, write: writeProfiles });
    // ${WORKBENCH_JUNIE_PROXY} in the command must resolve in this process too (after the restart it comes from .env).
    if (id === "junie" && p) env[CONSUMER_KEYS.junie] = p.url;
    await writeConfig(edit);
    return [true, answer, undefined];
  }

  async function profile(params) {
    const now = state();
    if (params?.revision !== now.revision) return conflict();
    const dryRun = params?.dryRun === true;
    const action = params?.action;
    const list = materialized(now);
    const idOf = (p) => list[now.registry.indexOf(p)].id;
    if (action === "add") {
      if (now.registry.length >= MAX_PROFILES) return invalid(`at most ${MAX_PROFILES} proxies`);
      const name = validateName(params.name, now.registry.map((p) => p.name));
      if (name.error) return invalid(name.error);
      const url = validateProxyUrl(params.url);
      if (url.error) return invalid(url.error);
      const same = now.registry.find((p) => sameUrl(p.url, url.url));
      if (same) return invalid(`this address is already listed as ${same.name}`);
      const id = newProfileId();
      if (!dryRun) saveProfiles([...list, { id, name: name.name, url: url.url }], { env, home: files.home, write: writeProfiles });
      return [true, { added: id, name: name.name, restart: "none", ...(dryRun ? { dryRun: true } : {}) }, undefined];
    }
    const p = isProfileId(params?.id) ? findById(now.registry, params.id) : null;
    if (!p) return invalid("no such proxy in the list (reload the page)");
    const isDefault = p === now.defaultProfile;
    if (action === "remove") {
      if (isDefault) return invalid(`${p.name} is the default proxy: make another proxy the default first`);
      const used = usesOf(now, p);
      if (used.length) return invalid(`${p.name} is used by the ${used.join(" and ")}: pick another target there first`);
      if (!dryRun) saveProfiles(list.filter((_, i) => now.registry[i] !== p), { env, home: files.home, write: writeProfiles });
      return [true, { removed: p.id, restart: "none", ...(dryRun ? { dryRun: true } : {}) }, undefined];
    }
    if (action !== "update") return invalid("action must be add, update or remove");
    const hasName = params.name !== undefined && params.name !== null;
    const hasUrl = typeof params.url === "string" && params.url.trim() !== "";
    if (!hasName && !hasUrl) return invalid("name or url is required");
    const name = hasName ? validateName(params.name, now.registry.filter((q) => q !== p).map((q) => q.name)) : { name: p.name };
    if (name.error) return invalid(name.error);
    const url = hasUrl ? validateProxyUrl(params.url) : { url: p.url };
    if (url.error) return invalid(url.error);
    const same = now.registry.find((q) => q !== p && sameUrl(q.url, url.url));
    if (same) return invalid(`this address is already listed as ${same.name}`);
    const urlChanged = url.url !== p.url;
    const edit = {};
    if (urlChanged) {
      if (isDefault) edit.url = url.url;
      // Rules that name this proxy by URL follow it (routes name the default proxy `proxy`).
      edit.retarget = [p.url, isDefault ? "proxy" : url.url, url.url];
    }
    const restart = isDefault && urlChanged ? restartMode(now.config) : "none";
    const answer = { updated: idOf(p), name: name.name, restart, changed: urlChanged ? [isDefault ? "proxy.proxyUrl" : null, "rule targets"].filter(Boolean) : [],
      ...(dryRun ? { dryRun: true } : {}) };
    // A site proxy's new address changes the routes too: .env follows when it keeps site proxy URLs.
    const routesChanged = urlChanged && !isDefault && siteProxies() && routesAfter(now, p.url, url.url) !== (now.configVars[ROUTES] ?? "");
    const syncWant = isDefault && urlChanged ? { url: url.url, routes: routesAfter(now, p.url, "proxy"), siteProxies: siteProxies() }
      : routesChanged ? { routes: routesAfter(now, p.url, url.url), siteProxies: true } : null;
    if (dryRun) {
      return [true, { ...answer, ...(syncWant ? installerAnswer(syncInstallerEnv(syncWant, { env, ...files, dryRun: true })) : {}) }, undefined];
    }
    // Consumers first (settings.json and .env are read at the restart), then the config: if it fails, the list
    // still holds the old address in use.
    if (urlChanged) {
      const m = moveConsumers(now, p.url, url.url, { all: true, dryRun });
      answer.consumers = [...m.moved.map((id) => ({ id, result: "changed" })), ...m.errors];
      edit.mark = m.restart && edit.url === undefined;
      if (m.restart) answer.restart = restartMode(now.config);
      if (m.moved.includes("junie")) env[CONSUMER_KEYS.junie] = url.url;
      await writeConfig(edit);
    }
    saveProfiles(list.map((q, i) => (now.registry[i] === p ? { ...q, name: name.name, url: url.url } : q)), { env, home: files.home, write: writeProfiles });
    const synced = syncWant ? syncInstallerEnv(syncWant, { env, ...files, writeEnv: opts.writeEnv }) : {};
    return [true, { ...answer, ...installerAnswer(synced) }, undefined];
  }

  const guarded = (work) => async ({ params, respond }) => {
    try {
      respond(...(await work(params)));
    } catch (error) {
      respond(false, undefined, { code: "UNAVAILABLE", message: `not saved: ${String(error?.message || error).slice(0, 300)}` });
    }
  };
  api.registerGatewayMethod(METHODS.proxyUse, guarded(use), { scope: "operator.admin" });
  api.registerGatewayMethod(METHODS.proxyConsumer, guarded(pick), { scope: "operator.admin" });
  api.registerGatewayMethod(METHODS.proxyProfile, guarded(profile), { scope: "operator.admin" });

  // One check at a time: a second one waits for the first (bounded outbound load).
  let chain = Promise.resolve();
  api.registerGatewayMethod(METHODS.proxyCheck, async ({ params, respond }) => {
    const run = chain.then(() => check(params));
    chain = run.catch(() => {});
    try {
      respond(...(await run));
    } catch (error) {
      respond(false, undefined, { code: "UNAVAILABLE", message: `check failed: ${String(error?.message || error).slice(0, 300)}` });
    }
  }, { scope: "operator.admin" });

  const controls = api.session?.controls?.registerControlUiDescriptor ? api.session.controls : api;
  controls.registerControlUiDescriptor?.({
    surface: "tab",
    id: TAB_ID,
    slug: TAB_ID,
    label: "Proxy",
    description: "Proxy on/off, named proxies, per-site routes and CLI backend proxy, with a reachability check",
    icon: "globe",
    group: "control",
    requiredScopes: ["operator.read"],
  });
  controls.registerControlUiDescriptor?.({
    surface: "tab",
    id: CHAT_FILES_TAB_ID,
    slug: CHAT_FILES_TAB_ID,
    label: "Chat files",
    description: "Extra folders whose files the chat previews and downloads (any type) in Full Access sessions",
    icon: "folder",
    group: "control",
    requiredScopes: ["operator.read"],
  });
}
