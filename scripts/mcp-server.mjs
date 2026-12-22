#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  fetchLiveQuota,
  PROBE_GUARD_ENV,
  probeAgyVersion,
  resolveAgyBinary,
} from "./agy-quota.mjs";
import {
  acquireProbeLock,
  appendQuotaSample,
  buildDashboardSnapshot,
  exportQuotaCsv,
  formatSnapshotPlainText,
  getStorePaths,
  readActivityEvents,
  readQuotaSamples,
  releaseProbeLock,
  resolveDataDir,
} from "./store.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.resolve(__dirname, "..");
const UI_HTML_PATH = path.join(PLUGIN_ROOT, "ui", "dashboard.html");
const RESOURCE_URI = "ui://usage-dashboard/dashboard.html";
const RESOURCE_MIME_TYPE = "text/html;profile=mcp-app";
const AUTO_COOLDOWN_MS = 45_000;

function parseArgDataDir(argv) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--data-dir" && argv[i + 1]) return argv[i + 1];
    if (argv[i].startsWith("--data-dir=")) return argv[i].slice("--data-dir=".length);
  }
  return null;
}

const DATA_DIR = resolveDataDir(parseArgDataDir(process.argv.slice(2)));
const SERVER_INFO = { name: "usage-dashboard", version: "1.0.0" };

let inFlightProbe = null;
let lastProbeState = {
  tsMs: 0,
  cliVersion: null,
  planNote: null,
  error: null,
};

const TOOLS = [
  {
    name: "open_usage_dashboard",
    title: "用量儀表板",
    description:
      "Open the Antigravity quota and usage history dashboard showing 5-hour and weekly quota limits, reset countdowns, burn-rate forecasts, historical trends, and local activity statistics.",
    inputSchema: {
      type: "object",
      properties: {
        refresh: {
          type: "boolean",
          description:
            "When true, actively query `agy usage --json` before returning. Defaults to false so opening from the Plugins menu renders instantly from local cache and refreshes asynchronously.",
        },
        range: {
          type: "string",
          enum: ["5h", "24h", "7d", "30d", "all"],
          description: "Time range for history charts (default: 24h).",
        },
      },
      additionalProperties: false,
    },
    _meta: {
      ui: {
        resourceUri: RESOURCE_URI,
        visibility: ["model", "app"],
      },
      "com.google.antigravity/ui": {
        entrypoints: [
          { type: "global", title: "用量儀表板" },
          { type: "aux_pane", title: "用量儀表板" },
        ],
      },
    },
  },
  {
    name: "refresh_quota",
    title: "重新整理配額",
    description:
      "Query the local `agy` CLI (`agy usage --json`) to fetch live Antigravity model quotas, append a timestamped snapshot to local history, and return the refreshed dashboard data.",
    inputSchema: {
      type: "object",
      properties: {
        force: {
          type: "boolean",
          description: "Bypass the 45-second cooldown and force a live query.",
        },
        range: {
          type: "string",
          enum: ["5h", "24h", "7d", "30d", "all"],
          description: "Time range for returned history series (default: 24h).",
        },
      },
      additionalProperties: false,
    },
    _meta: {
      ui: {
        visibility: ["model", "app"],
      },
    },
  },
  {
    name: "get_usage_history",
    title: "讀取用量歷史資料",
    description:
      "Read cached quota history and local lifecycle hook activity for a selected time range without invoking `agy`.",
    inputSchema: {
      type: "object",
      properties: {
        range: {
          type: "string",
          enum: ["5h", "24h", "7d", "30d", "all"],
          description: "Time range to query (default: 24h).",
        },
      },
      additionalProperties: false,
    },
    _meta: {
      ui: {
        visibility: ["app"],
      },
    },
  },
  {
    name: "export_usage_data",
    title: "匯出用量紀錄",
    description: "Export stored quota samples as CSV or JSON text for the requested range.",
    inputSchema: {
      type: "object",
      properties: {
        format: {
          type: "string",
          enum: ["csv", "json"],
          description: "Output format (default: csv).",
        },
        range: {
          type: "string",
          enum: ["5h", "24h", "7d", "30d", "all"],
          description: "Time range to export (default: 30d).",
        },
      },
      additionalProperties: false,
    },
    _meta: {
      ui: {
        visibility: ["app"],
      },
    },
  },
  {
    name: "run_diagnostics",
    title: "環境診斷",
    description:
      "Run read-only diagnostics checking `agy` CLI availability, version, persistent data directory, stored sample counts, and hook event counts.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    _meta: {
      ui: {
        visibility: ["model", "app"],
      },
    },
  },
];

