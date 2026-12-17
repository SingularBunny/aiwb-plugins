// N37: protect memory files (shared and per-agent) from unguarded/destructive writes. Kept apart from the
// plugin so it is testable without the OpenClaw SDK. Two jobs:
//   - name the memory roots to protect (the shared folder + the agent's own cwd), and decide whether a path
//     is a memory file (MEMORY.md / USER.md at a root, or anything under <root>/memory/);
//   - detect when a SHELL command (exec/bash) writes into a protected path, so the plugin can surface it for
//     approval instead of letting it run silently — the incident on 17.12.2026 was `cat > $S/memory/…md <<EOF`,
//     which the write/edit approval never saw. The real recoverability guarantee is the snapshot
//     (memory-snapshot.js); this layer makes the write visible and steers the agent to Edit.
import { existsSync, statSync } from "node:fs";
import path from "node:path";

import { APPROVAL_DESCRIPTION_MAX, APPROVAL_TITLE_MAX, boundApprovalText } from "./knowledge-guard.js";

// before_tool_call matcher: ONLY canonical OpenClaw tool ids. The gateway's normalizePluginToolMatcher rejects
// non-canonical spellings and that failure drops the WHOLE hook — a stray "bash" here silently disabled every
// memory/knowledge approval (regression exposed by the e2e3e57 matcher validation, 17.12.2026). A shell call
// arrives canonicalised as "exec"; provider adapters project "bash"→"exec". Kept here (SDK-free) so a test guards it.
export const NON_CANONICAL_TOOL_IDS = ["bash", "exec_command", "apply-patch", "Write", "Edit", "agent"];
export const MEMORY_TOOL_MATCHER = ["write", "edit", "apply_patch", "exec"];

/**
 * True when every matcher entry is a canonical OpenClaw tool id. Mirrors the gateway's check
 * (normalizePluginToolMatcher): an entry is rejected when its lowercased form OR its trimmed form is in the
 * set — so "bash" is rejected (lowercase match) and "Write" is rejected (trimmed match), but plain "write" and
 * "edit" pass (the set holds the capitalised "Write"/"Edit", not the lowercase ones).
 */
export function matcherIsCanonical(matcher) {
  const bad = new Set(NON_CANONICAL_TOOL_IDS);
  return (
    Array.isArray(matcher) &&
    matcher.every(
      (t) => typeof t === "string" && !bad.has(t.trim().toLowerCase()) && !bad.has(t.trim()),
    )
  );
}

/** Default file probe for memoryOverwriteApproval: { exists, size } from the filesystem, or null on error. */
function defaultStatFile(abs) {
  try {
    if (!existsSync(abs)) return { exists: false, size: 0 };
    return { exists: true, size: statSync(abs).size };
  } catch {
    return null;
  }
}

/**
 * N37 P1: a `write` that fully replaces an EXISTING NON-EMPTY memory file loses whatever was there — the Write
 * tool overwrites the whole file, so even with read-before-write an agent can drop content it meant to keep
 * (the 17.12.2026 incident was a full clobber). Surface a loud approval that steers to Edit (append/modify)
 * instead. Creating a new file or overwriting an empty one carries no loss and passes silently. Only `write`:
 * edit/apply_patch are surgical, shell is covered by memoryShellApproval. statFile is injected for testing and
 * defaults to the filesystem. Returns undefined when nothing needs approval.
 */
export function memoryOverwriteApproval({ toolName, params, derivedPaths = [], roots = [], statFile = defaultStatFile }) {
  if (toolName !== "write") return undefined;
  const raw =
    params?.file_path ?? params?.path ?? params?.filePath ?? derivedPaths.find((p) => typeof p === "string" && p);
  if (typeof raw !== "string" || !raw) return undefined;
  const abs = path.resolve(stripQuotes(raw));
  if (!isMemoryPath(abs, roots)) return undefined;
  const info = statFile(abs);
  if (!info || !info.exists || !(info.size > 0)) return undefined;
  const name = path.basename(abs);
  const description = boundApprovalText(
    `A Write would REPLACE the whole existing memory file:\n${abs}\n\n` +
      "Write overwrites the entire file — anything not re-typed is lost. Prefer Edit to append or change the " +
      "specific lines. Allowing replaces the file as written.",
    APPROVAL_DESCRIPTION_MAX,
  );
  return {
    requireApproval: {
      title: boundApprovalText(`Memory: full overwrite of ${name}`, APPROVAL_TITLE_MAX),
      description,
      severity: "warning",
      timeoutMs: 600_000,
      allowedDecisions: ["allow-once", "deny"],
    },
  };
}

