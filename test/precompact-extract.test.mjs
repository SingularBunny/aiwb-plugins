import { test } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";

const mod = () => import("../shared-memory/precompact-extract.js");

test("renderTranscript: pulls role+text from Claude Code JSONL, skips malformed lines", async () => {
  const { renderTranscript } = await mod();
  const jsonl = [
    JSON.stringify({ type: "user", message: { role: "user", content: "Как устроен порт?" } }),
    JSON.stringify({
      type: "assistant",
      message: { role: "assistant", content: [{ type: "text", text: "Порт 18789." }, { type: "tool_use", name: "x" }] },
    }),
    "{ not json",
    JSON.stringify({ type: "summary", summary: "irrelevant metadata" }),
  ].join("\n");
  const out = renderTranscript(jsonl);
  assert.match(out, /Как устроен порт\?/);
  assert.match(out, /Порт 18789\./);
  // roles are labelled so the extractor has context
  assert.match(out, /user/i);
  assert.match(out, /assistant/i);
  // tool_use blocks and unparseable lines do not crash it
  assert.doesNotMatch(out, /tool_use/);
});

test("parseArticles: extracts a JSON array of articles even with surrounding prose/fences", async () => {
  const { parseArticles } = await mod();
  const output = [
    "Here are the articles:",
    "```json",
    JSON.stringify([
      { slug: "gateway-port", title: "Порт шлюза", body: "# Порт шлюза\n\nШлюз слушает 18789." },
      { slug: "local-builds", title: "Локальные сборки", body: "Сборки форка локальные." },
    ]),
    "```",
  ].join("\n");
  const arts = parseArticles(output);
  assert.equal(arts.length, 2);
  assert.equal(arts[0].slug, "gateway-port");
  assert.match(arts[0].body, /18789/);
});

test("parseArticles: returns [] on garbage, and on the silent token", async () => {
  const { parseArticles } = await mod();
  assert.deepEqual(parseArticles("sorry, nothing to save"), []);
  assert.deepEqual(parseArticles("NOTHING_TO_SAVE"), []);
  assert.deepEqual(parseArticles(""), []);
});

test("writeArticlesCreateOnly: creates new files, never overwrites existing, mkdirs the inbox", async () => {
  const { writeArticlesCreateOnly } = await mod();
  const base = mkdtempSync(path.join(os.tmpdir(), "kb-inbox-"));
  const inbox = path.join(base, "inbox"); // does not exist yet
  mkdirSync(inbox, { recursive: true });
  writeFileSync(path.join(inbox, "existing.md"), "CURATED — do not touch");

  const res = writeArticlesCreateOnly(inbox, [
    { slug: "existing", title: "x", body: "OVERWRITE ATTEMPT" },
    { slug: "fresh-topic", title: "y", body: "# Fresh\n\nnew body" },
  ]);

  // existing protected
  assert.equal(readFileSync(path.join(inbox, "existing.md"), "utf8"), "CURATED — do not touch");
  assert.ok(res.skipped.includes("existing.md"));
  // new created
  assert.ok(existsSync(path.join(inbox, "fresh-topic.md")));
  assert.match(readFileSync(path.join(inbox, "fresh-topic.md"), "utf8"), /new body/);
  assert.ok(res.created.includes("fresh-topic.md"));
});

test("writeArticlesCreateOnly: slugs are confined to the inbox (no path escape)", async () => {
  const { writeArticlesCreateOnly } = await mod();
  const inbox = mkdtempSync(path.join(os.tmpdir(), "kb-inbox2-"));
  const res = writeArticlesCreateOnly(inbox, [
    { slug: "../escape", title: "x", body: "nope" },
    { slug: "a/b/nested", title: "y", body: "nested ok within inbox" },
  ]);
  // escape rejected, nothing written outside inbox
  assert.ok(!existsSync(path.join(inbox, "..", "escape.md")));
  assert.ok(res.skipped.some((s) => /escape/.test(s)) || res.rejected?.some((s) => /escape/.test(s)));
});

test("resolveInboxDir: reads the memory-core plugin config first (N29), falls back to legacy core path", async () => {
  const { resolveInboxDir } = await mod();
  // New plugin-config path present → used.
  const execNew = (_cmd, args) =>
    args[2] === "plugins.entries.memory-core.config.knowledgeArticle"
      ? JSON.stringify({ dir: "/srv/kb", inboxSubdir: "inbox", enabled: true })
      : (() => { throw new Error("unset"); })();
  assert.equal(resolveInboxDir(execNew), path.join("/srv/kb", "inbox"));
  // New path unset, legacy core path present → fallback keeps working.
  const execOld = (_cmd, args) =>
    args[2] === "agents.defaults.compaction.memoryFlush.knowledgeArticle"
      ? JSON.stringify({ dir: "/old/kb" })
      : (() => { throw new Error("unset"); })();
  assert.equal(resolveInboxDir(execOld), path.join("/old/kb", "inbox"));
  // Neither set → null (feature off).
  assert.equal(resolveInboxDir(() => { throw new Error("unset"); }), null);
});

test("buildExtractionPrompt: carries the N19 create-only spec and the target folder", async () => {
  const { buildExtractionPrompt } = await mod();
  const p = buildExtractionPrompt("user: hi\nassistant: hello", "/vault/inbox");
  assert.match(p, /self-contained|самодостаточн/i);
  assert.match(p, /JSON/);
  assert.match(p, /never (edit|overwrite|change)|только нов|new/i);
  // Research must be preserved explicitly: external sources (with URLs) and own investigations.
  assert.match(p, /research/i);
  assert.match(p, /source|URL/i);
  assert.match(p, /investigation|analys/i);
});
