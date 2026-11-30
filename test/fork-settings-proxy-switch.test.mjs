// Proxy page: on/off switch, named proxies, default proxy, per-backend proxy and the installer keys in .env.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { BACKENDS, ROUTES } from "../fork-settings/proxy.js";
import {
  atomicWrite, envKey, installerRoutes, loadProfiles, proxyRegistry, retarget, setEnvKeys, syncInstallerEnv,
  validateName, validateProxyUrl,
} from "../fork-settings/proxy-profiles.js";
import { METHODS, registerForkSettings } from "../fork-settings/register.js";
import { previewValue, proxyUrlProblem, usedByText } from "../fork-settings/dist/control-ui/proxy.js";

const SECRET = "s3cret-pass";
const PROXY = `http://user:${SECRET}@127.0.0.1:3128`;
const OFFICE = `http://office:${SECRET}@10.0.0.7:8080`;
const HOME = "/home/test";
const ENV_FILE = path.join(HOME, ".openclaw", ".env");
const LIST_FILE = path.join(HOME, ".openclaw", "workbench", "fork-settings-proxies.json");

/** A fake Gateway plugin api: methods by name, config in memory, files in a map (writes too). */
function fakeApi({ config = {}, env = {}, files = {}, makeTransport, siteProxies } = {}) {
  const methods = {};
  const writes = [];
  const fileWrites = [];
  const state = { config: structuredClone(config) };
  const api = {
    runtime: { config: {
      current: () => state.config,
      mutateConfigFile: async ({ mutate, afterWrite }) => {
        const draft = structuredClone(state.config);
        mutate(draft);
        writes.push({ draft, afterWrite });
        // The Gateway hot-reloads changed env.vars into the process environment.
        for (const name of [ROUTES, BACKENDS]) {
          const [before, after] = [state.config.env?.vars?.[name], draft.env?.vars?.[name]];
          if (before === after) continue;
          if (after !== undefined) env[name] = after;
          else delete env[name];
        }
        state.config = draft;
      },
    } },
    registerGatewayMethod: (name, handler, opts) => { methods[name] = { handler, scope: opts?.scope }; },
  };
  registerForkSettings(api, {
    env, home: HOME,
    exists: (f) => f in files,
    read: (f) => { if (!(f in files)) throw new Error("ENOENT"); return files[f]; },
    write: (f, text, mode) => { files[f] = text; fileWrites.push({ file: f, mode }); },
    writeSettings: (f, text) => { files[f] = text; },
    writeEnv: (f, text) => { files[f] = text; fileWrites.push({ file: f, env: true }); },
    makeTransport,
    ...(siteProxies === undefined ? {} : { siteProxies }),
  });
  const call = (name, params = {}) => new Promise((resolve) => {
    methods[name].handler({ params, respond: (ok, payload, error) => resolve({ ok, payload, error }) });
  });
  const overview = async () => (await call(METHODS.proxy)).payload;
  return { methods, writes, fileWrites, files, call, state, overview };
}

const noSecret = (value) => assert.ok(!JSON.stringify(value ?? null).includes(SECRET), JSON.stringify(value));

test("proxy list: address and name checks never echo the address", () => {
  assert.deepEqual(validateProxyUrl(` ${PROXY} `), { url: PROXY });
  assert.deepEqual(validateProxyUrl("https://proxy.example.com:443/"), { url: "https://proxy.example.com:443/" });
  for (const bad of ["", "socks5://h:1", `${PROXY}/path`, `${PROXY}?a=1`, "http://u:p q@h:1", "http://u:'x@h:1", "not a url"]) {
    const r = validateProxyUrl(bad);
    assert.ok(r.error, bad);
    assert.ok(!r.error.includes(SECRET));
  }
  assert.equal(proxyUrlProblem(PROXY), null);
  assert.match(proxyUrlProblem("ftp://h:1"), /http/);
  assert.match(proxyUrlProblem(`${PROXY}/x`), /path/);
  assert.deepEqual(validateName("  Office   one "), { name: "Office one" });
  assert.match(validateName("office", ["Office"]).error, /already exists/);
  assert.match(validateName("x".repeat(41)).error, /longer/);
  assert.match(validateName("").error, /required/);
});

