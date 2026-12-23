#!/usr/bin/env node
// Universal "extract knowledge before compaction" — claude-cli trigger (Claude Code PreCompact hook).
// The OpenClaw memory flush (fork, N23) handles non-CLI runtimes; this handles claude-cli, where Claude
// Code compacts itself. Both share one spec (self-contained N19 articles), one target (the knowledgeArticle
// inbox) and one rule (create-only — curated notes are never touched). Best-effort: it always exits 0 so it
// can never block or delay Claude Code's compaction beyond its own work.
//
// Wiring (settings.json → hooks.PreCompact): `node <this> ` receives the hook JSON on stdin
// (transcript_path, trigger, cwd). It renders the transcript, runs an extraction turn on the session's own
// Claude (subscription `claude -p`, no API key needed), and writes new articles into the inbox.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

/** Re-entrancy guard: the nested `claude -p` must not recurse into this hook. */
export const REENTRANCY_ENV = "AIWB_PRECOMPACT_EXTRACT";

/** Shared, canonical extraction spec — mirror of the OpenClaw flush prompt (keep in sync with the fork). */
export const KNOWLEDGE_ARTICLE_SPEC = [
  "You are extracting durable knowledge from a conversation transcript before its context is compacted.",
  "Capture only durable factual experience, outcomes, and decisions worth keeping for future sessions —",
  "not chit-chat, not transient state. Write each as a NEW, self-contained knowledge-base article that reads",
  "on its own without this chat (knowledge-base note style): a clear title, context, the fact/decision, and why.",
  "Explicitly include RESEARCH: every external source you consulted (articles, studies, standards, documentation,",
  "web pages) with its working source URL, and your own investigations or analyses and what they found — keep the",
  "link so each finding stays verifiable; a research finding saved without its source is not worth keeping.",
  "Behavioral rules and corrections do NOT belong here (they live in the agent's own memory).",
].join(" ");

/** Build the extraction prompt: the shared spec + the transcript + a strict JSON output contract. */
export function buildExtractionPrompt(conversationText, inboxDir) {
  return [
    KNOWLEDGE_ARTICLE_SPEC,
    "",
    `The articles will be CREATED as new files in ${inboxDir}; existing files there are never edited or`,
    "overwritten, so write genuinely new, self-contained notes only.",
    "",
    "Output ONLY a JSON array (no prose, no code fences) of objects:",
    '[{"slug":"kebab-case-topic","title":"...","body":"<full markdown article>"}]',
    `If nothing is worth saving, output exactly NOTHING_TO_SAVE.`,
    "",
    "--- TRANSCRIPT ---",
    conversationText,
  ].join("\n");
}

function textFromContent(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((b) => (b && typeof b === "object" && b.type === "text" && typeof b.text === "string" ? b.text : ""))
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

/** Render a Claude Code session JSONL into labelled conversation text; malformed lines are skipped. */
export function renderTranscript(jsonlText) {
  const lines = String(jsonlText ?? "").split("\n");
  const out = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue; // version-fragile internal format: skip anything unparseable
    }
    const role = obj?.message?.role ?? (obj?.type === "user" || obj?.type === "assistant" ? obj.type : undefined);
    if (role !== "user" && role !== "assistant") continue;
    const text = textFromContent(obj?.message?.content ?? obj?.content).trim();
    if (!text) continue;
    out.push(`${role}: ${text}`);
  }
  return out.join("\n\n");
}

/** Parse the model output into articles. Tolerates prose/fences; [] on garbage or the silent token. */
export function parseArticles(modelOutput) {
  const text = String(modelOutput ?? "").trim();
  if (!text || /NOTHING_TO_SAVE/.test(text)) return [];
  const candidates = [];
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) candidates.push(fence[1].trim());
  const start = text.indexOf("[");
  const end = text.lastIndexOf("]");
  if (start !== -1 && end > start) candidates.push(text.slice(start, end + 1));
  candidates.push(text);
  for (const c of candidates) {
    try {
      const parsed = JSON.parse(c);
      if (!Array.isArray(parsed)) continue;
      const arts = parsed
        .filter((a) => a && typeof a === "object" && typeof a.body === "string" && a.body.trim())
        .map((a) => ({
          slug: typeof a.slug === "string" && a.slug.trim() ? a.slug.trim() : "untitled",
          title: typeof a.title === "string" ? a.title : "",
          body: a.body,
        }));
      if (arts.length) return arts;
    } catch {
      /* try next candidate */
    }
  }
  return [];
}

