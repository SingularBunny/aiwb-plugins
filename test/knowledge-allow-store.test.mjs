import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// N30: "allow always" for knowledge-base writes must survive the per-turn worker it was granted in.
test("knowledge allow store: a grant persists and a fresh read (new worker) sees it", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kb-allow-"));
  process.env.OPENCLAW_STATE_DIR = dir;
  const { loadAllowedKnowledgeSessions, rememberAllowedKnowledgeSession, isKnowledgeSessionAllowed } =
    await import("../shared-memory/knowledge-allow-store.js");

  assert.deepEqual(loadAllowedKnowledgeSessions(), []);
  assert.ok(!isKnowledgeSessionAllowed("agent:main:c1"));

  rememberAllowedKnowledgeSession("agent:main:c1");
  // A later turn reads the store fresh and sees the grant; an un-granted chat still does not.
  assert.ok(isKnowledgeSessionAllowed("agent:main:c1"));
  assert.ok(!isKnowledgeSessionAllowed("agent:main:c2"));

  // A second grant merges, never dropping the first.
  rememberAllowedKnowledgeSession("agent:main:c2");
  assert.deepEqual(loadAllowedKnowledgeSessions().sort(), ["agent:main:c1", "agent:main:c2"]);

  // Non-string / empty keys are ignored.
  rememberAllowedKnowledgeSession("");
  rememberAllowedKnowledgeSession(undefined);
  assert.equal(loadAllowedKnowledgeSessions().length, 2);
});
