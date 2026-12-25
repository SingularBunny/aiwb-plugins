// Automation chat for the OpenClaw Control UI (native plugin view, hand-written, no build step). In the chat of an
// automation (`agent:<agent>:cron:<job>`), and in any other chat that automations deliver into (jobs set up from it):
// - Run now / Run again in the chat header starts a job that delivers into the chat, like Automations → Run, after a
//   confirmation; with several jobs the button is "Run…" and asks which one.
// - The Runs side panel lists the latest runs of those jobs: the automation that owns the chat, jobs that target it
//   by session and jobs set up from it. A run opens in place in the host's run viewer (`cron.history`).
// - Runs opens by itself the first time a page shows an automation chat; in other chats it waits in the side panel menu.
// The jobs that deliver into a chat follow the same rule as the OpenClaw fork's own code did (run-history-chat.ts).
// Needs the fork's plugin points: `host.components.mountCronRun` and panels with `available`; without them the plugin
// adds nothing, so an older build keeps its own controls.

const PLUGIN_ID = "aiwb-automation-chat";
const PANEL_ID = "runs";
const RUNS_PER_JOB = 20;

const STRINGS = {
  en: {
    runs: "Runs",
    runNow: "Run now",
    runAgain: "Run again",
    runMenu: "Run…",
    pickJob: "Which automation should run now?",
    runConfirm: (name) => `Run ${name} now?`,
    runConfirmDetails: "It runs exactly as on schedule and may send messages to people (for example in Slack or Telegram).",
    run: "Run",
    cancel: "Cancel",
    started: (name) => `${name}: started.`,
    notStarted: (name, reason) => `${name}: not started (${reason}).`,
    running: "Running…",
    empty: "No runs yet.",
    loading: "Loading…",
    refresh: "Refresh",
    openInAutomations: "Open in Automations",
    nextRun: "Next run",
    status: { ok: "OK", error: "Error", skipped: "Skipped", running: "Running" },
  },
  ru: {
    runs: "Запуски",
    runNow: "Запустить сейчас",
    runAgain: "Запустить снова",
    runMenu: "Запустить…",
    pickJob: "Какую автоматизацию запустить сейчас?",
    runConfirm: (name) => `Запустить ${name} сейчас?`,
    runConfirmDetails: "Запуск пройдёт так же, как по расписанию, и может отправить сообщения людям (например, в Slack или Telegram).",
    run: "Запустить",
    cancel: "Отмена",
    started: (name) => `${name}: запущено.`,
    notStarted: (name, reason) => `${name}: не запущено (${reason}).`,
    running: "Идёт…",
    empty: "Запусков пока нет.",
    loading: "Загрузка…",
    refresh: "Обновить",
    openInAutomations: "Открыть в «Автоматизациях»",
    nextRun: "Следующий запуск",
    status: { ok: "Успешно", error: "Ошибка", skipped: "Пропущен", running: "Идёт" },
  },
};

const AUTOMATION_CHAT_KEY = /^agent:[^:]+:cron:([^:]+)(?::run:[^:]+)?$/i;

/** The job that owns an automation chat, or null for any other chat. */
export function automationChatJobId(sessionKey) {
  return AUTOMATION_CHAT_KEY.exec(String(sessionKey ?? "").trim())?.[1] ?? null;
}

const chatKey = (sessionKey) => String(sessionKey ?? "").trim().replace(/:run:[^:]+$/i, "").toLowerCase();

/**
 * A heartbeat (the agent's periodic look at its scratch checklist) wakes a chat but is not an automation of it: it
 * gets neither Run now nor a place in Runs there.
 */
export const isHeartbeatJob = (job) =>
  job?.payload?.skipIfScratchEmpty === true || /^heartbeat(?:-|$)/i.test(String(job?.name ?? ""));

/** Jobs whose runs land in this chat: its owner, jobs targeting it by session, jobs set up from it. Owner first. */
export function jobsDeliveringToChat(sessionKey, jobs) {
  const key = chatKey(sessionKey);
  const owner = automationChatJobId(key)?.toLowerCase();
  const target = `session:${key}`;
  const delivering = jobs.filter((job) =>
    String(job.id).toLowerCase() === owner || (!isHeartbeatJob(job) && (
      (typeof job.sessionTarget === "string" && job.sessionTarget.toLowerCase() === target) ||
      (job.sessionTarget === "current" && typeof job.sessionKey === "string" && chatKey(job.sessionKey) === key))));
  return delivering.toSorted((a, b) =>
    Number(String(b.id).toLowerCase() === owner) - Number(String(a.id).toLowerCase() === owner) ||
    jobName(a).localeCompare(jobName(b)));
}

