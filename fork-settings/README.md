# aiwb-fork-settings

Shows which OpenClaw fork settings are in effect in the Gateway and sets them. The fork reads its
limits, switches, utility-model cadence, restart wait and proxy routes from `OPENCLAW_*` environment variables when it uses
them; the `env.vars` config setting puts them into the Gateway process. Without the fork they change
nothing (`fork` in the answer is the sha256 of the installed fork package, or `null`).

The plugin also adds two Control UI pages: **Proxy** (see [Proxy page](#proxy-page)) and **Chat files**
(see [Chat files page](#chat-files-page)).

## Methods

| Method | Scope | Params | Does |
|---|---|---|---|
| `aiwb-fork-settings.effective` | `operator.read` | — | every setting: `kind`, `value`, `default`, `unit`/`min`/`max` for integers, `source` (`env.vars`, `environment`, `default`), `raw`, `invalid`, `outOfRange`, `configured` |
| `aiwb-fork-settings.set` | `operator.admin` | `{name, value}` or `{name, rules, revision}`; `dryRun` | checks the value and writes `env.vars.<name>` |
| `aiwb-fork-settings.unset` | `operator.admin` | `{name}`; `dryRun` | removes `env.vars.<name>`; the default applies again |
| `aiwb-fork-settings.proxy` | `operator.read` | — | Proxy page data: managed proxy, routes and CLI backend and model proxy as editable lists, the state of every consumer, installer proxy keys (booleans) |
| `aiwb-fork-settings.proxyCheck` | `operator.admin` | `{hosts?, via?}` | HTTPS HEAD to each host directly and through a listed proxy (`via`: its id; default: the default proxy) |
| `aiwb-fork-settings.proxyUse` | `operator.admin` | `{revision, enabled?, defaultId?, restart?}`; `dryRun` | turns every proxy consumer on/off, makes a listed proxy the default (`proxy.proxyUrl`), or only restarts the Gateway; `consumers` lists each result, `complete` is false when one failed |
| `aiwb-fork-settings.proxyConsumer` | `operator.admin` | `{revision, id: claude-code\|junie\|judge, target: default\|direct\|pool\|profile:<id>}`; `dryRun` | the proxy of one consumer, written to its own key; the Gateway restarts to apply it |
| `aiwb-fork-settings.proxyProfile` | `operator.admin` | `{revision, action: add\|update\|remove, id?, name?, url?}`; `dryRun` | the named proxy list: add, rename, change address (rules that use the proxy follow), remove (refused while in use) |
| `aiwb-fork-settings.chatFiles` | `operator.read` | — | Chat files page data: folders per scope with their check on disk, agents, what is in effect, installer key (boolean) |
| `aiwb-fork-settings.checkFolder` | `operator.admin` | `{path}` | checks one folder on the Gateway's disk: `ok`, `missing`, `not-dir`, `relative`, `root`, `home`, `separator` |

`dryRun: true` checks and answers as the write would (`stored`, `overriddenByEnvironment`) without
writing.

```bash
openclaw gateway call aiwb-fork-settings.effective --json
openclaw gateway call aiwb-fork-settings.set --params '{"name":"OPENCLAW_ACTIVITY_RECAP_MIN_INTERVAL_MS","value":600000}' --json
openclaw gateway call aiwb-fork-settings.unset --params '{"name":"OPENCLAW_ACTIVITY_RECAP_MIN_INTERVAL_MS"}' --json
```

- `invalid` — the fork ignores the text and uses the default (an integer that is not above zero, a
  flag word it does not know, a grant list with nothing valid).
- `outOfRange` — the fork uses the integer, but `set` would refuse it.
- `configured` — `env.vars` holds a different value than the process: the process environment or
  `~/.openclaw/.env` wins over `env.vars`. `set` reports the same case as `overriddenByEnvironment`.

`set` and `unset` write the config file through `api.runtime.config.mutateConfigFile` with
`afterWrite: auto`; the Gateway reloads `env.vars` and the fork reads the value on its next use.
No `OPENCLAW_PLUGIN_GATEWAY_METHODS` grant is needed: the plugin does not call `config.patch`, which
is `operator.admin` and beyond what a grant can reach.

## Settings

| Name | Kind | Default | Accepted by `set` |
|---|---|---|---|
| `OPENCLAW_WORKER_PENDING_TASKS` | int, tasks | 128 | 1..1000000 |
| `OPENCLAW_WORKER_PENDING_BYTES` | int, bytes | 268435456 | 1 MiB..16 GiB |
| `OPENCLAW_WORKER_HEAP_MB` | int, MB | 512 | 64..65536 |
| `OPENCLAW_CATALOG_CONTINUATION_MAX_ITEMS` | int, items | 200 | 1..50000 |
| `OPENCLAW_CATALOG_CONTINUATION_MAX_BYTES` | int, bytes | 524288 | 1 KiB..64 MiB |
| `OPENCLAW_CATALOG_IMPORT_OWNER` | flag | off | true/false |
| `OPENCLAW_MEMORY_INDEX_ON_START` | flag | off | true/false |
| `OPENCLAW_CLAUDE_CHROME` | flag | off | true/false |
| `OPENCLAW_CLAUDE_PROMPT_SUGGESTIONS` | flag | on (off only on `0`/`false`) | true/false |
| `OPENCLAW_MEDIA_MODEL_OVERRIDE` | flag | on (off only on `0`/`false`/`no`/`off`) | true/false |
| `OPENCLAW_SESSION_OBSERVER_MIN_INTERVAL_MS` | int, ms | 12000 | 1000..3600000 |
| `OPENCLAW_ACTIVITY_RECAP_MIN_INTERVAL_MS` | int, ms | 90000 | 1000..86400000 |
| `OPENCLAW_PLUGIN_GATEWAY_METHODS` | grants | none | `<plugin id>=<method>,…;…`, exact names |
| `OPENCLAW_RESTART_AGENT_RUN_WAIT_MS` | wait, ms | upstream | 300001..604800000 or `unlimited` |
| `OPENCLAW_PROXY_ROUTES` | routes | upstream (all through the proxy) | `<host>,<host>=<proxy\|direct\|URL>;*=<proxy\|direct\|URL>` |
| `OPENCLAW_CLI_BACKEND_PROXY` | backends | route of the backend's API host | `<backend id>=<proxy\|direct\|URL>;…` |
| `OPENCLAW_MODEL_PROXY` | models | CLI backend and site rules | `<provider>/<model>=<proxy\|direct\|URL>;<provider>/*=…` (fork feature `model-proxy`) |
| `OPENCLAW_CHAT_UPLOAD_MAX_MB` | int, MB | 0 (no limit) | 0..1048576, also on the Chat files page (fork feature `chat-upload`) |
| `OPENCLAW_LIMIT_CONTINUE` | flag | off | also on the Chat files page (fork feature `limit-continue`) |
| `OPENCLAW_ASSISTANT_MEDIA_ROOTS` | folders | none (upstream) | `*=<folder>:<folder>;<agent id>=<folder>` or `{"*": [...], "<agent id>": [...]}`; not `/` or the home folder |

`OPENCLAW_RESTART_AGENT_RUN_WAIT_MS` decides how long a Gateway restart required by a config change
waits for running agent turns. Unset (`value: null`, `upstream` in the log line) keeps upstream: after
5 minutes the restart is forced and the turns are aborted. Milliseconds above 300000 are the longest
total wait while turns run; `unlimited` waits until no turn runs. The fork ignores any other text
(`invalid`) and keeps upstream.

`OPENCLAW_PROXY_ROUTES` decides which destination hosts use the managed proxy (`proxy.proxyUrl`).
A host suffix matches the host and its subdomains, case-insensitively and on any port; `*` covers
every other host; the most specific suffix wins. A URL target equal to `proxy.proxyUrl` means `proxy`;
another URL sends those hosts through that proxy on a fork with per-site proxy URLs (the fork feature
`proxy-route-urls`; an older fork rejects such a rule set as a whole). While the managed proxy is off
(`proxy.enabled=false`) every host connects directly, URL targets included. Example:
`api.example.com,example.org=proxy;*=direct`. `OPENCLAW_CLI_BACKEND_PROXY` sets the proxy env
of CLI agent backend children per backend id (`claude-cli`, `google-gemini-cli`, …); a URL there may
be any proxy. The fork ignores a rule set it cannot parse as a whole (`invalid`) and routes upstream.
Both may hold proxy URLs with credentials: `set` stores them as given, while `effective`, the log
line and `set`/`unset` answers show every URL target as `<proxy URL>` (unparseable text as
`<invalid>`).

Flags are stored as `1`/`0`. The list, parsing and ranges live in `settings.js`; the fork's own
readers are named in each entry's `where`.

## Proxy page

A Control UI page (tab **Proxy**, `dist/control-ui/proxy.js`, hand-written, no build step). It needs
Custom plugin UI (`gateway.controlUi.experimental.customPlugins: true`; the ai-workbench installer turns
it on). Viewing needs `operator.read`; saving and the check need `operator.admin`.

The page follows the shape of browser proxy switchers (SwitchyOmega, FoxyProxy): an on/off switch and
the proxy in use at the top, a list of named proxies, and per-site / per-backend rules that pick one.

- **Proxy (switch)** — ON / OFF / PARTLY ON with **Turn on** / **Turn off** (`proxyUse`) for every consumer, the
  default proxy (`proxy.proxyUrl`) with **Use this proxy**, and a notice while a change waits for the restart.
  **Details** shows the address (`scheme://host:port`), `proxy.enabled`, whether the proxy is active in this
  Gateway process (`OPENCLAW_PROXY_ACTIVE`), the state of the site rules and the loopback mode.
- **Consumers** — each with its state now (a failed or still running one is never shown as off) and a proxy
  picker for Claude Code, Junie and the judge. What off does (on reverses it exactly; nothing is deleted):

  | Consumer | Off | Read |
  |---|---|---|
  | Gateway | `proxy.enabled: false` | at the Gateway start (it restarts by itself) |
  | Claude Code, Claude chats | `HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY`, `ALL_PROXY` (and lower case) in the `env` block of `settings.json` get a leading underscore; a file edited that way by hand counts as off | when a claude process starts |
  | CLI backends | `env.vars.OPENCLAW_CLI_BACKEND_PROXY` (or its `.env` line) is kept as `_OPENCLAW_CLI_BACKEND_PROXY` | on the next run; the switch restarts the Gateway |
  | Junie | the proxy variables of its command get a leading underscore; the pool wrapper gets `--no-proxy` | command: next session; `WORKBENCH_JUNIE_PROXY`: Gateway start |
  | Judge | `WORKBENCH_PROXY_ENABLED=0` | on each run |
  | Installer | `WORKBENCH_PROXY_ENABLED=0` | on each run |

  `settings.json` is edited as text (only those keys; formatting, mode and a symlink stay), refused on invalid JSON
  or a change since it was read, and written before the config write that restarts the Gateway. A change that no
  `proxy.*` key carries restarts the Gateway through `env.vars.AIWB_PROXY_CHANGED_AT`. A consumer on the default
  proxy follows a new default; one with an explicitly picked profile stays with it.
- **Proxy profiles** — every proxy by name with its `scheme://host:port`, a *password* mark when the address
  has credentials, and what uses it. **Add proxy** (name and address), **Edit** (rename; a new address
  is typed, never shown), **Make default**, **Remove** (only when nothing uses it). The list lives in
  `<state>/workbench/fork-settings-proxies.json` (mode 600). A proxy URL in use but not in the file
  (`proxy.proxyUrl`, `OPENCLAW_PROXY_URL`, a URL in a rule) is listed too; the first change stores all.
- **Sites** — `OPENCLAW_PROXY_ROUTES` as host suffixes with a target and the rule for every other site
  (`*`). A target is the default proxy (`proxy`), `direct` or, when the Gateway's fork announces per-site
  proxy URLs (`globalThis[Symbol.for("openclaw.fork.features")]` holds `proxy-route-urls`), any other
  listed proxy (written as its URL). On an older fork a site cannot pick a non-default proxy (that fork
  would reject the whole rule set): make that proxy the default instead. **Save…** shows the resulting
  value and writes it through `set` after confirmation. A CLI backend without its own entry follows the
  rule of its API host, a site proxy included.
- **Models** — a profile for each model (`OPENCLAW_MODEL_PROXY`): Provider default, the default proxy, direct or any
  profile, and the same per provider (`<provider>/*`). Models in use or with a choice are shown first, a search finds
  the rest of the Gateway's catalog. Needs the fork feature `model-proxy`; without it the section is disabled and
  writes are refused. With the fork feature `acp-model-proxy` the models of ACP agents (Junie) are listed under
  `acp:<agent>` (from the agent's newest session, so after its first chat); a model without a choice uses the agent's
  proxy under Consumers. An agent's first rule reaches a chat whose process already runs after a Gateway restart.
- **CLI backend proxy** — which proxy each CLI backend child gets now and `OPENCLAW_CLI_BACKEND_PROXY` as
  an editable list: the Gateway proxy env, `direct` or any listed proxy (written as its URL).
- **Check** — `proxyCheck` for the site hosts, hosts typed on the page and common provider hosts
  (`openrouter.ai`, `api.anthropic.com`, `api.openai.com`, `clawhub.ai`, `api.telegram.org`,
  `api.github.com`, `registry.npmjs.org`, `generativelanguage.googleapis.com`), directly and through the
  proxy picked next to **Check** (the default one unless another is picked; also while the proxy is off).

### When a change applies

- On/off and the default proxy or its address (`proxy.*`): a Gateway restart. With the default
  `gateway.reload.mode` (hybrid) the Gateway restarts by itself after the write, waiting for running agent
  turns as for any restart-requiring config change; with reload `off`, restart it yourself.
- A consumer picked on the page: a Gateway restart. Claude Code in a terminal: its next start.
- Site rules, model proxies and the CLI backend proxy (`env.vars`): without a restart, on the next connection or the
  next CLI backend run (fork hot env reload).
- The proxy list itself changes no config.

### Surviving a reinstall

The installer rewrites `proxy.proxyUrl` and `env.vars.OPENCLAW_PROXY_ROUTES` from `WORKBENCH_PROXY_URL`,
`WORKBENCH_PROXY_HOSTS` and `WORKBENCH_PROXY_ROUTES` in `~/.openclaw/.env` on each install. When that file
sets `WORKBENCH_PROXY_URL` or `WORKBENCH_PROXY_ROUTES`, every page change of the default proxy, its address
or the site rules also writes `WORKBENCH_PROXY_URL` and `WORKBENCH_PROXY_ROUTES` there (URL targets as
`proxy`, unset rules as `*=proxy`): only those lines change, other lines and the file mode stay, the file is
replaced by an atomic rename. `WORKBENCH_PROXY_ROUTES` wins over `WORKBENCH_PROXY_HOSTS` in the installer;
a profile `ENV` that sets `WORKBENCH_PROXY_ROUTES` still wins over `.env`. The answers name the keys
written (`installerEnv`), never values. `WORKBENCH_PROXY_ENABLED=0` (the switch)
keeps every consumer off on a reinstall; `WORKBENCH_CLAUDE_CODE_PROXY`, `WORKBENCH_JUNIE_PROXY` and
`WORKBENCH_JUDGE_PROXY` hold each consumer's choice (a URL or `direct`). `proxy.enabled`, the profiles,
`OPENCLAW_MODEL_PROXY` and `OPENCLAW_CLI_BACKEND_PROXY` are not installer keys and stay as they are.

### Editing without proxy URLs

`proxy` returns each list as `entries: [{key, target}]` (plus `fallback` for routes) and an opaque
`revision`. A URL target is returned as `profile:<id>` (a listed proxy; in routes the default proxy is
`proxy`), never as the URL; `url:<n>` (the n-th distinct URL of the stored value) is still accepted. `set` with `{name, rules: {entries, fallback}, revision}` builds the value: hosts sharing a
target share a rule, `*` comes last, `profile:<id>` and `url:<n>` are replaced by the URL on the Gateway. A
`revision` that no longer matches the stored value (`env.vars`, else the process environment) is
refused with `CONFLICT`. The revision is an HMAC with a per-process random key, so it reveals nothing
about the value.

```bash
openclaw gateway call aiwb-fork-settings.proxy --json
openclaw gateway call aiwb-fork-settings.set --json --params \
  '{"name":"OPENCLAW_PROXY_ROUTES","rules":{"entries":[{"key":"api.example.com","target":"proxy"},{"key":"example.org","target":"proxy"}],"fallback":"direct"},"revision":"<from proxy>","dryRun":true}'
```

### Check

For each host, `https://<host>/` gets an HTTPS `HEAD` directly and through a proxy (`via`, else the default), with an
8 s timeout, up to 6 hosts at a time and at most 40 hosts. One check runs at a time.

- Direct requests use an undici `Agent` of their own: no proxy, `HTTP(S)_PROXY` ignored, and an explicit
  dispatcher is not replaced by the Gateway's process-wide proxy routing.
- Proxied requests use an undici `ProxyAgent` to the picked proxy's URL, read on the Gateway (the CA of
  `proxy.tls.caFile` is trusted for the default proxy). Without a proxy URL only the direct path runs.
- undici comes from OpenClaw itself: a plugin linked from its folder has no `node_modules`.

Each path answers with the HTTP status (any status means reachable; `403`/`451` may be a region block)
or an error class: `timeout`, `refused`, `dns`, `reset`, `unreachable`, `tls`, `proxy` (the proxy
refused the tunnel, with its status), `error`; and the latency. The hint compares both with the
current route: `add-to-proxy` (blocked directly, works via proxy, routed direct), `proxy-needed` (the
same, already routed through the proxy), `route-direct` (works directly, fails via proxy, routed
through the proxy), `direct-only`, `unreachable`. **Add to list** on the page puts the host into the
routes list; it applies once saved.

## Chat files page

A Control UI page (tab **Chat files**, `dist/control-ui/chat-files.js`, registered by the same entry)
for the fork's `OPENCLAW_ASSISTANT_MEDIA_ROOTS`: folders whose files the chat previews and downloads,
any file type, in Full Access sessions. Outside them (and the session's own folders) the chat shows
only images; workspace-only, remote and cloud sessions are not affected, and agent tools keep their
own file access. Viewing needs `operator.read`; adding folders and saving need `operator.admin`.

- **All agents** — the `*` list, used by every agent's chats. Common folders (`~/Desktop`,
  `~/Downloads`, `~/Documents`) are offered when they exist.
- **Per agent** — pick an agent (from the config's agents) and edit its own list. A chat uses the
  `*` folders plus its agent's; another agent's folders stay closed to it.
- **Add** — the typed folder (absolute or `~/…`) is checked on the Gateway's disk with `checkFolder`
  first: it must exist, be a folder, and be neither `/` nor the home folder nor a folder containing
  it (by real path, so a symlink to the home folder is refused too).
- **Save…** — shows the resulting value and writes it through `set` after confirmation; empty lists
  remove the setting. `set` refuses `/`, the home folder and relative paths, and reports folders that
  do not exist (yet) as `problems` (OpenClaw skips them).
- **In effect now** — the real paths OpenClaw uses from the process value, per scope.
- **Installer notice** — when `~/.openclaw/.env` sets `WORKBENCH_CHAT_FILE_FOLDERS`, each install writes
  the setting again (from that key and the per-project `chatFileFolders` of the ai-workbench profile), so
  page edits last only until then unless those are updated too. `set`/`unset` report this as
  `installerNote`.

```bash
openclaw gateway call aiwb-fork-settings.chatFiles --json
openclaw gateway call aiwb-fork-settings.set --json --params \
  '{"name":"OPENCLAW_ASSISTANT_MEDIA_ROOTS","value":{"*":["~/Desktop","~/Downloads"],"reports":["/srv/shared"]},"dryRun":true}'
```
