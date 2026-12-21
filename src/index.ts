//
// memwarden boot entrypoint.
// 
// - build the kernel via registerWorker,
// - register app functions (./functions/*) if present,
// - start the node:http REST server on restPort,
// - keep the periodic sweeps as plain setInterval(...).unref() timers
// that fire `trigger mem::*` (no scheduler in the SDK surface),
// - graceful shutdown on SIGINT/SIGTERM.
//
// the core: the ./functions/* modules may not all exist yet. Function
// registration is therefore best-effort: a missing module is logged and
// skipped so the kernel still boots and serves whatever is wired.

import { registerWorker, startHttpServer } from "./kernel/index.js";
import type { Kernel } from "./kernel/index.js";
import { StoreLibsql } from "./state/store-libsql.js";
import { StateKV } from "./state/kv.js";
import {
  registerCoreFunctions,
  getEmbeddingProvider,
  setEmbeddingProvider,
  setVectorIndex,
  makeConfiguredVectorIndex,
  persistVectorIndexForShutdown,
  warmSearchIndex,
} from "./functions/index.js";
import {
  isProxyEnabled,
  getUpstreamUrl,
  getUpstreamKey,
  getProxyPort,
  getSecret,
  getDataDir,
} from "./functions/config.js";
import { createEmbeddingProvider, LocalEmbeddingProvider } from "./embedding/index.js";
import { registerApiTriggers, type ApiLifecycle } from "./triggers/api.js";
import { startProxyServer } from "./proxy/server.js";
import {
  daemonUsesFileLogging,
  startDaemonLogMaintenance,
} from "./daemon/log.js";
import { supervisorOf } from "./daemon/service.js";
import {
  awaitHolderExit,
  awaitPortHandoff,
  exitCodeForAddrInUse,
  probePort,
  removeDaemonPidfile,
  writeDaemonPidfile,
} from "./daemon/standby.js";

const REST_PORT = parseInt(process.env.MEMWARDEN_REST_PORT ?? "3111", 10);
const STORE_URL =
  process.env.MEMWARDEN_STORE_URL ??
  (process.env.MEMWARDEN_DATA_DIR
    ? `file:${process.env.MEMWARDEN_DATA_DIR}/memwarden.db`
    : "file:./data/memwarden.db");

// Top-level safety net. Under sustained write load a single `state::*`
// or fire-and-forget trigger rejection should never terminate the
// long-lived memory service. The kernel surfaces rejections to the
// relevant call site via .catch(); everything else is logged and
// continued. Throttle to avoid spamming on bursts (matches the daemon
// index.ts which reads reason.code / function_id / message).
let lastUnhandledLogAt = 0;
process.on("unhandledRejection", (reason) => {
  const now = Date.now();
  if (now - lastUnhandledLogAt < 60_000) return;
  lastUnhandledLogAt = now;
  const r = reason as { code?: string; function_id?: string; message?: string };
  console.warn(
    `[memwarden] unhandledRejection (suppressed):`,
    r?.code
      ? `${r.code} ${r.function_id ?? ""} ${r.message ?? ""}`.trim()
      : reason,
  );
});

/**
 * Optionally load a function-registration module by path and call its
 * exported registrar. Missing modules are skipped.
 */
async function tryRegister(
  modulePath: string,
  exportName: string,
  ...args: unknown[]
): Promise<boolean> {
  try {
    const mod = (await import(modulePath)) as Record<string, unknown>;
    const fn = mod[exportName];
    if (typeof fn === "function") {
      (fn as (...a: unknown[]) => void)(...args);
      return true;
    }
    return false;
  } catch (err) {
    const code = (err as { code?: string }).code;
    // ERR_MODULE_NOT_FOUND is expected while functions are still being
    // wired; anything else is a real registration failure worth a log.
    if (code !== "ERR_MODULE_NOT_FOUND") {
      console.warn(
        `[memwarden] failed to register ${exportName} from ${modulePath}:`,
        err instanceof Error ? err.message : err,
      );
    }
    return false;
  }
}