async function performLiveRefresh({ force = false } = {}) {
  const now = Date.now();
  if (!force && lastProbeState.tsMs && now - lastProbeState.tsMs < AUTO_COOLDOWN_MS) {
    return {
      ok: !lastProbeState.error,
      throttled: true,
      retryAfterSec: Math.ceil((AUTO_COOLDOWN_MS - (now - lastProbeState.tsMs)) / 1000),
      ...lastProbeState,
    };
  }

  if (inFlightProbe) {
    return inFlightProbe;
  }

  inFlightProbe = (async () => {
    const owner = `mcp-${process.pid}-${Date.now()}`;
    const lock = acquireProbeLock(DATA_DIR, owner);
    if (!lock.acquired) {
      return {
        ok: false,
        throttled: true,
        error: "另一個程序正在查詢 agy 配額，請稍候再試。",
      };
    }

    try {
      const result = await fetchLiveQuota();
      lastProbeState = {
        tsMs: Date.now(),
        cliVersion: result.cliVersion || lastProbeState.cliVersion,
        planNote: result.planNote || null,
        error: result.ok ? null : result.error,
      };
      if (result.ok && (result.buckets.length > 0 || result.planNote)) {
        appendQuotaSample(DATA_DIR, {
          ts: result.ts,
          source: "mcp-refresh",
          cliVersion: result.cliVersion,
          planNote: result.planNote,
          buckets: result.buckets,
        });
      }
      return result;
    } finally {
      releaseProbeLock(DATA_DIR, owner);
      inFlightProbe = null;
    }
  })();

  return inFlightProbe;
}

