import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DEFAULT_RETENTION_DAYS = 90;
const LOCK_STALE_MS = 120_000;

function getPointerPath() {
  const home = os.homedir();
  if (process.platform === "win32") {
    const base = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    return path.join(base, "agy-usage-dashboard", "pointer.json");
  }
  const cacheBase = process.env.XDG_CACHE_HOME || path.join(home, ".cache");
  return path.join(cacheBase, "agy-usage-dashboard", "pointer.json");
}

function getFallbackDataDir() {
  const home = os.homedir();
  if (process.platform === "win32") {
    const base = process.env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    return path.join(base, "agy-usage-dashboard", "data");
  }
  const dataBase = process.env.XDG_DATA_HOME || path.join(home, ".local", "share");
  return path.join(dataBase, "agy-usage-dashboard");
}

/**
 * Resolve persistent data directory shared across MCP server, hooks, and optional sidecar.
 */
export function resolveDataDir(explicitDir = null) {
  const direct = explicitDir || process.env.AGY_USAGE_DASHBOARD_DATA_DIR || process.env.PLUGIN_DATA;
  if (direct) {
    ensureDir(direct);
    writePointerQuietly(direct);
    return direct;
  }

  // Sidecar or standalone cron script: reuse the plugin's registered PLUGIN_DATA dir if known
  try {
    const ptrRaw = fs.readFileSync(getPointerPath(), "utf-8");
    const ptr = JSON.parse(ptrRaw);
    if (ptr?.dataDir && typeof ptr.dataDir === "string") {
      ensureDir(ptr.dataDir);
      return ptr.dataDir;
    }
  } catch {
    // Fall through to default
  }

  const fallback = process.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR || getFallbackDataDir();
  ensureDir(fallback);
  return fallback;
}

function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
}

function writePointerQuietly(dataDir) {
  try {
    const ptrPath = getPointerPath();
    fs.mkdirSync(path.dirname(ptrPath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      ptrPath,
      JSON.stringify({ dataDir, updatedAt: new Date().toISOString() }, null, 2),
      { mode: 0o600 },
    );
  } catch {
    // Non-fatal
  }
}

export function getStorePaths(dataDir) {
  return {
    dataDir,
    quotaFile: path.join(dataDir, "quota_samples.jsonl"),
    activityFile: path.join(dataDir, "activity_events.jsonl"),
    lockFile: path.join(dataDir, "probe.lock.json"),
    metaFile: path.join(dataDir, "store_meta.json"),
  };
}

/**
 * Append a quota sample record to quota_samples.jsonl and trigger lazy retention pruning at most daily.
 */
export function appendQuotaSample(dataDir, sample, { retentionDays = DEFAULT_RETENTION_DAYS } = {}) {
  ensureDir(dataDir);
  const paths = getStorePaths(dataDir);
  const record = {
    v: 1,
    ts: sample.ts || new Date().toISOString(),
    source: sample.source || "agy",
    cliVersion: sample.cliVersion || null,
    planNote: sample.planNote || null,
    buckets: Array.isArray(sample.buckets) ? sample.buckets : [],
  };
  fs.appendFileSync(paths.quotaFile, JSON.stringify(record) + "\n", {
    encoding: "utf-8",
    mode: 0o600,
  });
  maybeLazyPrune(paths, retentionDays);
  return record;
}

/**
 * Append a sanitized lifecycle hook activity event.
 */
export function appendActivityEvent(dataDir, event) {
  ensureDir(dataDir);
  const paths = getStorePaths(dataDir);
  const record = {
    v: 1,
    ts: event.ts || new Date().toISOString(),
    event: String(event.event || "unknown"),
    conv: event.conv ? String(event.conv).slice(0, 12) : null,
    model: event.model ? String(event.model).slice(0, 80) : null,
    tool: event.tool ? String(event.tool).slice(0, 80) : null,
    err: Boolean(event.err),
    reason: event.reason ? String(event.reason).slice(0, 60) : null,
  };
  fs.appendFileSync(paths.activityFile, JSON.stringify(record) + "\n", {
    encoding: "utf-8",
    mode: 0o600,
  });
  return record;
}

function readJsonl(filePath, minTsMs = 0) {
  if (!fs.existsSync(filePath)) return [];
  let content;
  try {
    content = fs.readFileSync(filePath, "utf-8");
  } catch {
    return [];
  }
  const rows = [];
  for (const line of content.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const obj = JSON.parse(line);
      const t = Date.parse(obj.ts);
      if (Number.isNaN(t)) continue;
      if (minTsMs > 0 && t < minTsMs) continue;
      rows.push({ ...obj, _ms: t });
    } catch {
      // Ignore malformed line
    }
  }
  rows.sort((a, b) => a._ms - b._ms);
  return rows;
}

