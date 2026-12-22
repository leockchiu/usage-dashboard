import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export const PROBE_GUARD_ENV = "AGY_USAGE_DASHBOARD_IN_PROBE";

/**
 * Redact sensitive patterns (tokens, emails, long secrets) from diagnostic strings.
 */
export function redactDiagnosticText(input) {
  if (!input || typeof input !== "string") return "";
  return input
    .replace(/Bearer\s+[A-Za-z0-9._\-+/=]+/gi, "Bearer [REDACTED]")
    .replace(/ya29\.[A-Za-z0-9._\-]+/g, "[REDACTED_TOKEN]")
    .replace(/AIza[0-9A-Za-z\-_]{20,}/g, "[REDACTED_API_KEY]")
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[REDACTED_EMAIL]")
    .replace(/(cookie|authorization|token|csrf|secret)\s*[:=]\s*\S+/gi, "$1=[REDACTED]")
    .trim()
    .slice(0, 500);
}

/**
 * Compare semver tuple [major, minor, patch] >= target.
 */
export function parseSemver(versionText) {
  if (!versionText || typeof versionText !== "string") return null;
  const match = versionText.match(/v?(\d+)\.(\d+)\.(\d+)/);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    raw: `${match[1]}.${match[2]}.${match[3]}`,
  };
}

export function semverGte(a, b) {
  if (!a || !b) return false;
  if (a.major !== b.major) return a.major > b.major;
  if (a.minor !== b.minor) return a.minor > b.minor;
  return a.patch >= b.patch;
}

/**
 * Locate the official `agy` binary without modifying user files.
 */
export function resolveAgyBinary() {
  const isWin = process.platform === "win32";
  const binName = isWin ? "agy.exe" : "agy";
  const candidates = [];

  if (process.env.AGY_PATH) {
    candidates.push(process.env.AGY_PATH);
  }

  const pathDirs = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    candidates.push(path.join(dir, binName));
  }

  const home = os.homedir();
  if (isWin) {
    const localAppData = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    candidates.push(
      path.join(localAppData, "agy", "bin", "agy.exe"),
      path.join(home, ".local", "bin", "agy.exe"),
      path.join(home, ".antigravity", "bin", "agy.exe"),
    );
  } else {
    candidates.push(
      path.join(home, ".local", "bin", "agy"),
      path.join(home, ".antigravity", "bin", "agy"),
      "/opt/homebrew/bin/agy",
      "/usr/local/bin/agy",
      "/usr/bin/agy",
    );
  }

  const seen = new Set();
  for (const candidate of candidates) {
    if (!candidate || seen.has(candidate)) continue;
    seen.add(candidate);
    try {
      const stat = fs.statSync(candidate);
      if (stat.isFile()) {
        if (!isWin) {
          fs.accessSync(candidate, fs.constants.X_OK);
        }
        return candidate;
      }
    } catch {
      // Try next candidate
    }
  }
  return null;
}

/**
 * Normalize sentinel timestamps (Go zero time 0001-01-01 or Unix epoch 0 1970-01-01) to null.
 */
export function normalizeResetTime(value) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number" && Number.isFinite(value)) {
    if (value <= 0) return null;
    // Heuristic: seconds vs milliseconds vs relative seconds
    if (value < 31536000) {
      // Relative countdown in seconds (< 1 year)
      return new Date(Date.now() + value * 1000).toISOString();
    }
    const ms = value > 1e12 ? value : value * 1000;
    const d = new Date(ms);
    return Number.isNaN(d.getTime()) || d.getUTCFullYear() < 2000 ? null : d.toISOString();
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed || /^none|n\/a|disabled|unknown|-$/i.test(trimmed)) return null;
    if (trimmed.startsWith("0001-01-01") || trimmed.startsWith("1970-01-01")) return null;
    const d = new Date(trimmed);
    if (!Number.isNaN(d.getTime()) && d.getUTCFullYear() >= 2000) {
      return d.toISOString();
    }
    // Parse relative strings like "3h 15m", "4d 21h", "45m"
    const relMs = parseRelativeDurationMs(trimmed);
    if (relMs !== null && relMs > 0) {
      return new Date(Date.now() + relMs).toISOString();
    }
  }
  return null;
}

