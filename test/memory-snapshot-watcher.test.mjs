import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { startMemorySnapshotWatcher } from "../shared-memory/memory-snapshot-watcher.js";
import { discoverMemoryRoots } from "../shared-memory/memory-snapshot.js";

function tempRepoWithShared() {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), "mem-watch-"));
  execFileSync("git", ["-C", repo, "init", "-q"]);
  execFileSync("git", ["-C", repo, "config", "user.email", "t@t"]);
  execFileSync("git", ["-C", repo, "config", "user.name", "t"]);
  const shared = path.join(repo, "shared");
  fs.mkdirSync(path.join(shared, "memory"), { recursive: true });
  fs.writeFileSync(path.join(repo, "seed"), "x");
  execFileSync("git", ["-C", repo, "add", "seed"]);
  execFileSync("git", ["-C", repo, "commit", "-q", "-m", "seed"]);
  return { repo, shared };
}
const show = (repo, rel) => execFileSync("git", ["-C", repo, "show", `HEAD:${rel}`], { encoding: "utf8" });
const log = (repo) => execFileSync("git", ["-C", repo, "log", "--oneline"], { encoding: "utf8" });

test("discoverMemoryRoots finds the shared folder and agent dirs with memory", () => {
  const { repo, shared } = tempRepoWithShared();
  fs.mkdirSync(path.join(repo, "main", "memory"), { recursive: true });
  fs.mkdirSync(path.join(repo, "projects", "demo", "memory"), { recursive: true });
  fs.mkdirSync(path.join(repo, "unrelated"), { recursive: true });
  const roots = discoverMemoryRoots(shared).sort();
  assert.ok(roots.includes(shared));
  assert.ok(roots.includes(path.join(repo, "main")));
  assert.ok(roots.includes(path.join(repo, "projects", "demo")));
  assert.ok(!roots.includes(path.join(repo, "unrelated")));
});

test("the watcher commits a memory change to git, so a later clobber leaves the original recoverable", async () => {
  const { repo, shared } = tempRepoWithShared();
  const file = path.join(shared, "memory", "gov-mail-yandex-only.md");
  const stop = startMemorySnapshotWatcher({ sharedDir: shared, debounceMs: 150, sweepMs: 60_000 });
  try {
    fs.writeFileSync(file, "ORIGINAL RULE: only yandex");
    await sleep(700); // fs.watch event + debounce + commit
    assert.match(show(repo, "shared/memory/gov-mail-yandex-only.md"), /ORIGINAL RULE/u, log(repo));

    // A later shell-style clobber: the prior version is already in history.
    fs.writeFileSync(file, "clobbered");
    await sleep(700);
    assert.match(show(repo, "shared/memory/gov-mail-yandex-only.md"), /clobbered/u);
    // The original is still recoverable from an earlier commit.
    const history = execFileSync(
      "git",
      ["-C", repo, "log", "-p", "--", "shared/memory/gov-mail-yandex-only.md"],
      { encoding: "utf8" },
    );
    assert.match(history, /ORIGINAL RULE/u);
  } finally {
    stop();
  }
});

test("the periodic sweep commits a change even if no fs.watch event is delivered", async () => {
  const { repo, shared } = tempRepoWithShared();
  const file = path.join(shared, "MEMORY.md");
  // Short sweep, very long debounce so only the sweep can trigger the commit.
  const stop = startMemorySnapshotWatcher({ sharedDir: shared, debounceMs: 10 * 60_000, sweepMs: 200 });
  try {
    fs.writeFileSync(file, "index v1");
    await sleep(600);
    assert.match(show(repo, "shared/MEMORY.md"), /index v1/u, log(repo));
  } finally {
    stop();
  }
});