export function readQuotaSamples(dataDir, { sinceMs = 0 } = {}) {
  const { quotaFile } = getStorePaths(dataDir);
  return readJsonl(quotaFile, sinceMs);
}

export function readActivityEvents(dataDir, { sinceMs = 0 } = {}) {
  const { activityFile } = getStorePaths(dataDir);
  return readJsonl(activityFile, sinceMs);
}

function maybeLazyPrune(paths, retentionDays) {
  const now = Date.now();
  let meta = {};
  try {
    meta = JSON.parse(fs.readFileSync(paths.metaFile, "utf-8"));
  } catch {
    meta = {};
  }
  if (meta.lastPrunedMs && now - meta.lastPrunedMs < 86400_000) return;

  const cutoffMs = now - Math.max(8, retentionDays) * 86400_000;
  pruneJsonlFile(paths.quotaFile, cutoffMs);
  pruneJsonlFile(paths.activityFile, cutoffMs);

  try {
    fs.writeFileSync(
      paths.metaFile,
      JSON.stringify({ lastPrunedMs: now, retentionDays }, null, 2),
      { mode: 0o600 },
    );
  } catch {
    // Non-fatal
  }
}

function pruneJsonlFile(filePath, cutoffMs) {
  if (!fs.existsSync(filePath)) return;
  try {
    const lines = fs.readFileSync(filePath, "utf-8").split(/\r?\n/).filter(Boolean);
    if (lines.length === 0) return;
    const first = JSON.parse(lines[0]);
    if (Date.parse(first.ts) >= cutoffMs - 86400_000) {
      return; // Oldest record is still within retention + 1d buffer
    }
    const kept = [];
    for (const line of lines) {
      try {
        const obj = JSON.parse(line);
        if (Date.parse(obj.ts) >= cutoffMs) kept.push(line);
      } catch {
        // Drop corrupt lines
      }
    }
    const tmpPath = `${filePath}.tmp.${process.pid}`;
    fs.writeFileSync(tmpPath, kept.join("\n") + (kept.length ? "\n" : ""), {
      encoding: "utf-8",
      mode: 0o600,
    });
    fs.renameSync(tmpPath, filePath);
  } catch {
    // Non-fatal
  }
}

/**
 * Simple cross-process lock to prevent overlapping `agy usage` calls.
 */