export const jobName = (job) => String(job?.name ?? "").trim() || String(job?.id ?? "");
const lastRunFailed = (job) => (job?.state?.lastRunStatus ?? job?.state?.lastStatus) === "error";
const isRunning = (job) => typeof job?.state?.runningAtMs === "number";

/** Owner and other jobs' runs in one list, newest first. */
export function mergeRuns(pages) {
  const at = (entry) => entry.runAtMs ?? entry.ts ?? 0;
  return pages.flat().toSorted((a, b) => at(b) - at(a));
}

function el(tag, attrs, ...children) {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value === undefined || value === null || value === false) continue;
    if (key === "class") node.className = value;
    else if (key.startsWith("on")) node.addEventListener(key.slice(2), value);
    else if (key in node && typeof value !== "string") node[key] = value;
    else node.setAttribute(key, value === true ? "" : String(value));
  }
  for (const child of children.flat()) {
    if (child === undefined || child === null || child === false) continue;
    node.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return node;
}

/** One dialog at a time, under <body>; resolves what `finish` is called with. */
function openDialog(host, label, build) {
  return new Promise((resolve) => {
    const container = el("div", { class: "aiwb-automation-chat__host" });
    document.body.append(container);
    let handle = null;
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      handle?.dispose?.();
      container.remove();
      resolve(value);
    };
    const content = el("div", { class: "aiwb-automation-chat__dialog" });
    build(content, finish);
    handle = host.components.mountDialog(container, { label, content, onCancel: () => { finish(null); return true; } });
    content.querySelector("button.primary, button.danger")?.focus?.();
  });
}

/** The automation jobs of the Gateway, read once per chat state; `invalidate` re-renders the header after a read. */
function createJobs(host) {
  let jobs = null;
  let loading = null;
  async function load() {
    const rows = [];
    for (let page = 0, offset = 0; page < 5; page += 1) {
      const result = await host.request("cron.list", { includeDisabled: true, limit: 200, offset, sortBy: "name", sortDir: "asc" });
      rows.push(...(Array.isArray(result?.jobs) ? result.jobs : []));
      if (!result?.hasMore || result.nextOffset === null || result.nextOffset === undefined) break;
      offset = result.nextOffset;
    }
    return rows;
  }
  return {
    forChat(sessionKey) {
      if (jobs === null && !loading) {
        loading = load().then((rows) => { jobs = rows; }, () => { jobs = []; }).finally(() => { loading = null; host.ui.invalidate(); });
      }
      return jobs ? jobsDeliveringToChat(sessionKey, jobs) : null;
    },
    async reload() {
      jobs = await load().catch(() => jobs ?? []);
      host.ui.invalidate();
      return jobs;
    },
    forget() { jobs = null; },
  };
}

async function runJob(host, s, jobs, job) {
  const name = jobName(job);
  const ok = await openDialog(host, s.runConfirm(name), (content, finish) => {
    content.append(
      el("p", { class: "aiwb-automation-chat__hint" }, s.runConfirmDetails),
      el("div", { class: "aiwb-automation-chat__actions" },
        el("button", { type: "button", class: "btn", onclick: () => finish(false) }, s.cancel),
        el("button", { type: "button", class: "btn primary", onclick: () => finish(true) }, s.run)));
  });
  if (!ok) return;
  try {
    const result = await host.request("cron.run", { id: job.id, mode: "force" });
    if (result && result.ran === false && result.reason) throw new Error(String(result.reason));
  } finally {
    await jobs.reload();
  }
}

function pickJob(host, s, list) {
  return openDialog(host, s.pickJob, (content, finish) => {
    content.append(
      el("div", { class: "aiwb-automation-chat__jobs" },
        list.map((job) => el("button", {
          type: "button",
          class: "btn aiwb-automation-chat__job",
          disabled: isRunning(job),
          onclick: () => finish(job),
        }, `${lastRunFailed(job) ? s.runAgain : s.runNow}: ${jobName(job)}${isRunning(job) ? ` (${s.running})` : ""}`))),
      el("div", { class: "aiwb-automation-chat__actions" },
        el("button", { type: "button", class: "btn", onclick: () => finish(null) }, s.cancel)));
  });
}

function runStatusKind(entry) {
  if (entry.status === "ok") return entry.completionStatus === "failed" ? "error" : "ok";
  return entry.status === "error" || entry.status === "skipped" ? entry.status : "unknown";
}

function statusText(s, entry) {
  if (entry.status === "ok") return entry.completionStatus === "failed" ? s.status.error : s.status.ok;
  return s.status[entry.status] ?? String(entry.status ?? "");
}

