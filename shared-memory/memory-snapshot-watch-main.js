// N37 (reworked): standalone entrypoint for the memory snapshot watcher, run as a long-lived systemd user
// service (aiwb-memory-snapshot.service) — independent of the gateway's per-turn workers, so it watches the
// memory files once and survives gateway restarts. It reads the shared memory folder from the OpenClaw
// config, then commits any memory change to git (see memory-snapshot-watcher.js).
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { startMemorySnapshotWatcher } from "./memory-snapshot-watcher.js";

function readSharedDir() {
  // Allow an explicit override; otherwise read plugins.entries.aiwb-memory.config.dir from the config.
  if (process.env.AIWB_MEMORY_SHARED_DIR) return process.env.AIWB_MEMORY_SHARED_DIR;
  const stateDir = process.env.OPENCLAW_STATE_DIR || path.join(os.homedir(), ".openclaw");
  const configPath = process.env.OPENCLAW_CONFIG_PATH || path.join(stateDir, "openclaw.json");
  try {
    const cfg = JSON.parse(readFileSync(configPath, "utf8"));
    const dir = cfg?.plugins?.entries?.["aiwb-memory"]?.config?.dir;
    return typeof dir === "string" ? dir : undefined;
  } catch (error) {
    console.error(`aiwb-memory snapshot watcher: cannot read ${configPath}: ${error?.message ?? error}`);
    return undefined;
  }
}

const logger = {
  info: (m) => console.log(m),
  warn: (m) => console.warn(m),
};

const sharedDir = readSharedDir();
if (!sharedDir) {
  console.error("aiwb-memory snapshot watcher: no shared memory dir configured; nothing to watch. Exiting.");
  process.exit(0);
}

const stop = startMemorySnapshotWatcher({ sharedDir, logger });

for (const signal of ["SIGINT", "SIGTERM"]) {
  process.on(signal, () => {
    logger.info(`aiwb-memory snapshot watcher: ${signal}, stopping.`);
    stop();
    process.exit(0);
  });
}