export function acquireProbeLock(dataDir, owner = `pid-${process.pid}`) {
  ensureDir(dataDir);
  const { lockFile } = getStorePaths(dataDir);
  const now = Date.now();
  try {
    if (fs.existsSync(lockFile)) {
      const existing = JSON.parse(fs.readFileSync(lockFile, "utf-8"));
      if (existing?.ts && now - existing.ts < LOCK_STALE_MS) {
        return { acquired: false, owner: existing.owner };
      }
    }
  } catch {
    // Stale or corrupt lock, take over
  }
  try {
    const tmp = `${lockFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ owner, ts: now }), { mode: 0o600 });
    fs.renameSync(tmp, lockFile);
    return { acquired: true, owner };
  } catch {
    return { acquired: false, owner: null };
  }
}

export function releaseProbeLock(dataDir, owner = `pid-${process.pid}`) {
  const { lockFile } = getStorePaths(dataDir);
  try {
    if (!fs.existsSync(lockFile)) return;
    const existing = JSON.parse(fs.readFileSync(lockFile, "utf-8"));
    if (existing?.owner === owner) {
      fs.unlinkSync(lockFile);
    }
  } catch {
    // Non-fatal
  }
}

export function rangeToMs(range) {
  switch (range) {
    case "5h":
      return 5 * 3600_000;
    case "24h":
      return 24 * 3600_000;
    case "7d":
      return 7 * 86400_000;
    case "30d":
      return 30 * 86400_000;
    case "all":
      return 0;
    default:
      return 24 * 3600_000;
  }
}

/**
 * Compute burn-rate & exhaustion prognosis for a single bucket from chronological points.
 * Each point: { ms, remainingFraction, resetTime }
 */
export function computeBucketPrognosis(bucket, points, nowMs = Date.now()) {
  if (bucket.disabled) {
    return {
      burnRatePerHour: null,
      projectedExhaustionAt: null,
      projectedRemainingAtReset: null,
      prognosis: "disabled",
      prognosisLabel: "已停用",
      resetBoundaries: [],
    };
  }

  // Detect reset boundaries across full points list
  const resetBoundaries = [];
  for (let i = 1; i < points.length; i++) {
    const prev = points[i - 1];
    const curr = points[i];
    const jumpedUp =
      prev.remainingFraction !== null &&
      curr.remainingFraction !== null &&
      curr.remainingFraction - prev.remainingFraction >= 0.08;
    const resetShifted =
      prev.resetTime &&
      curr.resetTime &&
      Date.parse(curr.resetTime) - Date.parse(prev.resetTime) > 60_000;
    if (jumpedUp || resetShifted) {
      resetBoundaries.push(curr.ms);
    }
  }

  if (bucket.remainingFraction === null) {
    return {
      burnRatePerHour: null,
      projectedExhaustionAt: null,
      projectedRemainingAtReset: null,
      prognosis: bucket.remainingAmount !== null && bucket.remainingAmount <= 0 ? "exhausted" : "idle",
      prognosisLabel: bucket.remainingAmount !== null && bucket.remainingAmount <= 0 ? "已用盡" : "點數追蹤中",
      resetBoundaries,
    };
  }

  if (bucket.remainingFraction <= 0) {
    return {
      burnRatePerHour: 0,
      projectedExhaustionAt: new Date(nowMs).toISOString(),
      projectedRemainingAtReset: 0,
      prognosis: "exhausted",
      prognosisLabel: "已耗盡",
      resetBoundaries,
    };
  }

  // Only inspect points within the current active reset cycle
  const lastResetMs = resetBoundaries.length ? resetBoundaries[resetBoundaries.length - 1] : 0;
  const cyclePoints = points.filter(
    (p) => p.ms >= lastResetMs && p.remainingFraction !== null,
  );

  if (cyclePoints.length < 2) {
    return {
      burnRatePerHour: null,
      projectedExhaustionAt: null,
      projectedRemainingAtReset: null,
      prognosis: bucket.remainingFraction <= 0.15 ? "tight" : "idle",
      prognosisLabel: bucket.remainingFraction <= 0.15 ? "餘量偏低" : "樣本累積中",
      resetBoundaries,
    };
  }

  // Lookback window: 1.5h for 5h bucket, 24h for weekly, 6h otherwise
  const lookbackMs =
    bucket.window === "5h" ? 90 * 60_000 : bucket.window === "weekly" ? 24 * 3600_000 : 6 * 3600_000;
  const latest = cyclePoints[cyclePoints.length - 1];
  const windowStartMs = latest.ms - lookbackMs;

  let anchor = cyclePoints[0];
  for (const p of cyclePoints) {
    if (p.ms <= windowStartMs) {
      anchor = p;
    } else {
      break;
    }
  }

  const elapsedHours = (latest.ms - anchor.ms) / 3600_000;
  const consumed = anchor.remainingFraction - latest.remainingFraction;

  if (elapsedHours < 1 / 60 || consumed <= 0.0005) {
    return {
      burnRatePerHour: 0,
      projectedExhaustionAt: null,
      projectedRemainingAtReset: bucket.remainingFraction,
      prognosis: bucket.remainingFraction <= 0.15 ? "tight" : "safe",
      prognosisLabel: bucket.remainingFraction <= 0.15 ? "餘量偏低" : "消耗平穩",
      resetBoundaries,
    };
  }

  const burnRatePerHour = Number((consumed / elapsedHours).toFixed(5));
  const hoursToZero = latest.remainingFraction / burnRatePerHour;
  const exhaustionMs = latest.ms + hoursToZero * 3600_000;
  const projectedExhaustionAt = new Date(exhaustionMs).toISOString();

  const resetMs = bucket.resetTime ? Date.parse(bucket.resetTime) : null;
  let projectedRemainingAtReset = null;
  let prognosis = "safe";
  let prognosisLabel = "可支撐至重設";

  if (resetMs && resetMs > nowMs) {
    const hoursUntilReset = (resetMs - latest.ms) / 3600_000;
    const remAtReset = Math.max(0, latest.remainingFraction - burnRatePerHour * hoursUntilReset);
    projectedRemainingAtReset = Number(remAtReset.toFixed(4));
    if (exhaustionMs < resetMs) {
      prognosis = "at_risk";
      prognosisLabel = "恐於重設前耗盡";
    } else if (remAtReset <= 0.12) {
      prognosis = "tight";
      prognosisLabel = "接近上限";
    } else {
      prognosis = "safe";
      prognosisLabel = "可支撐至重設";
    }
  } else if (latest.remainingFraction <= 0.15) {
    prognosis = "tight";
    prognosisLabel = "餘量偏低";
  }

  return {
    burnRatePerHour,
    projectedExhaustionAt,
    projectedRemainingAtReset,
    prognosis,
    prognosisLabel,
    resetBoundaries,
  };
}

function downsampleSeries(points, maxPoints = 320) {
  if (points.length <= maxPoints) return points;
  const step = (points.length - 1) / (maxPoints - 1);
  const out = [];
  for (let i = 0; i < maxPoints; i++) {
    out.push(points[Math.round(i * step)]);
  }
  return out;
}

/**
 * Build the complete structured payload consumed by the MCP App UI and plain-text CLI summary.
 */
export function buildDashboardSnapshot(dataDir, { range = "24h", nowMs = Date.now(), lastProbe = null } = {}) {
  const spanMs = rangeToMs(range);
  // Load extra 8d margin for accurate weekly burn-rate calculation
  const readSinceMs = spanMs > 0 ? Math.max(0, nowMs - spanMs - 8 * 86400_000) : 0;
  const allSamples = readQuotaSamples(dataDir, { sinceMs: readSinceMs });
  const visibleStartMs = spanMs > 0 ? nowMs - spanMs : 0;

  const latestSample = allSamples.length ? allSamples[allSamples.length - 1] : null;
  const currentBuckets = latestSample ? latestSample.buckets : [];

  // Group history series by bucket id
  const fullSeriesMap = new Map();
  for (const s of allSamples) {
    for (const b of s.buckets || []) {
      if (!fullSeriesMap.has(b.id)) fullSeriesMap.set(b.id, []);
      fullSeriesMap.get(b.id).push({
        ms: s._ms,
        ts: s.ts,
        remainingFraction: b.remainingFraction,
        remainingAmount: b.remainingAmount,
        resetTime: b.resetTime,
        disabled: b.disabled,
      });
    }
  }

  const enrichedBuckets = currentBuckets.map((b) => {
    const fullPts = fullSeriesMap.get(b.id) || [];
    const prog = computeBucketPrognosis(b, fullPts, nowMs);
    const rangePts = fullPts.filter((p) => p.ms >= visibleStartMs);
    const sampledPts = downsampleSeries(rangePts).map((p) => ({
      ts: p.ts,
      ms: p.ms,
      pct: p.remainingFraction !== null ? Number((p.remainingFraction * 100).toFixed(2)) : null,
      amt: p.remainingAmount,
      resetTime: p.resetTime,
    }));

    return {
      ...b,
      remainingPercent:
        b.remainingFraction !== null ? Number((b.remainingFraction * 100).toFixed(1)) : null,
      burnRatePctPerHour:
        prog.burnRatePerHour !== null ? Number((prog.burnRatePerHour * 100).toFixed(2)) : null,
      projectedExhaustionAt: prog.projectedExhaustionAt,
      projectedRemainingPctAtReset:
        prog.projectedRemainingAtReset !== null
          ? Number((prog.projectedRemainingAtReset * 100).toFixed(1))
          : null,
      prognosis: prog.prognosis,
      prognosisLabel: prog.prognosisLabel,
      resetBoundaries: prog.resetBoundaries.filter((t) => t >= visibleStartMs),
      series: sampledPts,
    };
  });

  // Activity analytics from hooks.json logs
  const activitySinceMs = spanMs > 0 ? nowMs - spanMs : 0;
  const events = readActivityEvents(dataDir, { sinceMs: activitySinceMs });
  const activity = aggregateActivity(events, { range, nowMs, spanMs });

  const sampleAgeSec = latestSample ? Math.max(0, Math.round((nowMs - latestSample._ms) / 1000)) : null;

  return {
    generatedAt: new Date(nowMs).toISOString(),
    range,
    dataDir,
    hasQuotaData: enrichedBuckets.length > 0,
    totalStoredSamples: allSamples.length,
    latestSampleAt: latestSample?.ts || null,
    sampleAgeSeconds: sampleAgeSec,
    cliVersion: latestSample?.cliVersion || lastProbe?.cliVersion || null,
    planNote: latestSample?.planNote || lastProbe?.planNote || null,
    lastProbeError: lastProbe?.error || null,
    buckets: enrichedBuckets,
    activity,
  };
}

function aggregateActivity(events, { range, nowMs, spanMs }) {
  const sessions = new Map();
  const modelCounts = new Map();
  const toolCounts = new Map();
  let invocations = 0;
  let toolCalls = 0;
  let toolErrors = 0;

  for (const e of events) {
    const convId = e.conv || "unknown";
    if (!sessions.has(convId)) {
      sessions.set(convId, {
        conv: convId,
        model: e.model || "auto",
        invocations: 0,
        toolCalls: 0,
        errors: 0,
        firstAt: e.ts,
        lastAt: e.ts,
        lastMs: e._ms,
      });
    }
    const sess = sessions.get(convId);
    sess.lastAt = e.ts;
    sess.lastMs = e._ms;
    if (e.model && e.model !== "auto") sess.model = e.model;

    if (e.event === "PostInvocation") {
      invocations += 1;
      sess.invocations += 1;
      const m = e.model || "auto";
      modelCounts.set(m, (modelCounts.get(m) || 0) + 1);
    } else if (e.event === "PostToolUse") {
      toolCalls += 1;
      sess.toolCalls += 1;
      if (e.err) {
        toolErrors += 1;
        sess.errors += 1;
      }
      const t = e.tool || "unknown";
      toolCounts.set(t, (toolCounts.get(t) || 0) + 1);
    }
  }

  // Time buckets for activity bar chart
  const bucketCount = range === "5h" ? 10 : range === "24h" ? 24 : range === "7d" ? 14 : 15;
  const effectiveSpan =
    spanMs > 0
      ? spanMs
      : events.length >= 2
        ? Math.max(3600_000, nowMs - events[0]._ms)
        : 24 * 3600_000;
  const bucketWidth = effectiveSpan / bucketCount;
  const startMs = nowMs - effectiveSpan;

  const timeline = Array.from({ length: bucketCount }, (_, i) => ({
    startMs: Math.round(startMs + i * bucketWidth),
    endMs: Math.round(startMs + (i + 1) * bucketWidth),
    invocations: 0,
    toolCalls: 0,
  }));

  for (const e of events) {
    if (e.event !== "PostInvocation" && e.event !== "PostToolUse") continue;
    const idx = Math.min(
      bucketCount - 1,
      Math.max(0, Math.floor((e._ms - startMs) / bucketWidth)),
    );
    if (e.event === "PostInvocation") timeline[idx].invocations += 1;
    if (e.event === "PostToolUse") timeline[idx].toolCalls += 1;
  }

  const topModels = Array.from(modelCounts.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([name, count]) => ({ name, count }));

  const topTools = Array.from(toolCounts.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([name, count]) => ({ name, count }));

  const recentSessions = Array.from(sessions.values())
    .sort((a, b) => b.lastMs - a.lastMs)
    .slice(0, 12)
    .map(({ lastMs, ...rest }) => rest);

  return {
    totalEvents: events.length,
    sessionsCount: sessions.size,
    invocations,
    toolCalls,
    toolErrors,
    topModels,
    topTools,
    timeline,
    recentSessions,
  };
}

/**
 * Render a clean plain-text summary for CLI / LLM hosts without MCP Apps iframe support.
 */
export function formatSnapshotPlainText(snapshot) {
  const lines = ["Antigravity 用量與歷史摘要"];
  lines.push(`統計區間: ${snapshot.range} | 資料更新: ${snapshot.latestSampleAt || "尚無配額快照"}`);

  if (snapshot.planNote) {
    lines.push(`方案說明: ${snapshot.planNote}`);
  }
  if (snapshot.lastProbeError) {
    lines.push(`上次查詢提示: ${snapshot.lastProbeError}`);
  }

  if (snapshot.buckets.length === 0) {
    lines.push("目前尚無配額快照（請點擊重新整理或呼叫 refresh_quota 執行 `agy usage --json`）。");
  } else {
    lines.push("\n[目前配額]");
    for (const b of snapshot.buckets) {
      if (b.disabled) {
        lines.push(`- ${b.group} · ${b.windowLabel}: 已停用`);
        continue;
      }
      const valStr =
        b.remainingPercent !== null
          ? `剩餘 ${b.remainingPercent}%`
          : b.remainingAmount !== null
            ? `剩餘 ${b.remainingAmount} ${b.unit}`
            : "未知";
      const resetStr = b.resetTime ? ` | 重設: ${b.resetTime}` : "";
      const burnStr =
        b.burnRatePctPerHour !== null && b.burnRatePctPerHour > 0
          ? ` | 消耗速率: ${b.burnRatePctPerHour}%/h (${b.prognosisLabel})`
          : ` | 狀態: ${b.prognosisLabel}`;
      lines.push(`- ${b.group} · ${b.windowLabel}: ${valStr}${resetStr}${burnStr}`);
    }
  }

  const a = snapshot.activity;
  lines.push(
    `\n[本機活動紀錄 (${snapshot.range})] 對話數: ${a.sessionsCount} | 模型呼叫: ${a.invocations} | 工具呼叫: ${a.toolCalls} (失敗: ${a.toolErrors})`,
  );
  return lines.join("\n");
}

/**
 * Export stored quota samples as CSV.
 */
export function exportQuotaCsv(dataDir, { range = "30d", nowMs = Date.now() } = {}) {
  const spanMs = rangeToMs(range);
  const sinceMs = spanMs > 0 ? nowMs - spanMs : 0;
  const samples = readQuotaSamples(dataDir, { sinceMs });
  const header = "timestamp,bucket_id,group,window,remaining_percent,remaining_amount,reset_time,disabled";
  const rows = [header];
  for (const s of samples) {
    for (const b of s.buckets || []) {
      const pct = b.remainingFraction !== null ? (b.remainingFraction * 100).toFixed(2) : "";
      const amt = b.remainingAmount !== null ? String(b.remainingAmount) : "";
      const cells = [
        s.ts,
        b.id,
        b.group,
        b.window,
        pct,
        amt,
        b.resetTime || "",
        b.disabled ? "true" : "false",
      ].map((c) => `"${String(c).replace(/"/g, '""')}"`);
      rows.push(cells.join(","));
    }
  }
  return rows.join("\n");
}
