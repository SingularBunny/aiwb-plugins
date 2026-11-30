// Proxy page: one switch for every proxy consumer, a picker per consumer, and a proxy profile per model.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, lstatSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { BACKENDS, MODELS, ROUTES, modelsInUse } from "../fork-settings/proxy.js";
import {
  PARKED_BACKENDS_VAR, RESTART_MARK, claudeStateOf, editEnv, flipClaude, flipJunie, junieThroughPool, junieThroughProxy, parseJunie,
  replaceText, setClaudeUrl,
} from "../fork-settings/proxy-consumers.js";
import { METHODS, registerForkSettings } from "../fork-settings/register.js";
import { ACP_MODEL_ID, MODEL_ROWS, modelGroups, usedByText } from "../fork-settings/dist/control-ui/proxy.js";

const SECRET = "s3cret-pass";
const PROXY = `http://user:${SECRET}@127.0.0.1:3128`;
const OFFICE = `http://office:${SECRET}@10.0.0.7:8080`;
const HOME = "/home/test";
const ENV_FILE = path.join(HOME, ".openclaw", ".env");
const CLAUDE = path.join(HOME, ".claude", "settings.json");
const JUNIE = { command: "/usr/bin/env", args: ["-u", "ALL_PROXY", "-u", "all_proxy", ...["HTTPS_PROXY", "HTTP_PROXY", "https_proxy", "http_proxy"].map((n) => `${n}=\${WORKBENCH_JUNIE_PROXY}`),
  "NO_PROXY=localhost,127.0.0.1,::1", "no_proxy=localhost,127.0.0.1,::1", "${WORKBENCH_JUNIE}", "--acp=true"], usage: { command: "stats" } };
const SETTINGS = `{\n    "model": "opus",\n    "env": {\n        "HTTPS_PROXY": "${PROXY}",\n        "HTTP_PROXY": "${PROXY}",\n        "NO_PROXY": "localhost",\n        "OTHER": "a\\"b"\n    },\n    "hooks": {"x": ["HTTPS_PROXY"]}\n}`;
const DOTENV = `# keys\nTOKEN=abc\nWORKBENCH_PROXY_URL=${PROXY}\nWORKBENCH_CLAUDE_CODE_PROXY=${PROXY}\nWORKBENCH_JUNIE_PROXY=${PROXY}\nWORKBENCH_JUDGE_PROXY=${PROXY}\n`;

const resolveRefs = (v, env) => JSON.parse(JSON.stringify(v).replace(/\$\{(\w+)\}/g, (m, k) => env[k] ?? m));