export function parseRelativeDurationMs(str) {
  if (!str || typeof str !== "string") return null;
  const regex = /(\d+(?:\.\d+)?)\s*(w|d|h|hr|hrs|m|min|mins|s|sec)/gi;
  let totalMs = 0;
  let matched = false;
  let m;
  while ((m = regex.exec(str)) !== null) {
    matched = true;
    const val = Number(m[1]);
    const unit = m[2].toLowerCase();
    if (unit === "w") totalMs += val * 7 * 86400_000;
    else if (unit === "d") totalMs += val * 86400_000;
    else if (unit.startsWith("h")) totalMs += val * 3600_000;
    else if (unit.startsWith("m")) totalMs += val * 60_000;
    else if (unit.startsWith("s")) totalMs += val * 1000;
  }
  return matched ? Math.round(totalMs) : null;
}

function slugify(str) {
  return String(str || "unknown")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "") || "unknown";
}

function inferGroupName(rawGroup, rawKey = "") {
  const s = `${rawGroup || ""} ${rawKey || ""}`.toLowerCase();
  if (/gemini.*argon|argon/.test(s)) return "Gemini Argon";
  if (/gemini/.test(s)) return "Gemini Models";
  if (/claude|gpt|anthropic|third[\s_-]?party|partner/.test(s)) return "Claude & GPT Models";
  if (/credit|overage/.test(s)) return "AI Credits";
  if (/team|workspace/.test(s)) return "Workspace Quota";
  return rawGroup ? String(rawGroup).trim() : "Model Quota";
}

function inferWindowType(rawWindow, rawKey = "") {
  const s = `${rawWindow || ""} ${rawKey || ""}`.toLowerCase();
  if (/5\s*h|five[\s_-]?hour|5hour|5hr/.test(s)) return "5h";
  if (/week|7\s*d|weekly|wtu/.test(s)) return "weekly";
  if (/day|24\s*h|daily/.test(s)) return "daily";
  if (/credit|balance/.test(s)) return "credits";
  return "other";
}

export function windowLabelZh(windowType, fallbackRaw = "") {
  switch (windowType) {
    case "5h":
      return "5 小時上限";
    case "weekly":
      return "每週上限";
    case "daily":
      return "每日上限";
    case "credits":
      return "AI 點數額度";
    default:
      return fallbackRaw ? String(fallbackRaw).trim() : "配額上限";
  }
}

function normalizeFraction(val) {
  if (val === null || val === undefined || val === "") return null;
  if (typeof val === "string") {
    const pct = val.trim().match(/^(-?\d+(?:\.\d+)?)\s*%$/);
    if (pct) return clamp01(Number(pct[1]) / 100);
    const num = Number(val.trim());
    if (!Number.isFinite(num)) return null;
    return num > 1 ? clamp01(num / 100) : clamp01(num);
  }
  if (typeof val === "number" && Number.isFinite(val)) {
    return val > 1 ? clamp01(val / 100) : clamp01(val);
  }
  return null;
}

function clamp01(n) {
  return Math.max(0, Math.min(1, Number(n.toFixed(6))));
}

function makeBucket({
  id,
  group,
  window,
  windowLabel,
  remainingFraction = null,
  remainingAmount = null,
  unit = "%",
  resetTime = null,
  disabled = false,
}) {
  const normGroup = group || "Model Quota";
  const normWindow = window || "other";
  const normId = id || `${slugify(normGroup)}-${normWindow}`;
  const normReset = normalizeResetTime(resetTime);
  const normDisabled = Boolean(disabled);
  const frac = normDisabled ? null : remainingFraction;
  const amount =
    !normDisabled && typeof remainingAmount === "number" && Number.isFinite(remainingAmount)
      ? remainingAmount
      : null;

  let status = "ok";
  if (normDisabled) status = "disabled";
  else if (frac !== null) {
    if (frac <= 0) status = "exhausted";
    else if (frac <= 0.15) status = "tight";
  } else if (amount !== null) {
    if (amount <= 0) status = "exhausted";
  }

  return {
    id: normId,
    group: normGroup,
    window: normWindow,
    windowLabel: windowLabel || windowLabelZh(normWindow),
    remainingFraction: frac,
    remainingAmount: amount,
    unit: frac !== null ? "%" : unit || "credits",
    resetTime: normReset,
    disabled: normDisabled,
    status,
  };
}