async function handleToolCall(name, args = {}) {
  const safeArgs = args && typeof args === "object" ? args : {};
  const range = ["5h", "24h", "7d", "30d", "all"].includes(safeArgs.range)
    ? safeArgs.range
    : "24h";

  if (name === "open_usage_dashboard") {
    if (safeArgs.refresh === true) {
      await performLiveRefresh({ force: true });
    }
    const snapshot = buildDashboardSnapshot(DATA_DIR, {
      range,
      lastProbe: lastProbeState,
    });
    return {
      content: [{ type: "text", text: formatSnapshotPlainText(snapshot) }],
      structuredContent: snapshot,
    };
  }

  if (name === "refresh_quota") {
    const probe = await performLiveRefresh({ force: Boolean(safeArgs.force) });
    const snapshot = buildDashboardSnapshot(DATA_DIR, {
      range,
      lastProbe: lastProbeState,
    });
    const payload = {
      ...snapshot,
      refreshMeta: {
        ok: Boolean(probe.ok),
        throttled: Boolean(probe.throttled),
        retryAfterSec: probe.retryAfterSec || 0,
        commandUsed: probe.commandUsed || null,
        error: probe.ok ? null : probe.error || null,
      },
    };
    return {
      content: [{ type: "text", text: formatSnapshotPlainText(snapshot) }],
      structuredContent: payload,
    };
  }

  if (name === "get_usage_history") {
    const snapshot = buildDashboardSnapshot(DATA_DIR, {
      range,
      lastProbe: lastProbeState,
    });
    return {
      // App-only tool: include JSON in text fallback so views work even if structuredContent is omitted
      content: [{ type: "text", text: JSON.stringify(snapshot) }],
      structuredContent: snapshot,
    };
  }

  if (name === "export_usage_data") {
    const fmt = safeArgs.format === "json" ? "json" : "csv";
    const expRange = ["5h", "24h", "7d", "30d", "all"].includes(safeArgs.range)
      ? safeArgs.range
      : "30d";
    if (fmt === "json") {
      const snapshot = buildDashboardSnapshot(DATA_DIR, { range: expRange });
      const dataText = JSON.stringify(snapshot, null, 2);
      return {
        content: [{ type: "text", text: dataText }],
        structuredContent: {
          format: "json",
          range: expRange,
          filename: `antigravity-usage-${expRange}.json`,
          content: dataText,
        },
      };
    }
    const csv = exportQuotaCsv(DATA_DIR, { range: expRange });
    return {
      content: [{ type: "text", text: csv }],
      structuredContent: {
        format: "csv",
        range: expRange,
        filename: `antigravity-usage-${expRange}.csv`,
        content: csv,
      },
    };
  }

  if (name === "run_diagnostics") {
    const binary = resolveAgyBinary();
    const ver = binary ? await probeAgyVersion(binary) : { version: null, raw: null, error: "not_found" };
    const paths = getStorePaths(DATA_DIR);
    const samples = readQuotaSamples(DATA_DIR);
    const events = readActivityEvents(DATA_DIR);

    let writable = false;
    try {
      fs.accessSync(DATA_DIR, fs.constants.W_OK);
      writable = true;
    } catch {
      writable = false;
    }

    const diag = {
      platform: process.platform,
      nodeVersion: process.version,
      probeGuardActive: process.env[PROBE_GUARD_ENV] === "1",
      agyFound: Boolean(binary),
      agyVersion: ver.version?.raw || null,
      agyVersionRaw: ver.raw || null,
      agySupportsDirectUsage: Boolean(
        ver.version &&
          (ver.version.major > 1 ||
            (ver.version.major === 1 &&
              (ver.version.minor > 5 || (ver.version.minor === 5 && ver.version.patch >= 22)))),
      ),
      dataDirWritable: writable,
      quotaSamplesCount: samples.length,
      activityEventsCount: events.length,
      quotaFileExists: fs.existsSync(paths.quotaFile),
      activityFileExists: fs.existsSync(paths.activityFile),
      lastProbeError: lastProbeState.error || null,
      checkedAt: new Date().toISOString(),
    };

    const summary = [
      "Usage Dashboard 環境診斷",
      `- Node.js: ${diag.nodeVersion} (${diag.platform})`,
      `- agy CLI: ${diag.agyFound ? `已找到 (${diag.agyVersion || "版本未知"})` : "未找到，請安裝 Antigravity CLI 並執行 agy login"}`,
      `- 支援 agy usage --json: ${diag.agySupportsDirectUsage ? "是" : "否（將嘗試相容模式或建議升級至 v1.5.22+）"}`,
      `- 資料目錄可寫入: ${diag.dataDirWritable ? "是" : "否"}`,
      `- 已保存配額快照: ${diag.quotaSamplesCount} 筆`,
      `- 已記錄活動事件: ${diag.activityEventsCount} 筆`,
    ].join("\n");

    return {
      content: [{ type: "text", text: summary }],
      structuredContent: diag,
    };
  }

  throw { code: -32602, message: `Unknown tool: ${name}` };
}

function readDashboardHtml() {
  return fs.readFileSync(UI_HTML_PATH, "utf-8");
}

function sendMessage(msg) {
  try {
    process.stdout.write(JSON.stringify(msg) + "\n");
  } catch {
    process.exit(0);
  }
}

function sendResult(id, result) {
  sendMessage({ jsonrpc: "2.0", id, result });
}

function sendError(id, code, message, data) {
  const err = { code, message };
  if (data !== undefined) err.data = data;
  sendMessage({ jsonrpc: "2.0", id, error: err });
}

