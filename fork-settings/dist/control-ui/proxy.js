// Proxy page for the OpenClaw Control UI (native plugin view, hand-written, no build step). The
// entry also registers the Chat files page (chat-files.js).
// Shaped like a browser proxy switcher (SwitchyOmega, FoxyProxy): an on/off switch and the default
// proxy at the top (aiwb-fork-settings.proxyUse), a list of named proxies (proxyProfile: add, rename,
// change address, remove), then per-site rules and per-CLI-backend choices that pick the default
// proxy, direct or (backends) any listed proxy; lists are saved through aiwb-fork-settings.set after a
// confirmation. All writes are operator.admin and carry the revision they were read at. Proxy URLs
// never reach the page: a proxy is an id, a name and scheme://host:port; a typed address goes to the
// Gateway once and is never shown again. The check (proxyCheck, operator.admin) requests each host
// directly and through a proxy picked on the page (the default one unless another is picked).
import { mountChatFilesPage, PAGE_ID as CHAT_FILES_PAGE_ID } from "./chat-files.js";
import { badge, createDialogs, el, hint, message } from "./ui.js";

const PLUGIN_ID = "aiwb-fork-settings";
const PAGE_ID = "proxy";
const METHODS = {
  proxy: `${PLUGIN_ID}.proxy`, set: `${PLUGIN_ID}.set`, check: `${PLUGIN_ID}.proxyCheck`,
  use: `${PLUGIN_ID}.proxyUse`, profile: `${PLUGIN_ID}.proxyProfile`,
};
const ROUTES = "OPENCLAW_PROXY_ROUTES";
const BACKENDS = "OPENCLAW_CLI_BACKEND_PROXY";
const HOST_SUFFIX = /^[a-z0-9_]([a-z0-9_-]*[a-z0-9_])?(\.[a-z0-9_]([a-z0-9_-]*[a-z0-9_])?)*$/;
const BACKEND_ID = /^[a-z0-9][a-z0-9._-]*$/;
const ERRORS = {
  timeout: "timeout", refused: "connection refused", dns: "DNS failure", reset: "connection reset",
  unreachable: "network unreachable", tls: "TLS error", proxy: "proxy refused", error: "error",
};

/** Host suffix as the fork normalizes it, or null. */
export function normalizeHost(raw) {
  const value = String(raw ?? "").trim().toLowerCase().replace(/^\*?\./, "").replace(/\.$/, "");
  return HOST_SUFFIX.test(value) ? value : null;
}

/**
 * Checks a proxy address typed on the page as the Gateway does (proxy-profiles.js validateProxyUrl);
 * returns null when fine, else the reason. The address itself is never part of the reason.
 */
