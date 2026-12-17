// N37 (reworked): a filesystem watchdog that commits memory files to git whenever they change — the real
// fix for the 17.12.2026 incident. It does NOT depend on intercepting a tool call: it reacts to the write
// itself, so a clobber is captured no matter how it was made (Write/Edit/Bash/python heredoc, any model,
// a foreground chat or a headless scheduled turn). Git then keeps every committed version forever, so the
// prior content of a clobbered file is always recoverable — the incident lost a file only because it was
// never committed before being overwritten.
//
// Two triggers, belt and suspenders: fs.watch for immediacy (commit shortly after a change settles), and a
// periodic sweep for completeness (fs.watch can miss or coalesce events, and new agent dirs appear between
// restarts). Both call the same commit-if-dirty snapshot, which only writes when something actually changed.
import { existsSync } from "node:fs";
import { watch } from "node:fs";
import path from "node:path";

import { discoverMemoryRoots, snapshotMemoryBeforeWrite } from "./memory-snapshot.js";

const DEFAULT_DEBOUNCE_MS = 1500;
const DEFAULT_SWEEP_MS = 60_000;

/**
 * Start watching the memory roots and committing changes to git. Returns a stop() function.
 * Never throws; a watch that cannot start is logged and the periodic sweep still runs.
 */
export function startMemorySnapshotWatcher({
  sharedDir,
  roots: explicitRoots,
  logger,
  debounceMs = DEFAULT_DEBOUNCE_MS,
  sweepMs = DEFAULT_SWEEP_MS,
} = {}) {
  const roots = explicitRoots ?? discoverMemoryRoots(sharedDir);
  const watchers = [];
  let debounce;
  let stopped = false;

  const commit = (reason) => {
    if (stopped) return;
    try {
      const results = snapshotMemoryBeforeWrite({ roots, logger });
      const committed = results.filter((r) => r.action === "committed" || r.action === "bak");
      if (committed.length) {
        logger?.info?.(`aiwb-memory snapshot (${reason}): ${committed.map((r) => r.action).join(",")}`);
      }
    } catch (error) {
      logger?.warn?.(`aiwb-memory snapshot watcher commit failed: ${error?.message ?? error}`);
    }
  };

  const scheduleCommit = () => {
    if (stopped) return;
    if (debounce) clearTimeout(debounce);
    debounce = setTimeout(() => commit("change"), debounceMs);
    if (typeof debounce.unref === "function") debounce.unref();
  };

  // Watch each root (for MEMORY.md / USER.md) and its memory/ subtree (recursive) for changes.
  for (const root of roots) {
    const targets = [root, path.join(root, "memory")].filter((dir) => existsSync(dir));
    for (const target of targets) {
      try {
        const recursive = path.basename(target) === "memory";
        const w = watch(target, { recursive, persistent: false }, () => scheduleCommit());
        w.on?.("error", (error) =>
          logger?.warn?.(`aiwb-memory watcher error on ${target}: ${error?.message ?? error}`),
        );
        watchers.push(w);
      } catch (error) {
        logger?.warn?.(`aiwb-memory watcher could not watch ${target}: ${error?.message ?? error}`);
      }
    }
  }

  // Periodic safety sweep: catches anything fs.watch missed and roots that appeared after start.
  // Left resident (not unref'd) so a standalone watcher process stays alive on the event loop.
  const sweep = setInterval(() => commit("sweep"), sweepMs);

  logger?.info?.(
    `aiwb-memory snapshot watcher started: ${roots.length} root(s), debounce ${debounceMs}ms, sweep ${sweepMs}ms`,
  );

  return function stop() {
    stopped = true;
    if (debounce) clearTimeout(debounce);
    clearInterval(sweep);
    for (const w of watchers) {
      try {
        w.close();
      } catch {
        // Already closed.
      }
    }
  };
}
