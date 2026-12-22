#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  normalizeResetTime,
  parseAgyUsageOutput,
  parseSemver,
  redactDiagnosticText,
  semverGte,
} from "../scripts/agy-quota.mjs";
import {
  acquireProbeLock,
  appendActivityEvent,
  appendQuotaSample,
  buildDashboardSnapshot,
  computeBucketPrognosis,
  exportQuotaCsv,
  releaseProbeLock,
} from "../scripts/store.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, "..");

let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  PASS  ${name}`);
  } catch (err) {
    console.error(`  FAIL  ${name}`);
    console.error(err);
    process.exitCode = 1;
  }
}

console.log("Running Usage Dashboard plugin test suite...\n");

// 1. Plugin manifest & files validation
await test("plugin.json conforms to official Antigravity v1 schema rules", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, "plugin.json"), "utf-8"));
  const allowedKeys = new Set([
    "$schema",
    "name",
    "displayName",
    "description",
    "version",
    "disabled",
    "logo",
    "suggestedPrompts",
    "skills",
    "author",
    "homepage",
    "repository",
    "license",
    "keywords",
    "extensions",
  ]);
  for (const key of Object.keys(manifest)) {
    assert.ok(allowedKeys.has(key), `Unexpected key in plugin.json: ${key}`);
  }
  assert.match(manifest.name, /^[a-z0-9]+(-[a-z0-9]+)*$/);
  assert.ok(manifest.displayName && !/^(Antigravity|Gemini|Claude|Cursor)/i.test(manifest.displayName));
  assert.ok(!/(Plugin|MCP)$/i.test(manifest.displayName));
  assert.ok(Array.isArray(manifest.suggestedPrompts) && manifest.suggestedPrompts.length <= 3);
  assert.ok(fs.existsSync(path.join(PLUGIN_ROOT, manifest.logo)), "Logo asset must exist");
});

await test("mcp_config.json, hooks.json, sidecar.json, and SKILL.md are valid", () => {
  const mcp = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, "mcp_config.json"), "utf-8"));
  assert.equal(mcp.mcpServers.dashboard.command, "node");
  assert.ok(mcp.mcpServers.dashboard.args.includes("${PLUGIN_ROOT}/scripts/mcp-server.mjs"));
  assert.ok(mcp.mcpServers.dashboard.args.includes("${PLUGIN_DATA}"));

  const hooks = JSON.parse(fs.readFileSync(path.join(PLUGIN_ROOT, "hooks.json"), "utf-8"));
  const tracker = hooks["usage-activity-tracker"];
  assert.ok(Array.isArray(tracker.SessionStart));
  assert.ok(Array.isArray(tracker.PostInvocation));
  assert.ok(Array.isArray(tracker.PostToolUse) && tracker.PostToolUse[0].matcher === ".*");
  assert.ok(Array.isArray(tracker.Stop));

  const sidecar = JSON.parse(
    fs.readFileSync(path.join(PLUGIN_ROOT, "sidecars/quota-sampler/sidecar.json"), "utf-8"),
  );
  assert.equal(sidecar.builtin, "schedule");
  assert.ok(Array.isArray(sidecar.args) && sidecar.args[0].split(" ").length === 5);

  const skill = fs.readFileSync(path.join(PLUGIN_ROOT, "skills/usage-dashboard/SKILL.md"), "utf-8");
  assert.match(skill, /^---\n[\s\S]*name:\s*usage-dashboard[\s\S]*description:/);
});

// 2. agy-quota parser unit tests
await test("parseAgyUsageOutput parses plain-text agy usage rows including disabled", () => {
  const sample = [
    "Gemini Models Weekly Limit Remaining 0% 2026-12-28T23:37:20Z",
    "Gemini Models Five Hour Limit Remaining disabled",
    "Claude and GPT models Weekly Limit Remaining 99% 2026-12-29T16:42:17Z",
    "Claude and GPT models Five Hour Limit Remaining 97% 2026-12-22T08:42:17Z",
  ].join("\n");
  const res = parseAgyUsageOutput(sample);
  assert.equal(res.ok, true);
  assert.equal(res.buckets.length, 4);

  const gw = res.buckets.find((b) => b.group === "Gemini Models" && b.window === "weekly");
  assert.equal(gw.remainingFraction, 0);
  assert.equal(gw.status, "exhausted");
  assert.equal(gw.resetTime, "2026-12-28T23:37:20.000Z");

  const g5 = res.buckets.find((b) => b.group === "Gemini Models" && b.window === "5h");
  assert.equal(g5.disabled, true);
  assert.equal(g5.status, "disabled");

  const c5 = res.buckets.find((b) => b.group === "Claude & GPT Models" && b.window === "5h");
  assert.equal(c5.remainingFraction, 0.97);
});

await test("parseAgyUsageOutput parses structured JSON quota map and ignores sentinel timestamps", () => {
  const payload = JSON.stringify({
    plan_name: "Google AI Pro",
    quota: {
      "gemini-5h": { remaining_fraction: 0.867, reset_time: "2026-12-22T14:51:03Z" },
      "gemini-weekly": { remaining_fraction: 1.0, reset_time: "1970-01-01T00:00:00Z" },
      "claude-5h": { remaining_fraction: 1.0, reset_time: "0001-01-01T00:00:00Z" },
    },
    ai_credits: 42.5,
  });
  const res = parseAgyUsageOutput(payload);
  assert.equal(res.ok, true);
  assert.equal(res.planNote, "Google AI Pro");
  assert.equal(res.buckets.length, 4);
  assert.equal(res.buckets.find((b) => b.id === "gemini-weekly").resetTime, null);
  assert.equal(res.buckets.find((b) => b.id === "claude-5h").resetTime, null);
  assert.equal(res.buckets.find((b) => b.id === "ai-credits").remainingAmount, 42.5);
});

await test("parseAgyUsageOutput parses headless print-mode JSON envelope", () => {
  const envelope = JSON.stringify({
    status: "SUCCESS",
    response:
      "Gemini Models Five Hour Limit Remaining 74% 2026-12-22T09:00:00Z\nGemini Models Weekly Limit Remaining 61% 2026-12-28T00:00:00Z",
  });
  const res = parseAgyUsageOutput(envelope);
  assert.equal(res.ok, true);
  assert.equal(res.buckets.length, 2);
  assert.equal(res.buckets[0].remainingFraction, 0.74);
});

await test("parseAgyUsageOutput handles Workspace summary, API key errors, and redaction", () => {
  const ws = parseAgyUsageOutput("Gemini Teams Quota: Active shared quota");
  assert.equal(ws.ok, true);
  assert.match(ws.planNote, /Gemini Teams Quota/);

  const apiErr = parseAgyUsageOutput("", "agy usage is not available with a Gemini API key. Check Google AI Studio.");
  assert.equal(apiErr.ok, false);

  const redacted = redactDiagnosticText("Bearer ya29.supersecret123 user@example.com AIzaSyB12345678901234567890");
  assert.ok(!redacted.includes("supersecret"));
  assert.ok(!redacted.includes("user@example.com"));
  assert.ok(!redacted.includes("AIzaSyB"));

  assert.equal(normalizeResetTime("1970-01-01T00:00:00Z"), null);
  assert.equal(semverGte(parseSemver("agy v1.5.22"), { major: 1, minor: 5, patch: 22 }), true);
  assert.equal(semverGte(parseSemver("agy 1.5.21"), { major: 1, minor: 5, patch: 22 }), false);
});

// 3. Store & burn-rate prognosis tests
await test("computeBucketPrognosis detects reset boundary and computes post-reset burn rate", () => {
  const base = Date.parse("2026-12-22T00:00:00Z");
  const resetAt = new Date(base + 5 * 3600e3).toISOString();
  const points = [
    { ms: base - 2 * 3600e3, remainingFraction: 0.12, resetTime: new Date(base).toISOString() },
    // Reset occurred at `base`
    { ms: base, remainingFraction: 1.0, resetTime: resetAt },
    { ms: base + 30 * 60e3, remainingFraction: 0.85, resetTime: resetAt },
    { ms: base + 60 * 60e3, remainingFraction: 0.70, resetTime: resetAt },
  ];
  const bucket = {
    id: "gemini-5h",
    group: "Gemini Models",
    window: "5h",
    remainingFraction: 0.70,
    resetTime: resetAt,
    disabled: false,
  };
  const prog = computeBucketPrognosis(bucket, points, base + 60 * 60e3);
  assert.equal(prog.resetBoundaries.length, 1);
  assert.equal(prog.resetBoundaries[0], base);
  // 0.30 consumed in 1 hour -> 0.30/h; 0.70 remaining -> ~2.33h left < 4h until reset -> at_risk!
  assert.ok(Math.abs(prog.burnRatePerHour - 0.3) < 0.001);
  assert.equal(prog.prognosis, "at_risk");
});

await test("store persists samples/activity, handles locking, and exports CSV", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-usage-test-"));
  try {
    const now = Date.now();
    appendQuotaSample(tmpDir, {
      ts: new Date(now - 3600e3).toISOString(),
      buckets: [
        {
          id: "gemini-models-5h",
          group: "Gemini Models",
          window: "5h",
          windowLabel: "5 小時上限",
          remainingFraction: 0.9,
          remainingAmount: null,
          unit: "%",
          resetTime: new Date(now + 4 * 3600e3).toISOString(),
          disabled: false,
          status: "ok",
        },
      ],
    });
    appendQuotaSample(tmpDir, {
      ts: new Date(now).toISOString(),
      buckets: [
        {
          id: "gemini-models-5h",
          group: "Gemini Models",
          window: "5h",
          windowLabel: "5 小時上限",
          remainingFraction: 0.8,
          remainingAmount: null,
          unit: "%",
          resetTime: new Date(now + 4 * 3600e3).toISOString(),
          disabled: false,
          status: "ok",
        },
      ],
    });
    appendActivityEvent(tmpDir, {
      ts: new Date(now).toISOString(),
      event: "PostInvocation",
      conv: "abc123",
      model: "gemini-4-neon-high",
    });

    const snap = buildDashboardSnapshot(tmpDir, { range: "24h", nowMs: now });
    assert.equal(snap.hasQuotaData, true);
    assert.equal(snap.buckets[0].remainingPercent, 80);
    assert.equal(snap.buckets[0].burnRatePctPerHour, 10);
    assert.equal(snap.activity.invocations, 1);

    const csv = exportQuotaCsv(tmpDir, { range: "24h", nowMs: now });
    assert.match(csv, /^timestamp,bucket_id/);
    assert.match(csv, /"80\.00"/);

    const l1 = acquireProbeLock(tmpDir, "owner-1");
    assert.equal(l1.acquired, true);
    const l2 = acquireProbeLock(tmpDir, "owner-2");
    assert.equal(l2.acquired, false);
    releaseProbeLock(tmpDir, "owner-1");
    const l3 = acquireProbeLock(tmpDir, "owner-2");
    assert.equal(l3.acquired, true);
    releaseProbeLock(tmpDir, "owner-2");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// 4. hook-logger.mjs end-to-end subprocess test
await test("hook-logger.mjs emits strict {} JSON, logs sanitized metadata, and respects probe guard", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-hook-test-"));
  try {
    const stdinPayload = JSON.stringify({
      hookEventName: "PostToolUse",
      conversationId: "secret-conv-uuid-1234",
      modelName: "gemini-4-neon-high",
      lastUserInput: "MY_TOP_SECRET_PROMPT_NEVER_LOG",
      toolCall: { id: "t1", name: "run_command", args: { CommandLine: "echo TOP_SECRET_ARG" } },
    });

    const out = execFileSync(process.execPath, [path.join(PLUGIN_ROOT, "scripts/hook-logger.mjs")], {
      input: stdinPayload,
      encoding: "utf-8",
      env: { ...process.env, PLUGIN_DATA: tmpDir, AGY_USAGE_DASHBOARD_IN_PROBE: "" },
    });
    assert.deepEqual(JSON.parse(out.trim()), {});

    const logText = fs.readFileSync(path.join(tmpDir, "activity_events.jsonl"), "utf-8");
    assert.ok(!logText.includes("MY_TOP_SECRET_PROMPT_NEVER_LOG"), "Must never log user input");
    assert.ok(!logText.includes("TOP_SECRET_ARG"), "Must never log tool args");
    assert.ok(!logText.includes("secret-conv-uuid-1234"), "Must hash conversation ID");
    const row = JSON.parse(logText.trim());
    assert.equal(row.event, "PostToolUse");
    assert.equal(row.tool, "run_command");
    assert.equal(row.model, "gemini-4-neon-high");

    // Verify recursion guard skips logging
    const out2 = execFileSync(process.execPath, [path.join(PLUGIN_ROOT, "scripts/hook-logger.mjs")], {
      input: stdinPayload,
      encoding: "utf-8",
      env: { ...process.env, PLUGIN_DATA: tmpDir, AGY_USAGE_DASHBOARD_IN_PROBE: "1" },
    });
    assert.deepEqual(JSON.parse(out2.trim()), {});
    const lines = fs.readFileSync(path.join(tmpDir, "activity_events.jsonl"), "utf-8").trim().split("\n");
    assert.equal(lines.length, 1, "Probe guard must prevent logging");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// 5. MCP Server full stdio integration test (including stubbed agy CLI)
await test("mcp-server.mjs completes MCP + MCP Apps lifecycle and queries stub agy CLI safely", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "agy-mcp-test-"));
  const stubBin = path.join(tmpDir, "agy-stub");
  fs.writeFileSync(
    stubBin,
    `#!/usr/bin/env node
