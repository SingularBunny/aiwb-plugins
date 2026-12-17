import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { snapshotMemoryBeforeWrite } from "../shared-memory/memory-snapshot.js";

function tempRepo() {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "mem-snap-"));
  execFileSync("git", ["-C", repo, "init", "-q"]);
  execFileSync("git", ["-C", repo, "config", "user.email", "t@t"]);
  execFileSync("git", ["-C", repo, "config", "user.name", "t"]);
  fs.writeFileSync(path.join(repo, "seed"), "x");
  execFileSync("git", ["-C", repo, "add", "seed"]);
  execFileSync("git", ["-C", repo, "commit", "-q", "-m", "seed"]);
  return repo;
}
const show = (repo, rel) => execFileSync("git", ["-C", repo, "show", `HEAD:${rel}`], { encoding: "utf8" });
const headCount = (repo) =>
  Number(execFileSync("git", ["-C", repo, "rev-list", "--count", "HEAD"], { encoding: "utf8" }).trim());

test("snapshot preserves an untracked memory file's content before a clobber (the incident)", () => {
  const repo = tempRepo();
  const root = path.join(repo, "shared");
  fs.mkdirSync(path.join(root, "memory"), { recursive: true });
  const file = path.join(root, "memory", "gov-mail-yandex-only.md");
  fs.writeFileSync(file, "ORIGINAL RULE: only yandex");

  const res = snapshotMemoryBeforeWrite({ roots: [root] });
  assert.equal(res[0].action, "committed");
  // The original content is now in history.
  assert.match(show(repo, "shared/memory/gov-mail-yandex-only.md"), /ORIGINAL RULE/u);

  // The agent then clobbers the file via a shell overwrite — the prior version is still recoverable.
  fs.writeFileSync(file, "clobbered");
  assert.match(show(repo, "shared/memory/gov-mail-yandex-only.md"), /ORIGINAL RULE/u);
});

test("a clean memory tree makes no commit", () => {
  const repo = tempRepo();
  const root = path.join(repo, "shared");
  fs.mkdirSync(path.join(root, "memory"), { recursive: true });
  fs.writeFileSync(path.join(root, "memory", "a.md"), "a");
  snapshotMemoryBeforeWrite({ roots: [root] }); // commits a.md
  const before = headCount(repo);
  const res = snapshotMemoryBeforeWrite({ roots: [root] }); // nothing dirty now
  assert.equal(res[0].action, "clean");
  assert.equal(headCount(repo), before);
});

test("non-git roots are skipped without throwing", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mem-nogit-"));
  fs.mkdirSync(path.join(dir, "memory"), { recursive: true });
  fs.writeFileSync(path.join(dir, "memory", "a.md"), "a");
  assert.deepEqual(snapshotMemoryBeforeWrite({ roots: [dir] }), []);
});

test("MEMORY.md changes are snapshotted too", () => {
  const repo = tempRepo();
  const root = path.join(repo, "main");
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, "MEMORY.md"), "index v1");
  const res = snapshotMemoryBeforeWrite({ roots: [root] });
  assert.equal(res[0].action, "committed");
  assert.match(show(repo, "main/MEMORY.md"), /index v1/u);
});
