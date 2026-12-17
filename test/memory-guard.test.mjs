import { test } from "node:test";
import assert from "node:assert/strict";
import {
  memoryRoots,
  isMemoryPath,
  memoryShellApproval,
  shellWriteTargets,
  shellWritesToProtected,
  targetIsProtected,
} from "../shared-memory/memory-guard.js";

const SHARED = "/home/user/PycharmProjects/ai-workbench-data/shared";
const BASE = "/home/user/PycharmProjects/ai-workbench-data/projects/demo";
const KB = "/home/user/Documents/Obsidian Sync";
const ctx = { roots: memoryRoots({ dir: SHARED, base: BASE }), knowledgeDirs: [KB], base: BASE };

test("memoryRoots keeps absolute shared + agent dirs, drops empties/relative", () => {
  assert.deepEqual(memoryRoots({ dir: SHARED, base: BASE }), [SHARED, BASE]);
  assert.deepEqual(memoryRoots({ dir: "", base: "relative/x" }), []);
});

test("isMemoryPath matches MEMORY.md/USER.md at a root and the memory subtree only", () => {
  const roots = memoryRoots({ dir: SHARED, base: BASE });
  assert.ok(isMemoryPath(`${SHARED}/MEMORY.md`, roots));
  assert.ok(isMemoryPath(`${SHARED}/memory/gov-mail-yandex-only.md`, roots));
  assert.ok(isMemoryPath(`${BASE}/memory/x.md`, roots));
  assert.ok(!isMemoryPath(`${SHARED}/notes/x.md`, roots));
  assert.ok(!isMemoryPath("/tmp/other/MEMORY.md", roots));
});

test("the incident command (cat > $S/memory/… <<EOF) is detected as a protected write", () => {
  const cmd = "cat > $S/memory/gov-mail-yandex-only.md <<'EOF'\nrule\nEOF";
  assert.deepEqual(shellWriteTargets(cmd), ["$S/memory/gov-mail-yandex-only.md"]);
  assert.deepEqual(shellWritesToProtected(cmd, ctx), ["$S/memory/gov-mail-yandex-only.md"]);
});

test("common destructive shell writes to memory are detected", () => {
  for (const cmd of [
    `echo x >> ${SHARED}/memory/a.md`,
    `tee ${BASE}/MEMORY.md`,
    `sed -i 's/a/b/' ${SHARED}/memory/a.md`,
    `mv /tmp/new.md ${SHARED}/MEMORY.md`,
    `cp /tmp/x ${BASE}/memory/x.md`,
    "printf '' > ${H}/main/memory/note.md",
    "truncate -s 0 $S/memory/a.md",
  ]) {
    assert.ok(shellWritesToProtected(cmd, ctx).length > 0, `should flag: ${cmd}`);
  }
});

test("shell writes to a knowledge (Obsidian) folder are detected too", () => {
  assert.ok(shellWritesToProtected(`echo x > "${KB}/note.md"`, ctx).length > 0);
});

test("reads and unrelated writes are NOT flagged", () => {
  for (const cmd of [
    `cat ${SHARED}/memory/a.md`,
    `grep rule ${SHARED}/memory/a.md`,
    "ls -la $S/memory/",
    "echo hi > /tmp/scratch.txt",
    `python script.py --out ${BASE}/build/out.json`,
    "git log -- shared/memory/a.md",
  ]) {
    assert.deepEqual(shellWritesToProtected(cmd, ctx), [], `should NOT flag: ${cmd}`);
  }
});

test("memoryShellApproval surfaces a shell write to memory (allow-once/deny, no allow-always)", () => {
  const d = memoryShellApproval({
    toolName: "exec",
    params: { command: "cat > $S/memory/gov-mail-yandex-only.md <<'EOF'\nx\nEOF" },
    roots: memoryRoots({ dir: SHARED, base: BASE }),
    knowledgeDirs: [KB],
    base: BASE,
  });
  assert.ok(d?.requireApproval, "expected an approval requirement");
  assert.deepEqual(d.requireApproval.allowedDecisions, ["allow-once", "deny"]);
  assert.ok(d.requireApproval.title.length <= 80);
  assert.ok(d.requireApproval.description.length <= 512);
  assert.match(d.requireApproval.description, /Prefer Edit/u);
});

test("memoryShellApproval is undefined for reads and for non-shell tools", () => {
  const roots = memoryRoots({ dir: SHARED, base: BASE });
  assert.equal(
    memoryShellApproval({ toolName: "exec", params: { command: `cat ${SHARED}/memory/a.md` }, roots, knowledgeDirs: [KB], base: BASE }),
    undefined,
  );
  assert.equal(
    memoryShellApproval({ toolName: "write", params: { path: `${SHARED}/memory/a.md`, content: "x" }, roots, knowledgeDirs: [KB], base: BASE }),
    undefined,
  );
});