test("proxy list: .env keys are set in place, other lines kept, values quoted for a shell", () => {
  const text = "# comment\nOPENCLAW_GATEWAY_TOKEN=abc\nexport WORKBENCH_PROXY_URL=\"http://old:1\"\nWORKBENCH_PROXY_HOSTS=a.com\nWORKBENCH_PROXY_URL=dup\nLAST=1";
  const out = setEnvKeys(text, { WORKBENCH_PROXY_URL: PROXY, WORKBENCH_PROXY_ROUTES: "a.com=proxy;*=direct" });
  assert.equal(out, `# comment\nOPENCLAW_GATEWAY_TOKEN=abc\nWORKBENCH_PROXY_URL=${PROXY}\nWORKBENCH_PROXY_HOSTS=a.com\nLAST=1\nWORKBENCH_PROXY_ROUTES='a.com=proxy;*=direct'\n`);
  assert.equal(envKey(out, "WORKBENCH_PROXY_ROUTES"), "a.com=proxy;*=direct");
  assert.equal(envKey(out, "WORKBENCH_PROXY_URL"), PROXY);
  assert.equal(setEnvKeys("A=1\nB=2\n", { A: null }), "B=2\n");
  assert.equal(installerRoutes(""), "*=proxy");
  assert.equal(installerRoutes(`a.com=${PROXY};b.com=direct;*=direct`), "a.com=proxy;b.com=direct;*=direct");
  assert.equal(installerRoutes("a.com=maybe"), null);
  // A Gateway with per-site proxy URLs: the installer gets the URL as it is (the installer passes it through).
  assert.equal(installerRoutes(`a.com=${OFFICE};b.com=proxy`, { keepUrls: true }), `a.com=${OFFICE};b.com=proxy`);
  assert.equal(retarget("backends", `claude-cli=${PROXY};codex=direct`, PROXY, OFFICE), `claude-cli=${OFFICE};codex=direct`);
  assert.equal(retarget("routes", "a.com=proxy", PROXY, "direct"), "a.com=proxy");
});

test("proxy list: .env sync writes only when the installer manages the proxy, atomically and with the file mode", (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "proxy-env-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { OPENCLAW_STATE_DIR: dir };
  const file = path.join(dir, ".env");
  assert.deepEqual(syncInstallerEnv({ url: PROXY }, { env }), { skipped: "no .env" });
  writeFileSync(file, "OPENCLAW_GATEWAY_TOKEN=t\nWORKBENCH_PROXY_HOSTS=a.com\n", { mode: 0o640 });
  assert.match(syncInstallerEnv({ url: PROXY }, { env }).skipped, /does not manage/);
  writeFileSync(file, "OPENCLAW_GATEWAY_TOKEN=t\nWORKBENCH_PROXY_URL=http://127.0.0.1:1\n", { mode: 0o640 });
  assert.deepEqual(syncInstallerEnv({ url: PROXY, routes: "" }, { env, dryRun: true }), { updated: ["WORKBENCH_PROXY_URL", "WORKBENCH_PROXY_ROUTES"], dryRun: true });
  assert.equal(readFileSync(file, "utf8"), "OPENCLAW_GATEWAY_TOKEN=t\nWORKBENCH_PROXY_URL=http://127.0.0.1:1\n");
  assert.deepEqual(syncInstallerEnv({ url: PROXY, routes: "" }, { env }), { updated: ["WORKBENCH_PROXY_URL", "WORKBENCH_PROXY_ROUTES"] });
  assert.equal(readFileSync(file, "utf8"), `OPENCLAW_GATEWAY_TOKEN=t\nWORKBENCH_PROXY_URL=${PROXY}\nWORKBENCH_PROXY_ROUTES='*=proxy'\n`);
  assert.equal(statSync(file).mode & 0o777, 0o640);
  assert.deepEqual(syncInstallerEnv({ url: PROXY, routes: "" }, { env }), { updated: [] });
  // The proxy list file is written with mode 600.
  const list = path.join(dir, "workbench", "x.json");
  atomicWrite(list, "{}");
  assert.equal(statSync(list).mode & 0o777, 0o600);
});