function extractBucketFromObject(obj, fallbackKey = "") {
  if (!obj || typeof obj !== "object") return null;

  const rawGroup =
    obj.group ||
    obj.model_group ||
    obj.modelGroup ||
    obj.group_name ||
    obj.groupName ||
    obj.model ||
    obj.category ||
    obj.name ||
    "";
  const rawWindow =
    obj.window ||
    obj.limit ||
    obj.limit_type ||
    obj.limitType ||
    obj.period ||
    obj.bucket ||
    obj.label ||
    "";

  const disabled =
    obj.disabled === true ||
    String(obj.status || obj.state || obj.remaining || "").toLowerCase() === "disabled";

  let remainingFraction = null;
  if (obj.remaining_fraction !== undefined) {
    remainingFraction = normalizeFraction(obj.remaining_fraction);
  } else if (obj.remainingFraction !== undefined) {
    remainingFraction = normalizeFraction(obj.remainingFraction);
  } else if (obj.remaining_percent !== undefined) {
    remainingFraction = normalizeFraction(`${obj.remaining_percent}%`);
  } else if (obj.remainingPercent !== undefined) {
    remainingFraction = normalizeFraction(`${obj.remainingPercent}%`);
  } else if (obj.percent_remaining !== undefined) {
    remainingFraction = normalizeFraction(`${obj.percent_remaining}%`);
  } else if (obj.used_fraction !== undefined && Number.isFinite(Number(obj.used_fraction))) {
    remainingFraction = clamp01(1 - Number(obj.used_fraction));
  } else if (obj.used_percent !== undefined && Number.isFinite(Number(obj.used_percent))) {
    remainingFraction = clamp01(1 - Number(obj.used_percent) / 100);
  } else if (typeof obj.remaining === "string" && obj.remaining.includes("%")) {
    remainingFraction = normalizeFraction(obj.remaining);
  }

  let remainingAmount = null;
  if (obj.remaining_amount !== undefined && Number.isFinite(Number(obj.remaining_amount))) {
    remainingAmount = Number(obj.remaining_amount);
  } else if (obj.remainingAmount !== undefined && Number.isFinite(Number(obj.remainingAmount))) {
    remainingAmount = Number(obj.remainingAmount);
  } else if (obj.remaining_credits !== undefined && Number.isFinite(Number(obj.remaining_credits))) {
    remainingAmount = Number(obj.remaining_credits);
  } else if (obj.credits_remaining !== undefined && Number.isFinite(Number(obj.credits_remaining))) {
    remainingAmount = Number(obj.credits_remaining);
  }

  const resetRaw =
    obj.reset_time ??
    obj.resetTime ??
    obj.resets_at ??
    obj.resetsAt ??
    obj.reset_at ??
    obj.resetAt ??
    obj.reset_in_seconds ??
    obj.resetInSeconds ??
    null;

  if (!disabled && remainingFraction === null && remainingAmount === null) {
    return null;
  }

  const group = inferGroupName(rawGroup, fallbackKey);
  const windowType = inferWindowType(rawWindow, fallbackKey);
  const id = fallbackKey ? slugify(fallbackKey) : `${slugify(group)}-${windowType}`;

  return makeBucket({
    id,
    group,
    window: windowType,
    windowLabel: windowLabelZh(windowType, rawWindow),
    remainingFraction,
    remainingAmount,
    unit: remainingFraction !== null ? "%" : obj.unit || "credits",
    resetTime: resetRaw,
    disabled,
  });
}

/**
 * Parse plain-text output from `agy usage` or `/usage`.
 * Supports standard rows like:
 *   Gemini Models Weekly Limit Remaining 85% 2026-12-28T16:42:17Z
 *   Gemini Models Five Hour Limit Remaining disabled
 *   Claude and GPT models Five Hour Limit Remaining 97% 2026-12-22T05:42:17Z
 */