const stripQuotes = (s) => {
  const t = String(s ?? "").trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1);
  }
  return t;
};

const inside = (file, dir) => {
  const rel = path.relative(dir, file);
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
};

/** The memory roots to protect: the shared folder (dir) and the agent's own working dir (base). */
export function memoryRoots({ dir, base } = {}) {
  const roots = [];
  for (const root of [dir, base]) {
    if (typeof root === "string" && root && path.isAbsolute(root)) roots.push(path.resolve(root));
  }
  return [...new Set(roots)];
}

/** A resolved absolute path is a memory file when it is MEMORY.md/USER.md at a root or under <root>/memory/. */
export function isMemoryPath(file, roots) {
  if (typeof file !== "string" || !file) return false;
  const abs = path.resolve(file);
  return roots.some(
    (root) =>
      abs === path.join(root, "MEMORY.md") ||
      abs === path.join(root, "USER.md") ||
      inside(abs, path.join(root, "memory")),
  );
}

// Memory markers that survive shell-variable prefixes: `$S/memory/x.md`, `${H}/main/memory/y.md`, a bare
// `MEMORY.md`. A write target matching one of these is treated as protected even when it cannot be resolved,
// because the incident wrote through an unexpandable `$S` prefix.
const MEMORY_MARKER_RE = /(?:^|\/)memory\/[^/\s]/u;
const MEMORY_INDEX_RE = /(?:^|\/)(?:MEMORY|USER)\.md$/u;

/**
 * Whether a raw write-target token points at a protected path: a memory marker (var-proof), a path that
 * resolves inside a memory root or a knowledge folder, or one that literally contains a protected dir.
 */
export function targetIsProtected(rawTarget, { roots = [], knowledgeDirs = [], base } = {}) {
  const t = stripQuotes(rawTarget);
  if (!t) return false;
  if (MEMORY_MARKER_RE.test(t) || MEMORY_INDEX_RE.test(t)) return true;
  const protectedDirs = [
    ...roots.map((r) => path.join(r, "memory")),
    ...knowledgeDirs.filter((d) => typeof d === "string" && d).map((d) => path.resolve(d)),
  ];
  // Literal mention of a protected directory anywhere in the token (absolute paths with no variables).
  if (protectedDirs.some((d) => t === d || t.startsWith(`${d}/`) || t.includes(d))) return true;
  // Resolvable path (absolute, or relative to the agent cwd) landing inside a protected dir.
  if (!t.includes("$")) {
    const abs = path.isAbsolute(t) ? path.resolve(t) : base ? path.resolve(base, t) : null;
    if (abs && (isMemoryPath(abs, roots) || protectedDirs.some((d) => inside(abs, d) || abs === d))) {
      return true;
    }
  }
  return false;
}

// A shell separator ends a command's operand list. Used to bound `tee`/`cp`/`mv`/`sed`/`dd` argument scans.
const TOKEN = "(?:\"[^\"]*\"|'[^']*'|[^\\s;&|<>()]+)";

/**
 * Best-effort extraction of the files a shell command writes to. Covers the destructive patterns an agent
 * reaches for: redirects (`>`, `>>`, incl. `cat > f <<EOF` and `N> f`), `tee`, `sed -i`, `cp`/`mv`/`install`
 * destinations, `dd of=`, and `truncate`. Reads (`cat f`, `grep x f`) are not writes and are not returned.
 * Exotic constructs can slip through — the snapshot is the safety net, this is the visibility net.
 */
