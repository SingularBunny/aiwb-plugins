// N37: snapshot memory files before any write, so a clobber is always recoverable — the real fix for the
// 17.12.2026 incident, where a shell overwrite destroyed a shared-memory file that git had never recorded.
// Method-agnostic by design: it commits the CURRENT on-disk state of the memory paths before the mutating
// tool runs, so whatever the tool then does (Write/Edit/Bash, resolvable path or a `$VAR`-prefixed one) the
// prior content is already in history. Commits only when the paths are dirty, so a clean turn costs one
// `git status`. On a locked index (the chat-sync timer commits the same repo) it retries once, then falls
// back to a timestamped `.bak` copy — a snapshot always happens and a transient lock never blocks the tool.
import { execFileSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import path from "node:path";

/**
 * Discover the memory roots to snapshot from the shared memory folder. A root is a directory that holds
 * memory files (MEMORY.md / USER.md / a memory/ subtree): the shared folder itself, and the per-agent
 * working dirs beside it in the same repo (e.g. main/, projects/<agent>/). Bounded to one level plus
 * projects/* so it never walks the whole data repo (chat archives etc.).
 */
export function discoverMemoryRoots(sharedDir) {
  const roots = new Set();
  const hasMemory = (dir) =>
    existsSync(path.join(dir, "memory")) ||
    existsSync(path.join(dir, "MEMORY.md")) ||
    existsSync(path.join(dir, "USER.md"));
  const consider = (dir) => {
    try {
      if (existsSync(dir) && statSync(dir).isDirectory() && hasMemory(dir)) roots.add(path.resolve(dir));
    } catch {
      // Ignore unreadable entries.
    }
  };
  if (typeof sharedDir === "string" && sharedDir && path.isAbsolute(sharedDir)) {
    consider(sharedDir);
    const repo = repoToplevel(sharedDir);
    if (repo) {
      let children = [];
      try {
        children = readdirSync(repo, { withFileTypes: true });
      } catch {
        children = [];
      }
      for (const child of children) {
        if (!child.isDirectory() || child.name.startsWith(".")) continue;
        const childDir = path.join(repo, child.name);
        consider(childDir);
        if (child.name === "projects") {
          let agents = [];
          try {
            agents = readdirSync(childDir, { withFileTypes: true });
          } catch {
            agents = [];
          }
          for (const agent of agents) {
            if (agent.isDirectory() && !agent.name.startsWith(".")) consider(path.join(childDir, agent.name));
          }
        }
      }
    }
  }
  return [...roots];
}

const COMMIT_MESSAGE = "aiwb-memory: snapshot before write (N37)";

function git(repo, args, { allowFail = false } = {}) {
  try {
    return {
      ok: true,
      out: execFileSync("git", ["-C", repo, ...args], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      }).trim(),
    };
  } catch (error) {
    if (!allowFail) throw error;
    return { ok: false, error };
  }
}

function repoToplevel(dir) {
  const r = git(dir, ["rev-parse", "--show-toplevel"], { allowFail: true });
  return r.ok ? r.out : null;
}

/** The candidate memory paths of a root that currently exist: MEMORY.md, USER.md and the memory/ subtree. */
function existingMemoryPaths(root) {
  return [path.join(root, "MEMORY.md"), path.join(root, "USER.md"), path.join(root, "memory")].filter(
    (p) => existsSync(p),
  );
}

function dirtyPaths(repo, paths) {
  if (!paths.length) return [];
  const r = git(repo, ["status", "--porcelain", "--", ...paths], { allowFail: true });
  return r.ok && r.out ? paths : [];
}

function commitPaths(repo, paths) {
  const add = git(repo, ["add", "--", ...paths], { allowFail: true });
  if (!add.ok) return add;
  // Commit only the files actually staged under these paths: `git commit -- <pathspec>` errors when a
  // pathspec (e.g. an empty or unchanged memory/ dir) matches nothing staged, which would otherwise drop
  // the whole commit to the .bak fallback.
  const staged = git(repo, ["diff", "--cached", "--name-only", "--", ...paths], { allowFail: true });
  if (!staged.ok) return staged;
  const files = staged.out.split("\n").map((line) => line.trim()).filter(Boolean);
  if (!files.length) return { ok: true, out: "" };
  return git(repo, ["commit", "-q", "-m", COMMIT_MESSAGE, "--", ...files], { allowFail: true });
}

function isLockError(error) {
  return /index\.lock|Unable to create|another git process/iu.test(String(error?.message ?? error ?? ""));
}

/** Copy every file under the given paths to a sibling `.memory-snapshots/<timestamp>/` tree (last-resort). */
function bakFallback(repo, paths, nowMs) {
  const stamp = new Date(nowMs ?? Date.now()).toISOString().replace(/[:.]/gu, "-");
  const dest = path.join(repo, ".memory-snapshots", stamp);
  const copyInto = (src) => {
    const st = statSync(src, { throwIfNoEntry: false });
    if (!st) return;
    if (st.isDirectory()) {
      for (const name of readdirSync(src)) copyInto(path.join(src, name));
      return;
    }
    const rel = path.relative(repo, src);
    const target = path.join(dest, rel);
    mkdirSync(path.dirname(target), { recursive: true });
    copyFileSync(src, target);
  };
  for (const p of paths) copyInto(p);
  return dest;
}

/**
 * Snapshot the memory roots before a write. Never throws: a snapshot failure must not block the tool or
 * crash the turn. Returns a per-repo summary for logging and tests.
 */
export function snapshotMemoryBeforeWrite({ roots = [], nowMs, logger } = {}) {
  const byRepo = new Map();
  for (const root of roots) {
    const paths = existingMemoryPaths(root);
    if (!paths.length) continue;
    const repo = repoToplevel(root);
    if (!repo) continue; // non-git roots (e.g. an Obsidian vault) are versioned elsewhere.
    const list = byRepo.get(repo) ?? [];
    list.push(...paths);
    byRepo.set(repo, list);
  }
  const results = [];
  for (const [repo, paths] of byRepo) {
    try {
      const dirty = dirtyPaths(repo, [...new Set(paths)]);
      if (!dirty.length) {
        results.push({ repo, action: "clean" });
        continue;
      }
      let res = commitPaths(repo, dirty);
      if (!res.ok && isLockError(res.error)) res = commitPaths(repo, dirty); // one retry on a locked index
      if (res.ok) {
        results.push({ repo, action: "committed", paths: dirty });
      } else {
        const bak = bakFallback(repo, dirty, nowMs);
        logger?.warn?.(`aiwb-memory snapshot: git commit failed (${res.error?.message ?? res.error}); copied to ${bak}`);
        results.push({ repo, action: "bak", bak, paths: dirty });
      }
    } catch (error) {
      try {
        const bak = bakFallback(repo, [...new Set(paths)], nowMs);
        logger?.warn?.(`aiwb-memory snapshot: ${error?.message ?? error}; copied to ${bak}`);
        results.push({ repo, action: "bak", bak });
      } catch (bakError) {
        logger?.warn?.(`aiwb-memory snapshot failed and .bak fallback failed: ${bakError?.message ?? bakError}`);
        results.push({ repo, action: "failed" });
      }
    }
  }
  return results;
}