test("proxy list: a URL in use but not stored is listed under a stable id; a broken file reads as empty", () => {
  const reg = proxyRegistry({ stored: [{ id: "p-00000001", name: "Office", url: OFFICE }],
    uses: [{ url: PROXY, kind: "managed" }, { url: OFFICE, kind: "backend" }, { url: "http://10.0.0.9:1", kind: "backend" }] });
  assert.deepEqual(reg.map((p) => [p.name, p.stored]), [["Office", true], ["Default", false], ["Proxy 1", false]]);
  const again = proxyRegistry({ uses: [{ url: PROXY, kind: "managed" }] });
  assert.equal(again[0].id, reg[1].id);
  const broken = loadProfiles({ env: {}, home: HOME, exists: () => true, read: () => "{" });
  assert.deepEqual([broken.proxies, broken.error], [[], "not valid JSON"]);
});

test("proxy switch: one call turns the proxy off and on; admin only, revision guarded, dry run writes nothing", async () => {
  const fake = fakeApi({
    config: { proxy: { proxyUrl: PROXY } },
    env: { OPENCLAW_PROXY_ACTIVE: "1", HTTP_PROXY: PROXY, [BACKENDS]: `codex=${OFFICE}` },
    files: { [path.join(HOME, ".claude", "settings.json")]: JSON.stringify({ env: { HTTPS_PROXY: PROXY } }), [ENV_FILE]: `WORKBENCH_PROXY_URL=${PROXY}\n` },
  });
  assert.equal(fake.methods[METHODS.proxyUse].scope, "operator.admin");
  assert.equal(fake.methods[METHODS.proxyProfile].scope, "operator.admin");
  let o = await fake.overview();
  assert.equal(o.proxies.enabled, true);
  assert.equal(o.proxies.pendingRestart, false);

  const dry = await fake.call(METHODS.proxyUse, { revision: o.proxies.revision, enabled: false, dryRun: true });
  assert.ok(dry.ok, dry.error?.message);
  assert.deepEqual([dry.payload.changed, dry.payload.restart, dry.payload.dryRun], [["proxy.enabled"], "automatic", true]);
  assert.equal(fake.writes.length, 0);

  const off = await fake.call(METHODS.proxyUse, { revision: o.proxies.revision, enabled: false });
  assert.ok(off.ok, off.error?.message);
  noSecret(off.payload);
  assert.equal(fake.state.config.proxy.enabled, false);
  assert.equal(fake.state.config.proxy.proxyUrl, PROXY);
  assert.deepEqual(fake.writes[0].afterWrite, { mode: "auto" });
  // The switch is recorded in .env for the installer; the list stores the proxies in use.
  assert.equal(fake.files[ENV_FILE], `WORKBENCH_PROXY_URL=${PROXY}\nWORKBENCH_PROXY_ENABLED=0\n`);
  assert.deepEqual(JSON.parse(fake.files[LIST_FILE]).proxies.map((p) => [p.name, p.url]), [["Default", PROXY], ["Proxy 1", OFFICE]]);
  assert.equal(fake.fileWrites.find((w) => w.file === LIST_FILE).mode, 0o600);

  // The running Gateway still has the proxy active: a restart is pending.
  o = await fake.overview();
  assert.equal(o.proxies.enabled, false);
  assert.equal(o.proxies.switchedOff, true);
  assert.equal(o.proxies.pendingRestart, true);
  assert.ok(o.proxies.list.every((p) => p.stored));

  const stale = await fake.call(METHODS.proxyUse, { revision: "0".repeat(24), enabled: true });
  assert.equal(stale.error.code, "CONFLICT");
  const on = await fake.call(METHODS.proxyUse, { revision: o.proxies.revision, enabled: true });
  assert.ok(on.ok);
  assert.equal(fake.state.config.proxy.enabled, true);
  const same = await fake.call(METHODS.proxyUse, { revision: (await fake.overview()).proxies.revision, enabled: true });
  assert.equal(same.payload.unchanged, true);
  assert.match((await fake.call(METHODS.proxyUse, { revision: (await fake.overview()).proxies.revision })).error.message, /required/);

  // With config reload off the restart is the operator's.
  const manual = fakeApi({ config: { proxy: { proxyUrl: PROXY }, gateway: { reload: { mode: "off" } } } });
  const m = await manual.call(METHODS.proxyUse, { revision: (await manual.overview()).proxies.revision, enabled: false, dryRun: true });
  assert.equal(m.payload.restart, "manual");
  // Nothing to turn on without an address.
  const empty = fakeApi({});
  const e = await empty.call(METHODS.proxyUse, { revision: (await empty.overview()).proxies.revision, enabled: true });
  assert.match(e.error.message, /add a proxy first/);
});

