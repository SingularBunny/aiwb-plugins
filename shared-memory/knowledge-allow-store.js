// N30: durable store of chats (sessionKeys) that chose "allow always" for knowledge-base writes.
// The approval runs inside the agent's per-turn worker; an in-memory Set there is forgotten when the
// turn ends, so "allow always" re-prompted every turn. Persisting to a file under the state dir lets
// any later turn/worker (and a Gateway restart) see the grant.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

function storePath() {
  const stateDir = process.env.OPENCLAW_STATE_DIR?.trim() || path.join(os.homedir(), ".openclaw");
  return path.join(stateDir, "workbench", "aiwb-memory-knowledge-allow.json");
}

/** SessionKeys granted "allow always"; [] when unset or unreadable. */
export function loadAllowedKnowledgeSessions() {
  try {
    const raw = JSON.parse(fs.readFileSync(storePath(), "utf8"));
    return Array.isArray(raw) ? raw.filter((s) => typeof s === "string") : [];
  } catch {
    return [];
  }
}

/** Live check — reads the store each time, so a grant from another turn's worker is seen at once. */
export function isKnowledgeSessionAllowed(sessionKey) {
  return typeof sessionKey === "string" && loadAllowedKnowledgeSessions().includes(sessionKey);
}

/** Persist a grant, merging with the current file so a concurrent worker's grant is not dropped. */
export function rememberAllowedKnowledgeSession(sessionKey) {
  if (!sessionKey || typeof sessionKey !== "string") return;
  try {
    const current = new Set(loadAllowedKnowledgeSessions());
    if (current.has(sessionKey)) return;
    current.add(sessionKey);
    const file = storePath();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify([...current]));
  } catch {
    // Best effort: a failed persist just means the chat may be asked again.
  }
}