/**
 * Register the application functions against the kernel.
 *
 * The core (mem::observe / mem::context / mem::search and their
 * HTTP routes) is wired statically: the modules exist and share a single
 * StateKV constructed over the kernel. Functions still being wired
 * (smart-search, remember, enrich, events, health) remain best-effort
 * dynamic imports so the kernel still boots while they land.
 */
async function registerFunctions(
  sdk: Kernel,
  lifecycle: ApiLifecycle,
): Promise<number> {
  // Core path: one StateKV over the kernel, shared by all three functions.
  const kv = new StateKV(sdk);
  registerCoreFunctions(sdk, kv);
  registerApiTriggers(sdk, undefined, lifecycle);

  let registered = 3; // observe + context + search

  // Functions still being wired; absent modules are no-ops.
  const tasks: Array<Promise<boolean>> = [
    tryRegister("./functions/smart-search.js", "registerSmartSearchFunction", sdk),
    tryRegister("./functions/enrich.js", "registerEnrichFunction", sdk),
    tryRegister("./triggers/events.js", "registerEventTriggers", sdk),
    tryRegister("./health/monitor.js", "registerHealthMonitor", sdk),
  ];
  const results = await Promise.all(tasks);
  for (const ok of results) if (ok) registered++;
  return registered;
}

/**
 * Install the periodic maintenance sweeps. The SDK surface has no cron
 * primitive: these are plain unref'd interval timers that fire a
 * `trigger mem::*`. A trigger to an unregistered function rejects
 * harmlessly (caught here), so this is safe to install before the
 * corresponding functions are wired.
 */
function installSweeps(sdk: Kernel): Array<NodeJS.Timeout> {
  const timers: Array<NodeJS.Timeout> = [];
  const HOUR = 60 * 60 * 1000;
  const DAY = 24 * HOUR;

  const fire = (functionId: string, payload: unknown) => {
    sdk
      .trigger({ function_id: functionId, payload })
      .catch(() => undefined);
  };

  const schedule = (
    enabled: boolean,
    intervalMs: number,
    functionId: string,
    payload: unknown,
  ) => {
    if (!enabled) return;
    // Small jitter spreads sweep load so they don't all fire on the
    // same tick after a restart.
    const jitter = Math.floor(Math.random() * Math.min(intervalMs, 60_000));
    const timer = setInterval(() => fire(functionId, payload), intervalMs);
    timer.unref();
    timers.push(timer);
    const kickoff = setTimeout(() => fire(functionId, payload), jitter);
    kickoff.unref();
  };

  const autoForgetInterval = parseInt(
    process.env.AUTO_FORGET_INTERVAL_MS ?? "3600000",
    10,
  );
  const consolidationInterval = parseInt(
    process.env.CONSOLIDATION_INTERVAL_MS ?? "7200000",
    10,
  );

  schedule(
    process.env.AUTO_FORGET_ENABLED !== "false",
    autoForgetInterval,
    "mem::auto-forget",
    { dryRun: false },
  );
  schedule(
    process.env.LESSON_DECAY_ENABLED !== "false",
    DAY,
    "mem::lesson-decay-sweep",
    {},
  );
  schedule(
    process.env.INSIGHT_DECAY_ENABLED !== "false",
    DAY,
    "mem::insight-decay-sweep",
    {},
  );
  schedule(true, HOUR, "mem::diagnostic::recent-searches-sweep", {});
  // On by default (opt out with CONSOLIDATION_ENABLED=false): without it,
  // observations are never distilled into KV.memories, so /stats reports 0
  // memories and hot files accumulate hundreds of duplicate observations. The
  // handler (mem::consolidate-pipeline) is wired in registerCoreFunctions.
  schedule(
    process.env.CONSOLIDATION_ENABLED !== "false",
    consolidationInterval,
    "mem::consolidate-pipeline",
    {},
  );

  return timers;
}