test("targetIsProtected: var-prefixed memory markers and bare MEMORY.md", () => {
  assert.ok(targetIsProtected("$S/memory/a.md", ctx));
  assert.ok(targetIsProtected("${HOME}/projects/x/memory/a.md", ctx));
  assert.ok(targetIsProtected("MEMORY.md", ctx));
  assert.ok(!targetIsProtected("/tmp/scratch.txt", ctx));
  assert.ok(!targetIsProtected("build/out.json", ctx));
});

// N37 P1: a Write that fully replaces an EXISTING NON-EMPTY memory file is surfaced for loud approval,
// steering the agent to Edit (append) instead of overwriting. Creating a new file, or an empty one, is fine.
import { memoryOverwriteApproval } from "../shared-memory/memory-guard.js";

const OV = { roots: memoryRoots({ dir: SHARED, base: BASE }) };
const memFile = `${SHARED}/memory/gov-mail-yandex-only.md`;

test("memoryOverwriteApproval: write over an existing non-empty memory file asks for approval", () => {
  const r = memoryOverwriteApproval({
    toolName: "write", params: { file_path: memFile }, roots: OV.roots,
    statFile: (p) => (p === memFile ? { exists: true, size: 420 } : null),
  });
  assert.ok(r?.requireApproval, "approval required");
  assert.deepEqual(r.requireApproval.allowedDecisions, ["allow-once", "deny"]);
  assert.match(r.requireApproval.description, /Edit/);
});

test("memoryOverwriteApproval: creating a new memory file (does not exist) is allowed silently", () => {
  const r = memoryOverwriteApproval({
    toolName: "write", params: { file_path: `${SHARED}/memory/new-note.md` }, roots: OV.roots,
    statFile: () => ({ exists: false, size: 0 }),
  });
  assert.equal(r, undefined);
});

test("memoryOverwriteApproval: overwriting an empty memory file is allowed (no data to lose)", () => {
  const r = memoryOverwriteApproval({
    toolName: "write", params: { file_path: memFile }, roots: OV.roots,
    statFile: () => ({ exists: true, size: 0 }),
  });
  assert.equal(r, undefined);
});

test("memoryOverwriteApproval: non-memory file, or edit/apply_patch/exec, is not guarded here", () => {
  assert.equal(memoryOverwriteApproval({ toolName: "write", params: { file_path: `${BASE}/notes.txt` }, roots: OV.roots, statFile: () => ({ exists: true, size: 99 }) }), undefined);
  for (const tool of ["edit", "apply_patch", "exec", "bash"]) {
    assert.equal(memoryOverwriteApproval({ toolName: tool, params: { file_path: memFile }, roots: OV.roots, statFile: () => ({ exists: true, size: 99 }) }), undefined);
  }
});

test("memoryOverwriteApproval: target also read from derivedPaths when params has no file_path", () => {
  const r = memoryOverwriteApproval({
    toolName: "write", params: {}, derivedPaths: [memFile], roots: OV.roots,
    statFile: () => ({ exists: true, size: 420 }),
  });
  assert.ok(r?.requireApproval);
});

// Regression guard: the before_tool_call matcher must use ONLY canonical tool ids. A non-canonical entry
// (e.g. "bash") makes the gateway reject the matcher and silently drops the whole hook — every memory/knowledge
// approval went dead this way under the e2e3e57 validation (17.12.2026).
import { MEMORY_TOOL_MATCHER, NON_CANONICAL_TOOL_IDS, matcherIsCanonical } from "../shared-memory/memory-guard.js";

test("MEMORY_TOOL_MATCHER uses only canonical OpenClaw tool ids (no bash/Write/Edit/…)", () => {
  assert.ok(matcherIsCanonical(MEMORY_TOOL_MATCHER), "shipped matcher must be canonical");
  // The exact non-canonical spellings must not appear (case-sensitive): "bash" is rejected but "write" is fine.
  for (const bad of NON_CANONICAL_TOOL_IDS) {
    assert.ok(!MEMORY_TOOL_MATCHER.includes(bad), `matcher must not contain ${bad}`);
  }
  // Shell is covered via the canonical "exec"; write/edit/apply_patch present.
  for (const need of ["write", "edit", "apply_patch", "exec"]) assert.ok(MEMORY_TOOL_MATCHER.includes(need), `matcher needs ${need}`);
  // The guard catches a stray non-canonical entry.
  assert.equal(matcherIsCanonical(["write", "bash"]), false);
  assert.equal(matcherIsCanonical(["write", "exec"]), true);
});
