// Shared memory for all agents, as in Claude Desktop. In OpenClaw each agent has its own memory: only it
// reads its MEMORY.md and USER.md, and "remember" in a project chat writes only there. On every turn of
// any agent the plugin puts the shared USER.md (about the user) and the shared memory index MEMORY.md
// into the context, along with where to add to this memory. The facts themselves (memory/*.md) are found
// by memory search: the folder is listed in memory.search.extraPaths.
//
// It also names each agent's knowledge base folders (notes it searches and may write to), for all agents and per agent.
//
// Config: plugins.entries.aiwb-memory.config = { dir: "<shared memory folder>", knowledge: { "*": [folders],
// "<agent id>": [folders] } }, either key optional; requires
// plugins.entries.aiwb-memory.hooks.allowPromptInjection = true.
// The folder is not an agent workspace: OpenClaw stops putting an agent's root MEMORY.md and USER.md
// into the context if anyone other than the agent edited them (OpenClaw docs concepts/memory-provenance.md).
import path from "node:path";

import { definePluginEntry } from "openclaw/plugin-sdk/plugin-entry";

import { promptAddition } from "./context.js";
import { agentKnowledgeDirs, knowledgeApproval } from "./knowledge-guard.js";
import { memoryRoots, memoryShellApproval, memoryOverwriteApproval } from "./memory-guard.js";
import { isKnowledgeSessionAllowed, rememberAllowedKnowledgeSession } from "./knowledge-allow-store.js";

export default definePluginEntry({
  id: "aiwb-memory",
  name: "Shared memory",
  description: "Shared memory for all agents, as in Claude Desktop",
  register(api) {
    const dir = api.pluginConfig?.dir;
    const knowledge = api.pluginConfig?.knowledge;
    const processCheckpoint = api.pluginConfig?.processCheckpoint;
    const shared = Boolean(dir && path.isAbsolute(dir));
    if (dir && !shared) api.logger?.warn?.("aiwb-memory: dir is not an absolute path; shared memory is not enabled");
    if (!shared && !knowledge && !processCheckpoint) {
      api.logger?.warn?.("aiwb-memory: neither dir, knowledge nor processCheckpoint is set; nothing to add");
      return;
    }
    // Files are read on every turn: shared memory edits take effect immediately, without reloading the plugin.
    api.on("before_prompt_build", (_event, ctx) =>
      promptAddition({ dir: shared ? dir : undefined, knowledge, knowledgeText: api.pluginConfig?.knowledgeText, processCheckpoint }, ctx));
    // The tool-call guard runs when there is anything to protect: the shared memory folder (dir) and/or the
    // agent's knowledge folders. Memory protection does not depend on `knowledge` being set.
    if (!shared && !knowledge) return;
    // Every file write inside the agent's knowledge folders waits for the user's approval in the chat; "allow always"
    // stops asking for that chat. The grant is kept in a file under the state dir (knowledge-allow-store.js),
    // not in memory, because the approval runs in the agent's per-turn worker: an in-memory Set there is lost
    // when the turn ends, so a later turn re-asked every time (N30). has() reads the store live, so a grant from
    // another turn's worker is seen at once; add() persists it.
    const allowedSessions = {
      has: (sessionKey) => isKnowledgeSessionAllowed(sessionKey),
      add: (sessionKey) => rememberAllowedKnowledgeSession(sessionKey),
    };
    api.on("before_tool_call", (event, ctx) => {
      const base = ctx?.cwd ?? ctx?.workspaceDir;
      const roots = memoryRoots({ dir: shared ? dir : undefined, base });
      const knowledgeDirs = agentKnowledgeDirs(knowledge, ctx?.agentId);
      // N37 P0a (best-effort): a shell (exec/bash) overwrite of memory/knowledge bypasses the read-before-write
      // guard, so where this hook fires it is surfaced for approval instead of running silently (the 17.12.2026
      // incident), steering the agent to Edit. Recoverability does NOT depend on this hook: the memory snapshot
      // watcher (aiwb-memory-snapshot.service, memory-snapshot-watcher.js) commits every memory change to git
      // regardless of how, or by which tool/model, the write was made.
      const shell = memoryShellApproval({ toolName: event.toolName, params: event.params, roots, knowledgeDirs, base });
      if (shell) return shell;
      // N37 P1: a Write that fully replaces an existing non-empty memory file asks for a loud approval and
      // steers to Edit (append) instead of a silent clobber. Creating a new file or an empty one passes through.
      const overwrite = memoryOverwriteApproval({ toolName: event.toolName, params: event.params, derivedPaths: event.derivedPaths, roots });
      if (overwrite) return overwrite;
      // Existing: write/edit/apply_patch into a knowledge folder waits for approval (memory write/edit stays
      // allowed — it is the safe path — and was just snapshotted above).
      return knowledgeApproval({
        toolName: event.toolName, params: event.params, derivedPaths: event.derivedPaths, agentId: ctx?.agentId,
        base, knowledge, allowedSessions, sessionKey: ctx?.sessionKey,
      });
    }, { matcher: ["write", "edit", "apply_patch", "exec", "bash"] });
  },
});