if (process.argv.includes("--version")) {
  console.log("agy v1.5.29");
  process.exit(0);
}
if (process.env.AGY_USAGE_DASHBOARD_IN_PROBE !== "1" || process.env.AGY_CLI_DISABLE_AUTO_UPDATE !== "true") {
  console.error("missing safety env vars");
  process.exit(2);
}
console.log(JSON.stringify({
  plan_name: "Google AI Pro",
  quota: {
    "gemini-5h": { remaining_fraction: 0.78, reset_time: "2026-12-23T05:00:00Z" },
    "gemini-weekly": { remaining_fraction: 0.64, reset_time: "2026-12-29T00:00:00Z" },
    "claude-5h": { remaining_fraction: 0.95, reset_time: "2026-12-23T06:00:00Z" }
  }
}));
`,
    { mode: 0o755 },
  );

  const child = spawn(
    process.execPath,
    [path.join(PLUGIN_ROOT, "scripts/mcp-server.mjs"), "--data-dir", tmpDir],
    {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, AGY_PATH: stubBin, AGY_USAGE_DASHBOARD_IN_PROBE: "" },
    },
  );

  let buf = "";
  const waiters = new Map();
  child.stdout.setEncoding("utf-8");
  child.stdout.on("data", (chunk) => {
    buf += chunk;
    let idx;
    while ((idx = buf.indexOf("\n")) !== -1) {
      const line = buf.slice(0, idx).trim();
      buf = buf.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && waiters.has(msg.id)) {
        waiters.get(msg.id)(msg);
        waiters.delete(msg.id);
      }
    }
  });

  let reqId = 1;
  function send(method, params) {
    const id = reqId++;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error(`Timeout waiting for ${method}`)), 5000);
      waiters.set(id, (msg) => {
        clearTimeout(t);
        resolve(msg);
      });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }

  try {
    // initialize
    const init = await send("initialize", {
      protocolVersion: "2025-11-25",
      capabilities: {
        extensions: {
          "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] },
          "com.google.antigravity/ui": { entrypoints: ["aux_pane", "global", "file"] },
        },
      },
      clientInfo: { name: "test-host", version: "1.0.0" },
    });
    assert.ok(init.result.capabilities.extensions["io.modelcontextprotocol/ui"]);

    // tools/list
    const toolsRes = await send("tools/list", {});
    const openTool = toolsRes.result.tools.find((t) => t.name === "open_usage_dashboard");
    assert.equal(openTool._meta.ui.resourceUri, "ui://usage-dashboard/dashboard.html");
    const entryTypes = openTool._meta["com.google.antigravity/ui"].entrypoints.map((e) => e.type);
    assert.deepEqual(entryTypes.sort(), ["aux_pane", "global"]);

    // resources/list & resources/read
    const resList = await send("resources/list", {});
    assert.equal(resList.result.resources[0].mimeType, "text/html;profile=mcp-app");
    const resRead = await send("resources/read", { uri: "ui://usage-dashboard/dashboard.html" });
    const html = resRead.result.contents[0].text;
    assert.match(html, /^<!DOCTYPE html>/i);
    assert.ok(!/https?:\/\//i.test(html), "MCP App UI must have zero external URLs for default-deny CSP");

    // refresh_quota with stub agy
    const refRes = await send("tools/call", {
      name: "refresh_quota",
      arguments: { force: true, range: "24h" },
    });
    assert.equal(refRes.result.structuredContent.hasQuotaData, true);
    assert.equal(refRes.result.structuredContent.buckets.length, 3);
    assert.equal(refRes.result.structuredContent.buckets[0].remainingPercent, 78);

    // open_usage_dashboard reads cached data immediately
    const openRes = await send("tools/call", { name: "open_usage_dashboard", arguments: {} });
    assert.equal(openRes.result.structuredContent.totalStoredSamples, 1);
    assert.match(openRes.result.content[0].text, /剩餘 78%/);

    // run_diagnostics
    const diagRes = await send("tools/call", { name: "run_diagnostics", arguments: {} });
    assert.equal(diagRes.result.structuredContent.agyFound, true);
    assert.equal(diagRes.result.structuredContent.agyVersion, "1.5.29");
    assert.equal(diagRes.result.structuredContent.agySupportsDirectUsage, true);
    assert.equal(diagRes.result.structuredContent.quotaSamplesCount, 1);

    // export_usage_data
    const expRes = await send("tools/call", {
      name: "export_usage_data",
      arguments: { format: "csv", range: "24h" },
    });
    assert.match(expRes.result.structuredContent.content, /"78\.00"/);

    // Graceful exit on stdin close
    const exitCode = await new Promise((resolve) => {
      child.once("exit", (code) => resolve(code));
      child.stdin.end();
    });
    assert.equal(exitCode, 0, "MCP server must exit cleanly with code 0 on stdin EOF");
  } finally {
    if (!child.killed) child.kill();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

console.log(`\nCompleted: ${passed} tests passed.`);