export function proxyUrlProblem(raw) {
  const text = String(raw ?? "").trim();
  if (!text) return "Enter an address such as http://127.0.0.1:3128 or https://user:password@proxy.example.com:443";
  if (/[\s'"`\\]/.test(text)) return "The address may not contain spaces, quotes or backslashes";
  let url;
  try {
    url = new URL(text);
  } catch {
    return "Not a URL: use http://host:port or https://host:port";
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || !url.hostname) return "Use an http:// or https:// proxy address with a host";
  if ((url.pathname && url.pathname !== "/") || url.search || url.hash) return "A proxy address takes no path, query or fragment";
  return null;
}

/** What uses a proxy, as words: usedBy entries from the Gateway (default, backend:<id>, route:<host>, claude-code). */
export function usedByText(usedBy = []) {
  return usedBy.map((u) => (u === "default" ? "default proxy" : u === "claude-code" ? "Claude Code settings.json"
    : u.startsWith("backend:") ? `backend ${u.slice(8)}` : u.startsWith("route:") ? `site ${u.slice(6)}` : u)).join(", ");
}

/**
 * The value a list would be saved as, with URL targets shown as <proxy URL> and listed proxies by name
 * (nameOf(id)). Mirrors proxy.js composeRules (routes write `proxy` for the default proxy).
 */
export function previewValue(kind, draft, nameOf = () => null) {
  const shown = (t) => {
    if (t === "proxy" || t === "direct") return t;
    if (String(t).startsWith("profile:")) return `<${nameOf(String(t).slice(8)) || "proxy"}>`;
    return "<proxy URL>";
  };
  const groups = new Map();
  for (const e of draft.entries) {
    if (!groups.has(e.target)) groups.set(e.target, []);
    groups.get(e.target).push(e.key);
  }
  const rules = kind === "routes"
    ? [...groups].map(([t, keys]) => `${keys.join(",")}=${shown(t)}`)
    : [...groups].flatMap(([t, keys]) => keys.map((k) => `${k}=${shown(t)}`));
  if (kind === "routes" && draft.fallback) rules.push(`*=${shown(draft.fallback)}`);
  return rules.join(";");
}

const cloneDraft = (editor) => ({ entries: (editor?.entries || []).map((e) => ({ ...e })), fallback: editor?.fallback ?? null });
const sameDraft = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const legacyLabel = (t) => `<proxy URL #${Number(String(t).slice(4)) + 1}>`;

function mountProxyPage(container, context) {
  let ctx = context;
  const host = context.host;
  let data = null;
  let error = "";
  let notice = "";
  let loading = false;
  let saving = false;
  let checking = false;
  let check = null;
  let checkError = "";
  let extraHosts = "";
  let checkVia = "";
  let pickedDefault = "";
  let disposed = false;
  const drafts = { [ROUTES]: null, [BACKENDS]: null };
  const page = el("section", { class: "aiwb-proxy" });
  const overlay = el("div");
  container.append(page, overlay);
  const clock = new Intl.DateTimeFormat(host.locale || undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" });

  const canAdmin = () => Boolean(host.connection?.connected && host.connection?.canAdmin);
  const editorOf = (name) => (name === ROUTES ? data?.routes?.editor : data?.backends?.editor);
  const dirty = (name) => Boolean(drafts[name] && !sameDraft({ entries: drafts[name].entries, fallback: drafts[name].fallback }, drafts[name].origin));
  const freshDraft = (editor) => ({ ...cloneDraft(editor), revision: editor.revision, origin: cloneDraft(editor) });
  const proxies = () => data?.proxies?.list || [];
  const proxyById = (id) => proxies().find((p) => p.id === id);
  const nameOf = (id) => proxyById(id)?.name ?? null;
  const defaultProxy = () => proxyById(data?.proxies?.defaultId);
  const proxyLabel = (p) => `${p.name} — ${p.address || "invalid address"}`;

  const dialogs = createDialogs(host, overlay);
  const closeDialog = dialogs.close;
  const confirm = dialogs.confirm;

  async function refresh() {
    if (disposed || loading) return;
    if (!host.connection?.connected) {
      error = "Not connected to the Gateway.";
      render();
      return;
    }
    loading = true;
    render();
    try {
      data = await host.request(METHODS.proxy, {});
      for (const name of [ROUTES, BACKENDS]) {
        // Keep unsaved edits; start from the stored value otherwise.
        if (!dirty(name)) drafts[name] = freshDraft(editorOf(name));
      }
      // The picker starts at the proxy in use after every load (a switch made elsewhere shows too).
      pickedDefault = data.proxies?.defaultId || proxies()[0]?.id || "";
      if (checkVia && !proxyById(checkVia)) checkVia = "";
      if (error.startsWith("Proxy data") || error.startsWith("Not connected")) error = "";
    } catch (failure) {
      error = `Proxy data unavailable: ${failure?.message || failure}`;
    } finally {
      loading = false;
    }
    render();
  }

  /** What happens after a proxy.* change, for the confirmation and the notice. */
  const restartText = (restart) => (restart === "automatic"
    ? "The Gateway restarts by itself to apply it (it first waits for running agent turns); this page reconnects."
    : restart === "manual" ? "Config reload is off (gateway.reload.mode): restart the Gateway to apply it." : "");
  const installerText = (answer) => (answer.installerEnv?.length
    ? `${answer.installerEnvDryRun ? "Also updates" : "Updated"} ${answer.installerEnv.join(" and ")} in ~/.openclaw/.env, so the next install keeps it.`
    : "");

  /** A proxy write (proxyUse or proxyProfile): dry run, confirmation, write, notice, refresh. */
  async function write(method, params, { title, lead, warnings = [], danger = false, done }) {
    if (!canAdmin() || saving || !data?.proxies) return;
    saving = true;
    error = "";
    notice = "";
    render();
    try {
      const body = { ...params, revision: data.proxies.revision };
      const preview = await host.request(method, { ...body, dryRun: true });
      if (preview.unchanged) {
        notice = "Nothing to change.";
        return;
      }
      saving = false;
      render();
      const content = el("div", { class: "aiwb-proxy__confirm" },
        el("p", {}, lead),
        ...warnings.map((w) => message("warn", w)),
        preview.restart && preview.restart !== "none" ? hint(restartText(preview.restart)) : null,
        installerText(preview) ? hint(installerText(preview)) : null,
        preview.installerNote ? message("warn", preview.installerNote) : null);
      if (!(await confirm(title, content, danger)) || disposed) return;
      saving = true;
      render();
      const answer = await host.request(method, body);
      notice = [done(answer), answer.restart && answer.restart !== "none" ? restartText(answer.restart) : "",
        installerText(answer), answer.installerNote || ""].filter(Boolean).join(" ");
    } catch (failure) {
      error = `Not saved: ${failure?.message || failure}`;
    } finally {
      saving = false;
    }
    await refresh();
  }

  /** What stays proxied while the managed proxy is off (shown before switching it off). */
  function stillProxied() {
    const out = [];
    for (const b of data?.backends?.effective || []) {
      if (b.effective === "url") out.push(`CLI backend ${b.id} keeps its own proxy${b.profileId ? ` (${nameOf(b.profileId)})` : ""}; set it to direct below to stop that too.`);
    }
    if (data?.claudeCode?.keys?.HTTPS_PROXY || data?.claudeCode?.keys?.HTTP_PROXY) {
      out.push(`Claude Code keeps the proxy in ${data.claudeCode.file} (its env block, written by the installer key WORKBENCH_CLAUDE_CODE_PROXY); it is not changed here.`);
    }
    return out;
  }

  function toggle() {
    const on = !data.proxies.enabled;
    const p = defaultProxy();
    return write(METHODS.use, { enabled: on }, {
      title: on ? "Turn the proxy on" : "Turn the proxy off",
      lead: on ? `OpenClaw traffic goes through ${p ? `${p.name} (${p.address})` : "the default proxy"}, as the site rules below say.`
        : "OpenClaw connects directly; the proxy list and the rules stay as they are for turning it on again.",
      warnings: on ? [] : stillProxied(),
      danger: !on,
      done: (a) => (a.enabled ? "The proxy is on." : "The proxy is off."),
    });
  }

  function makeDefault(id) {
    const p = proxyById(id);
    if (!p) return undefined;
    return write(METHODS.use, { defaultId: id }, {
      title: "Change the default proxy",
      lead: `${p.name} (${p.address}) becomes the default proxy: sites routed through the proxy use it.${data.proxies.enabled ? "" : " The proxy stays off until it is turned on."}`,
      done: () => `${p.name} is the default proxy.`,
    });
  }

  /** No default proxy yet: turning on also makes the picked proxy the default. */
  function turnOnWith(id) {
    const p = proxyById(id);
    if (!p) return undefined;
    return write(METHODS.use, { defaultId: id, enabled: true }, {
      title: "Turn the proxy on",
      lead: `${p.name} (${p.address}) becomes the default proxy and OpenClaw traffic goes through it, as the site rules below say.`,
      done: () => `The proxy is on through ${p.name}.`,
    });
  }

  function removeProxy(p) {
    return write(METHODS.profile, { action: "remove", id: p.id }, {
      title: `Remove ${p.name}`, lead: `${p.name} (${p.address}) is removed from the list.`, danger: true,
      done: () => `${p.name} removed.`,
    });
  }

  async function addProxy(name, url) {
    if (!canAdmin() || saving || !data?.proxies) return false;
    saving = true;
    error = "";
    notice = "";
    render();
    let ok = false;
    try {
      const answer = await host.request(METHODS.profile, { action: "add", name, url, revision: data.proxies.revision });
      notice = `${answer.name} added.${data.proxies.defaultId ? " Make it the default or pick it for a CLI backend to use it." : " Make it the default to use it."}`;
      ok = true;
    } catch (failure) {
      error = `Not added: ${failure?.message || failure}`;
    } finally {
      saving = false;
    }
    await refresh();
    return ok;
  }

  function editProxy(p) {
    if (!canAdmin()) return;
    const nameInput = el("input", { type: "text", class: "aiwb-proxy__input", value: p.name, "aria-label": "Name", maxlength: "40" });
    const urlInput = el("input", { type: "text", class: "aiwb-proxy__input aiwb-proxy__input--wide", autocomplete: "off", spellcheck: "false",
      placeholder: `new address (now ${p.address}${p.credentials ? ", with a password" : ""}); empty keeps it`, "aria-label": "New address" });
    const problem = el("p", { class: "aiwb-proxy__hint", role: "alert" });
    const submit = async (event) => {
      event?.preventDefault?.();
      const url = urlInput.value.trim();
      const bad = url ? proxyUrlProblem(url) : null;
      if (bad || !nameInput.value.trim()) {
        problem.textContent = bad || "The name is required";
        return;
      }
      urlInput.value = "";
      closeDialog();
      const changesAddress = Boolean(url);
      await write(METHODS.profile, { action: "update", id: p.id, name: nameInput.value.trim(), ...(changesAddress ? { url } : {}) }, {
        title: `Save ${p.name}`,
        lead: changesAddress
          ? `${p.name} gets the new address${p.default ? "; it is the default proxy, so OpenClaw switches to it" : ""}. Rules that use ${p.name} keep using it.`
          : `${p.name} is renamed to ${nameInput.value.trim()}.`,
        done: (a) => `${a.name} saved.`,
      });
    };
    dialogs.open(`Edit ${p.name}`, el("form", { class: "aiwb-proxy__confirm", onsubmit: submit },
      el("label", { class: "aiwb-proxy__field" }, "Name", nameInput),
      el("label", { class: "aiwb-proxy__field" }, "Address", urlInput),
      hint("http://host:port or https://user:password@host:port. The address is sent to the Gateway once and never shown again; only scheme://host:port is."),
      problem,
      el("div", { class: "aiwb-proxy__actions" },
        el("button", { type: "button", class: "btn", onclick: closeDialog }, "Cancel"),
        el("button", { type: "submit", class: "btn primary" }, "Save…"))));
    nameInput.focus?.();
  }

  const draftBody = (name) => ({ entries: drafts[name].entries.map(({ key, target }) => ({ key, target })), fallback: name === ROUTES ? drafts[name].fallback : null });

  async function save(name) {
    if (!canAdmin() || saving) return;
    const kind = name === ROUTES ? "routes" : "backends";
    const params = { name, rules: draftBody(name), revision: drafts[name].revision };
    saving = true;
    error = "";
    notice = "";
    render();
    try {
      const preview = await host.request(METHODS.set, { ...params, dryRun: true });
      const result = preview.unset ? `${name} is removed` : `${name}=${preview.stored}`;
      const body = el("div", { class: "aiwb-proxy__confirm" },
        el("p", {}, preview.unset
          ? (kind === "routes" ? "The list is empty: the setting is removed and every site goes through the proxy." : "The list is empty: the setting is removed; backends follow their API host route.")
          : "The setting will be written to env.vars:"),
        el("pre", { class: "aiwb-proxy__code" }, result),
        preview.overriddenByEnvironment ? message("warn", "A value from the process environment or ~/.openclaw/.env wins over env.vars; this change has no effect until it is removed there.") : null,
        installerText(preview) ? hint(installerText(preview)) : null,
        preview.installerNote ? message("warn", preview.installerNote) : null,
        hint(kind === "routes" ? "Applies without a restart: the fork reads it on the next connection." : "Applies without a restart: the next CLI backend run gets it."));
      saving = false;
      render();
      if (!(await confirm(`Save ${kind === "routes" ? "site rules" : "CLI backend proxy"}`, body)) || disposed) return;
      saving = true;
      render();
      const done = await host.request(METHODS.set, params);
      notice = [`Saved: ${done.unset ? `${name} removed` : `${name}=${done.stored}`}.`, installerText(done), done.installerNote || ""].filter(Boolean).join(" ");
      drafts[name] = null;
    } catch (failure) {
      error = `Not saved: ${failure?.message || failure}`;
    } finally {
      saving = false;
    }
    await refresh();
  }

  async function runCheck() {
    if (!canAdmin() || checking) return;
    const hosts = extraHosts.split(/[\s,]+/).map((h) => h.trim()).filter(Boolean);
    const bad = hosts.find((h) => !normalizeHost(h));
    if (bad) {
      checkError = `Not a host name: ${bad}`;
      render();
      return;
    }
    checking = true;
    checkError = "";
    render();
    try {
      check = await host.request(METHODS.check, { hosts, ...(checkVia ? { via: checkVia } : {}) });
    } catch (failure) {
      checkError = `Check failed: ${failure?.message || failure}`;
    } finally {
      checking = false;
    }
    render();
  }

  function addRoute(hostName, target) {
    const key = normalizeHost(hostName);
    const draft = drafts[ROUTES];
    if (!key || !draft) return false;
    const existing = draft.entries.find((e) => e.key === key);
    if (existing) existing.target = target;
    else draft.entries.push({ key, target });
    render();
    return true;
  }

  function header() {
    const updated = data ? `Updated ${clock.format(new Date(data.generatedAt))}` : "";
    return el("header", { class: "aiwb-proxy__header" },
      el("div", {}, el("h1", {}, "Proxy"),
        hint("Turn the proxy on or off, keep several proxies and pick one per site or CLI backend, and check which hosts need a proxy.")),
      el("div", { class: "aiwb-proxy__toolbar" },
        el("span", { class: "aiwb-proxy__hint", "aria-live": "polite" }, loading ? "Refreshing…" : updated),
        el("button", { type: "button", class: "btn", disabled: loading, onclick: refresh }, "Refresh")));
  }

  function messages() {
    const out = [];
    if (error) out.push(message("danger", error));
    if (notice) out.push(message("ok", notice));
    if (data && !canAdmin()) out.push(hint("Changes and the check need an operator.admin connection; this one can only view."));
    if (data && !data.fork) out.push(message("warn", "This OpenClaw is not the fork: site rules and the CLI backend proxy change nothing, all OpenClaw traffic goes through the proxy."));
    if (data?.proxies?.fileError) out.push(message("warn", `The proxy list file is ${data.proxies.fileError}; it is shown empty and the next change replaces it.`));
    return out;
  }

  function row(label, ...value) {
    return el("tr", {}, el("th", { scope: "row" }, label), el("td", {}, ...value));
  }

  /** The switch: on/off, the default proxy, and what is in effect now. */
  function switchSection() {
    const p = data?.proxy;
    const ps = data?.proxies;
    if (!p || !ps) return null;
    const r = data.routes;
    const current = defaultProxy();
    const on = ps.enabled;
    const state = on ? badge("ON", "ok") : badge("OFF", "muted");
    const summary = on
      ? `OpenClaw goes through ${current ? `${current.name} (${current.address})` : "the default proxy"}${r.state === "active" ? " for the sites the rules below send to the proxy; other sites connect directly or as the * rule says." : "."}`
      : current ? "Everything OpenClaw connects to goes direct." : "No proxy yet: add one below and make it the default.";
    const pending = ps.pendingRestart
      ? message("warn", ps.restart === "automatic"
        ? "Saved; the Gateway applies it on its restart, which waits for running agent turns. If this stays, see the Gateway log."
        : "Saved; restart the Gateway to apply it (config reload is off).")
      : null;
    const select = el("select", { "aria-label": "Default proxy", disabled: !canAdmin() || !proxies().length,
      onchange: () => { pickedDefault = select.value; render(); } },
      proxies().map((x) => el("option", { value: x.id, selected: x.id === pickedDefault }, proxyLabel(x))));
    const routeBadge = r.state === "active" ? badge("active", "ok")
      : r.state === "invalid" ? badge("invalid", "danger", r.reason) : badge("unset", "muted");
    return el("section", { class: "aiwb-proxy__section aiwb-proxy__switch" },
      el("div", { class: "aiwb-proxy__section-head" },
        el("h2", {}, "Proxy ", state),
        canAdmin() ? el("button", { type: "button", class: on ? "btn danger" : "btn primary", disabled: saving || (!on && !current && !pickedDefault),
          onclick: () => (on || current ? toggle() : turnOnWith(pickedDefault)) }, on ? "Turn off" : "Turn on") : null),
      el("p", {}, summary),
      pending,
      proxies().length ? el("div", { class: "aiwb-proxy__add" }, el("span", {}, "Default proxy:"), select,
        canAdmin() ? el("button", { type: "button", class: "btn", disabled: saving || !pickedDefault || pickedDefault === ps.defaultId,
          onclick: () => makeDefault(pickedDefault) }, "Use this proxy") : null) : null,
      el("details", { class: "aiwb-proxy__details" }, el("summary", {}, "Details"),
        el("table", { class: "aiwb-proxy__table aiwb-proxy__facts" }, el("tbody", {},
          row("Address", p.address ? el("code", {}, p.address) : "not configured", p.source ? el("span", { class: "aiwb-proxy__hint" }, ` from ${p.source}`) : null),
          row("Enabled", p.enabled ? badge("yes", "ok") : badge("no", "muted", p.configured ? "proxy.enabled is false" : "no proxy URL")),
          row("Active in this Gateway", p.active ? badge("yes", "ok") : badge("no", p.enabled ? "warn" : "muted")),
          row("Site rules", routeBadge, r.reason ? el("span", { class: "aiwb-proxy__hint" }, ` ${r.reason}`) : null),
          row("Loopback", p.loopbackMode),
          p.customCa ? row("Proxy CA", "custom CA file") : null)),
        hint("On/off and the default proxy are proxy.enabled and proxy.proxyUrl in openclaw.json; a change restarts the Gateway",
          ps.restart === "manual" ? " (reload is off here: restart it yourself)." : " by itself (after running agent turns finish).",
          " Site rules and the CLI backend proxy apply without a restart.")));
  }

  function proxiesSection() {
    const ps = data?.proxies;
    if (!ps) return null;
    const rows = proxies().map((p) => el("tr", {},
      el("td", {}, p.name, p.default ? badge("default", "ok") : null, p.stored ? null : badge("not saved in the list", "muted", "in use, so listed; any change here saves it")),
      el("td", {}, el("code", {}, p.address || "invalid"), p.credentials ? badge("password", "info", "the address has a user name or password; it is never shown") : null),
      el("td", {}, usedByText(p.usedBy) || el("span", { class: "aiwb-proxy__hint" }, "not used")),
      el("td", {}, canAdmin() ? el("div", { class: "aiwb-proxy__cell-actions" },
        p.default ? null : el("button", { type: "button", class: "btn btn--sm", disabled: saving, onclick: () => makeDefault(p.id) }, "Make default"),
        el("button", { type: "button", class: "btn btn--sm", disabled: saving, onclick: () => editProxy(p) }, "Edit"),
        p.default || p.usedBy.some((u) => u !== "claude-code") ? null
          : el("button", { type: "button", class: "btn btn--sm", disabled: saving, onclick: () => removeProxy(p) }, "Remove")) : null)));
    const nameInput = el("input", { type: "text", class: "aiwb-proxy__input", placeholder: "name, e.g. Office", "aria-label": "Proxy name", maxlength: "40", disabled: !canAdmin() });
    const urlInput = el("input", { type: "text", class: "aiwb-proxy__input aiwb-proxy__input--wide", autocomplete: "off", spellcheck: "false",
      placeholder: "http://host:port or https://user:password@host:port", "aria-label": "Proxy address", disabled: !canAdmin() });
    const clear = (input) => input.addEventListener("input", () => input.setCustomValidity(""));
    clear(nameInput);
    clear(urlInput);
    const add = async (event) => {
      event?.preventDefault?.();
      if (!nameInput.value.trim()) {
        nameInput.setCustomValidity("Enter a name");
        nameInput.reportValidity();
        return;
      }
      const bad = proxyUrlProblem(urlInput.value);
      if (bad) {
        urlInput.setCustomValidity(bad);
        urlInput.reportValidity();
        return;
      }
      const url = urlInput.value.trim();
      urlInput.value = "";
      await addProxy(nameInput.value.trim(), url);
    };
    return el("section", { class: "aiwb-proxy__section" },
      el("div", { class: "aiwb-proxy__section-head" }, el("h2", {}, "Proxies"),
        el("span", { class: "aiwb-proxy__hint" }, `${proxies().length} listed`)),
      hint(`Every proxy you use, by name. The default one carries OpenClaw's traffic; ${siteProxies() ? "a site or a CLI backend" : "a CLI backend"} can use any of them. Addresses are shown without passwords.`),
      el("table", { class: "aiwb-proxy__table" },
        el("thead", {}, el("tr", {}, ["Name", "Address", "Used by", ""].map((h) => el("th", {}, h)))),
        el("tbody", {}, rows.length ? rows : el("tr", {}, el("td", { colspan: "4", class: "aiwb-proxy__hint" }, "No proxies yet.")))),
      canAdmin() ? el("form", { class: "aiwb-proxy__add", onsubmit: add }, nameInput, urlInput,
        el("button", { type: "submit", class: "btn btn--sm", disabled: saving }, "Add proxy")) : null);
  }

  /** A site may pick any listed proxy only when the Gateway's fork routes a site through its own proxy URL. */
  function siteProxies() {
    return data?.routes?.siteProxies === true;
  }

  /**
   * Targets a rule may pick: routes — the default proxy, direct and (siteProxies) any other listed proxy;
   * backends — the Gateway proxy env, direct or any listed proxy.
   */
  function targetOptions(kind, value) {
    const def = defaultProxy();
    const options = [
      { value: "proxy", label: kind === "routes" ? `default proxy${def ? ` (${def.name})` : ""}` : `Gateway proxy env${def ? ` (default: ${def.name})` : ""}` },
      { value: "direct", label: "direct" },
    ];
    if (kind === "backends") for (const p of proxies()) options.push({ value: `profile:${p.id}`, label: `${p.name} (${p.address})` });
    if (kind === "routes" && siteProxies()) {
      for (const p of proxies()) if (!def || p.id !== def.id) options.push({ value: `profile:${p.id}`, label: `${p.name} (${p.address})` });
    }
    if (value && !options.some((o) => o.value === value)) {
      const id = String(value).startsWith("profile:") ? String(value).slice(8) : null;
      options.push({ value, label: id ? `${nameOf(id) || "unknown proxy"} — not usable for a site` : legacyLabel(value) });
    }
    return options;
  }

  function targetSelect(kind, value, onchange, { allowNone, label }) {
    const select = el("select", { "aria-label": label, disabled: !canAdmin(), onchange: () => onchange(select.value || null) },
      allowNone ? el("option", { value: "", selected: !value }, "default proxy (no * rule)") : null,
      targetOptions(kind, value).map((o) => el("option", { value: o.value, selected: o.value === value }, o.label)));
    return select;
  }

  function editorSection(name) {
    const kind = name === ROUTES ? "routes" : "backends";
    const editor = editorOf(name);
    const draft = drafts[name];
    if (!editor || !draft) return null;
    const changedOnServer = draft.revision !== editor.revision;
    const rows = draft.entries.map((entry, i) => el("tr", {},
      el("td", {}, el("code", {}, entry.key)),
      el("td", {}, targetSelect(kind, entry.target, (t) => { entry.target = t; render(); }, { label: `Target of ${entry.key}` })),
      el("td", {}, el("div", { class: "aiwb-proxy__cell-actions" }, canAdmin()
        ? el("button", { type: "button", class: "btn btn--sm", onclick: () => { draft.entries.splice(i, 1); render(); } }, "Remove") : null))));
    const input = el("input", { type: "text", class: "aiwb-proxy__input", placeholder: kind === "routes" ? "site, e.g. openai.com" : "backend id, e.g. claude-cli",
      "aria-label": kind === "routes" ? "Host suffix" : "Backend id", disabled: !canAdmin() });
    let newTarget = kind === "routes" ? "proxy" : "direct";
    const add = (event) => {
      event?.preventDefault?.();
      const raw = input.value.trim().toLowerCase();
      const key = kind === "routes" ? normalizeHost(raw) : BACKEND_ID.test(raw) ? raw : null;
      if (!key) {
        input.setCustomValidity(kind === "routes" ? "Enter a host name such as openai.com (it covers subdomains)" : "Enter a backend id such as claude-cli");
        input.reportValidity();
        return;
      }
      if (draft.entries.some((e) => e.key === key)) {
        input.setCustomValidity(`${key} is already listed`);
        input.reportValidity();
        return;
      }
      draft.entries.push({ key, target: newTarget });
      render();
    };
    input.addEventListener("input", () => input.setCustomValidity(""));
    const addForm = canAdmin() ? el("form", { class: "aiwb-proxy__add", onsubmit: add }, input,
      targetSelect(kind, newTarget, (t) => { newTarget = t; }, { label: "Target of the new entry" }),
      el("button", { type: "submit", class: "btn btn--sm" }, "Add")) : null;
    const isDirty = dirty(name);
    return el("section", { class: "aiwb-proxy__section" },
      el("div", { class: "aiwb-proxy__section-head" },
        el("h2", {}, kind === "routes" ? "Sites" : "CLI backend proxy"),
        el("span", { class: "aiwb-proxy__hint" }, el("code", {}, name), ` · from ${editor.source}`)),
      kind === "routes"
        ? hint("Which sites (and their subdomains) go through a proxy and which connect directly; the most specific site wins, the * rule covers the rest. "
          + (siteProxies()
            ? "A site can use the default proxy, any listed proxy or direct. While the proxy is off, every site connects directly."
            : "This Gateway routes OpenClaw's own traffic through one proxy, so a site picks the default proxy or direct; to use another proxy for these sites, make it the default (or update the OpenClaw fork for per-site proxies)."))
        : hint("Proxy of CLI agent backend children (Claude CLI, Codex, Gemini CLI) per backend id: the Gateway proxy env, direct or any listed proxy. A backend without an entry follows the rule of its API host."),
      editor.error ? message("warn", `The stored value is invalid (${editor.error}); the fork ignores it. Saving replaces it.`) : null,
      editor.overriddenByEnvironment ? message("warn", "The process environment or ~/.openclaw/.env holds a different value, which wins over env.vars.") : null,
      changedOnServer ? message("warn", "The stored value changed since editing began; discard to load it.") : null,
      el("table", { class: "aiwb-proxy__table" },
        el("thead", {}, el("tr", {}, [kind === "routes" ? "Site" : "Backend", "Through", ""].map((h) => el("th", {}, h)))),
        el("tbody", {}, rows.length ? rows : el("tr", {}, el("td", { colspan: "3", class: "aiwb-proxy__hint" }, "No entries.")))),
      addForm,
      kind === "routes" ? el("label", { class: "aiwb-proxy__fallback" }, "Every other site (*): ",
        targetSelect(kind, draft.fallback, (t) => { draft.fallback = t; render(); }, { allowNone: true, label: "Target of every other host" })) : null,
      el("p", { class: "aiwb-proxy__hint" }, "Stored: ", el("code", {}, editor.raw || "(unset)"),
        isDirty ? [" · after save: ", el("code", {}, previewValue(kind, draft, nameOf) || "(unset)")] : null),
      canAdmin() ? el("div", { class: "aiwb-proxy__actions" },
        el("button", { type: "button", class: "btn", disabled: !isDirty && !changedOnServer, onclick: () => { drafts[name] = null; void refresh(); } }, "Discard changes"),
        el("button", { type: "button", class: "btn primary", disabled: !isDirty || saving || changedOnServer, onclick: () => save(name) }, "Save…")) : null);
  }

  function backendsEffective() {
    const b = data?.backends;
    if (!b) return null;
    const what = (e) => (e.effective === "direct" ? badge("direct", "info")
      : e.effective === "url" ? badge(e.profileId ? nameOf(e.profileId) || "own proxy" : "own proxy URL", "info")
      : e.effective === "proxy" ? badge("Gateway proxy", "ok")
      : badge("Gateway proxy env", "muted", "inherits HTTP(S)_PROXY of the Gateway: the default proxy when it is on"));
    const by = (e) => (e.by === "explicit" ? "entry below" : e.by === "route" ? `site rule for ${e.host}` : e.host ? `${e.host} (no active site rules)` : "default");
    return el("div", {},
      b.state === "invalid" ? message("warn", `The fork ignores ${BACKENDS}: ${b.reason}.`) : null,
      el("table", { class: "aiwb-proxy__table" },
        el("thead", {}, el("tr", {}, ["Backend", "In effect", "Decided by"].map((h) => el("th", {}, h)))),
        el("tbody", {}, b.effective.map((e) => el("tr", {}, el("td", {}, el("code", {}, e.id)), el("td", {}, what(e)), el("td", {}, by(e)))))),
      hint("Claude CLI agents load user settings, so proxy keys in Claude Code's settings.json (below) override what is set here."));
  }

  function result(r) {
    if (!r) return "—";
    if (r.skipped) return el("span", { class: "aiwb-proxy__hint" }, r.skipped);
    if (Number.isInteger(r.status)) return [badge(`HTTP ${r.status}`, r.status === 403 || r.status === 451 ? "warn" : "ok"), ` ${r.ms} ms`];
    const extra = r.proxyStatus ? ` ${r.proxyStatus}` : "";
    return [badge(`${ERRORS[r.error] || r.error}${extra}`, "danger", r.code), ` ${r.ms} ms`];
  }

  function checkSection() {
    if (!data) return null;
    const input = el("input", { type: "text", class: "aiwb-proxy__input aiwb-proxy__input--wide", value: extraHosts, disabled: !canAdmin(),
      placeholder: "more hosts, comma-separated (optional)", "aria-label": "More hosts to check",
      oninput: (event) => { extraHosts = event.target.value; } });
    const def = defaultProxy();
    const via = el("select", { "aria-label": "Check through", disabled: !canAdmin() || !proxies().length, onchange: () => { checkVia = via.value; } },
      el("option", { value: "", selected: !checkVia }, def ? `default proxy (${def.name})` : "default proxy (none)"),
      proxies().filter((p) => !p.default).map((p) => el("option", { value: p.id, selected: p.id === checkVia }, proxyLabel(p))));
    const viaName = check?.via ? check.via.name : "no proxy";
    // "Add to list" offers only make sense for the proxy the site rules use (the default one).
    const offers = Boolean(check?.via?.default);
    const rows = (check?.results || []).map((r) => el("tr", {},
      el("td", {}, el("code", {}, r.host), r.from === "default" ? null : badge(r.from === "routes" ? "listed" : "added", "muted")),
      el("td", {}, r.route),
      el("td", {}, result(r.direct)),
      el("td", {}, result(r.proxy)),
      el("td", {}, r.hint ? el("span", { class: `aiwb-proxy__hint-text tone-${r.hint.code === "add-to-proxy" || r.hint.code === "route-direct" ? "warn" : "muted"}` }, r.hint.text) : "",
        offers && r.hint?.code === "add-to-proxy" && canAdmin() && drafts[ROUTES]
          ? el("button", { type: "button", class: "btn btn--sm", onclick: () => addRoute(r.host, "proxy") }, "Add to sites") : null,
        offers && r.hint?.code === "route-direct" && canAdmin() && drafts[ROUTES]
          ? el("button", { type: "button", class: "btn btn--sm", onclick: () => addRoute(r.host, "direct") }, "List as direct") : null)));
    return el("section", { class: "aiwb-proxy__section" },
      el("div", { class: "aiwb-proxy__section-head" }, el("h2", {}, "Check"),
        check ? el("span", { class: "aiwb-proxy__hint" }, `Checked ${clock.format(new Date(check.checkedAt))} through ${viaName}`) : null),
      hint(`HTTPS HEAD to https://<host>/ directly (no proxy) and through the picked proxy (the default one unless you pick another, also while the proxy is off), 8 s timeout, for the listed sites and common providers (${(data.checkDefaults || []).join(", ")}). Any HTTP status means reachable; 403 or 451 may be a region block.`),
      canAdmin() ? el("form", { class: "aiwb-proxy__add", onsubmit: (event) => { event.preventDefault(); void runCheck(); } }, input,
        el("span", {}, "through"), via,
        el("button", { type: "submit", class: "btn primary", disabled: checking }, checking ? "Checking…" : "Check")) : null,
      checkError ? message("danger", checkError) : null,
      rows.length ? el("table", { class: "aiwb-proxy__table" },
        el("thead", {}, el("tr", {}, ["Host", "Rule now", "Direct", `Via ${viaName}`, "Hint"].map((h) => el("th", {}, h)))),
        el("tbody", {}, rows)) : null,
      rows.length ? hint(offers ? "“Add to sites” changes the Sites list above; save it to apply." : "Checked through a proxy other than the default: the site rules use the default proxy, so no rule changes are offered.") : null);
  }

  function claudeSection() {
    const c = data?.claudeCode;
    if (!c) return null;
    return el("section", { class: "aiwb-proxy__section" },
      el("h2", {}, "Claude Code"),
      hint("Claude Code's own proxy lives in the env block of ", el("code", {}, c.file),
        " (the installer key WORKBENCH_CLAUDE_CODE_PROXY writes it) and is not edited here: turning the proxy off or changing the default does not change it. Only whether each key is set is shown."),
      !c.found ? hint("The file does not exist.") : c.error ? message("warn", `The file is ${c.error}.`) : null,
      el("div", { class: "aiwb-proxy__keys" }, Object.entries(c.keys).map(([k, set]) =>
        el("span", {}, el("code", {}, k), set ? badge("set", "ok") : badge("not set", "muted")))),
      c.profileId ? hint(`HTTPS_PROXY there is ${nameOf(c.profileId) || "a listed proxy"}.`) : null);
  }

  function installerSection() {
    const i = data?.installer;
    if (!i?.rewritesRoutes) return null;
    return hint("The installer sets the proxy from WORKBENCH_PROXY_URL and WORKBENCH_PROXY_ROUTES (or WORKBENCH_PROXY_HOSTS) in ~/.openclaw/.env on each install. "
      + "Changing the default proxy, its address or the site rules here updates WORKBENCH_PROXY_URL and WORKBENCH_PROXY_ROUTES there too, so a reinstall keeps them "
      + "(WORKBENCH_PROXY_ROUTES wins over WORKBENCH_PROXY_HOSTS; a profile's ENV that sets WORKBENCH_PROXY_ROUTES would still win over .env). On/off, the proxy list and the CLI backend proxy are not touched by the installer.");
  }

  function render() {
    if (disposed) return;
    const parts = [header(), ...messages(),
      !data && !error ? hint("Loading…") : null,
      switchSection(), proxiesSection(), editorSection(ROUTES),
      data ? el("section", { class: "aiwb-proxy__section" }, el("h2", {}, "CLI backends in effect"), backendsEffective()) : null,
      editorSection(BACKENDS), checkSection(), claudeSection(), installerSection()];
    page.replaceChildren(...parts.flat().filter(Boolean));
  }

  const accessKey = () => `${Boolean(host.connection?.connected)}:${canAdmin()}`;
  let lastAccess = accessKey();
  const unsubscribe = host.subscribe?.(() => {
    const next = accessKey();
    if (disposed || next === lastAccess) return;
    const reconnected = host.connection?.connected && !lastAccess.startsWith("true");
    lastAccess = next;
    // After a Gateway restart (a proxy change) the connection comes back: load the new state.
    if (host.connection?.connected && (!data || reconnected)) void refresh();
    else render();
  });
  render();
  void refresh();
  return {
    update(next) {
      const wasPresented = ctx.presented;
      ctx = next;
      if (ctx.presented && !wasPresented && !dirty(ROUTES) && !dirty(BACKENDS)) void refresh();
    },
    dispose() {
      disposed = true;
      closeDialog();
      unsubscribe?.();
      page.remove();
      overlay.remove();
    },
  };
}

export default {
  id: PLUGIN_ID,
  activate(host) {
    const pages = [
      host.ui.registerPage({ id: PAGE_ID, label: "Proxy", mount: mountProxyPage }),
      host.ui.registerPage({ id: CHAT_FILES_PAGE_ID, label: "Chat files", mount: mountChatFilesPage }),
    ];
    return () => pages.forEach((dispose) => dispose?.());
  },
};

export { mountProxyPage };
