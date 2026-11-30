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
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  BACKENDS, KIND_OF, ROUTES, baseValue, checkHosts, checkList, composeRules, createTransport, editableRules,
  gatewaySupportsSiteProxies, installerProxyKeys, loadUndici, proxyOverview, proxyState, restartMode, revisionOf, routeFor, routesState,
} from "./proxy.js";
import {
  MAX_PROFILES, atomicWrite, findById, isProfileId, newProfileId, retarget, sameUrl, saveProfiles, syncInstallerEnv,
  validateName, validateProxyUrl,
} from "./proxy-profiles.js";
import { CHAT_FILES, INSTALLER_CHAT_FILES_KEY, chatFilesOverview, checkFolder, folderProblems } from "./chat-files.js";
import { changeSetting, effectiveSettings, summaryLine, validateSettingValue } from "./settings.js";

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
 * routes a site through its own proxy URL; default: the fork feature `proxy-route-urls` of this process).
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
    if (params?.rules !== undefined) {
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
      if (!composed.raw) return withInstallerNote(await changeSetting({ name }, deps(), { dryRun }), name, dryRun);
      return withInstallerNote(await changeSetting({ name, value: composed.raw }, deps(), { dryRun }), name, dryRun, composed.raw);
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
      respond(true, { generatedAt: Date.now(), fork: Boolean(forkPackage(env)), ...proxyOverview({ config: config(), env, configVars: configVars(), siteProxies: siteProxies(), ...files }) }, undefined);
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

  // ---- named proxies: on/off, the default proxy, add / rename / change address / remove -------------

  const conflict = () => invalid("the proxy settings changed since they were read; reload and try again", "CONFLICT");
  /** Every listed proxy as stored entries (the ones only in use get stored too). */
  const materialized = (now) => now.registry.map(({ id, name, url, stored }) => ({ id: stored ? id : newProfileId(), name, url }));
  const usesOf = (now, p) => {
    const vars = now.configVars;
    const out = [];
    for (const [kind, name] of [["backends", BACKENDS], ["routes", ROUTES]]) {
      for (const value of new Set([vars[name], env[name]].filter((v) => typeof v === "string"))) {
        const before = retarget(kind, value, p.url, "direct");
        if (before !== value) out.push(kind === "routes" ? "proxy routes" : "CLI backend proxy");
      }
    }
    return [...new Set(out)];
  };

  /**
   * One config write for a proxy change: proxy.proxyUrl / proxy.enabled and URL targets of the rules in
   * env.vars. edit: { url?: new default URL, enabled?: boolean, retarget?: [from, toRoutes, toBackends] }.
   */
  async function writeConfig(edit) {
    await api.runtime.config.mutateConfigFile({ afterWrite: { mode: "auto" }, mutate: (draft) => {
      if (edit.url !== undefined || edit.enabled !== undefined) draft.proxy ??= {};
      if (edit.url !== undefined) draft.proxy.proxyUrl = edit.url;
      if (edit.enabled !== undefined) draft.proxy.enabled = edit.enabled;
      if (edit.retarget) {
        const [from, toRoutes, toBackends] = edit.retarget;
        for (const [kind, name, to] of [["routes", ROUTES, toRoutes], ["backends", BACKENDS, toBackends]]) {
          const value = draft.env?.vars?.[name];
          if (typeof value === "string") {
            const next = retarget(kind, value, from, to);
            if (next !== value) draft.env.vars[name] = next;
          }
        }
      }
    } });
  }

  const routesAfter = (now, from, to) => {
    const value = now.configVars[ROUTES];
    return typeof value === "string" ? retarget("routes", value, from, to) : value ?? "";
  };

  async function use(params) {
    const now = state();
    if (params?.revision !== now.revision) return conflict();
    const dryRun = params?.dryRun === true;
    const hasEnabled = typeof params?.enabled === "boolean";
    const hasDefault = typeof params?.defaultId === "string" && params.defaultId !== "";
    if (!hasEnabled && !hasDefault) return invalid("enabled (true or false) or defaultId is required");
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
    if (hasEnabled && (params.enabled ? now.config?.proxy?.enabled === false : now.config?.proxy?.enabled !== false)) {
      edit.enabled = params.enabled;
      changed.push("proxy.enabled");
    }
    const restart = restartMode(now.config);
    const answer = {
      enabled: hasEnabled ? params.enabled : now.managed.info.enabled,
      defaultId: target?.id ?? null,
      changed,
      restart: changed.length ? restart : "none",
      ...(dryRun ? { dryRun: true } : {}),
    };
    if (!changed.length) return [true, { ...answer, unchanged: true }, undefined];
    const syncWant = edit.url !== undefined
      ? { url: edit.url, routes: edit.retarget ? routesAfter(now, oldUrl, "proxy") : now.configVars[ROUTES] ?? "", siteProxies: siteProxies() } : null;
    if (dryRun) {
      return [true, { ...answer, ...(syncWant ? installerAnswer(syncInstallerEnv(syncWant, { env, ...files, dryRun: true })) : {}) }, undefined];
    }
    // Store every listed proxy first: the old default stays in the list after the switch.
    if (now.registry.some((p) => !p.stored)) saveProfiles(materialized(now), { env, home: files.home, write: writeProfiles });
    await writeConfig(edit);
    const synced = syncWant ? syncInstallerEnv(syncWant, { env, ...files, writeEnv: opts.writeEnv }) : {};
    return [true, { ...answer, ...installerAnswer(synced) }, undefined];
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
    // The config first: if it fails, the list still holds the old address in use.
    if (urlChanged) await writeConfig(edit);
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