async function handleJsonRpcMessage(msg) {
  if (!msg || typeof msg !== "object") return;
  const { id, method, params } = msg;
  const isNotification = id === undefined || id === null;

  try {
    switch (method) {
      case "initialize": {
        const clientVersion =
          typeof params?.protocolVersion === "string" ? params.protocolVersion : "2025-11-25";
        sendResult(id, {
          protocolVersion: clientVersion,
          capabilities: {
            tools: { listChanged: false },
            resources: { subscribe: false, listChanged: false },
            extensions: {
              "io.modelcontextprotocol/ui": {
                mimeTypes: [RESOURCE_MIME_TYPE],
              },
            },
          },
          serverInfo: SERVER_INFO,
        });
        return;
      }

      case "notifications/initialized":
      case "notifications/cancelled":
      case "notifications/roots/list_changed":
        return;

      case "ping": {
        if (!isNotification) sendResult(id, {});
        return;
      }

      case "tools/list": {
        sendResult(id, { tools: TOOLS });
        return;
      }

      case "tools/call": {
        const toolName = params?.name;
        if (!toolName || typeof toolName !== "string") {
          sendError(id, -32602, "Missing tool name");
          return;
        }
        const result = await handleToolCall(toolName, params?.arguments);
        sendResult(id, result);
        return;
      }

      case "resources/list": {
        sendResult(id, {
          resources: [
            {
              uri: RESOURCE_URI,
              name: "Antigravity 用量儀表板",
              description: "互動式 Antigravity 模型配額、消耗速率預測與歷史紀錄介面。",
              mimeType: RESOURCE_MIME_TYPE,
              _meta: {
                ui: {
                  csp: {
                    connectDomains: [],
                    resourceDomains: [],
                  },
                  prefersBorder: false,
                },
              },
            },
          ],
        });
        return;
      }

      case "resources/templates/list": {
        sendResult(id, { resourceTemplates: [] });
        return;
      }

      case "resources/read": {
        const uri = params?.uri;
        if (uri !== RESOURCE_URI) {
          sendError(id, -32002, `Resource not found: ${uri}`);
          return;
        }
        const html = readDashboardHtml();
        sendResult(id, {
          contents: [
            {
              uri: RESOURCE_URI,
              mimeType: RESOURCE_MIME_TYPE,
              text: html,
              _meta: {
                ui: {
                  csp: {
                    connectDomains: [],
                    resourceDomains: [],
                  },
                  prefersBorder: false,
                },
              },
            },
          ],
        });
        return;
      }

      default: {
        if (!isNotification) {
          sendError(id, -32601, `Method not found: ${method}`);
        }
      }
    }
  } catch (err) {
    if (!isNotification) {
      const code = typeof err?.code === "number" ? err.code : -32603;
      const message = err?.message || "Internal server error";
      sendError(id, code, message);
    }
  }
}

/**
 * Framed stdio reader supporting standard newline-delimited JSON-RPC (MCP stdio)
 * and Content-Length framing as a fallback.
 */
let buffer = "";
process.stdin.setEncoding("utf-8");

process.stdin.on("data", (chunk) => {
  buffer += chunk;
  while (buffer.length > 0) {
    // Support optional Content-Length headers if a client sends LSP-style framing
    if (/^Content-Length:/i.test(buffer)) {
      const sepIdx = buffer.indexOf("\r\n\r\n");
      if (sepIdx === -1) break;
      const header = buffer.slice(0, sepIdx);
      const lenMatch = header.match(/Content-Length:\s*(\d+)/i);
      if (!lenMatch) {
        buffer = buffer.slice(sepIdx + 4);
        continue;
      }
      const len = Number(lenMatch[1]);
      const bodyStart = sepIdx + 4;
      if (Buffer.byteLength(buffer.slice(bodyStart), "utf-8") < len) break;
      const rawBuf = Buffer.from(buffer.slice(bodyStart), "utf-8");
      const bodyText = rawBuf.subarray(0, len).toString("utf-8");
      buffer = rawBuf.subarray(len).toString("utf-8");
      dispatchRawLine(bodyText);
      continue;
    }

    const nlIdx = buffer.indexOf("\n");
    if (nlIdx === -1) break;
    const line = buffer.slice(0, nlIdx).trim();
    buffer = buffer.slice(nlIdx + 1);
    if (line) dispatchRawLine(line);
  }
});

function dispatchRawLine(text) {
  let msg;
  try {
    msg = JSON.parse(text);
  } catch {
    return;
  }
  handleJsonRpcMessage(msg).catch((err) => {
    process.stderr.write(`[usage-dashboard] unhandled error: ${err?.message || err}\n`);
  });
}

process.stdin.on("end", () => process.exit(0));
process.stdin.on("close", () => process.exit(0));
process.stdout.on("error", () => process.exit(0));
process.on("SIGINT", () => process.exit(0));
process.on("SIGTERM", () => process.exit(0));