test("named proxies: add, make default (proxy.proxyUrl, routes and .env follow), change address, rename, remove", async () => {
  const fake = fakeApi({
    config: { proxy: { proxyUrl: PROXY }, env: { vars: { [ROUTES]: `a.example=${PROXY};*=direct` } } },
    env: { OPENCLAW_PROXY_ACTIVE: "1", [ROUTES]: `a.example=${PROXY};*=direct` },
    files: { [ENV_FILE]: `# keep\nOPENCLAW_GATEWAY_TOKEN=tok\nWORKBENCH_PROXY_URL=${PROXY}\nWORKBENCH_PROXY_HOSTS=a.example\n` },
  });
  let o = await fake.overview();
  const rev = () => fake.overview().then((x) => x.proxies.revision);

  // Validation errors do not echo the address.
  const bad = await fake.call(METHODS.proxyProfile, { revision: o.proxies.revision, action: "add", name: "Office", url: `${OFFICE}/x` });
  assert.equal(bad.error.code, "INVALID_REQUEST");
  noSecret(bad.error);
  const dupUrl = await fake.call(METHODS.proxyProfile, { revision: o.proxies.revision, action: "add", name: "Again", url: PROXY });
  assert.match(dupUrl.error.message, /already listed as Default/);
  const dupName = await fake.call(METHODS.proxyProfile, { revision: o.proxies.revision, action: "add", name: "default", url: OFFICE });
  assert.match(dupName.error.message, /already exists/);

  const added = await fake.call(METHODS.proxyProfile, { revision: o.proxies.revision, action: "add", name: "Office", url: OFFICE });
  assert.ok(added.ok, added.error?.message);
  noSecret(added.payload);
  assert.equal(fake.writes.length, 0);   // adding a proxy changes no config
  o = await fake.overview();
  const office = o.proxies.list.find((p) => p.name === "Office");
  assert.deepEqual([office.address, office.credentials, office.default, office.usedBy], ["http://10.0.0.7:8080", true, false, []]);
  noSecret(o);

  // Make Office the default: proxy.proxyUrl, the route that named the old URL becomes `proxy`, .env follows.
  const dry = await fake.call(METHODS.proxyUse, { revision: o.proxies.revision, defaultId: office.id, dryRun: true });
  assert.deepEqual(dry.payload.installerEnv, ["WORKBENCH_PROXY_URL", "WORKBENCH_PROXY_ROUTES"]);
  const use = await fake.call(METHODS.proxyUse, { revision: o.proxies.revision, defaultId: office.id });
  assert.ok(use.ok, use.error?.message);
  noSecret(use.payload);
  assert.deepEqual([use.payload.changed, use.payload.restart], [["proxy.proxyUrl"], "automatic"]);
  assert.equal(fake.state.config.proxy.proxyUrl, OFFICE);
  assert.equal(fake.state.config.env.vars[ROUTES], "a.example=proxy;*=direct");
  assert.equal(fake.files[ENV_FILE], `# keep\nOPENCLAW_GATEWAY_TOKEN=tok\nWORKBENCH_PROXY_URL=${OFFICE}\nWORKBENCH_PROXY_HOSTS=a.example\nWORKBENCH_PROXY_ROUTES='a.example=proxy;*=direct'\n`);
  o = await fake.overview();
  assert.equal(o.proxies.defaultId, office.id);
  const old = o.proxies.list.find((p) => p.name === "Default");
  assert.ok(old && old.stored && !old.default, "the previous default stays listed");

  // A backend can use any listed proxy; a site only the default one.
  const backends = o.backends.editor;
  const setB = await fake.call(METHODS.set, { name: BACKENDS, revision: backends.revision, rules: { entries: [{ key: "claude-cli", target: `profile:${old.id}` }] } });
  assert.ok(setB.ok, setB.error?.message);
  assert.equal(fake.state.config.env.vars[BACKENDS], `claude-cli=${PROXY}`);
  o = await fake.overview();
  assert.deepEqual(o.backends.editor.entries, [{ key: "claude-cli", target: `profile:${old.id}` }]);
  assert.deepEqual(o.proxies.list.find((p) => p.id === old.id).usedBy, ["backend:claude-cli"]);
  const routeOther = await fake.call(METHODS.set, { name: ROUTES, revision: o.routes.editor.revision, rules: { entries: [{ key: "b.example", target: `profile:${old.id}` }], fallback: "direct" } });
  assert.match(routeOther.error.message, /not the default proxy/);
  const routeDefault = await fake.call(METHODS.set, { name: ROUTES, revision: o.routes.editor.revision, rules: { entries: [{ key: "b.example", target: `profile:${office.id}` }], fallback: "direct" }, dryRun: true });
  assert.equal(routeDefault.payload.stored, "b.example=proxy;*=direct");
  assert.equal(previewValue("backends", { entries: [{ key: "claude-cli", target: `profile:${old.id}` }] }, () => "Default"), "claude-cli=<Default>");
  assert.equal(usedByText(["default", "backend:codex", "route:a.com", "claude-code"]), "default proxy, backend codex, site a.com, Claude Code");

  // Removing a proxy in use is refused (default, or a backend's).
  const rmDefault = await fake.call(METHODS.proxyProfile, { revision: o.proxies.revision, action: "remove", id: office.id });
  assert.match(rmDefault.error.message, /default proxy/);
  const rmUsed = await fake.call(METHODS.proxyProfile, { revision: o.proxies.revision, action: "remove", id: old.id });
  assert.match(rmUsed.error.message, /CLI backend proxy/);

  // New address for the backend's proxy: the backend rule follows; no restart (not the default).
  const NEW = `http://u2:${SECRET}@10.0.0.8:3128`;
  const moved = await fake.call(METHODS.proxyProfile, { revision: o.proxies.revision, action: "update", id: old.id, url: NEW });
  assert.ok(moved.ok, moved.error?.message);
  assert.equal(moved.payload.restart, "none");
  assert.equal(fake.state.config.env.vars[BACKENDS], `claude-cli=${NEW}`);
  assert.equal(fake.state.config.proxy.proxyUrl, OFFICE);
  // New address for the default: proxy.proxyUrl and .env follow, a restart applies it.
  const NEW2 = "https://proxy2.example.net:8443";
  const moved2 = await fake.call(METHODS.proxyProfile, { revision: await rev(), action: "update", id: office.id, url: NEW2 });
  assert.equal(moved2.payload.restart, "automatic");
  assert.equal(fake.state.config.proxy.proxyUrl, NEW2);
  assert.equal(envKey(fake.files[ENV_FILE], "WORKBENCH_PROXY_URL"), NEW2);
  // Rename only: no config write.
  const writes = fake.writes.length;
  const renamed = await fake.call(METHODS.proxyProfile, { revision: await rev(), action: "update", id: office.id, name: "Office 2" });
  assert.ok(renamed.ok);
  assert.equal(fake.writes.length, writes);
  assert.ok(JSON.parse(fake.files[LIST_FILE]).proxies.some((p) => p.name === "Office 2" && p.url === NEW2));

  // Back to direct for the backend, then the proxy can go.
  o = await fake.overview();
  await fake.call(METHODS.set, { name: BACKENDS, revision: o.backends.editor.revision, rules: { entries: [{ key: "claude-cli", target: "direct" }] } });
  const rm = await fake.call(METHODS.proxyProfile, { revision: await rev(), action: "remove", id: old.id });
  assert.ok(rm.ok, rm.error?.message);
  assert.ok(!JSON.parse(fake.files[LIST_FILE]).proxies.some((p) => p.id === old.id));
  assert.match((await fake.call(METHODS.proxyProfile, { revision: await rev(), action: "rename", id: office.id })).error.message, /add, update or remove/);
  const unknown = await fake.call(METHODS.proxyProfile, { revision: await rev(), action: "update", id: "p-ffffffff", name: "x" });
  assert.match(unknown.error.message, /no such proxy/);
});