export function parsePlainTextUsage(text) {
  const buckets = [];
  let planNote = null;
  if (!text || typeof text !== "string") return { buckets, planNote };

  const lines = text
    .split(/\r?\n/)
    .map((l) => l.replace(/\x1b\[[0-9;]*m/g, "").trim())
    .filter(Boolean);

  let currentSectionGroup = null;

  for (const line of lines) {
    // Informational Workspace / Teams summary detection
    if (/gemini teams quota|workspace ai credits|shared quota/i.test(line)) {
      planNote = line.slice(0, 200);
    }

    // Section heading line like "Gemini Models" or "Claude and GPT models"
    if (
      /^(gemini(?:\s+models?)?|claude(?:\s+and\s+gpt)?(?:\s+models?)?|third[- ]party\s+models?|ai\s+credits)$/i.test(
        line.replace(/[:：]$/, ""),
      )
    ) {
      currentSectionGroup = inferGroupName(line.replace(/[:：]$/, ""));
      continue;
    }

    // Pattern 1: Full single-line row:
    // "<Group> <Weekly|Five Hour|5h|Daily> Limit Remaining <XX%|disabled|12.5 left> [timestamp]"
    const fullRow = line.match(
      /^(?:(.+?)\s+)?(Weekly|Five\s+Hour|5[\s-]?Hour|5h|Daily|Monthly)\s+Limit(?:\s+Remaining)?\s*[:|]?\s*(disabled|\d+(?:\.\d+)?%|\d+(?:\.\d+)?\s*(?:left|credits?))(?:\s+(?:resets?\s*(?:at|in)?\s*)?(.+))?$/i,
    );
    if (fullRow) {
      const rawGroup = fullRow[1] ? fullRow[1].trim() : currentSectionGroup || "Model Quota";
      const rawWindow = fullRow[2].trim();
      const rawValue = fullRow[3].trim();
      const rawReset = fullRow[4] ? fullRow[4].trim() : null;

      const isDisabled = /^disabled$/i.test(rawValue);
      const pctMatch = rawValue.match(/^(\d+(?:\.\d+)?)%$/);
      const amtMatch = rawValue.match(/^(\d+(?:\.\d+)?)\s*(?:left|credits?)$/i);

      const group = inferGroupName(rawGroup);
      const windowType = inferWindowType(rawWindow);
      buckets.push(
        makeBucket({
          group,
          window: windowType,
          windowLabel: windowLabelZh(windowType, rawWindow),
          remainingFraction: pctMatch ? clamp01(Number(pctMatch[1]) / 100) : null,
          remainingAmount: amtMatch ? Number(amtMatch[1]) : null,
          unit: pctMatch ? "%" : "credits",
          resetTime: rawReset,
          disabled: isDisabled,
        }),
      );
      continue;
    }

    // Pattern 2: Credit line like "AI Credits: 42" or "AI Credits Remaining 42"
    const creditRow = line.match(
      /^AI\s+Credits(?:\s+Remaining)?\s*[:|]?\s*(\d+(?:\.\d+)?)(?:\s+([A-Za-z0-9:\-TZ\s]+))?$/i,
    );
    if (creditRow) {
      buckets.push(
        makeBucket({
          id: "ai-credits",
          group: "AI Credits",
          window: "credits",
          windowLabel: "AI 點數餘額",
          remainingFraction: null,
          remainingAmount: Number(creditRow[1]),
          unit: "credits",
          resetTime: creditRow[2] || null,
          disabled: false,
        }),
      );
    }
  }

  return { buckets, planNote };
}

/**
 * Multi-format parser handling JSON envelopes, quota maps, bucket arrays, and plain text.
 */
export function parseAgyUsageOutput(rawStdout, rawStderr = "") {
  const stdout = String(rawStdout || "").trim();
  const stderr = String(rawStderr || "").trim();

  if (!stdout) {
    return {
      ok: false,
      buckets: [],
      planNote: null,
      error: redactDiagnosticText(stderr) || "agy usage 未回傳任何資料。",
    };
  }

  // Try parsing JSON first (including extracting trailing JSON block if preamble logs exist)
  let parsed = null;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    const firstBrace = stdout.indexOf("{");
    const firstBracket = stdout.indexOf("[");
    const startIdx =
      firstBrace >= 0 && firstBracket >= 0
        ? Math.min(firstBrace, firstBracket)
        : Math.max(firstBrace, firstBracket);
    if (startIdx >= 0) {
      try {
        parsed = JSON.parse(stdout.slice(startIdx));
      } catch {
        parsed = null;
      }
    }
  }

  if (parsed && typeof parsed === "object") {
    // Check explicit error status
    if (
      String(parsed.status || "").toUpperCase() === "ERROR" ||
      (parsed.error && !parsed.quota && !parsed.buckets && !parsed.quotas && !parsed.response)
    ) {
      return {
        ok: false,
        buckets: [],
        planNote: null,
        error: redactDiagnosticText(
          typeof parsed.error === "string"
            ? parsed.error
            : parsed.error?.message || parsed.message || "agy usage 回報錯誤",
        ),
      };
    }

    const buckets = [];
    let planNote =
      parsed.plan_name ||
      parsed.planName ||
      parsed.plan ||
      parsed.summary ||
      parsed.note ||
      null;

    // Direct array of bucket objects
    if (Array.isArray(parsed)) {
      for (const item of parsed) {
        const b = extractBucketFromObject(item);
        if (b) buckets.push(b);
      }
    } else {
      // Check map containers: parsed.quota, parsed.data?.quota, parsed.result?.quota
      const containers = [parsed, parsed.data, parsed.result, parsed.usage].filter(
        (c) => c && typeof c === "object",
      );

      for (const container of containers) {
        // Array shapes
        const arrayFields = [
          container.buckets,
          container.quotas,
          container.limits,
          container.model_groups,
          container.modelGroups,
          container.items,
          container.rows,
        ];
        for (const arr of arrayFields) {
          if (Array.isArray(arr)) {
            for (const item of arr) {
              // Handle nested group -> windows shape: { group: "Gemini", windows: [...] }
              if (item && Array.isArray(item.windows || item.limits)) {
                const subArr = item.windows || item.limits;
                for (const sub of subArr) {
                  const b = extractBucketFromObject({
                    ...sub,
                    group: sub.group || item.group || item.name || item.model_group,
                  });
                  if (b) buckets.push(b);
                }
              } else {
                const b = extractBucketFromObject(item);
                if (b) buckets.push(b);
              }
            }
          }
        }

        // Map shape: { quota: { "gemini-5h": { remaining_fraction, reset_time } } }
        const mapFields = [container.quota, container.models];
        for (const mapObj of mapFields) {
          if (mapObj && typeof mapObj === "object" && !Array.isArray(mapObj)) {
            for (const [k, v] of Object.entries(mapObj)) {
              const b = extractBucketFromObject(v, k);
              if (b) buckets.push(b);
            }
          }
        }

        // Credits scalar
        const creditsVal =
          container.ai_credits ?? container.aiCredits ?? container.credits_remaining ?? null;
        if (typeof creditsVal === "number" && Number.isFinite(creditsVal)) {
          buckets.push(
            makeBucket({
              id: "ai-credits",
              group: "AI Credits",
              window: "credits",
              windowLabel: "AI 點數餘額",
              remainingFraction: null,
              remainingAmount: creditsVal,
              unit: "credits",
              resetTime: null,
              disabled: false,
            }),
          );
        }
      }

      // Headless print-mode envelope: { status: "SUCCESS", response: "..." }
      if (buckets.length === 0 && typeof parsed.response === "string") {
        // Response might itself be JSON or plain text
        const nested = parseAgyUsageOutput(parsed.response, stderr);
        if (nested.ok && (nested.buckets.length > 0 || nested.planNote)) {
          return {
            ok: true,
            buckets: deduplicateBuckets(nested.buckets),
            planNote: nested.planNote || (typeof planNote === "string" ? planNote : null),
            error: null,
          };
        }
      }
    }

    if (buckets.length > 0 || planNote) {
      return {
        ok: true,
        buckets: deduplicateBuckets(buckets),
        planNote: typeof planNote === "string" ? planNote : null,
        error: null,
      };
    }
  }

  // Fallback: plain-text parser
  const textResult = parsePlainTextUsage(stdout);
  if (textResult.buckets.length > 0 || textResult.planNote) {
    return {
      ok: true,
      buckets: deduplicateBuckets(textResult.buckets),
      planNote: textResult.planNote,
      error: null,
    };
  }

  // Detect common known messages (e.g. Gemini API key mode, not logged in)
  const combined = `${stdout}\n${stderr}`;
  if (/api\s*key|google ai studio/i.test(combined)) {
    return {
      ok: false,
      buckets: [],
      planNote: "目前以 Gemini API Key 模式登入，agy usage 不支援此模式（請至 Google AI Studio 檢視用量）。",
      error: "agy usage 不適用於 Gemini API Key 登入模式。",
    };
  }
  if (/not logged in|authentication required|sign in|agy login/i.test(combined)) {
    return {
      ok: false,
      buckets: [],
      planNote: null,
      error: "Antigravity CLI 尚未登入，請先在終端機執行 `agy login`。",
    };
  }

  return {
    ok: false,
    buckets: [],
    planNote: null,
    error: `無法解析 agy usage 輸出格式：${redactDiagnosticText(stdout.slice(0, 200))}`,
  };
}