function formatTime(ms, locale) {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return "";
  return new Intl.DateTimeFormat(locale || undefined, { dateStyle: "medium", timeStyle: "short" }).format(new Date(ms));
}

/** Fork (N48): "Next run <date time>" for the owning job, or null when it is running, paused, or unscheduled. */
function nextRunText(job, locale, s) {
  if (!job || job.enabled === false) return null;
  if (typeof (job.state?.runningAtMs ?? job.runningAtMs) === "number") return null;
  const next = job.nextRunAtMs ?? job.state?.nextRunAtMs;
  if (typeof next !== "number" || !Number.isFinite(next)) return null;
  return `${s.nextRun} · ${formatTime(next, locale)}`;
}

function formatDuration(ms) {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) return "";
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}

/** The Runs panel of one chat. */
function mountRunsPanel(host, s, jobs, container, params) {
  let sessionKey = params.sessionKey;
  // The markup and classes of the OpenClaw fork's own Runs panel, so it looks as it did (automation-chat.css).
  const root = el("div", { class: "chat-automation-runs aiwb-automation-chat" });
  container.replaceChildren(root);
  let disposed = false;
  let viewer = null;
  let generation = 0;
  const closeViewer = () => { viewer?.dispose?.(); viewer = null; };

  async function load() {
    const current = ++generation;
    closeViewer();
    root.replaceChildren(el("p", { class: "chat-automation-runs__note", role: "status" }, s.loading));
    const list = jobsDeliveringToChat(sessionKey, (await jobs.reload()) ?? []);
    const pages = await Promise.all(list.map((job) =>
      host.request("cron.runs", { view: "summary", scope: "job", id: job.id, limit: RUNS_PER_JOB, sortDir: "desc" })
        .then((page) => page?.entries ?? [], () => [])));
    if (disposed || current !== generation) return;
    render(list, mergeRuns(pages));
  }

  function openRun(entry) {
    closeViewer();
    const view = el("div", { class: "chat-automation-runs__transcript" });
    root.replaceChildren(view);
    viewer = host.components.mountCronRun(view, {
      run: { jobId: entry.jobId, ...(entry.runId ? { runId: entry.runId } : {}), ...(typeof entry.runAtMs === "number" ? { runAtMs: entry.runAtMs } : {}) },
      onClose: () => void load(),
    });
  }

  // The same Run now / Run again / Run… as in the chat header, at the right of the panel header.
  function runButton(list) {
    if (!host.connection?.canAdmin || list.length === 0) return null;
    const single = list.length === 1 ? list[0] : null;
    const label = single ? (isRunning(single) ? s.running : lastRunFailed(single) ? s.runAgain : s.runNow) : s.runMenu;
    return el("button", {
      type: "button",
      class: "btn btn--sm chat-automation-run__button",
      disabled: Boolean(single && isRunning(single)),
      onclick: async () => {
        const job = single ?? await pickJob(host, s, list);
        if (!job) return;
        let failure = null;
        await runJob(host, s, jobs, job).catch((error) => { failure = error; });
        if (disposed) return;
        await load();
        if (failure && !disposed) {
          root.querySelector(".chat-automation-runs__header")?.after(
            el("p", { class: "chat-automation-runs__error", role: "alert" },
              s.notStarted(jobName(job), failure instanceof Error ? failure.message : String(failure))));
        }
      },
    }, label);
  }

  function render(list, runs) {
    const names = new Map(list.map((job) => [job.id, jobName(job)]));
    const several = list.length > 1;
    const owner = list[0];
    const href = owner ? `${host.basePath || ""}/automations?${new URLSearchParams({ job: owner.id })}` : null;
    const run = runButton(list);
    const nextRun = nextRunText(owner, host.locale, s);
    root.replaceChildren(
      el("header", { class: "chat-automation-runs__header" },
        el("span", { class: "chat-automation-runs__name", title: owner ? jobName(owner) : undefined }, owner ? jobName(owner) : s.runs),
        nextRun ? el("span", { class: "chat-automation-runs__next" }, nextRun) : null,
        href ? el("a", { class: "chat-automation-runs__open", href }, s.openInAutomations) : null,
        run ? el("span", { class: "chat-automation-run" }, run) : null),
      el("div", { class: "chat-automation-runs__list" },
        runs.length === 0
          ? el("p", { class: "chat-automation-runs__note", role: "status" }, s.empty)
          : el("ol", { class: "chat-automation-runs__runs" },
            runs.map((entry) => el("li", {},
              el("button", {
                type: "button",
                class: "chat-automation-runs__run",
                "data-run-status": runStatusKind(entry),
                disabled: !(entry.jobId && (entry.runId || typeof entry.runAtMs === "number")),
                onclick: () => openRun(entry),
              },
              several ? el("span", { class: "chat-automation-runs__job" }, names.get(entry.jobId) ?? entry.jobName ?? entry.jobId) : null,
              el("span", { class: "chat-automation-runs__run-line" },
                el("span", { class: "chat-automation-runs__time" }, formatTime(entry.runAtMs ?? entry.ts, host.locale)),
                el("span", { class: "chat-automation-runs__status" }, statusText(s, entry)),
                formatDuration(entry.durationMs) ? el("span", { class: "chat-automation-runs__duration" }, formatDuration(entry.durationMs)) : null),
              entry.error ? el("span", { class: "chat-automation-runs__run-error" }, String(entry.error).slice(0, 500)) : null))))));
  }

  // A finished run of any job refreshes the list (Gateway "cron" events).
  const stop = host.onEvent?.("cron", (payload) => {
    if (!viewer && (payload?.action === "finished" || payload?.status)) void load();
  });
  void load();
  return {
    // The same panel may follow another chat: list that chat's runs.
    update(next) {
      const key = next?.props?.sessionKey;
      if (key && key !== sessionKey) { sessionKey = key; void load(); }
    },
    dispose() { disposed = true; stop?.(); closeViewer(); container.replaceChildren(); },
  };
}

