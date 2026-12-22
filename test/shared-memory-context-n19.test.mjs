import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { knowledgeContext } from "../shared-memory/context.js";

// N19: before writing a note the agent must read the folder's writing rules, and the KB section
// names the folder's top-level notes (where those rules live) + demands self-contained, article-style notes.
test("N19: knowledgeContext lists top-level notes and tells the agent to read the folder's writing rules", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kb-n19-"));
  fs.writeFileSync(path.join(dir, "AGENTS.md"), "rules");
  fs.writeFileSync(path.join(dir, "Style.md"), "style");
  fs.writeFileSync(path.join(dir, "note.txt"), "ignored"); // non-md, excluded
  fs.mkdirSync(path.join(dir, "Engineering")); // subdir, excluded from top-level list

  const out = knowledgeContext({ "*": [dir] }, "demo-agent", {});
  assert.ok(out, "expected a knowledge section");
  assert.match(out, /Top-level notes:/);
  assert.ok(out.includes(path.join(dir, "AGENTS.md")), "AGENTS.md listed");
  assert.ok(out.includes(path.join(dir, "Style.md")), "Style.md listed");
  assert.ok(!out.includes("note.txt"), "non-md file excluded");
  assert.match(out, /read the folder's writing rules/);
  assert.match(out, /a note must be understood by a reader without this chat or a repository/);
});

test("N19: no 'Top-level notes' line when the folder has none, but the read-rules instruction stays", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kb-n19-empty-"));
  const out = knowledgeContext({ "*": [dir] }, "demo-agent", {});
  assert.ok(out);
  assert.ok(!out.includes("Top-level notes:"), "no listing when there are no top-level notes");
  assert.match(out, /read the folder's writing rules/);
});