function deduplicateBuckets(buckets) {
  const map = new Map();
  for (const b of buckets) {
    const existing = map.get(b.id);
    if (!existing) {
      map.set(b.id, b);
      continue;
    }
    // Prefer non-disabled or with resetTime
    if (existing.disabled && !b.disabled) {
      map.set(b.id, b);
    } else if (!existing.resetTime && b.resetTime) {
      map.set(b.id, b);
    }
  }
  return Array.from(map.values());
}

/**
 * Probe `agy --version` safely.
 */
export async function probeAgyVersion(binaryPath) {
  if (!binaryPath) return { version: null, raw: null, error: "找不到 agy CLI 執行檔" };
  try {
    const { stdout, stderr } = await execFileAsync(binaryPath, ["--version"], {
      timeout: 4000,
      maxBuffer: 256 * 1024,
      env: {
        ...process.env,
        [PROBE_GUARD_ENV]: "1",
        AGY_CLI_DISABLE_AUTO_UPDATE: "true",
      },
    });
    const combined = `${stdout || ""}\n${stderr || ""}`.trim();
    const semver = parseSemver(combined);
    return {
      version: semver,
      raw: combined.split(/\r?\n/)[0] || null,
      error: null,
    };
  } catch (err) {
    return {
      version: null,
      raw: null,
      error: redactDiagnosticText(err?.stderr || err?.message || "無法執行 agy --version"),
    };
  }
}