test("proxy check: through the proxy picked on the page, else the default one, also while the proxy is off", async () => {
  const given = [];
  const transport = { hasProxy: true, request: async () => ({ status: 200 }), close: async () => {} };
  const fake = fakeApi({
    config: { proxy: { proxyUrl: PROXY, enabled: false } },
    files: { [LIST_FILE]: JSON.stringify({ version: 1, proxies: [{ id: "p-0000000a", name: "Office", url: OFFICE }] }) },
    makeTransport: async (opts) => { given.push(opts.proxyUrl); return transport; },
  });
  const o = await fake.overview();
  const byDefault = await fake.call(METHODS.proxyCheck, {});
  assert.ok(byDefault.ok, byDefault.error?.message);
  assert.equal(given[0], PROXY);
  assert.equal(byDefault.payload.via.default, true);
  assert.ok(byDefault.payload.results.every((r) => r.route === "direct"));   // off: everything direct now
  const viaOffice = await fake.call(METHODS.proxyCheck, { via: "p-0000000a" });
  assert.equal(given[1], OFFICE);
  assert.deepEqual(viaOffice.payload.via, { id: "p-0000000a", name: "Office", default: false });
  noSecret(viaOffice.payload);
  const unknown = await fake.call(METHODS.proxyCheck, { via: "p-ffffffff" });
  assert.equal(unknown.error.code, "INVALID_REQUEST");
  assert.equal(o.proxies.list.length, 2);
});