async function main(): Promise<void> {
  // A supervised instance never yields the brain to an unsupervised one: if
  // another memwarden serves the port, wait (holding no store and rotating no
  // log) and take over when it exits. See daemon/standby.ts.
  const supervisor = supervisorOf();
  if (supervisor) {
    await awaitPortHandoff(REST_PORT, { afterRelease: () => awaitHolderExit(getDataDir()) });
  }

  // POSIX detached processes and launchd validate/rotate their real file and
  // retain one descriptor for unref'd periodic checks. Windows stays on its
  // v0.1.0 lifecycle; systemd selects journald. Neither enters this path.
  const daemonLogMaintenance = daemonUsesFileLogging()
    ? startDaemonLogMaintenance(getDataDir())
    : undefined;

  // StoreLibsql ensures the data dir exists before opening the file, so a
  // first run against a fresh MEMWARDEN_DATA_DIR no longer crashes on boot.
  const store = new StoreLibsql({ url: STORE_URL });
  const sdk = registerWorker(
    "in-process",
    {
      workerName: "memwarden",
      invocationTimeoutMs: 180000,
    },
    { store },
  );

  // The API lifecycle callback is registered before the HTTP server starts;
  // it is bound to the real graceful shutdown implementation below as soon as
  // all resources exist.
  let requestShutdown = (): void => undefined;
  const registered = await registerFunctions(sdk, {
    dataDir: getDataDir(),
    dbPath: store.localFilePath(),
    requestShutdown: () => requestShutdown(),
    supervisor,
  });
  console.log(
    `[memwarden] kernel ready — ${registered} function module(s) registered, store=${STORE_URL}`,
  );

  // Semantic memory: wire the embedding provider and the (TurboQuant-
  // compressed by default) vector index. With no provider, memwarden runs
  // BM25-only — identical to the prior behavior. The model loads lazily on
  // first observe/search; warm it in the background so the first request is
  // fast without blocking boot.
  let embeddingWarmup: Promise<void> | null = null;
  const embProvider = createEmbeddingProvider();
  if (embProvider) {
    // Don't claim semantic memory is on before confirming the optional
    // '@huggingface/transformers' package is actually present — it's a
    // devDependency, so `npx memwarden` installs run BM25-only. Probe once
    // (cheap module resolve, no model download); only wire the vector index
    // and advertise TurboQuant when the package is really there. Otherwise
    // print an honest, actionable line and stay clean BM25 (no provider set,
    // so search never logs recurring "vector stream failed" warnings).
    const available = await LocalEmbeddingProvider.isAvailable();
    if (available) {
      setEmbeddingProvider(embProvider);
      // Honors MEMWARDEN_VECTOR_BACKEND (default typescript); a failed
      // native load logs and falls back, so the label printed below is
      // always the engine that will actually serve search.
      const vectorIndex = await makeConfiguredVectorIndex(embProvider.dimensions);
      setVectorIndex(vectorIndex);
      console.log(
        `[memwarden] semantic memory: ${embProvider.name} (${embProvider.dimensions}d), ` +
          `vector backend=${vectorIndex.backendLabel} (loading in background)`,
      );
      const warmable = embProvider as { warmup?: () => Promise<void> };
      if (typeof warmable.warmup === "function") {
        embeddingWarmup = warmable.warmup().catch((err: unknown) => {
          console.warn(
            `[memwarden] embedding model warmup failed — vector stream stays off until it loads:`,
            err instanceof Error ? err.message : err,
          );
        });
      }
    } else {
      console.log(
        `[memwarden] semantic memory: BM25-only (optional '@huggingface/transformers' not installed). ` +
          `Enable on-device vectors + TurboQuant with: npm i -g @huggingface/transformers`,
      );
    }
  } else {
    console.log(`[memwarden] semantic memory: disabled (BM25-only)`);
  }

  const http = startHttpServer(sdk, { port: REST_PORT });
  // Race-safe self-heal: if another memwarden already holds the port, this
  // spawn is redundant — exit cleanly (0) rather than crash, so concurrent
  // ensureDaemon() callers never surface an error. A supervised instance that
  // lost the race exits for a retry instead: its relaunch waits in standby.
  // Exit 0 would tell launchd/systemd the job is done and leave the winner
  // unsupervised.
  http.server.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "EADDRINUSE") {
      void (async () => {
        const code = exitCodeForAddrInUse(
          supervisor !== null,
          supervisor !== null ? await probePort(REST_PORT) : "foreign",
        );
        console.log(
          code !== 0
            ? `[memwarden] port ${REST_PORT} taken by another memwarden during boot; ` +
                `exiting so ${supervisor} relaunches this instance in standby.`
            : `[memwarden] port ${REST_PORT} already in use — another instance is running; exiting.`,
        );
        process.exit(code);
      })();
      return;
    }
    console.error(`[memwarden] HTTP server error:`, err);
    process.exit(1);
  });
  // The pidfile marks this process as the brain's daemon from the moment it
  // holds the port until its store is closed, so a standby successor waits
  // for the process to exit, not just for the port (see daemon/standby.ts).
  let searchWarmupTimer: NodeJS.Timeout | undefined;
  http.server.once("listening", () => {
    writeDaemonPidfile(getDataDir());
    searchWarmupTimer = setTimeout(() => {
      void warmSearchIndex(new StateKV(sdk)).catch((err: unknown) => {
        console.warn(
          `[memwarden] search index warmup failed — first recall will retry:`,
          err instanceof Error ? err.message : err,
        );
      });
    }, 250);
    searchWarmupTimer.unref();
  });
  console.log(
    `[memwarden] REST API: http://127.0.0.1:${REST_PORT}/memwarden/*`,
  );

  // The memory proxy — the universal cross-tool layer. Off until an upstream
  // is configured (it has nothing to forward to otherwise). When on, point
  // any OpenAI-compatible tool's base URL at it and every model call, local
  // or paid, flows through memwarden's recall + capture.
  let proxy: { close(): Promise<void> } | undefined;
  const upstreamUrl = getUpstreamUrl();
  if (isProxyEnabled() && upstreamUrl) {
    const proxyPort = getProxyPort();
    const cwd = process.cwd();
    proxy = startProxyServer({
      port: proxyPort,
      upstreamUrl,
      daemonUrl: `http://127.0.0.1:${REST_PORT}`,
      project: cwd,
      cwd,
      ...(getUpstreamKey() ? { upstreamKey: getUpstreamKey() as string } : {}),
      ...(getSecret() ? { secret: getSecret() as string } : {}),
    });
    console.log(
      `[memwarden] memory proxy: http://127.0.0.1:${proxyPort}/v1 -> ${upstreamUrl} ` +
        `(point any OpenAI-compatible tool here for automatic memory)`,
    );
  }

  const timers = installSweeps(sdk);

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (searchWarmupTimer) clearTimeout(searchWarmupTimer);
    daemonLogMaintenance?.stop();
    console.log(`\n[memwarden] Shutting down...`);
    for (const t of timers) clearInterval(t);
    await http.close().catch(() => undefined);
    if (proxy) await proxy.close().catch(() => undefined);
    // transformers.js owns ONNX native sessions. Let warmup settle and dispose
    // them explicitly before Node tears down native mutexes; an immediate
    // process.exit here used to crash after an otherwise-clean `down`.
    if (embeddingWarmup) await embeddingWarmup.catch(() => undefined);
    // Never let a pre-rebuild or mid-backfill process replace the last complete
    // checkpoint with its partial in-memory index.
    await persistVectorIndexForShutdown(new StateKV(sdk)).catch(() => false);
    const provider = getEmbeddingProvider();
    if (provider?.dispose) {
      await Promise.resolve(provider.dispose()).catch((err: unknown) => {
        console.warn(
          `[memwarden] embedding shutdown failed:`,
          err instanceof Error ? err.message : err,
        );
      });
    }
    setEmbeddingProvider(null);
    setVectorIndex(null);
    await sdk.shutdown();
    removeDaemonPidfile(getDataDir());
    process.exitCode = 0;
  };
  requestShutdown = () => void shutdown();
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

main().catch((err) => {
  console.error(`[memwarden] Fatal:`, err);
  process.exit(1);
});