export default {
  id: PLUGIN_ID,
  activate(host) {
    // Only on a build with the plugin points this needs; an older fork keeps its own Run and Runs controls.
    if (typeof host.components?.mountCronRun !== "function") return;
    const s = String(host.locale || "").toLowerCase().startsWith("ru") ? STRINGS.ru : STRINGS.en;
    const jobs = createJobs(host);
    host.onEvent?.("cron", () => { jobs.forget(); host.ui.invalidate(); });

    // In an automation's own chat, as the fork's header did: Runs opens the panel, then Run now / Run again / Run….
    // Ordinary chats with jobs run them from the Runs panel only.
    const chatHeader = host.ui.placements?.includes("chat-header") === true;
    if (chatHeader) {
      // Contributions sort by key: "open-runs" keeps Runs before Run now, as the fork's header had them.
      host.ui.registerAction({
        id: "open-runs",
        label: s.runs,
        icon: "history",
        placement: "chat-header",
        resolve: (context) => (automationChatJobId(context.sessionKey) ? {} : { hidden: true }),
        run: (context) => host.ui.openPanel(PANEL_ID, { sessionKey: context.sessionKey }),
      });
    }
    host.ui.registerAction({
      id: "run-now",
      label: s.runNow,
      icon: "play",
      // The fork's chat header holds it like the built-in buttons there; elsewhere, upstream's header row.
      placement: chatHeader ? "chat-header" : "header",
      resolve: (context) => {
        if (!automationChatJobId(context.sessionKey) || !host.connection?.canAdmin) return { hidden: true };
        const list = jobs.forChat(context.sessionKey);
        if (!list || list.length === 0) return { hidden: true };
        if (list.length > 1) return { label: s.runMenu, icon: "play" };
        const job = list[0];
        if (isRunning(job)) return { label: s.running, icon: "play", disabled: true };
        return lastRunFailed(job) ? { label: s.runAgain, icon: "rotateCcw" } : { label: s.runNow, icon: "play" };
      },
      run: async (context) => {
        const list = jobs.forChat(context.sessionKey) ?? [];
        const job = list.length > 1 ? await pickJob(host, s, list) : list[0];
        if (job) await runJob(host, s, jobs, job);
      },
    });

    host.ui.registerPanel({
      id: PANEL_ID,
      label: s.runs,
      icon: "calendarClock",
      available: (session) =>
        Boolean(host.connection?.canRead ?? true) &&
        (Boolean(automationChatJobId(session.sessionKey)) || (jobs.forChat(session.sessionKey)?.length ?? 0) > 0),
      mount: (container, view) => mountRunsPanel(host, s, jobs, container, view.props),
    });

    // Runs opens by itself the first time this page shows an automation chat; closing it is respected until reload.
    const opened = new Set();
    const openOnce = () => {
      const key = host.sessions.selectedKey;
      if (!automationChatJobId(key) || opened.has(key)) return;
      opened.add(key);
      queueMicrotask(() => host.ui.openPanel(PANEL_ID, { sessionKey: key }));
    };
    host.subscribe?.(openOnce);
    openOnce();
  },
};