/** A fake Gateway api: config authored with ${…} references, current() and the draft resolved, as in OpenClaw. */
function fakeApi({ config, env = {}, files = {}, failConfig = false, failSettings = false, modelProxy, acpModelProxy } = {}) {
  const base = { proxy: { proxyUrl: PROXY, enabled: true }, env: { vars: { [BACKENDS]: `codex=${OFFICE}` } },
    plugins: { entries: { acpx: { config: { agents: { junie: JUNIE } } } } } };
  const st = { authored: structuredClone(config ?? base), failConfig, failSettings };
  Object.assign(env, { WORKBENCH_JUNIE: "/bin/junie", WORKBENCH_JUNIE_PROXY: env.WORKBENCH_JUNIE_PROXY ?? PROXY, ...(st.authored.env?.vars ?? {}) });
  const methods = {};
  const writes = [];
  const api = {
    runtime: { config: {
      current: () => resolveRefs(st.authored, env),
      mutateConfigFile: async ({ mutate }) => {
        if (st.failConfig) throw new Error("disk full");
        const draft = resolveRefs(st.authored, env);
        mutate(draft, { snapshot: { parsed: structuredClone(st.authored) } });
        // Unchanged strings keep their references, as OpenClaw's writer does for unchanged values.
        const junie = draft.plugins?.entries?.acpx?.config?.agents;
        if (junie && JSON.stringify(junie.junie) === JSON.stringify(resolveRefs(st.authored.plugins.entries.acpx.config.agents.junie, env))) junie.junie = st.authored.plugins.entries.acpx.config.agents.junie;
        for (const n of [BACKENDS, ROUTES, MODELS]) { if (draft.env?.vars?.[n] === undefined) delete env[n]; else env[n] = draft.env.vars[n]; }
        writes.push(structuredClone(draft));
        st.authored = draft;
      },
    } },
    registerGatewayMethod: (name, handler, o) => { methods[name] = { handler, scope: o?.scope }; },
  };
  registerForkSettings(api, {
    env, home: HOME, clock: () => 0, modelProxy, acpModelProxy, siteProxies: true,
    exists: (f) => f in files || f.endsWith("junie-via-pool"),
    read: (f) => { if (!(f in files)) throw new Error("ENOENT"); return files[f]; },
    write: (f, t) => { files[f] = t; }, writeEnv: (f, t) => { files[f] = t; },
    writeSettings: (f, t) => { if (st.failSettings) throw new Error("EACCES"); files[f] = t; },
  });
  const call = (name, params = {}) => new Promise((r) => methods[name].handler({ params, respond: (ok, payload, error) => r({ ok, payload, error }) }));
  const overview = async () => {
    const o = (await call(METHODS.proxy)).payload;
    noSecret(o);
    return o;
  };
  const write = async (name, params) => {
    const r = await call(name, { revision: (await overview()).proxies.revision, ...params });
    noSecret(r);
    return r;
  };
  return { call, overview, write, writes, files, st, env, methods };
}
const noSecret = (v) => assert.ok(!JSON.stringify(v ?? null).includes(SECRET), JSON.stringify(v));
const live = () => ({ env: { OPENCLAW_PROXY_ACTIVE: "1", HTTP_PROXY: PROXY, HTTPS_PROXY: PROXY }, files: { [CLAUDE]: SETTINGS, [ENV_FILE]: DOTENV } });
/** What a Gateway restart does to the process environment. */
const restart = (f) => {
  const on = f.st.authored.proxy.enabled !== false;
  for (const k of ["OPENCLAW_PROXY_ACTIVE", "HTTP_PROXY", "HTTPS_PROXY"]) delete f.env[k];
  if (on) Object.assign(f.env, { OPENCLAW_PROXY_ACTIVE: "1", HTTP_PROXY: PROXY, HTTPS_PROXY: PROXY });
};
const states = (o) => Object.fromEntries(o.consumers.list.map((c) => [c.id, c.state]));

test("claude settings: only the proxy keys of env are renamed; formatting, other keys and the round trip are exact", () => {
  const off = flipClaude(SETTINGS, false);
  assert.equal(off, SETTINGS.replace(/^( +)"(HTTPS_PROXY|HTTP_PROXY|NO_PROXY)":/gm, '$1"_$2":'));
  assert.equal(flipClaude(off, true), SETTINGS);
  assert.equal(flipClaude(off, false), off);
  assert.deepEqual([claudeStateOf(SETTINGS).state, claudeStateOf(off).state, claudeStateOf("{}").state], ["on", "off", "none"]);
  // A stale underscored key next to an active one is kept aside, never overwritten.
  const both = flipClaude('{"env":{"_HTTPS_PROXY":"http://old:1","HTTPS_PROXY":"http://new:1"}}', false);
  assert.deepEqual(JSON.parse(both).env, { __HTTPS_PROXY: "http://old:1", _HTTPS_PROXY: "http://new:1" });
  for (const bad of ["{", "[]", '{"env":[]}', "{\"a\":1,}"]) assert.throws(() => flipClaude(bad, false));
});

test("claude settings: the address is set in place, inserted when missing, kept off while off", () => {
  assert.deepEqual(JSON.parse(setClaudeUrl(SETTINGS, OFFICE)).env, { HTTPS_PROXY: OFFICE, HTTP_PROXY: OFFICE, NO_PROXY: "localhost", OTHER: 'a"b' });
  assert.deepEqual(JSON.parse(setClaudeUrl(SETTINGS, OFFICE, { off: true })).env, { _HTTPS_PROXY: OFFICE, _HTTP_PROXY: OFFICE, _NO_PROXY: "localhost", OTHER: 'a"b' });
  for (const text of ["{}", "{}\n", '{"a":1}', '{\n  "a": {"b": [1, "}"]}\n}\n', '{\n  "env": {}\n}', '{"env":{"X":"1"}}', '{\n  "env": {\n    "X": "1"\n  }\n}']) {
    const out = JSON.parse(setClaudeUrl(text, PROXY));
    assert.equal(out.env.HTTPS_PROXY, PROXY, text);
    assert.equal(out.env.HTTP_PROXY, PROXY);
    const { env, ...rest } = JSON.parse(text);
    const { env: e2, ...rest2 } = out;
    assert.deepEqual(rest2, rest);
    if (env?.X) assert.equal(e2.X, "1");
  }
});