/** Create-only write of articles into the inbox: never overwrites, never escapes the folder. */
export function writeArticlesCreateOnly(inboxDir, articles) {
  const created = [];
  const skipped = [];
  const rejected = [];
  mkdirSync(inboxDir, { recursive: true });
  const root = path.resolve(inboxDir);
  for (const art of articles ?? []) {
    const slug = String(art?.slug ?? "").replace(/\.md$/i, "");
    const rel = `${slug}.md`;
    const abs = path.resolve(root, rel);
    const within = path.relative(root, abs);
    if (within.startsWith("..") || path.isAbsolute(within)) {
      rejected.push(rel);
      continue;
    }
    if (existsSync(abs)) {
      skipped.push(within);
      continue;
    }
    mkdirSync(path.dirname(abs), { recursive: true });
    writeFileSync(abs, String(art?.body ?? ""), { flag: "wx" }); // wx = create-only, fail if exists (TOCTOU-safe)
    created.push(within);
  }
  return { created, skipped, rejected };
}

function expandHome(p) {
  if (p === "~") return os.homedir();
  if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));
  return p;
}

/** Resolve the knowledge-article inbox from the SAME OpenClaw config N23 uses; null when unset/off. */
export function resolveInboxDir(exec = (cmd, args) => execFileSync(cmd, args, { encoding: "utf8" })) {
  const override = process.env.AIWB_PRECOMPACT_INBOX;
  if (typeof override === "string" && override.trim()) return expandHome(override.trim());
  const get = (key) => {
    try {
      return JSON.parse(exec("openclaw", ["config", "get", key, "--json"]));
    } catch {
      return undefined;
    }
  };
  // N29: the knowledgeArticle config moved into the memory-core plugin's own config; read the
  // new path first and fall back to the legacy core path so un-migrated configs still work.
  const ka =
    get("plugins.entries.memory-core.config.knowledgeArticle") ??
    get("agents.defaults.compaction.memoryFlush.knowledgeArticle");
  const dir = typeof ka?.dir === "string" ? ka.dir.trim() : "";
  if (!dir || ka?.enabled === false) return null;
  const sub = typeof ka?.inboxSubdir === "string" && ka.inboxSubdir.trim() ? ka.inboxSubdir.trim() : "inbox";
  return path.join(expandHome(dir), sub);
}

async function readStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString("utf8");
}

/** The hook entry: best-effort, always exits 0. */
async function main() {
  try {
    if (process.env[REENTRANCY_ENV] === "1") return; // nested claude -p must not recurse
    const input = JSON.parse((await readStdin()) || "{}");
    const transcriptPath = input.transcript_path;
    if (!transcriptPath || !existsSync(transcriptPath)) return;
    const inboxDir = resolveInboxDir();
    if (!inboxDir) return; // feature off (no folder configured)
    const conversation = renderTranscript(readFileSync(transcriptPath, "utf8"));
    if (!conversation.trim()) return;
    const prompt = buildExtractionPrompt(conversation, inboxDir);
    const output = execFileSync("claude", ["-p"], {
      input: prompt,
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
      timeout: 600_000,
      env: { ...process.env, [REENTRANCY_ENV]: "1" },
    });
    const written = writeArticlesCreateOnly(inboxDir, parseArticles(output));
    if (written.created.length) {
      // stdout only steers the compaction summary (<=10k); name what was preserved.
      process.stdout.write(`Saved ${written.created.length} knowledge-base article(s) before compaction.`);
    }
  } catch {
    /* best-effort: never block compaction */
  }
  process.exit(0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main();
}