export function shellWriteTargets(command) {
  const cmd = String(command ?? "");
  const out = [];
  const push = (v) => {
    const t = stripQuotes(v);
    if (t && t !== "-") out.push(t);
  };
  // Redirects: `>f`, `>>f`, `1>f`, `2>f`; never `>&2`, `>(cmd)`.
  for (const m of cmd.matchAll(new RegExp(`(?:^|[\\s;&|(\`])(?:\\d+)?>>?(?![&(])\\s*(${TOKEN})`, "gu"))) {
    push(m[1]);
  }
  // tee [-a|--append] FILE...
  for (const m of cmd.matchAll(new RegExp(`\\btee\\b((?:\\s+(?:-a|--append|-i|--ignore-interrupts))*)\\s+((?:${TOKEN}\\s*)+)`, "gu"))) {
    for (const tok of m[2].trim().split(/\s+/u)) if (!tok.startsWith("-")) push(tok);
  }
  // sed -i … FILE…  (in-place edit): take the trailing operands of the sed segment.
  for (const m of cmd.matchAll(new RegExp(`\\bsed\\b((?:\\s+${TOKEN})*)`, "gu"))) {
    const args = (m[1].match(new RegExp(TOKEN, "gu")) ?? []);
    if (args.some((a) => a === "-i" || a.startsWith("-i") || a === "--in-place")) {
      // operands after the last flag/script: keep tokens that look like paths.
      for (const a of args) if (!a.startsWith("-") && (a.includes("/") || MEMORY_INDEX_RE.test(a))) push(a);
    }
  }
  // cp/mv/install SRC… DEST — the destination is the last operand.
  for (const m of cmd.matchAll(new RegExp(`\\b(?:cp|mv|install)\\b((?:\\s+${TOKEN})+)`, "gu"))) {
    const args = (m[1].match(new RegExp(TOKEN, "gu")) ?? []).filter((a) => !a.startsWith("-"));
    if (args.length >= 2) push(args[args.length - 1]);
  }
  // dd … of=FILE
  for (const m of cmd.matchAll(new RegExp(`\\bdd\\b[^;&|]*?\\bof=(${TOKEN})`, "gu"))) push(m[1]);
  // truncate … FILE…
  for (const m of cmd.matchAll(new RegExp(`\\btruncate\\b((?:\\s+${TOKEN})+)`, "gu"))) {
    for (const tok of (m[1].match(new RegExp(TOKEN, "gu")) ?? [])) {
      if (!tok.startsWith("-") && !/^-?\d+$/u.test(tok) && !/^(?:--size=|-s)/u.test(tok)) push(tok);
    }
  }
  return [...new Set(out)];
}

/** The protected paths a shell command writes to (empty when it writes nothing protected). */
export function shellWritesToProtected(command, context) {
  return shellWriteTargets(command).filter((t) => targetIsProtected(t, context));
}

/**
 * The before_tool_call decision for a shell (exec/bash) command that writes into protected memory/knowledge:
 * surface it for approval (allow-once / deny) instead of letting it run silently. No "allow always": a shell
 * overwrite bypasses the read-before-write guard, so each one is shown; the agent is steered to Edit.
 * Returns undefined when the command writes nothing protected.
 */
export function memoryShellApproval({ toolName, params, roots, knowledgeDirs, base }) {
  if (toolName !== "exec" && toolName !== "bash") return undefined;
  const command = params?.command ?? params?.cmd ?? params?.script;
  if (typeof command !== "string" || !command) return undefined;
  const targets = shellWritesToProtected(command, { roots, knowledgeDirs, base });
  if (!targets.length) return undefined;
  const one = targets.length === 1 ? path.basename(stripQuotes(targets[0])) : `${targets.length} files`;
  const description = boundApprovalText(
    `A shell command writes directly into protected memory/knowledge:\n${targets.join("\n")}\n\n` +
      "Prefer Edit — it reads the file first and lets you append, instead of overwriting it blind. " +
      "Allowing runs the command as written.\n\n" +
      command,
    APPROVAL_DESCRIPTION_MAX,
  );
  return {
    requireApproval: {
      title: boundApprovalText(`Memory: shell write to ${one}`, APPROVAL_TITLE_MAX),
      description,
      severity: "warning",
      timeoutMs: 600_000,
      allowedDecisions: ["allow-once", "deny"],
    },
  };
}
