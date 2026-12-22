#!/usr/bin/env node
import crypto from "node:crypto";
import { PROBE_GUARD_ENV } from "./agy-quota.mjs";
import { appendActivityEvent, resolveDataDir } from "./store.mjs";

/**
 * Fast, fail-open lifecycle hook logger for Antigravity hooks.json.
 * Never logs user prompts, tool arguments, tokens, or file contents.
 * Always writes valid protojson `{}` to stdout and exits 0.
 */
function finish() {
  try {
    process.stdout.write("{}\n");
  } catch {
    // Ignore EPIPE
  }
  process.exit(0);
}

// Never record synthetic probe runs triggered by `agy usage`
if (process.env[PROBE_GUARD_ENV] === "1") {
  finish();
}

function shortHash(value) {
  if (!value || typeof value !== "string") return null;
  return crypto.createHash("sha256").update(value).digest("hex").slice(0, 10);
}

let raw = "";
const safetyTimer = setTimeout(() => {
  processPayload(raw);
  finish();
}, 1500);
safetyTimer.unref();

process.stdin.setEncoding("utf-8");
process.stdin.on("data", (chunk) => {
  raw += chunk;
});
process.stdin.on("end", () => {
  clearTimeout(safetyTimer);
  processPayload(raw);
  finish();
});
process.stdin.on("error", () => {
  clearTimeout(safetyTimer);
  finish();
});

function processPayload(text) {
  if (!text || !text.trim()) return;
  try {
    const payload = JSON.parse(text);
    const eventName = payload.hookEventName || payload.hook_event_name || "unknown";
    const conv = shortHash(payload.conversationId || payload.conversation_id || "");
    const model = payload.modelName || payload.model_name || "auto";
    const tool = payload.toolCall?.name || payload.tool_call?.name || null;
    const err = Boolean(payload.error);
    const reason = payload.terminationReason || payload.termination_reason || null;

    const dataDir = resolveDataDir();
    appendActivityEvent(dataDir, {
      ts: new Date().toISOString(),
      event: eventName,
      conv,
      model,
      tool,
      err,
      reason,
    });
  } catch {
    // Fail open: never block agent execution
  }
}