test("claude settings: written atomically through a symlink with the mode kept; a concurrent change is refused", (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "proxy-claude-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const real = path.join(dir, "real.json");
  const link = path.join(dir, "settings.json");
  writeFileSync(real, SETTINGS);
  chmodSync(real, 0o640);
  symlinkSync(real, link);
  replaceText(link, SETTINGS, flipClaude(SETTINGS, false));
  assert.ok(lstatSync(link).isSymbolicLink());
  assert.equal(statSync(real).mode & 0o777, 0o640);
  assert.equal(readFileSync(real, "utf8"), flipClaude(SETTINGS, false));
  assert.throws(() => replaceText(link, SETTINGS, "{}"), /changed meanwhile/);
});

test("junie command: the proxy is switched by shape (env, pool, plain) and comes back exactly", () => {
  const off = flipJunie(JUNIE, false);
  assert.ok(off.args.includes("_HTTPS_PROXY=${WORKBENCH_JUNIE_PROXY}") && !off.args.some((a) => a.startsWith("HTTPS_PROXY=")));
  assert.deepEqual(flipJunie(off, true), JUNIE);
  assert.equal(parseJunie(off).on, false);
  const plain = { command: "${WORKBENCH_JUNIE}", args: ["--acp=true"], usage: { command: "stats" } };
  assert.equal(flipJunie(plain, false), plain);
  assert.deepEqual(junieThroughProxy(plain), JUNIE);
  const pool = junieThroughPool(plain, "/p/junie-via-pool");
  assert.deepEqual(pool.args, ["--junie", "${WORKBENCH_JUNIE}", "--acp=true"]);
  assert.deepEqual(flipJunie(pool, false).args, ["--no-proxy", ...pool.args]);
  assert.deepEqual(flipJunie(flipJunie(pool, false), true), pool);
  assert.deepEqual(junieThroughProxy(flipJunie(pool, false)), JUNIE);
  assert.equal(parseJunie({ command: 5 }), null);
});

test("junie pool wrapper: --no-proxy runs Junie without the pool", (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "junie-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const junie = path.join(dir, "junie");
  writeFileSync(junie, "#!/bin/sh\necho \"p=$HTTPS_PROXY $*\"\n", { mode: 0o755 });
  const wrapper = fileURLToPath(new URL("../proxy-pool/bin/junie-via-pool", import.meta.url));
  const run = (args) => spawnSync(wrapper, args, { encoding: "utf8", env: { PATH: process.env.PATH, HOME: dir } }).stdout.trim();
  assert.equal(run(["--no-proxy", "--junie", junie, "--acp=true"]), "p= --acp=true");
  assert.equal(run(["--junie", junie, "--acp=true"]), "p=http://127.0.0.1:18795 --acp=true");
});

test(".env edit: a line is renamed in place, values and other lines stay", () => {
  assert.equal(editEnv("A=1\nexport X='v;w'\nB=2\n", { S: "0" }, { X: "_X" }), "A=1\nexport _X='v;w'\nB=2\nS=0\n");
  assert.equal(editEnv("A=1\nexport _X='v;w'\nB=2\nS=0\n", { S: null }, { _X: "X" }), "A=1\nexport X='v;w'\nB=2\n");
});