test("site proxies: on a Gateway with per-site proxy URLs a site can use any listed proxy; .env keeps the URL", async () => {
  const fake = fakeApi({
    siteProxies: true,
    config: { proxy: { proxyUrl: PROXY }, env: { vars: { [ROUTES]: "a.example=proxy;*=direct" } } },
    env: { OPENCLAW_PROXY_ACTIVE: "1", HTTP_PROXY: PROXY, [ROUTES]: "a.example=proxy;*=direct" },
    files: { [ENV_FILE]: `WORKBENCH_PROXY_URL=${PROXY}\nWORKBENCH_PROXY_ROUTES='a.example=proxy;*=direct'\n` },
  });
  let o = await fake.overview();
  assert.equal(o.routes.siteProxies, true);
  const added = await fake.call(METHODS.proxyProfile, { revision: o.proxies.revision, action: "add", name: "Office", url: OFFICE });
  assert.ok(added.ok, added.error?.message);
  o = await fake.overview();
  const office = o.proxies.list.find((p) => p.name === "Office");
  const def = o.proxies.list.find((p) => p.default);

  const rules = { entries: [{ key: "a.example", target: "proxy" }, { key: "api.anthropic.com", target: `profile:${office.id}` },
    { key: "b.example", target: `profile:${def.id}` }], fallback: "direct" };
  const saved = await fake.call(METHODS.set, { name: ROUTES, revision: o.routes.editor.revision, rules });
  assert.ok(saved.ok, saved.error?.message);
  noSecret(saved.payload);
  // The default proxy stays `proxy`; the other one is stored by URL, which the fork routes the site through.
  assert.equal(fake.state.config.env.vars[ROUTES], `a.example,b.example=proxy;api.anthropic.com=${OFFICE};*=direct`);
  assert.deepEqual(saved.payload.installerEnv, ["WORKBENCH_PROXY_ROUTES"]);
  assert.equal(envKey(fake.files[ENV_FILE], "WORKBENCH_PROXY_ROUTES"), `a.example,b.example=proxy;api.anthropic.com=${OFFICE};*=direct`);

  o = await fake.overview();
  noSecret(o);
  assert.equal(o.routes.state, "active");
  assert.deepEqual(o.routes.editor.entries.find((e) => e.key === "api.anthropic.com"), { key: "api.anthropic.com", target: `profile:${office.id}` });
  assert.deepEqual(o.proxies.list.find((p) => p.id === office.id).usedBy, ["backend:claude-cli", "route:api.anthropic.com"]);
  // claude-cli follows the rule of api.anthropic.com: it gets that proxy.
  assert.deepEqual(o.backends.effective.find((b) => b.id === "claude-cli"),
    { id: "claude-cli", host: "api.anthropic.com", effective: "url", by: "route", profileId: office.id });
  const rm = await fake.call(METHODS.proxyProfile, { revision: o.proxies.revision, action: "remove", id: office.id });
  assert.match(rm.error.message, /proxy routes/);

  // A new address of the site proxy: the route and .env follow, no restart.
  const NEW = `http://u3:${SECRET}@10.0.0.9:3128`;
  const moved = await fake.call(METHODS.proxyProfile, { revision: o.proxies.revision, action: "update", id: office.id, url: NEW });
  assert.ok(moved.ok, moved.error?.message);
  noSecret(moved.payload);
  assert.equal(moved.payload.restart, "none");
  assert.deepEqual(moved.payload.installerEnv, ["WORKBENCH_PROXY_ROUTES"]);
  assert.equal(fake.state.config.env.vars[ROUTES], `a.example,b.example=proxy;api.anthropic.com=${NEW};*=direct`);
  assert.equal(envKey(fake.files[ENV_FILE], "WORKBENCH_PROXY_ROUTES"), `a.example,b.example=proxy;api.anthropic.com=${NEW};*=direct`);
});