/**
 * Actively query live Antigravity quota via the official `agy` CLI.
 * Uses recursion guard env var and disables auto-update side effects.
 */
export async function fetchLiveQuota({ timeoutMs = 25000 } = {}) {
  if (process.env[PROBE_GUARD_ENV] === "1") {
    return {
      ok: false,
      skipped: true,
      buckets: [],
      planNote: null,
      cliVersion: null,
      commandUsed: null,
      error: "偵測到巢狀 agy 探測呼叫，已自動略過以防止遞迴啟動。",
    };
  }

  const binary = resolveAgyBinary();
  if (!binary) {
    return {
      ok: false,
      skipped: false,
      buckets: [],
      planNote: null,
      cliVersion: null,
      commandUsed: null,
      error:
        "找不到 Antigravity CLI (`agy`)。請先安裝 `agy`（v1.5.22 以上建議）並完成 `agy login`，或設定 `AGY_PATH` 環境變數。",
    };
  }

  const verInfo = await probeAgyVersion(binary);
  const semver = verInfo.version;
  const useDirectUsage = !semver || semverGte(semver, { major: 1, minor: 5, patch: 22 });
  const canUseLegacyPrint = semver && semverGte(semver, { major: 1, minor: 1, patch: 11 });

  if (semver && !useDirectUsage && !canUseLegacyPrint) {
    return {
      ok: false,
      skipped: false,
      buckets: [],
      planNote: null,
      cliVersion: semver.raw,
      commandUsed: null,
      error: `目前 agy CLI 版本為 ${semver.raw}，過舊無法安全查詢配額。請執行 \`agy update\` 升級至 1.5.22 以上。`,
    };
  }

  const args = useDirectUsage
    ? ["usage", "--json"]
    : ["-p", "/usage", "--output-format", "json", "--print-timeout", "20s"];

  const commandUsed = `agy ${args.join(" ")}`;
  const env = {
    ...process.env,
    [PROBE_GUARD_ENV]: "1",
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
  };

  try {
    const { stdout, stderr } = await execFileAsync(binary, args, {
      timeout: timeoutMs,
      maxBuffer: 2 * 1024 * 1024,
      env,
    });
    const parsed = parseAgyUsageOutput(stdout, stderr);
    return {
      ...parsed,
      skipped: false,
      cliVersion: semver?.raw || null,
      binaryPath: binary,
      commandUsed,
      ts: new Date().toISOString(),
    };
  } catch (err) {
    // Some CLI errors still emit a structured JSON envelope on stdout
    if (err?.stdout) {
      const parsed = parseAgyUsageOutput(err.stdout, err.stderr || err.message);
      if (parsed.ok || parsed.error) {
        return {
          ...parsed,
          skipped: false,
          cliVersion: semver?.raw || null,
          binaryPath: binary,
          commandUsed,
          ts: new Date().toISOString(),
        };
      }
    }
    return {
      ok: false,
      skipped: false,
      buckets: [],
      planNote: null,
      cliVersion: semver?.raw || null,
      binaryPath: binary,
      commandUsed,
      ts: new Date().toISOString(),
      error:
        err?.killed || err?.signal === "SIGTERM"
          ? `查詢逾時（超過 ${Math.round(timeoutMs / 1000)} 秒）。請稍後重試，或在終端機確認 \`${commandUsed}\` 是否正常運作。`
          : redactDiagnosticText(err?.stderr || err?.message || "執行 agy usage 失敗"),
    };
  }
}