test("switch: off turns every consumer off before the restart, deletes nothing, and on restores everything exactly", async () => {
  const f = fakeApi(live());
  let o = await f.overview();
  assert.equal(o.consumers.overall, "on");
  assert.deepEqual(states(o), { gateway: "on", "claude-code": "on", backends: "on", junie: "on", judge: "on", installer: "on" });
  const before = { ...f.files, authored: structuredClone(f.st.authored) };
  const dry = await f.write(METHODS.proxyUse, { enabled: false, dryRun: true });
  assert.equal(dry.payload.complete, true);
  assert.equal(f.writes.length, 0);
  assert.equal(f.files[CLAUDE], SETTINGS);

  const off = await f.write(METHODS.proxyUse, { enabled: false });
  assert.ok(off.ok, off.error?.message);
  assert.deepEqual([off.payload.complete, off.payload.restart], [true, "automatic"]);
  assert.deepEqual(off.payload.consumers.filter((c) => c.result === "changed").map((c) => c.id).sort(), ["backends", "claude-code", "gateway", "installer", "judge", "junie"]);
  assert.equal(f.writes.length, 1, "one config write, after the files");
  // The running Gateway is still proxied: not shown as off until it restarts.
  o = await f.overview();
  assert.equal(o.consumers.overall, "partial");
  assert.equal(o.consumers.list[0].pending, true);
  restart(f);
  o = await f.overview();
  assert.equal(o.consumers.overall, "off");
  assert.deepEqual(states(o), { gateway: "off", "claude-code": "off", backends: "off", junie: "off", judge: "off", installer: "off" });
  assert.equal(f.files[ENV_FILE], `${DOTENV}WORKBENCH_PROXY_ENABLED=0\n`);
  assert.equal(f.st.authored.env.vars[PARKED_BACKENDS_VAR], `codex=${OFFICE}`);
  // The command keeps its reference: the address never lands in openclaw.json.
  assert.ok(f.st.authored.plugins.entries.acpx.config.agents.junie.args.includes("_HTTPS_PROXY=${WORKBENCH_JUNIE_PROXY}"));
  const again = await f.write(METHODS.proxyUse, { enabled: false });
  assert.equal(again.payload.unchanged, true);

  const on = await f.write(METHODS.proxyUse, { enabled: true });
  assert.ok(on.ok && on.payload.complete, on.error?.message);
  restart(f);
  assert.equal((await f.overview()).consumers.overall, "on");
  assert.equal(f.files[CLAUDE], before[CLAUDE]);
  assert.equal(f.files[ENV_FILE], before[ENV_FILE]);
  assert.deepEqual(f.st.authored, before.authored);
});

test("switch: the situation of a half-done off (proxy.enabled false, settings underscored, keys in .env) is shown and completed", async () => {
  const f = fakeApi({ config: { proxy: { proxyUrl: PROXY, enabled: false }, plugins: { entries: { acpx: { config: { agents: { junie: JUNIE } } } } } },
    files: { [CLAUDE]: flipClaude(SETTINGS, false), [ENV_FILE]: DOTENV } });
  let o = await f.overview();
  assert.equal(o.consumers.overall, "partial");
  assert.deepEqual(states(o), { gateway: "off", "claude-code": "off", backends: "none", junie: "on", judge: "on", installer: "on" });
  const off = await f.write(METHODS.proxyUse, { enabled: false });
  assert.ok(off.payload.complete);
  assert.deepEqual(off.payload.changed, []);
  o = await f.overview();
  assert.equal(o.consumers.overall, "off");
  assert.equal(o.consumers.notKept, false);
  assert.equal(f.files[CLAUDE], flipClaude(SETTINGS, false));
});

test("switch: a consumer that fails is reported and shown as still on; the others are off", async () => {
  const f = fakeApi({ ...live(), failSettings: true });
  const off = await f.write(METHODS.proxyUse, { enabled: false });
  assert.ok(off.ok);
  assert.equal(off.payload.complete, false);
  assert.match(off.payload.consumers.find((c) => c.id === "claude-code").error, /EACCES/);
  restart(f);
  const o = await f.overview();
  assert.equal(o.consumers.overall, "partial");
  assert.equal(states(o)["claude-code"], "on");
  assert.equal(states(o).junie, "off");

  const broken = fakeApi({ ...live(), files: { [CLAUDE]: "{ nope", [ENV_FILE]: DOTENV } });
  const r = await broken.write(METHODS.proxyUse, { enabled: false });
  assert.equal(r.payload.complete, false);
  assert.equal(broken.files[CLAUDE], "{ nope");
  restart(broken);
  assert.deepEqual([states(await broken.overview())["claude-code"], (await broken.overview()).consumers.overall], ["unknown", "partial"]);

  const cfg = fakeApi({ ...live(), failConfig: true });
  const c = await cfg.write(METHODS.proxyUse, { enabled: false });
  assert.equal(c.payload.complete, false);
  assert.deepEqual(c.payload.consumers.filter((x) => x.result === "error").map((x) => x.id).sort(), ["backends", "gateway", "junie"]);
  assert.equal((await cfg.overview()).consumers.overall, "partial");
});

test("switch: a proxy in the Gateway's own start environment is never shown as off", async () => {
  const f = fakeApi({ config: { proxy: { proxyUrl: PROXY, enabled: false } }, env: { https_proxy: PROXY } });
  const o = await f.overview();
  assert.equal(states(o).gateway, "on");
  assert.match(o.consumers.list[0].error, /cannot change/);
  const off = await f.write(METHODS.proxyUse, { enabled: false });
  assert.equal(off.payload.complete, false);
});