test("site proxies: an older Gateway keeps refusing a non-default proxy for a site", async () => {
  const fake = fakeApi({
    siteProxies: false,
    config: { proxy: { proxyUrl: PROXY } },
    env: { OPENCLAW_PROXY_ACTIVE: "1", HTTP_PROXY: PROXY, [BACKENDS]: `codex=${OFFICE}` },
  });
  const o = await fake.overview();
  assert.equal(o.routes.siteProxies, false);
  const office = o.proxies.list.find((p) => !p.default);
  const r = await fake.call(METHODS.set, { name: ROUTES, revision: o.routes.editor.revision, rules: { entries: [{ key: "a.example", target: `profile:${office.id}` }] } });
  assert.match(r.error.message, /not the default proxy.*update the OpenClaw fork/);
  // A stored URL other than proxy.proxyUrl is reported as ignored by such a fork.
  const stale = fakeApi({ siteProxies: false, config: { proxy: { proxyUrl: PROXY } }, env: { OPENCLAW_PROXY_ACTIVE: "1", [ROUTES]: `a.example=${OFFICE}` } });
  assert.equal((await stale.overview()).routes.state, "invalid");
  const fresh = fakeApi({ siteProxies: true, config: { proxy: { proxyUrl: PROXY } }, env: { OPENCLAW_PROXY_ACTIVE: "1", [ROUTES]: `a.example=${OFFICE}` } });
  assert.equal((await fresh.overview()).routes.state, "active");
});

test("a proxy password may hold the rule separator and $: both are percent-encoded", async () => {
  const { validateProxyUrl } = await import("../fork-settings/proxy-profiles.js");
  assert.deepEqual(validateProxyUrl("http://u:a;b${c}=d@proxy.test:1"), { url: "http://u:a%3Bb%24{c}=d@proxy.test:1" });
  assert.deepEqual(validateProxyUrl("http://u:a%3Bb@proxy.test:1"), { url: "http://u:a%3Bb@proxy.test:1" });
});
