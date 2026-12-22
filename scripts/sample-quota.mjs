#!/usr/bin/env node
import { fetchLiveQuota } from "./agy-quota.mjs";
import {
  acquireProbeLock,
  appendQuotaSample,
  releaseProbeLock,
  resolveDataDir,
} from "./store.mjs";

function parseArgDataDir(argv) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--data-dir" && argv[i + 1]) return argv[i + 1];
    if (argv[i].startsWith("--data-dir=")) return argv[i].slice("--data-dir=".length);
  }
  return null;
}

async function main() {
  const dataDir = resolveDataDir(parseArgDataDir(process.argv.slice(2)));
  const owner = `sampler-${process.pid}-${Date.now()}`;
  const lock = acquireProbeLock(dataDir, owner);
  if (!lock.acquired) {
    process.stderr.write("[usage-dashboard] quota probe already in progress; skipping.\n");
    process.exit(0);
  }

  try {
    const result = await fetchLiveQuota();
    if (result.ok && (result.buckets.length > 0 || result.planNote)) {
      appendQuotaSample(dataDir, {
        ts: result.ts,
        source: "sidecar-sampler",
        cliVersion: result.cliVersion,
        planNote: result.planNote,
        buckets: result.buckets,
      });
      process.stdout.write(
        `[usage-dashboard] sampled ${result.buckets.length} bucket(s) at ${result.ts}\n`,
      );
      process.exit(0);
    } else {
      process.stderr.write(`[usage-dashboard] sample skipped/failed: ${result.error || "no data"}\n`);
      process.exit(result.skipped ? 0 : 1);
    }
  } finally {
    releaseProbeLock(dataDir, owner);
  }
}

main().catch((err) => {
  process.stderr.write(`[usage-dashboard] fatal error: ${err?.message || err}\n`);
  process.exit(1);
});