test("switch: a concurrent change of settings.json, .env or Junie's command since the read is refused", async () => {
  for (const change of [(f) => { f.files[CLAUDE] = flipClaude(SETTINGS, false); }, (f) => { f.files[ENV_FILE] += "WORKBENCH_PROXY_ENABLED=0\n"; },
    (f) => { f.st.authored.plugins.entries.acpx.config.agents.junie.args.push("--x"); }]) {
    const f = fakeApi(live());
    const { revision } = (await f.overview()).proxies;
    change(f);
    const r = await f.call(METHODS.proxyUse, { revision, enabled: false });
    assert.equal(r.error?.code, "CONFLICT");
    assert.equal(f.writes.length, 0);
  }
});

test("consumers: each picks default, direct or a profile in its own key; a restart mark applies it; picks survive off and on", async () => {
  const f = fakeApi(live());
  assert.equal(f.methods[METHODS.proxyConsumer].scope, "operator.admin");
  const office = (await f.overview()).proxies.list.find((p) => p.address === "http://10.0.0.7:8080").id;
  const pickOf = async (id) => (await f.overview()).consumers.list.find((c) => c.id === id).choice;
  assert.equal(await pickOf("claude-code"), "default");
  const refused = await f.write(METHODS.proxyConsumer, { id: "gateway", target: "direct" });
  assert.equal(refused.ok, false);
  const target = async (id) => {
    // The first write stores the list, so ids change once: find the profile by address each time.
    const p = (await f.overview()).proxies.list.find((x) => x.address === "http://10.0.0.7:8080");
    return f.write(METHODS.proxyConsumer, { id, target: `profile:${p.id}` });
  };
  assert.ok(office);
  for (const id of ["claude-code", "junie", "judge"]) {
    const r = await target(id);
    assert.ok(r.ok, r.error?.message);
    assert.equal(r.payload.restart, "automatic");
    assert.match(await pickOf(id), /^profile:/);
  }
  assert.ok(f.st.authored.env.vars[RESTART_MARK]);
  assert.ok(f.files[ENV_FILE].includes(`WORKBENCH_JUNIE_PROXY=${OFFICE}`) && f.files[ENV_FILE].includes(`WORKBENCH_JUDGE_PROXY=${OFFICE}`));
  assert.deepEqual(f.st.authored.plugins.entries.acpx.config.agents.junie, JUNIE);
  assert.equal(JSON.parse(f.files[CLAUDE]).env.HTTPS_PROXY, OFFICE);
  // In use: not removable.
  const p = (await f.overview()).proxies.list.find((x) => x.address === "http://10.0.0.7:8080");
  assert.deepEqual(p.usedBy.filter((u) => ["claude-code", "junie", "judge"].includes(u)), ["claude-code", "junie", "judge"]);
  assert.match((await f.write(METHODS.proxyProfile, { action: "remove", id: p.id })).error.message, /Claude Code and Junie and answer judge/);

  assert.ok((await f.write(METHODS.proxyConsumer, { id: "judge", target: "direct" })).ok);
  assert.ok((await f.write(METHODS.proxyConsumer, { id: "claude-code", target: "direct" })).ok);
  assert.equal(claudeStateOf(f.files[CLAUDE]).state, "off");
  assert.equal((await f.overview()).consumers.overall, "on", "direct by choice is not a half-done switch");
  await f.write(METHODS.proxyUse, { enabled: false });
  restart(f);
  assert.ok((await f.write(METHODS.proxyConsumer, { id: "junie", target: "default" })).payload.off);
  assert.equal(states(await f.overview()).junie, "off");
  await f.write(METHODS.proxyUse, { enabled: true });
  restart(f);
  assert.equal(claudeStateOf(f.files[CLAUDE]).state, "off", "direct stays direct");
  assert.deepEqual([await pickOf("claude-code"), await pickOf("judge"), await pickOf("junie")], ["direct", "direct", "default"]);
  assert.equal(states(await f.overview()).junie, "on");
});

test("consumers: those on the default follow a new default, a pinned one stays; a new address moves all", async () => {
  const f = fakeApi(live());
  const def = () => f.overview().then((o) => o.proxies.list.find((p) => p.default));
  const other = () => f.overview().then((o) => o.proxies.list.find((p) => !p.default));
  assert.ok((await f.write(METHODS.proxyConsumer, { id: "judge", target: `profile:${(await def()).id}` })).ok);
  const r = await f.write(METHODS.proxyUse, { defaultId: (await other()).id });
  assert.ok(r.payload.complete, JSON.stringify(r));
  const env = f.files[ENV_FILE];
  assert.ok(env.includes(`WORKBENCH_CLAUDE_CODE_PROXY=${OFFICE}`) && env.includes(`WORKBENCH_JUNIE_PROXY=${OFFICE}`) && env.includes(`WORKBENCH_JUDGE_PROXY=${PROXY}`), "pinned judge stays");
  assert.equal(JSON.parse(f.files[CLAUDE]).env.HTTPS_PROXY, OFFICE);
  const NEXT = `http://n:${SECRET}@10.9.9.9:1`;
  const moved = await f.write(METHODS.proxyProfile, { action: "update", id: (await other()).id, url: NEXT });
  assert.ok(moved.ok, moved.error?.message);
  assert.ok(f.files[ENV_FILE].includes(`WORKBENCH_JUDGE_PROXY=${NEXT}`));
  assert.equal(moved.payload.restart, "automatic");
});

test("CLI backends: while off the list is edited under the underscored name, nothing is switched on", async () => {
  const f = fakeApi(live());
  await f.write(METHODS.proxyUse, { enabled: false });
  restart(f);
  const o = await f.overview();
  assert.deepEqual(o.backends.editor.entries.map((e) => e.key), ["codex"]);
  const r = await f.call(METHODS.set, { name: BACKENDS, revision: o.backends.editor.revision, rules: { entries: [{ key: "codex", target: "direct" }, { key: "claude-cli", target: o.backends.editor.entries[0].target }] } });
  noSecret(r);
  assert.ok(r.payload.parked, r.error?.message);
  assert.equal(f.st.authored.env.vars[BACKENDS], undefined);
  assert.equal((await f.overview()).consumers.overall, "off");
  await f.write(METHODS.proxyUse, { enabled: true });
  assert.equal(f.st.authored.env.vars[BACKENDS], `codex=direct;claude-cli=${OFFICE}`);
});

test("models: a profile per model by id, guarded, kept while off, moved with the address, named when in use", async () => {
  const old = fakeApi({ ...live(), modelProxy: false });
  assert.equal((await old.overview()).models.supported, false);
  const no = await old.call(METHODS.set, { name: MODELS, value: "a/b=direct" });
  assert.match(no.error.message, /model-proxy/);

  const f = fakeApi({ ...live(), modelProxy: true });
  let o = await f.overview();
  assert.equal(o.models.supported, true);
  const office = o.proxies.list.find((p) => !p.default).id;
  const rules = { entries: [{ key: "openrouter/Meta/llama-3:free", target: `profile:${office}` }, { key: "openrouter/x/y", target: "direct" }, { key: "openrouter/*", target: "proxy" }] };
  assert.equal((await f.call(METHODS.set, { name: MODELS, rules, revision: "0" })).error.code, "CONFLICT");
  for (const key of ["noslash", "a/b;c", "a/b c", "a/b=c"]) {
    assert.ok((await f.call(METHODS.set, { name: MODELS, revision: o.models.editor.revision, rules: { entries: [{ key, target: "direct" }] } })).error, key);
  }
  const twice = { entries: [{ key: "a/B", target: "direct" }, { key: "A/b", target: "proxy" }] };
  assert.match((await f.call(METHODS.set, { name: MODELS, revision: o.models.editor.revision, rules: twice })).error.message, /twice/);
  const r = await f.call(METHODS.set, { name: MODELS, rules, revision: o.models.editor.revision });
  noSecret(r);
  assert.ok(r.ok, r.error?.message);
  const stored = `openrouter/Meta/llama-3:free=${OFFICE};openrouter/x/y=direct;openrouter/*=proxy`;
  assert.equal(f.st.authored.env.vars[MODELS], stored);
  o = await f.overview();
  assert.deepEqual(o.models.editor.entries[0], { key: "openrouter/Meta/llama-3:free", target: `profile:${office}` });
  assert.ok(o.proxies.list.find((p) => p.id === office).usedBy.includes("model:openrouter/Meta/llama-3:free"));
  assert.match((await f.write(METHODS.proxyProfile, { action: "remove", id: office })).error.message, /model openrouter\/Meta\/llama-3:free/);
  await f.write(METHODS.proxyUse, { enabled: false });
  assert.equal(f.st.authored.env.vars[MODELS], stored, "kept while off");
  await f.write(METHODS.proxyUse, { enabled: true });
  assert.equal(f.st.authored.env.vars[MODELS], stored);
  const NEXT = `http://n:${SECRET}@10.9.9.9:1`;
  const id = (await f.overview()).proxies.list.find((p) => !p.default).id;
  assert.ok((await f.write(METHODS.proxyProfile, { action: "update", id, url: NEXT })).ok);
  assert.equal(f.st.authored.env.vars[MODELS], stored.replace(OFFICE, NEXT));
});

test("models page: in use or overridden first, search over the catalog with a row limit", () => {
  const catalog = Array.from({ length: 500 }, (_, i) => ({ provider: i % 2 ? "openrouter" : "hf", id: `m/${i}:free`, name: `Model ${i}` }));
  const first = modelGroups({ catalog, inUse: ["anthropic/claude", "anthropic/*"], entries: [{ key: "OPENROUTER/m/1:free", target: "direct" }, { key: "groq/*", target: "proxy" }] });
  assert.deepEqual(Object.fromEntries(Object.entries(first.groups).map(([k, v]) => [k.toLowerCase(), v.length])), { anthropic: 1, groq: 0, openrouter: 1 });
  const found = modelGroups({ catalog, query: "model" });
  assert.equal(Object.values(found.groups).flat().length, MODEL_ROWS);
  assert.equal(found.hidden, 500 - MODEL_ROWS);
  assert.deepEqual(modelsInUse({ agents: { defaults: { model: { primary: "a/b", fallbacks: ["c/d"] }, models: { "a/*": {} } }, entries: { x: { model: "e/f" } } } }).sort(), ["a/*", "a/b", "c/d", "e/f"]);
  assert.equal(usedByText(["default", "model:a/b", "junie"]), "default proxy, model a/b, Junie");
});

test("models: each model of an ACP agent has its own profile, only on a fork that routes it", async () => {
  const rules = (target) => ({ entries: [{ key: "acp:junie/gemini-3:x", target }, { key: "acp:junie/*", target: "direct" }] });
  const old = fakeApi({ ...live(), modelProxy: true, acpModelProxy: false });
  const was = await old.overview();
  assert.equal(was.models.acp, false);
  for (const body of [{ rules: rules("direct"), revision: was.models.editor.revision }, { value: "acp:junie/a=direct" }]) {
    assert.match((await old.call(METHODS.set, { name: MODELS, ...body })).error.message, /acp-model-proxy/);
  }
  const f = fakeApi({ ...live(), modelProxy: true, acpModelProxy: true });
  const o = await f.overview();
  assert.equal(o.models.acp, true);
  const office = o.proxies.list.find((p) => !p.default).id;
  const r = await f.call(METHODS.set, { name: MODELS, rules: rules(`profile:${office}`), revision: o.models.editor.revision });
  noSecret(r);
  assert.deepEqual(r.payload.acpAgents, ["junie"]);
  assert.equal(f.st.authored.env.vars[MODELS], `acp:junie/gemini-3:x=${OFFICE};acp:junie/*=direct`);
  const next = await f.overview();
  assert.ok(next.proxies.list.find((p) => p.id === office).usedBy.includes("model:acp:junie/gemini-3:x"));
  const again = await f.call(METHODS.set, { name: MODELS, rules: rules("proxy"), revision: next.models.editor.revision });
  assert.ok(again.ok && !again.payload.acpAgents, "an agent that already has rules needs no restart");
});

test("models page: an ACP agent is a group of its own; ids the rule syntax cannot hold are left out", () => {
  const { groups } = modelGroups({ catalog: [{ provider: "acp:junie", id: "gemini-3", name: "Gemini" }], inUse: ["acp:junie/*"], query: "" });
  assert.deepEqual(groups, { "acp:junie": [] });
  assert.equal(modelGroups({ catalog: [{ provider: "acp:junie", id: "a/b:c" }], query: "a/b" }).groups["acp:junie"][0].ref, "acp:junie/a/b:c");
  assert.deepEqual(["gemini-3", "a/b:c", "m[fast=true]", "a;b"].map((id) => ACP_MODEL_ID.test(id)), [true, true, false, false]);
});
