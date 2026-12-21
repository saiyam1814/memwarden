#!/usr/bin/env node
//
// memwarden CLI.
//
//   memwarden connect [tool]       # wire an MCP client to the local brain
//   memwarden export <file>        # write a portable Brain Bundle
//   memwarden import <file>        # load a Brain Bundle into the daemon
//
// connect writes ./.mcp.json so any MCP client shares the one local brain;
// export/import move your memory between machines via the daemon's API.

import {
  readFileSync,
  writeFileSync,
  existsSync,
  mkdirSync,
  chmodSync,
  rmSync,
  statSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import {
  writeMcpConfig,
  mcpConfigPathFor,
  buildMcpServerEntry,
  writeClaudeHooks,
  removeClaudeHooks,
  claudeSettingsPathFor,
} from "./connect.js";
import {
  TOOLS,
  writeTool,
  unwireTool,
  toolWireState,
  writeAgentsMd,
  removeAgentsMd,
  type LaunchInfo,
} from "./tools.js";
import { HOST_HOOKS, hostHookById, hooklessToolIds } from "./host-hooks.js";
import { isBrainBundle } from "../bundle/bundle.js";
import {
  runningProcessNames,
  toolRunState,
  restartAdvice,
} from "./running.js";
import {
  handleSessionStart,
  handleCapture,
  handlePrompt,
  handleSessionEnd,
  readStdin,
  readPromptStdin,
  promptPassthrough,
  isHookHost,
  type HookHost,
} from "./hook.js";
import { ensureDaemon, daemonAlive, DAEMON_ENTRY } from "../daemon/ensure.js";
import { adopt } from "./adopt.js";
import {
  installService,
  installedService,
  serviceServes,
  uninstallService,
  type InstalledService,
} from "../daemon/service.js";
import { getSecret } from "../functions/config.js";
import { dirSizeBytes } from "../functions/doctor.js";
import {
  defangTag,
  stripUnsafeControlCharacters,
  WHY_CONTENT_TAG,
} from "../functions/injection-format.js";
import {
  canonPath,
  mergeCanonRecords,
  readCanon,
  reanchorRecord,
  recordFromMemory,
  scanForSecrets,
  verifyCanon,
  writeCanon,
  type CanonRecord,
} from "./canon.js";

import {
  DEFAULT_URL,
  targetsDefaultDaemon,
  nonDefaultTarget,
} from "./scope.js";

const DAEMON_URL = process.env.MEMWARDEN_URL ?? DEFAULT_URL;

// Absolute paths to the installed CLI and MCP bins. The configs/hooks/service
// we write bake these in, so they must point at a STABLE install — a global
// (`npm i -g memwarden`) or a project-local `node_modules/.bin`. dist/cli/bin.js -> here.
const SELF = fileURLToPath(import.meta.url);
const MCP_BIN = join(dirname(SELF), "..", "mcp", "bin.js");
const HOOK_BASE = `"${process.execPath}" "${SELF}"`;

// True when this CLI is running out of npm's transient npx cache
// (`~/.npm/_npx/<hash>/…`). That directory is garbage-collected, so any
// absolute path we bake from it (MCP command, Claude hooks, the daemon
// service unit) silently breaks once the cache is evicted. `up`/`connect`
// wire long-lived integrations, so they must refuse to run from there and
// point the user at a stable install. The one-shot `audit` needs nothing
// persistent, so it is exempt.
function runningFromNpxCache(): boolean {
  return /[\\/]_npx[\\/]/.test(SELF);
}

function requireStableInstall(cmd: string): boolean {
  if (!runningFromNpxCache()) return true;
  console.error(
    `\n[memwarden] '${cmd}' wires long-lived hooks, MCP servers, and a self-healing\n` +
      `daemon that need a stable install — but this is running from npx's transient\n` +
      `cache, which npm deletes later (the wiring would break). Install it first:\n\n` +
      `    npm install -g memwarden\n` +
      `    memwarden ${cmd}\n\n` +
      `(The zero-install \`npx memwarden audit <store>\` needs none of this.)\n`,
  );
  return false;
}

function authHeaders(): Record<string, string> {
  const h: Record<string, string> = { "content-type": "application/json" };
  // getSecret() resolves env first, then the persisted <dataDir>/secret file —
  // so CLI commands run from a plain shell still authenticate to a secured daemon.
  const secret = getSecret();
  if (secret) h["authorization"] = `Bearer ${secret}`;
  return h;
}

// The CLI persists the generated secret here so repeat `up` runs reuse the same
// value (re-generating would orphan already-wired clients). The DAEMON resolves
// its secret from the MEMWARDEN_SECRET env var (config.ts getSecret), so `up`
// loads this file into process.env and bakes it into the service environment —
// the file is the CLI's source of truth, the env var is the runtime mechanism.
function secretFilePath(dataDir: string): string {
  return join(dataDir, "secret");
}

function readPersistedSecret(dataDir: string): string | undefined {
  const path = secretFilePath(dataDir);
  if (!existsSync(path)) return undefined;
  try {
    const s = readFileSync(path, "utf8").trim();
    return s || undefined;
  } catch {
    return undefined;
  }
}

function persistSecret(dataDir: string, secret: string): void {
  try {
    mkdirSync(dataDir, { recursive: true });
    // The brain dir holds memories, the secret, and the oplog — owner-only.
    chmodSync(dataDir, 0o700);
  } catch {
    // best-effort; the write below surfaces a real error
  }
  const path = secretFilePath(dataDir);
  writeFileSync(path, secret + "\n", "utf8");
  // Owner read/write only — this is a credential.
  try {
    chmodSync(path, 0o600);
  } catch {
    // chmod can fail on some filesystems; the secret is still written
  }
}

/**
 * Resolve the API secret for `up`, generating one on first run. Priority:
 *   1. an explicit --secret flag,
 *   2. MEMWARDEN_SECRET already in the environment,
 *   3. a previously-persisted secret under the data dir,
 *   4. a freshly generated 32-byte random secret (persisted for next time).
 * The resolved value is written back into process.env so any daemon spawned by
 * ensureDaemon (which copies process.env) and every wired client inherit it.
 */
function resolveSecret(
  flagSecret: string | undefined,
  dataDir: string,
): { secret: string; generated: boolean } {
  const existing =
    (flagSecret && flagSecret.trim()) ||
    (process.env.MEMWARDEN_SECRET && process.env.MEMWARDEN_SECRET.trim()) ||
    readPersistedSecret(dataDir);
  let secret: string;
  let generated = false;
  if (existing) {
    secret = existing;
  } else {
    secret = randomBytes(32).toString("base64url");
    generated = true;
  }
  persistSecret(dataDir, secret);
  // Propagate to this process so the detached daemon spawn (ensureDaemon copies
  // process.env) enforces it, and so authHeaders() can call the daemon.
  process.env.MEMWARDEN_SECRET = secret;
  return { secret, generated };
}

function parseFlags(argv: string[]): {
  target: string;
  url: string | undefined;
  secret: string | undefined;
} {
  let target = "claude-code";
  let url: string | undefined;
  let secret: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--url") url = argv[++i];
    else if (a === "--secret") secret = argv[++i];
    else if (a && !a.startsWith("--")) target = a;
  }
  return { target, url, secret };
}

function connect(rest: string[]): void {
  if (!requireStableInstall("connect")) {
    process.exitCode = 1;
    return;
  }
  const { target, url, secret } = parseFlags(rest);
  const withHooks = rest.includes("--with-hooks");
  // Launch the local built MCP bin so the config works before publish.
  const opts = {
    ...(url ? { url } : {}),
    ...(secret ? { secret } : {}),
    mcpCommand: process.execPath,
    mcpArgs: [MCP_BIN],
  };
  const path = mcpConfigPathFor(target, process.cwd());
  const { created } = writeMcpConfig(path, opts);
  console.log(
    `[memwarden] ${created ? "wrote" : "updated"} ${path} — '${target}' now shares the local brain.`,
  );

  if (withHooks) {
    const settings = claudeSettingsPathFor(process.cwd());
    writeClaudeHooks(settings, HOOK_BASE);
    console.log(
      `[memwarden] wrote ${settings} — SessionStart auto-injects this project's memory; PostToolUse auto-captures.`,
    );
  } else {
    console.log(
      `[memwarden] tip: add --with-hooks to auto-inject context on session start and capture automatically.`,
    );
  }
}

async function hook(rest: string[]): Promise<void> {
  const event = rest[0];
  // --host <id> selects the host dialect (stdin parsing + reply schema).
  // An unknown host degrades to the claude-code dialect rather than failing:
  // a hook must never be the thing that breaks an agent's turn.
  const hostIdx = rest.indexOf("--host");
  const hostArg = hostIdx >= 0 ? rest[hostIdx + 1] : undefined;
  const host: HookHost =
    hostArg && isHookHost(hostArg) ? hostArg : "claude-code";
  if (hostArg && !isHookHost(hostArg)) {
    console.error(`[memwarden] unknown hook host '${hostArg}' — using claude-code dialect`);
  }
  const raw = event === "prompt" ? await readPromptStdin() : await readStdin();
  if (raw === null) {
    const allow = promptPassthrough(host);
    if (allow) process.stdout.write(allow);
    return;
  }
  const secret = getSecret();
  const deps = {
    baseUrl: DAEMON_URL,
    host,
    ...(secret ? { secret } : {}),
  };
  let out = "";
  if (event === "session-start") out = await handleSessionStart(raw, deps);
  else if (event === "capture") out = await handleCapture(raw, deps);
  else if (event === "prompt") out = await handlePrompt(raw, deps);
  else if (event === "session-end") out = await handleSessionEnd(raw, deps);
  if (out) process.stdout.write(out);
}

async function exportBrain(file: string | undefined): Promise<void> {
  if (!file) throw new Error("usage: memwarden export <file>");
  const res = await fetch(`${DAEMON_URL}/memwarden/export`, {
    headers: authHeaders(),
  });
  if (!res.ok) throw new Error(`export failed: HTTP ${res.status}`);
  const bundle = (await res.json()) as { sessions?: unknown[] };
  writeFileSync(file, JSON.stringify(bundle, null, 2) + "\n", "utf8");
  console.log(
    `[memwarden] exported brain to ${file} (${bundle.sessions?.length ?? 0} sessions).`,
  );
}

// memwarden repair --legacy | --plain — see functions/repair.ts. Dry run by
// default: it prints what would change and touches nothing until --apply.
async function repair(rest: string[]): Promise<void> {
  const legacy = rest.includes("--legacy");
  const plain = rest.includes("--plain");
  if (legacy === plain) {
    throw new Error(
      "usage: memwarden repair --legacy|--plain [--apply] [--limit N] [--json]",
    );
  }
  const apply = rest.includes("--apply");
  const limitArg = rest[rest.indexOf("--limit") + 1];
  const limit = rest.includes("--limit") ? Number(limitArg) : undefined;
  if (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) {
    throw new Error(`--limit must be a positive integer (got "${limitArg ?? ""}")`);
  }
  if (plain) return repairPlain(rest, apply, limit);
  const res = await fetch(`${DAEMON_URL}/memwarden/repair/legacy`, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({ apply, ...(limit !== undefined ? { limit } : {}) }),
  });
  if (!res.ok) throw new Error(`repair failed: HTTP ${res.status}`);
  const r = (await res.json()) as {
    scanned: number;
    legacy: number;
    repaired: number;
    retired: number;
    unrecoverable: number;
    failed: number;
    samples: Array<{ id: string; before: string; after: string }>;
  };
  if (rest.includes("--json")) {
    console.log(JSON.stringify(r, null, 2));
    return;
  }
  console.log(`\n  memwarden repair --legacy${apply ? "" : " (dry run)"}\n`);
  console.log(`    memories scanned    ${r.scanned}`);
  console.log(`    legacy-shaped       ${r.legacy} (tool-name title, raw JSON body, no facts/concepts)`);
  console.log(`    ${apply ? "repaired          " : "would repair      "}  ${r.repaired} (re-extracted: edits, writes, errors, facts)`);
  console.log(`    ${apply ? "retired           " : "would retire      "}  ${r.retired} (plain reads; the file is its own record)`);
  if (r.unrecoverable) console.log(`    left as is          ${r.unrecoverable} (nothing readable to recover)`);
  if (r.failed) console.log(`    failed              ${r.failed} (left untouched; safe to rerun)`);
  for (const s of r.samples) console.log(`      ${s.before.padEnd(18)} -> ${s.after}`);
  console.log(
    apply
      ? `\n  Repaired rows were replaced by re-extracted successors carrying their original\n  evidence; every legacy row was retired with a delete receipt. Run\n  \`memwarden compact\` to drop the old payloads from history.\n`
      : `\n  Nothing was changed. Rerun with --apply to repair.\n`,
  );
}

interface PlainRepairBody {
  scanned: number;
  plain: number;
  keptVerified: number;
  retirable: number;
  retired: number;
  failed: number;
  archive?: string;
  byType: Record<string, number>;
  samples: Array<{ id: string; title: string }>;
}

/** Retired per request: each forget walks the store, so a whole brain in one
 * request can outlive the client's fetch timeout while the daemon keeps going. */
const PLAIN_REPAIR_BATCH = 500;

async function postPlainRepair(apply: boolean, limit?: number): Promise<PlainRepairBody> {
  const res = await fetch(`${DAEMON_URL}/memwarden/repair/plain`, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({ apply, ...(limit !== undefined ? { limit } : {}) }),
  });
  if (res.status === 404) {
    throw new Error("repair --plain needs a 0.2.1+ daemon: restart it with 'memwarden up'");
  }
  if (!res.ok) throw new Error(`repair failed: HTTP ${res.status}`);
  return (await res.json()) as PlainRepairBody;
}

async function repairPlain(
  rest: string[],
  apply: boolean,
  limit: number | undefined,
): Promise<void> {
  // The first response describes the brain before anything was retired; later
  // batches only add to the retired/failed tallies.
  const want = limit ?? Infinity;
  const r = await postPlainRepair(apply, apply ? Math.min(want, PLAIN_REPAIR_BATCH) : limit);
  if (apply) {
    let lastRetired = r.retired;
    while (lastRetired > 0 && r.retired + r.failed < Math.min(want, r.retirable)) {
      const next = await postPlainRepair(
        true,
        Math.min(want - r.retired - r.failed, PLAIN_REPAIR_BATCH),
      );
      r.retired += next.retired;
      r.failed += next.failed;
      if (next.archive) r.archive = next.archive;
      lastRetired = next.retired;
    }
  }
  if (rest.includes("--json")) {
    console.log(JSON.stringify(r, null, 2));
    return;
  }
  const kinds = Object.entries(r.byType)
    .sort((a, b) => b[1] - a[1])
    .map(([k, n]) => `${n} ${k.replace("_", " ")}`)
    .join(", ");
  console.log(`\n  memwarden repair --plain${apply ? "" : " (dry run)"}\n`);
  console.log(`    memories scanned    ${r.scanned}`);
  console.log(`    plain captures      ${r.plain}`);
  console.log(`    kept (verified)     ${r.keptVerified} (file unchanged: still a correct pointer)`);
  console.log(
    `    ${apply ? "retired          " : "would retire     "}   ${apply ? r.retired : r.retirable}` +
      ` (stale, or evidence that can never verify${kinds ? `: ${kinds}` : ""})`,
  );
  if (r.failed) console.log(`    failed              ${r.failed} (left untouched; safe to rerun)`);
  for (const s of r.samples) console.log(`      ${s.title.slice(0, 72)}`);
  console.log(
    apply
      ? `\n  Each retired memory left a delete receipt, and its full row is archived at\n    ${r.archive ?? "(nothing retired)"}\n  so it can be restored even after \`memwarden compact --prune-history\`.\n`
      : r.retirable
        ? `\n  These were promoted by the pre-0.2.0 retention sweep from single plain captures\n  (a known read-only shell, search, read, or fetch tool) that hold nothing their\n  files lack. Manual, consolidated, edit/write-tool, shell-write, and failure\n  memories are never candidates. Rerun with --apply to retire them; every row is\n  archived first.\n`
        : `\n  Nothing to retire.\n`,
  );
}

async function doctor(rest: string[]): Promise<void> {
  const path = rest.find((a) => !a.startsWith("--")) ?? ".";
  const root = path === "." ? process.cwd() : path;
  // Scope the audit to THIS project by default so `doctor .` in repo A never
  // pools stale/conflict findings against unrelated repos. project is derived
  // the same way the capture path does it: the project IS the cwd/root (see
  // cli/hook.ts, which sends `project: cwd`). Pass --all-projects for a
  // whole-brain audit across every project.
  const allProjects = rest.includes("--all-projects");
  const fixStale = rest.includes("--fix-stale");
  const erase = rest.includes("--erase");
  const body: { root: string; project?: string } = { root };
  if (!allProjects) body.project = root;
  const res = await fetch(`${DAEMON_URL}/memwarden/doctor`, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`doctor failed: HTTP ${res.status}`);
  const r = (await res.json()) as {
    total: number;
    safe: number;
    verified: number;
    cosmetic?: number;
    sourcedUnverified: number;
    stale: Array<{ id: string; title: string; reason: string }>;
    unsourced: Array<{ id: string; title: string; reason: string }>;
    conflicts: Array<{
      olderTitle: string;
      newerTitle: string;
      subject: string;
      reason: string;
    }>;
    footprint?: { bytesOnDisk: number; dataDir: string; oplogEntries: number };
  };
  console.log(
    `\nmemwarden doctor — ${root}${allProjects ? " (all projects)" : " (this project)"}\n`,
  );
  console.log(`  VERIFIED:        ${r.verified} memories (byte-identical to capture)`);
  console.log(
    `  COSMETIC:        ${r.cosmetic ?? 0} memories (normalized content current; bytes differ)`,
  );
  console.log(`  SOURCED:         ${r.sourcedUnverified} memories (sourced, not content-verified)`);
  console.log(`  STALE:           ${r.stale.length} memories reference files that changed/deleted`);
  console.log(`  UNSOURCED:       ${r.unsourced.length} memories have no evidence`);
  console.log(`  CONFLICTS:       ${r.conflicts.length} possible contradictions\n`);
  for (const s of r.stale.slice(0, fixStale ? r.stale.length : 5)) {
    console.log(`  [stale]     ${s.title} (${s.id}) — ${s.reason}`);
  }
  for (const u of r.unsourced.slice(0, 5)) {
    console.log(`  [unsourced] ${u.title} (${u.id}) — ${u.reason}`);
  }
  for (const c of r.conflicts.slice(0, 5)) {
    console.log(
      `  [conflict] ${c.newerTitle} may contradict ${c.olderTitle} — ${c.reason}`,
    );
  }
  if (r.footprint) {
    const mb = r.footprint.bytesOnDisk / (1024 * 1024);
    const size = mb >= 1 ? `${mb.toFixed(1)} MB` : `${Math.ceil(r.footprint.bytesOnDisk / 1024)} KB`;
    console.log(
      `\n  FOOTPRINT:       ${size} on disk at ${r.footprint.dataDir} · ${r.footprint.oplogEntries} oplog entries`,
    );
  }
  console.log(`\n  ${r.total} memories audited.`);
  if (r.stale.length > 0 && !fixStale) {
    console.log(
      `  Tip: \`memwarden why <id>\` explains one memory; \`memwarden doctor . --fix-stale\` forgets all stale ones.`,
    );
  }
  console.log("");

  if (fixStale) {
    if (r.stale.length === 0) {
      console.log("  --fix-stale: nothing to forget.\n");
      return;
    }
    console.log(
      `  --fix-stale: forgetting ${r.stale.length} stale memor${r.stale.length === 1 ? "y" : "ies"}` +
        (erase ? " with --erase" : "") +
        "…\n",
    );
    let ok = 0;
    let fail = 0;
    for (const s of r.stale) {
      const fr = await fetch(`${DAEMON_URL}/memwarden/forget`, {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({ observation_id: s.id, erase }),
      });
      if (!fr.ok) {
        fail++;
        console.log(`    ✗ ${s.id} — HTTP ${fr.status}`);
        continue;
      }
      const body = (await fr.json()) as { deleted?: boolean; reason?: string };
      if (body.deleted) {
        ok++;
        console.log(`    ✓ forgot ${s.id} (${s.title})`);
      } else {
        fail++;
        console.log(`    ✗ ${s.id} — ${body.reason ?? "not deleted"}`);
      }
    }
    console.log(
      `\n  Fixed: ${ok} forgotten` +
        (fail ? `, ${fail} failed` : "") +
        (erase
          ? ". Run `memwarden compact` later to reclaim bytes.\n"
          : ". To remove their content from history too, run `memwarden compact`:\n" +
            "  one pass erases every forgotten memory's payloads. (--erase does it per\n" +
            "  memory, re-verifying the whole chain each time, which is slow in bulk.)\n"),
    );
  }
}

// memwarden why <obsId> — explain one memory's trust verdict against the
// live checkout. The complementary surface to the firewall: when SessionStart
// refuses something, this is the one-command answer to "why?".
async function why(rest: string[]): Promise<void> {
  const obsId = rest.find((a) => !a.startsWith("--"));
  if (!obsId) throw new Error("usage: memwarden why <observationId> [--root path] [--content] [--json]");
  let root = process.cwd();
  const rootIdx = rest.indexOf("--root");
  if (rootIdx >= 0 && rest[rootIdx + 1]) root = rest[rootIdx + 1]!;
  const showContent = rest.includes("--content");
  const res = await fetch(`${DAEMON_URL}/memwarden/why`, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({
      observation_id: obsId,
      root,
      ...(showContent ? { include_content: true } : {}),
    }),
  });
  if (!res.ok) throw new Error(`why failed: HTTP ${res.status}`);
  const r = (await res.json()) as {
    found: boolean;
    observationId: string;
    reason?: string;
    observation?: {
      id: string;
      title?: string;
      narrative?: string;
      type: string;
      timestamp: string;
      sessionId: string;
    };
    session?: { id: string; project: string; cwd: string; agentId?: string };
    verdict?: { status: string; reason: string; trust: string };
    injectable?: boolean;
    provenance?: { files?: string[]; fileHashes?: Record<string, string>; cwd?: string };
    content?: string;
    contentTruncated?: boolean;
    advice?: string;
  };
  if (rest.includes("--json")) {
    console.log(JSON.stringify(r, null, 2));
    return;
  }
  if (!r.found) {
    console.log(`\n  Not found: ${r.reason ?? "unknown id"}\n`);
    process.exitCode = 1;
    return;
  }
  const o = r.observation!;
  const v = r.verdict!;
  // The core/API response already omits refused title/narrative by default
  // and returns only a bounded, framed block after explicit opt-in. This
  // renderer never reconstructs that block from raw fields. Keep one-line
  // metadata cleanup as defense in depth when talking to an older daemon.
  const cleanText = (s: string): string =>
    defangTag(stripUnsafeControlCharacters(s), WHY_CONTENT_TAG);
  // Single-line variant for metadata (verdict reasons embed repo-controlled
  // FILE NAMES, which can carry newlines/control sequences): flatten to one
  // line so hostile metadata cannot fabricate its own output lines.
  const cleanLine = (s: string): string => cleanText(s).replace(/\s*\n\s*/g, " ");
  const refusedByPolicy = r.injectable !== true;
  console.log(`\nmemwarden why — ${cleanLine(o.id)}\n`);
  if (!refusedByPolicy && typeof o.title === "string") {
    console.log(`  title      ${cleanLine(o.title)}`);
  } else if (showContent && r.content) {
    console.log(`  title      (included inside the framed content block below)`);
  } else {
    console.log(
      `  title      (withheld — this memory is refused under the current policy; add --content to print it as quoted data)`,
    );
  }
  console.log(`  type       ${cleanLine(o.type)} · captured ${cleanLine(o.timestamp)}`);
  console.log(
    `  session    ${cleanLine(o.sessionId)}` +
      (r.session?.agentId ? ` (${cleanLine(r.session.agentId)})` : ""),
  );
  if (r.session) console.log(`  project    ${cleanLine(r.session.project)}`);
  console.log(
    `  verdict    [${cleanLine(v.trust)}] ${cleanLine(v.status)} — ${cleanLine(v.reason)}`,
  );
  console.log(`  injectable ${r.injectable ? "yes (under current policy)" : "no — firewall / policy withholds it"}`);
  const files = r.provenance?.files ?? [];
  const hashes = r.provenance?.fileHashes ?? {};
  if (files.length > 0) {
    console.log(`  evidence`);
    for (const f of files.slice(0, 8)) {
      const h = hashes[f];
      console.log(
        `    ${cleanLine(f)}${h ? `  sha256:${h.slice(0, 12)}…` : "  (no hash at capture)"}`,
      );
    }
  } else {
    console.log(`  evidence   none (unsourced or command-only)`);
  }
  if (showContent) {
    if (r.content) {
      console.log("");
      // Print the server-produced block verbatim. Reframing a raw narrative in
      // the client would put the security decision on the wrong side of HTTP.
      console.log(r.content);
      if (r.contentTruncated) {
        console.log("\n  (content truncated at the explain API limit)");
      }
    } else {
      console.log(
        "\n  content withheld: daemon did not return the required framed content block",
      );
    }
  }
  if (r.advice) console.log(`\n  → ${cleanLine(r.advice)}`);
  console.log("");
}

// memwarden forget <obsId> — delete one memory and print the tamper-evident
// receipt: the oplog entries proving the write and the delete, chain status,
// and a hash over the receipt itself. An id that doesn't exist reports
// exactly that — never a fake success. --erase additionally nulls the
// memory's oplog payloads in place (chain-safe on v2 entries; points at
// `memwarden compact` when legacy v1 entries block it).
async function forget(rest: string[]): Promise<void> {
  const obsId = rest.find((a) => !a.startsWith("--"));
  if (!obsId) throw new Error("usage: memwarden forget <observationId> [--erase] [--json]");
  const erase = rest.includes("--erase");
  const res = await fetch(`${DAEMON_URL}/memwarden/forget`, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({ observation_id: obsId, erase }),
  });
  if (!res.ok) throw new Error(`forget failed: HTTP ${res.status}`);
  const r = (await res.json()) as {
    deleted: boolean;
    reason?: string;
    eraseBlocked?: string;
    receipt?: {
      obsId: string;
      title: string;
      deletedAt: string;
      deleteEntry: { id: number; ts: string; hash: string } | null;
      createEntry: { id: number; ts: string; hash: string } | null;
      chainIntact: boolean;
      contentErased: boolean;
      eraseIncomplete?: string | null;
      receiptHash: string;
    };
  };
  if (rest.includes("--json")) {
    console.log(JSON.stringify(r, null, 2));
    return;
  }
  if (!r.deleted) {
    console.log(`\n  Not deleted: ${r.reason ?? "unknown reason"}\n`);
    process.exitCode = 1;
    return;
  }
  const rec = r.receipt!;
  console.log(`\n  Deleted "${rec.title}" (${rec.obsId})\n`);
  if (rec.contentErased) {
    console.log(
      `  Removed from the active store, search, recall, and every index — and its\n` +
        `  content was erased from the oplog in place (the chain still verifies:\n` +
        `  entry hashes cover the content's hash, which stays as the commitment).\n`,
    );
  } else if (r.eraseBlocked) {
    console.log(
      `  Removed from the active store, search, recall, and every index.\n` +
        `  Erase was requested but blocked: ${r.eraseBlocked}.\n`,
    );
  } else {
    console.log(
      `  Removed from the active store, search, recall, and every index.\n` +
        `  Honest scope: the original content remains inside the local append-only\n` +
        `  oplog (that is what makes the history tamper-evident). To erase it too,\n` +
        `  use \`memwarden forget <id> --erase\`, or \`memwarden compact\` to erase\n` +
        `  every already-forgotten memory and shrink the store.\n`,
    );
  }
  console.log(`  delete receipt`);
  if (rec.createEntry) {
    console.log(`    written   oplog #${rec.createEntry.id} at ${rec.createEntry.ts}`);
    console.log(`              hash ${rec.createEntry.hash.slice(0, 16)}…`);
  }
  if (rec.deleteEntry) {
    console.log(`    deleted   oplog #${rec.deleteEntry.id} at ${rec.deleteEntry.ts}`);
    console.log(`              hash ${rec.deleteEntry.hash.slice(0, 16)}…`);
  }
  console.log(`    chain     ${rec.chainIntact ? "intact (verified end to end)" : "BROKEN — run memwarden doctor"}`);
  console.log(`    erased    ${rec.contentErased ? "yes — content removed from the oplog" : "no — content still in the oplog"}`);
  if (rec.eraseIncomplete) {
    console.log(`    partial   ${rec.eraseIncomplete}`);
  }
  console.log(`    receipt   ${rec.receiptHash}`);
  console.log(
    `\n  The deletion is recorded in the hash-chained oplog: removing or editing\n` +
      `  the record would break the chain. Keep --json output as a shareable proof\n` +
      `  the deletion happened (it contains hashes, never the deleted content).\n`,
  );
}

// memwarden compact — one-shot oplog migration + shrink. Re-chains every
// entry as chain v2 (hashes cover the content's hash, not the content),
// erases the payloads of already-forgotten memories, anchors the old head
// hash in a compact record, and VACUUMs the database file.
//
// --prune-history adds the storage lever: superseded versions (an older
// payload for a key that has since been rewritten) lose their payload while
// keeping their content hash, so the chain still verifies. That is where the
// bytes are — the same keys get rewritten dozens of times and every old
// version sits on disk forever.
async function compact(rest: string[]): Promise<void> {
  const dryRun = rest.includes("--dry-run");
  const prune = rest.includes("--prune-history");
  const keepIdx = rest.indexOf("--keep-days");
  const keepArg = keepIdx !== -1 ? rest[keepIdx + 1] : undefined;
  if (keepIdx !== -1 && (keepArg === undefined || keepArg.startsWith("--"))) {
    throw new Error("--keep-days needs a number of days, e.g. --keep-days 7");
  }
  const keepDays = keepArg === undefined ? 7 : Number(keepArg);
  if (!Number.isFinite(keepDays) || keepDays < 0) {
    throw new Error(`--keep-days must be a number >= 0 (got "${keepArg}")`);
  }
  // A window without the flag would silently do nothing — say so instead.
  if (keepIdx !== -1 && !prune) {
    throw new Error("--keep-days only applies with --prune-history");
  }
  const res = await fetch(`${DAEMON_URL}/memwarden/compact`, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({
      dry_run: dryRun,
      ...(prune ? { prune_history: true, keep_days: keepDays } : {}),
    }),
  });
  if (res.status === 409) {
    // The daemon refused to re-anchor a broken chain; say why, verbatim.
    const refusal = (await res.json().catch(() => ({}))) as { error?: string };
    throw new Error(refusal.error ?? "compact refused: the oplog chain is broken");
  }
  if (!res.ok) throw new Error(`compact failed: HTTP ${res.status}`);
  const r = (await res.json()) as {
    entriesRewritten: number;
    erasedCount: number;
    prunedCount: number;
    payloadBytesBefore: number;
    payloadBytesAfter: number;
    previousHeadHash: string;
    compactedAt: string;
    dryRun: boolean;
    vacuum: { ok: boolean; bytesReclaimed: number | null; detail?: string };
  };
  // The claim that matters after rewriting history: does the chain still
  // verify? Asked of the daemon AFTER the write, so it checks what landed on
  // disk rather than what the planner intended.
  let chain: { verified: boolean; oplogEntries?: number; brokenAt?: number } | null = null;
  if (!r.dryRun) {
    try {
      const vres = await fetch(`${DAEMON_URL}/memwarden/verify`, { headers: authHeaders() });
      chain = (await vres.json()) as { verified: boolean; oplogEntries?: number; brokenAt?: number };
    } catch {
      chain = null; // reported as "not checked" below, never as "ok"
    }
  }
  if (rest.includes("--json")) {
    console.log(JSON.stringify({ ...r, chain }, null, 2));
    return;
  }
  console.log(`\n  memwarden compact${r.dryRun ? " (dry run — nothing was written)" : ""}\n`);
  console.log(`    entries rewritten   ${r.entriesRewritten}`);
  console.log(`    payloads erased     ${r.erasedCount} (forgotten memories only — live data untouched)`);
  console.log(
    `    payloads pruned     ${r.prunedCount}${
      prune
        ? ` (superseded versions older than ${keepDays}d — the newest value of every memory is kept)`
        : " (superseded-history pruning off — add --prune-history)"
    }`,
  );
  // Percentage rather than a third byte figure: the three numbers are rounded
  // for reading and would not visibly add up.
  const dropped = r.payloadBytesBefore - r.payloadBytesAfter;
  const pct =
    r.payloadBytesBefore > 0 ? Math.round((dropped / r.payloadBytesBefore) * 100) : 0;
  console.log(
    `    payload bytes       ${formatBytes(r.payloadBytesBefore)} -> ${formatBytes(
      r.payloadBytesAfter,
    )} (${pct >= 0 ? `${pct}% of history dropped` : `${-pct}% larger — the anchor record costs more than was dropped`})`,
  );
  console.log(
    `    previous head hash  ${r.previousHeadHash ? r.previousHeadHash : "(empty chain)"}${
      r.dryRun ? "" : "\n                        anchored in the new chain's compact record"
    }`,
  );
  if (r.dryRun) {
    console.log(`    vacuum              skipped (dry run)`);
  } else if (r.vacuum.ok) {
    console.log(
      `    vacuum              ok${
        r.vacuum.bytesReclaimed === null
          ? ""
          : ` — ${formatBytes(r.vacuum.bytesReclaimed)} reclaimed on disk`
      }`,
    );
  } else {
    console.log(`    vacuum              FAILED — ${r.vacuum.detail ?? "unknown"} (erasure still applied)`);
  }
  if (r.dryRun) {
    console.log(`    chain               unchanged (nothing was written)`);
  } else if (chain === null) {
    console.log(`    chain               NOT CHECKED — run \`memwarden verify\``);
  } else if (chain.verified) {
    console.log(
      `    chain               verified end to end${
        chain.oplogEntries === undefined ? "" : ` (${chain.oplogEntries} entries)`
      }`,
    );
  } else {
    console.log(`    chain               BROKEN at entry ${chain.brokenAt ?? "?"}`);
    process.exitCode = 1;
  }
  console.log(
    `\n  After compact every entry is chain v2: future \`memwarden forget --erase\`\n` +
      `  erases in place without breaking the chain. Receipts issued before this\n` +
      `  compaction cite pre-compaction hashes; their chain's head hash is the\n` +
      `  previousHeadHash anchored above.\n` +
      (r.prunedCount > 0
        ? `  Pruned versions keep their content hash: the chain still proves what\n` +
          `  each one held, but the old text itself is gone.\n`
        : ""),
  );
}

function formatBytes(n: number): string {
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${Math.ceil(n / 1024)} KB`;
  return `${n} B`;
}

// memwarden exclude/include — per-project firewall holes. An excluded
// project is invisible to every automatic surface: no capture, no
// injection, hooks and proxy alike. Takes effect immediately (the list is
// re-read per request), no daemon restart.
function excludedListPath(): string {
  const dataDir = process.env.MEMWARDEN_DATA_DIR ?? join(homedir(), ".memwarden");
  return join(dataDir, "excluded");
}

function readExcluded(): string[] {
  const path = excludedListPath();
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));
}

function writeExcluded(lines: string[]): void {
  const path = excludedListPath();
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, lines.join("\n") + (lines.length ? "\n" : ""), "utf8");
}

function exclude(rest: string[]): void {
  if (rest.includes("--list")) {
    const lines = readExcluded();
    if (lines.length === 0) {
      console.log("[memwarden] no excluded projects.");
      return;
    }
    console.log("[memwarden] excluded projects (no capture, no injection):");
    for (const l of lines) console.log(`  ${l}`);
    return;
  }
  const target = resolve(rest.find((a) => !a.startsWith("--")) ?? process.cwd());
  const lines = readExcluded();
  if (lines.includes(target)) {
    console.log(`[memwarden] already excluded: ${target}`);
    return;
  }
  writeExcluded([...lines, target]);
  console.log(
    `[memwarden] excluded ${target} — memwarden will not capture from or inject into this project. Undo: memwarden include ${target}`,
  );
}

function include(rest: string[]): void {
  const target = resolve(rest.find((a) => !a.startsWith("--")) ?? process.cwd());
  const lines = readExcluded();
  const next = lines.filter((l) => resolve(l) !== target);
  if (next.length === lines.length) {
    console.log(`[memwarden] not excluded: ${target}`);
    return;
  }
  writeExcluded(next);
  console.log(`[memwarden] re-included ${target}.`);
}

// memwarden audit <store> — run the memory doctor against a FOREIGN store
// (claude-mem/any SQLite, CLAUDE.md piles, Mem0-style JSON exports) without a
// daemon or any setup. `npx memwarden audit ~/.claude-mem/claude-mem.db` is
// the whole onboarding.
async function audit(rest: string[]): Promise<void> {
  const { auditStore, buildAuditPlan, renderAuditHtml } = await import("../functions/audit.js");

  // --root and --html each consume the following arg as a value (--html's is
  // optional); mark those indices so they aren't mistaken for the positional
  // store path.
  const consumed = new Set<number>();
  const rootIdx = rest.indexOf("--root");
  const root =
    rootIdx >= 0 && rest[rootIdx + 1] && !rest[rootIdx + 1]!.startsWith("--")
      ? ((consumed.add(rootIdx + 1), rest[rootIdx + 1]) as string)
      : process.cwd();

  const htmlIdx = rest.indexOf("--html");
  let htmlOut: string | undefined;
  if (htmlIdx >= 0) {
    const next = rest[htmlIdx + 1];
    if (next && !next.startsWith("--")) {
      htmlOut = next;
      consumed.add(htmlIdx + 1);
    } else {
      htmlOut = "memwarden-audit.html";
    }
  }

  const positional = rest.filter(
    (a, i) => !a.startsWith("--") && !consumed.has(i),
  );
  const storePath = positional[0];
  if (!storePath) {
    throw new Error(
      "usage: memwarden audit <store.db|store.json|CLAUDE.md|dir> [--root repo] [--json] [--html [out.html]]",
    );
  }
  const report = await auditStore(storePath, root);

  if (htmlOut) {
    writeFileSync(htmlOut, renderAuditHtml(report), "utf8");
    console.log(`[memwarden] wrote shareable audit report to ${htmlOut}`);
    if (!rest.includes("--json")) return;
  }

  if (rest.includes("--json")) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  const tty = process.stdout.isTTY === true;
  const paint = (code: string, s: string): string => (tty ? `\x1b[${code}m${s}\x1b[0m` : s);
  const red = (s: string): string => paint("31", s);
  const yellow = (s: string): string => paint("33", s);
  const green = (s: string): string => paint("32", s);
  const gray = (s: string): string => paint("90", s);
  const bold = (s: string): string => paint("1", s);

  const pct = (n: number): string =>
    report.total > 0 ? `${Math.round((n / report.total) * 100)}%` : "0%";
  const row = (label: string, n: number, note: string): string =>
    `  ${label.padEnd(12)} ${String(n).padStart(5)}  ${pct(n).padStart(4)}   ${note}`;

  console.log(`\n${bold("memwarden audit")} — ${report.store} (${report.kind})`);
  console.log(`${" ".repeat(18)}vs ${report.root}\n`);
  console.log(
    `  ${report.total} memories scanned · ${report.anchored} anchored to ${report.uniqueFiles} file(s)\n`,
  );
  console.log(row(red("MISSING"), report.missing.length, "reference files that no longer exist"));
  console.log(
    row(
      yellow("DRIFTED"),
      report.drifted.length,
      report.driftCheckable
        ? "files changed after the memory was recorded"
        : gray("not checkable — this store records no timestamps"),
    ),
  );
  console.log(row(green("PRESENT"), report.present, "files exist — existence is this store's best case"));
  console.log(row(gray("UNANCHORED"), report.unanchored, "no file evidence at all"));
  console.log("");
  for (const f of report.missing.slice(0, 5)) {
    console.log(`  ${red("[missing]")} ${f.title} — ${f.detail}`);
  }
  for (const f of report.drifted.slice(0, 5)) {
    console.log(`  ${yellow("[drifted]")} ${f.title} — ${f.detail}`);
  }
  if (report.missing.length > 0 || report.drifted.length > 0) console.log("");

  const plan = report.plan ?? buildAuditPlan(report);
  if (plan.length > 0) {
    console.log(`  ${bold("Action plan")}`);
    for (const item of plan.slice(0, 5)) {
      const label =
        item.priority === "critical"
          ? red(item.priority.toUpperCase())
          : item.priority === "high"
            ? yellow(item.priority.toUpperCase())
            : item.priority === "low"
              ? gray(item.priority.toUpperCase())
              : item.priority.toUpperCase();
      console.log(`  [${label}] ${item.title}`);
      console.log(`      ${item.detail}`);
      if (item.command) console.log(`      ${gray(item.command)}`);
    }
    console.log("");
  }

  const badCount = report.missing.length + report.drifted.length;
  if (report.anchored > 0) {
    const badPct = Math.round((badCount / report.anchored) * 100);
    console.log(
      `  ${bold(`${badCount} of ${report.anchored}`)} anchored memories (${badPct}%) are red or yellow: under\n` +
        `  memwarden's Verified Recall they would be classified STALE and never\n` +
        `  injected. PRESENT still isn't "verified" — that requires capture-time\n` +
        `  content hashes, which this store does not record.\n`,
    );
  } else {
    console.log(
      `  Nothing in this store references a file at all — none of it can be\n` +
        `  verified against the code. memwarden records file provenance with\n` +
        `  content hashes at capture, so recall can prove what is still true.\n`,
    );
  }
}

// memwarden dejafix lookup|record — the cross-agent "don't re-solve a fixed
// error" surface, scriptable from the shell. Error text comes from stdin (so you
// can pipe a failing command's output straight in) or trailing args.
async function dejafix(rest: string[]): Promise<void> {
  const sub = rest[0];
  const flags = rest.slice(1);
  const flagVal = (name: string): string | undefined => {
    const i = flags.indexOf(name);
    return i >= 0 ? flags[i + 1] : undefined;
  };
  const cwd = flagVal("--cwd") ?? process.cwd();
  const positional = flags.filter((a, i) => !a.startsWith("--") && !(i > 0 && flags[i - 1]?.startsWith("--")));
  const piped = process.stdin.isTTY ? "" : await readStdin();
  const errorText = (piped.trim() || positional.join(" ")).trim();

  if (sub === "lookup") {
    if (!errorText) throw new Error("usage: memwarden dejafix lookup [--cwd dir] < error.txt");
    const res = await fetch(`${DAEMON_URL}/memwarden/dejafix/lookup`, {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ error_text: errorText, cwd }),
    });
    if (!res.ok) throw new Error(`dejafix lookup failed: HTTP ${res.status}`);
    const r = (await res.json()) as {
      signature: string | null;
      fixes: Array<{ fix: string; rootCause?: string; tool?: string; timestamp: string; badge: string }>;
    };
    if (!r.signature) {
      console.log("\n  No error signature found in the input.\n");
      return;
    }
    console.log(`\nDéjà Fix — signature: ${r.signature}\n`);
    if (r.fixes.length === 0) {
      console.log("  No verified prior fix for this error in this project.\n");
      return;
    }
    for (const f of r.fixes) {
      const who = f.tool ? `${f.tool}, ` : "";
      console.log(`  [${f.badge}] (${who}${f.timestamp.slice(0, 10)})`);
      if (f.rootCause) console.log(`    root cause: ${f.rootCause}`);
      console.log(`    fix: ${f.fix}\n`);
    }
    return;
  }

  if (sub === "record") {
    const fix = flagVal("--fix");
    if (!fix) throw new Error('usage: memwarden dejafix record --fix "<what fixed it>" [--root-cause s] [--file f]... [--cwd dir] < error.txt');
    if (!errorText) throw new Error("dejafix record needs the error text (pipe it in or pass it as args)");
    const files: string[] = [];
    for (let i = 0; i < flags.length; i++) if (flags[i] === "--file" && flags[i + 1]) files.push(flags[i + 1] as string);
    const body: Record<string, unknown> = { error_text: errorText, fix, cwd };
    const rootCause = flagVal("--root-cause");
    if (rootCause) body["root_cause"] = rootCause;
    if (files.length > 0) body["files"] = files;
    const res = await fetch(`${DAEMON_URL}/memwarden/dejafix/record`, {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`dejafix record failed: HTTP ${res.status}`);
    const r = (await res.json()) as { recorded: boolean; signature?: string };
    console.log(
      r.recorded
        ? `\n  Recorded fix for signature: ${r.signature}\n`
        : "\n  Nothing recorded (no error signature could be derived).\n",
    );
    return;
  }

  throw new Error("usage: memwarden dejafix <lookup|record> …");
}

async function importBrain(file: string | undefined): Promise<void> {
  if (!file) throw new Error("usage: memwarden import <file>");
  const bundle: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (!isBrainBundle(bundle)) {
    throw new Error(
      `${file} is not a memwarden Brain Bundle (expected kind "memwarden.brain" from \`memwarden export\`)`,
    );
  }
  const res = await fetch(`${DAEMON_URL}/memwarden/import`, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify(bundle),
  });
  const out = (await res.json()) as { imported?: unknown };
  if (!res.ok) throw new Error(`import failed: ${JSON.stringify(out)}`);
  console.log(`[memwarden] imported brain from ${file}:`, out.imported);
}

// --- `memwarden up` -----------------------------------------------

async function up(rest: string[]): Promise<void> {
  if (!requireStableInstall("up")) {
    process.exitCode = 1;
    return;
  }
  const { url, secret: flagSecret } = parseFlags(rest);
  const daemonUrl = url ?? DAEMON_URL;
  const home = homedir();
  const all = rest.includes("--all");
  const dataDir = process.env.MEMWARDEN_DATA_DIR ?? join(home, ".memwarden");

  console.log(`\nmemwarden up\n`);

  // Wiring is USER-GLOBAL even when the daemon is not: every tool's config gets
  // this run's URL + secret baked in. So `up` against a throwaway daemon
  // repoints the user's REAL tools at it, and when that daemon goes away every
  // tool is aimed at a dead port with a dead secret. The failure is SILENT:
  // hooks embed no URL and keep hitting :3111, so `status` still reports a live
  // host while every MCP entry is broken.
  //
  // A warning is not enough — it was tried, and the configs were still
  // clobbered while the warning printed. Refuse by default; `--wire` is the
  // explicit opt-in for someone who really does want their tools pointed at a
  // non-default address.
  const forceWire = rest.includes("--wire");
  const wireTools = targetsDefaultDaemon() || forceWire;
  if (!wireTools) {
    console.log(
      `  ⚠ NON-DEFAULT daemon (${nonDefaultTarget()})\n` +
        `    Tool configs and the service are user-global and would be repointed\n` +
        `    at ${daemonUrl}, breaking your real install when this daemon goes\n` +
        `    away. Starting the daemon ONLY; nothing global will be touched.\n` +
        `    Pass --wire if you really do want every tool pointed at ${daemonUrl}.\n`,
    );
  }

  // 0. secret — generate one on first run (defense-in-depth alongside the
  //    Host-header firewall). resolveSecret persists it under the data dir,
  //    reuses an existing one across runs, and puts it in process.env so the
  //    detached daemon spawn inherits it and the service install can bake it in.
  const { secret, generated } = resolveSecret(flagSecret, dataDir);
  console.log(
    `  secret    ✓ ${generated ? "generated" : "loaded"} (${secretFilePath(dataDir)})`,
  );

  // 0.5. semantic runtime — install transformers.js into <dataDir>/runtime
  //      so recall is semantic, not lexical-only, after a plain npm install.
  //      Runs BEFORE the daemon starts so the daemon boots with it available.
  //      Skippable (--lexical-only / MEMWARDEN_EMBEDDING_PROVIDER=none) and
  //      never fatal: on failure the daemon honestly reports BM25-only.
  const lexicalOnly = rest.includes("--lexical-only");
  const embeddingOff =
    lexicalOnly ||
    (process.env.MEMWARDEN_EMBEDDING_PROVIDER ?? "local").trim().toLowerCase() ===
      "none";
  // --lexical-only has to reach the DAEMON, not just skip the installer.
  // Skipping the install alone is a no-op the moment the model is cached: the
  // daemon decides on AVAILABILITY, not intent (index.ts asks
  // LocalEmbeddingProvider.isAvailable()), so after any earlier plain `up` it
  // loads the model regardless and the flag silently does nothing. Setting the
  // env var is what actually turns the provider off (createEmbeddingProvider
  // returns null for "none"), and SERVICE_ENV_PASSTHROUGH carries it into the
  // service environment so the choice survives restarts — the same mechanism
  // the generated secret already relies on.
  if (lexicalOnly) process.env.MEMWARDEN_EMBEDDING_PROVIDER = "none";
  if (embeddingOff) {
    console.log("  semantic  - skipped (lexical-only requested)");
  } else {
    const { LocalEmbeddingProvider } = await import(
      "../embedding/local-embedding.js"
    );
    if (await LocalEmbeddingProvider.isAvailable()) {
      console.log("  semantic  ✓ local embeddings ready (all-MiniLM-L6-v2)");
    } else {
      console.log(
        "  semantic  … installing local embedding runtime (one time, ~250MB; the\n" +
          "              23MB model downloads on first use — all local, nothing\n" +
          "              leaves this machine)",
      );
      const { installSemanticRuntime } = await import("../embedding/runtime.js");
      const inst = installSemanticRuntime(dataDir);
      console.log(
        inst.ok
          ? `  semantic  ✓ installed (${inst.message})`
          : `  semantic  ⚠ install failed (${inst.message}) — recall runs\n` +
              `              lexical-only (BM25). Retry later with: memwarden up`,
      );
    }

    // 0.6. native search engine — optional, quiet, honest. When the
    //      prebuilt @memwarden/turbovec loads, the daemon auto-selects it
    //      (~0.15ms search); otherwise the TypeScript engine serves and
    //      `memwarden status` says so. Never fatal, never noisy.
    const { turbovecInstalled, installTurbovecRuntime } = await import(
      "../embedding/runtime.js"
    );
    if (turbovecInstalled(dataDir)) {
      console.log("  engine    ✓ native search engine present (turbovec)");
    } else {
      const eng = installTurbovecRuntime(dataDir);
      console.log(
        eng.ok
          ? "  engine    ✓ native search engine installed (turbovec, ~0.15ms search)"
          : `  engine    - TypeScript search engine (native engine ${eng.message})`,
      );
    }
  }

  // 1. daemon — install a self-healing OS service (starts at login, restarts
  //    on crash). Fall back to a detached spawn if there's no service manager.
  //    For the default daemon the wiring then continues; a non-default daemon
  //    starts detached and stops here.
  const sleep = (ms: number): Promise<void> =>
    new Promise((r) => setTimeout(r, ms));
  // The OS service is user-global and bakes in dataDir + secret, so a
  // non-default daemon must not install one — it would hijack the real
  // install's service. Start it detached instead: it lives for this session,
  // which is all an experiment needs.
  if (!wireTools) {
    const state = await ensureDaemon(daemonUrl, dataDir);
    console.log(
      state === "failed"
        ? `  daemon    ⚠ could not start at ${daemonUrl} (port in use?)`
        : `  daemon    ✓ ${daemonUrl}  brain: ${dataDir} (detached, no service)`,
    );
    console.log(
      `\n  Nothing global was touched. This isolated daemon stays up until you stop it.\n` +
        `    stop it:    MEMWARDEN_URL=${daemonUrl} MEMWARDEN_DATA_DIR=${dataDir} memwarden down\n` +
        `    clean up:   MEMWARDEN_URL=${daemonUrl} MEMWARDEN_DATA_DIR=${dataDir} memwarden down --data\n`,
    );
    return;
  }
  const svc = installService(dataDir, secret);
  if (svc.ok) {
    let alive = await daemonAlive(daemonUrl);
    for (let i = 0; i < 40 && !alive; i++) {
      await sleep(250);
      alive = await daemonAlive(daemonUrl);
    }
    // A daemon that survived the reload is not the one the service manages:
    // another tool started it (or it predates this version and cannot say).
    // Hand the brain to the supervised instance, which is waiting in standby,
    // so a crash gets restarted. Never leave the brain without a daemon.
    if (alive && (await servingDaemonNeedsHandoff(dataDir))) {
      const stopped = await stopTargetDaemon(dataDir);
      if (stopped === "stopped") {
        // launchd: the standby instance boots within one poll; kickstart is a
        // no-op on a running job. systemd: a stopped unit is not restarted on
        // a clean exit, so this start is what brings it up.
        // The standby needs a poll, the old process's exit (or a 5s grace for
        // a pre-0.2.1 daemon), and a boot: give the supervisor that long
        // before falling back to a detached spawn, which would leave the
        // brain unsupervised again.
        alive =
          (await ensureDaemon(daemonUrl, dataDir, 40_000, { supervisorGraceMs: 25_000 })) !==
          "failed";
        console.log(
          `  handoff   ${alive ? "✓" : "⚠"} the running daemon (started by another tool) ` +
            `${alive ? `was handed over to ${svc.kind}` : "stopped, and the service has not answered yet"}`,
        );
      }
    }
    console.log(
      `  daemon    ${alive ? "✓" : "⚠"} ${daemonUrl}  ${svc.kind}: ${svc.message}` +
        (alive ? `  brain: ${dataDir}` : "  (starting…)"),
    );
  } else {
    const state = await ensureDaemon(daemonUrl, dataDir);
    if (state === "failed") {
      console.log(
        `  daemon    ⚠ could not start at ${daemonUrl} (port in use?). ` +
          `Wiring tools anyway; start it with: node ${DAEMON_ENTRY}`,
      );
    } else {
      const note =
        svc.kind === "unsupported"
          ? process.platform === "win32"
            ? "Windows service supervision is not supported yet — the daemon runs " +
              "for this login session and self-heals on next use; rerun `memwarden up` after a reboot"
            : "background"
          : `service skipped: ${svc.message}`;
      console.log(`  daemon    ✓ ${daemonUrl}  brain: ${dataDir} (${note})`);
    }
  }

  // 2. wire each detected tool's MCP config (point it at this daemon)
  const launch: LaunchInfo = {
    command: process.execPath,
    args: [MCP_BIN],
    env: {
      MEMWARDEN_URL: daemonUrl,
      ...(secret ? { MEMWARDEN_SECRET: secret } : {}),
    },
  };
  const targets = all ? TOOLS : TOOLS.filter((t) => t.detect(home));

  console.log("");
  if (targets.length === 0) {
    console.log(
      "  no supported tools detected. Re-run with --all to wire them all anyway.",
    );
  } else {
    console.log(`  wiring ${targets.length} tool(s) (MCP):`);
    for (const t of targets) {
      const r = writeTool(t, home, launch);
      if (r.status === "skipped") {
        console.log(`    - ${t.label.padEnd(13)} skipped (${r.reason})`);
        continue;
      }
      console.log(`    ✓ ${t.label.padEnd(13)} ${r.path}`);
    }
  }

  // 3. native lifecycle hooks — mechanical auto inject + auto capture for
  //    every host with a hook (or plugin) system, not just Claude Code.
  const hookHosts = all ? HOST_HOOKS : HOST_HOOKS.filter((h) => h.detect(home));
  if (hookHosts.length > 0) {
    console.log("");
    console.log("  hooks (mechanical auto inject + auto capture):");
    for (const h of hookHosts) {
      const results = h.write(home, HOOK_BASE);
      for (const r of results) {
        if (r.status === "wired") {
          console.log(`    ✓ ${h.label.padEnd(13)} ${r.path}`);
        } else {
          console.log(`    - ${h.label.padEnd(13)} skipped (${r.reason ?? "no change"})`);
        }
      }
      if (h.note && results.some((r) => r.status === "wired")) {
        console.log(`      ${" ".repeat(13)} note: ${h.note}`);
      }
    }
  }

  // 4. AGENTS.md fallback: ONLY for detected tools that got no hook adapter
  //    (instruction-following is the last resort, hooks are the mechanism).
  //    --agents-md forces it for every tool.
  const wantAgentsMd = rest.includes("--agents-md");
  const hooklessIds = hooklessToolIds(targets.map((t) => t.id));
  const hookless = targets.filter((t) => hooklessIds.includes(t.id));
  if (wantAgentsMd || hookless.length > 0) {
    const agents = writeAgentsMd(process.cwd());
    console.log("");
    console.log(
      `  AGENTS.md ✓ ${agents.created ? "wrote" : "updated"} ${agents.path}` +
        (wantAgentsMd
          ? ""
          : ` (fallback for ${hookless.map((t) => t.label).join(", ")} — no hook system)`),
    );
  }

  // 5. restart truth, per tool — auto-discovered from the live process
  //    table instead of a blanket "restart everything". memwarden never
  //    restarts an agent itself: killing a live session to load a config
  //    would be a worse failure than the one it fixes.
  const procs = runningProcessNames();
  console.log("");
  console.log("  what actually needs a restart:");
  for (const t of targets) {
    const state = toolRunState(t.id, procs);
    console.log(`    ${state === "running" ? "⟳" : "✓"} ${t.label.padEnd(13)} ${restartAdvice(t.id, state)}`);
  }

  // 6. Prove the wiring — auto-run status so the first 10 minutes don't end
  //    with "is it working?". The live column is the difference between
  //    configured and flowing.
  console.log("");
  try {
    await status([]);
  } catch (err) {
    console.log(
      `  status    ⚠ could not print (${err instanceof Error ? err.message : err}) — run: memwarden status`,
    );
  }

  // 7. First-run funnel: if the user already has a foreign memory store,
  //    point them at the zero-install audit (the viral wedge).
  const foreign: string[] = [];
  for (const cand of [
    join(home, ".claude-mem", "claude-mem.db"),
    join(home, ".claude-mem", "claude-mem.sqlite"),
    join(home, ".mem0", "memory.json"),
  ]) {
    if (existsSync(cand)) foreign.push(cand);
  }

  console.log("  next steps:");
  console.log(
    "    1. Restart any tool marked ⟳ above (or open a NEW CLI session) so hooks load.",
  );
  if (hookHosts.some((h) => h.id === "codex")) {
    console.log(
      "    2. Codex: run /hooks once inside Codex to trust-pin the memwarden hooks.",
    );
  }
  console.log(
    `    ${hookHosts.some((h) => h.id === "codex") ? "3" : "2"}. Make a small edit, then look for it in a fresh session in the same repo.`,
  );
  console.log(
    `    ${hookHosts.some((h) => h.id === "codex") ? "4" : "3"}. Audit this project's brain: memwarden doctor .`,
  );
  if (foreign.length > 0) {
    console.log("");
    console.log("  existing memory detected — audit it before you trust it:");
    for (const f of foreign) {
      console.log(`    npx memwarden audit ${f} --root ${process.cwd()}`);
    }
  }
  console.log(
    `\n  Setup written. A live entry in memwarden status means an event reached the daemon,\n` +
      `  not that automatic recall succeeded. For manual MCP recall, use memory_resume.\n` +
      `  \`memwarden why <id>\` explains a recall decision.\n`,
  );
}

// Relative-time formatting for the heartbeat column of `memwarden status`.
function relativeTime(iso: string): string {
  const ms = Date.now() - Date.parse(iso);
  if (!Number.isFinite(ms) || ms < 5_000) return "just now";
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

/**
 * True when the daemon serving this brain is not the supervised one: it says
 * so itself (supervisor null), or it is a pre-0.2.1 daemon that still answers
 * after the service reload (that reload would have replaced a supervised one).
 */
async function servingDaemonNeedsHandoff(dataDir: string): Promise<boolean> {
  try {
    const res = await fetch(`${DAEMON_URL}/memwarden/stats`, {
      headers: authHeaders(),
      signal: AbortSignal.timeout(2500),
    });
    if (!res.ok) return false;
    const stats = (await res.json()) as StatsBody;
    if (!stats.daemon) return true;
    return (
      stats.daemon.supervisor === null && resolve(stats.daemon.dataDir) === resolve(dataDir)
    );
  } catch {
    return false;
  }
}

type StopDaemonResult = "stopped" | "not-running" | "unsupported" | "refused";

/** Ask the exact daemon serving this brain to shut down, then prove the port is
 * gone. The data-dir match is enforced again inside the authenticated daemon
 * route, so a custom/test `down` cannot kill an unrelated live installation. */
async function stopTargetDaemon(dataDir: string): Promise<StopDaemonResult> {
  if (!(await daemonAlive(DAEMON_URL))) return "not-running";
  let response: globalThis.Response;
  try {
    response = await fetch(`${DAEMON_URL}/memwarden/shutdown`, {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ data_dir: resolve(dataDir) }),
      signal: AbortSignal.timeout(3000),
    });
  } catch {
    return (await daemonAlive(DAEMON_URL)) ? "refused" : "stopped";
  }
  if (response.status === 404) return "unsupported";
  if (!response.ok) return "refused";
  for (let i = 0; i < 40; i++) {
    await new Promise((done) => setTimeout(done, 125));
    if (!(await daemonAlive(DAEMON_URL))) return "stopped";
  }
  return "refused";
}

async function down(rest: string[]): Promise<void> {
  const all = rest.includes("--all");
  const purgeData = rest.includes("--data");
  const home = homedir();
  const dataDir = process.env.MEMWARDEN_DATA_DIR ?? join(home, ".memwarden");

  // The service and every tool config are USER-GLOBAL. When this run points at
  // a throwaway daemon (custom URL/port/brain), removing them would tear down
  // the user's real installation as a side effect of tidying up an experiment.
  // Scope the damage to what was actually targeted.
  const isDefault = targetsDefaultDaemon();
  if (!isDefault) {
    const stopped = await stopTargetDaemon(dataDir);
    console.log(
      `[memwarden] this run targets a NON-DEFAULT memwarden (${nonDefaultTarget()}),\n` +
        `so the user-global launchd/systemd service and tool configs were LEFT ALONE.\n` +
        `The targeted daemon is ${stopped === "stopped" ? "stopped" : stopped === "not-running" ? "already down" : "still running"}.`,
    );
    if (stopped === "unsupported" || stopped === "refused") {
      console.error(
        `[memwarden] could not prove a clean shutdown (${stopped}); refusing destructive cleanup.`,
      );
      process.exitCode = 1;
    }
    if (purgeData) {
      // A non-default daemon with NO explicit brain dir means dataDir resolved
      // to the user-global ~/.memwarden — `--data` here would delete the REAL
      // brain while "cleaning up an experiment". Refuse; the throwaway brain
      // must be named explicitly.
      if (!process.env.MEMWARDEN_DATA_DIR) {
        console.log(
          `[memwarden] refusing --data: MEMWARDEN_DATA_DIR is not set, so it would\n` +
            `delete the DEFAULT brain at ${dataDir} while targeting a non-default daemon.\n` +
            `Set MEMWARDEN_DATA_DIR to the brain you mean, or unset the URL/port overrides.`,
        );
        process.exitCode = 1;
      } else if (stopped === "stopped" || stopped === "not-running") {
        purgeBrain(dataDir);
      }
    }
    return;
  }

  const r = uninstallService();
  if (r.ok) {
    console.log(`[memwarden] stopped and removed the ${r.kind} service.`);
  } else {
    console.log(`[memwarden] no service to remove (${r.message}).`);
  }
  const stopped = await stopTargetDaemon(dataDir);
  if (stopped === "unsupported" || stopped === "refused") {
    console.error(
      `[memwarden] could not prove the daemon exited (${stopped}); check ${join(dataDir, "daemon.log")}.`,
    );
    process.exitCode = 1;
  } else {
    console.log(
      `[memwarden] daemon ${stopped === "stopped" ? "shut down cleanly" : "is not running"}.`,
    );
  }

  if (!all) {
    console.log(
      `[memwarden] MCP entries, hooks, and AGENTS.md blocks were left in\n` +
        `place (so 'memwarden up' restores instantly). Remove everything with:\n` +
        `  memwarden down --all          # also unwire every tool\n` +
        `  memwarden down --all --data   # and delete the brain at ${dataDir}`,
    );
    return;
  }

  // Unwire every tool we know how to wire — including ones no longer
  // "detected", since a leftover config entry is exactly what we're removing.
  console.log(`[memwarden] unwiring tools:`);
  for (const t of TOOLS) {
    const u = unwireTool(t, home);
    if (u.status === "removed") {
      console.log(`    \u2713 ${t.label.padEnd(13)} MCP removed from ${u.path}`);
    } else if (u.reason !== "no config file" && u.reason !== "not wired") {
      console.log(`    \u26a0 ${t.label.padEnd(13)} skipped (${u.reason})`);
    }
  }

  // Strip memwarden's hooks from every host config (only entries whose
  // command is recognizably ours are touched — user hooks survive).
  for (const h of HOST_HOOKS) {
    for (const res of h.remove(home)) {
      if (res.status === "removed") {
        console.log(`    \u2713 ${h.label.padEnd(13)} hooks removed from ${res.path}`);
      } else if (res.status === "skipped" && res.reason) {
        console.log(`    \u26a0 ${h.label.padEnd(13)} ${res.reason}`);
      }
    }
  }

  const agents = removeAgentsMd(process.cwd());
  if (agents.removed) {
    console.log(`    \u2713 AGENTS.md      memwarden block removed (${agents.path})`);
  }
  console.log(
    `[memwarden] note: AGENTS.md blocks in OTHER projects are per-project — run\n` +
      `'memwarden down --all' from each, or delete the marked block by hand.`,
  );

  if (purgeData && (stopped === "stopped" || stopped === "not-running")) {
    purgeBrain(dataDir);
  } else if (purgeData) {
    console.error("[memwarden] refusing --data because daemon shutdown was not proven.");
    process.exitCode = 1;
  } else {
    console.log(
      `[memwarden] your brain is untouched at ${dataDir} — delete it with\n` +
        `'memwarden down --all --data' or keep it for a future 'memwarden up'.`,
    );
  }
}

/** Delete one brain directory. Always scoped to the dataDir it is handed —
 * which is MEMWARDEN_DATA_DIR when set, so `--data` already only ever removes
 * the brain this run targeted. */
function purgeBrain(dataDir: string): void {
  rmSync(dataDir, { recursive: true, force: true });
  console.log(
    `[memwarden] deleted ${dataDir} (memories, oplog, secret, embedding runtime).`,
  );
}

// --- `memwarden canon` ---------------------------------------------
//
// The portable half of Verified Recall: promote distilled memories into the
// repo as a committed, reviewable artifact that ANY checkout can re-verify.
// See src/cli/canon.ts for the format and the honesty boundary.

async function canon(rest: string[]): Promise<void> {
  const [sub, ...args] = rest;
  switch (sub) {
    case "push":
      return canonPush(args);
    case "verify":
      return canonVerify(args);
    case "pull":
      return canonPull(args);
    case "reanchor":
      return canonReanchor(args);
    default:
      console.log(
        "usage:\n" +
          "  memwarden canon push [--root dir] [--all] [--replace] [--dry-run] [--json]\n" +
          "        merge this project's verified memories into .memwarden/canon.jsonl\n" +
          "        (--replace explicitly drops Canon-only records; credentials are always blocked;\n" +
          "         --all relaxes staleness only)\n" +
          "  memwarden canon verify [--root dir] [--json] [--strict]\n" +
          "        re-hash the committed canon against THIS checkout (CI gate; --strict exits 1\n" +
          "        on real drift or unverifiable records, never on formatting-only changes)\n" +
          "  memwarden canon pull [--root dir] [--yes] [--json]\n" +
          "        load records that hold here into this machine's brain (shows them first)\n" +
          "  memwarden canon reanchor [--root dir] [--yes] [--json]\n" +
          "        assert drifted records still hold and re-hash them against this checkout\n" +
          "        (recorded as human attestation, not capture-time proof)",
      );
      process.exit(sub ? 1 : 0);
  }
}

function canonRoot(rest: string[]): string {
  const i = rest.indexOf("--root");
  return i !== -1 && rest[i + 1] ? resolve(rest[i + 1]!) : process.cwd();
}

async function canonPush(rest: string[]): Promise<void> {
  const root = canonRoot(rest);
  const asJson = rest.includes("--json");
  const dryRun = rest.includes("--dry-run");
  const replace = rest.includes("--replace");
  // Default refuses to promote memory that is ALREADY stale here — committing a
  // known-broken memory would poison every clone that trusts the artifact.
  // --all promotes regardless, for deliberate archaeology.
  const onlyGreen = !rest.includes("--all");

  // Canon inventory is a dedicated, bounded walk over stored Memory rows for
  // this exact project identity. Semantic search is ranked/incomplete and
  // returns observation-shaped wrappers, so it can never be an export API.
  const candidates: Array<Record<string, unknown>> = [];
  let cursor: string | undefined;
  const seenCursors = new Set<string>();
  for (;;) {
    const res = await fetch(`${DAEMON_URL}/memwarden/canon/export`, {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ root, limit: 250, ...(cursor ? { cursor } : {}) }),
    });
    if (!res.ok) throw new Error(`canon push failed: HTTP ${res.status}`);
    const body = (await res.json()) as {
      memories?: Array<Record<string, unknown>>;
      nextCursor?: string;
    };
    if (!Array.isArray(body.memories)) {
      throw new Error("canon push failed: daemon returned an invalid Memory page");
    }
    candidates.push(...body.memories);
    if (!body.nextCursor) break;
    if (seenCursors.has(body.nextCursor)) {
      throw new Error("canon push failed: daemon repeated an export cursor");
    }
    seenCursors.add(body.nextCursor);
    cursor = body.nextCursor;
  }

  const nowIso = new Date().toISOString();
  const seen = new Set<string>();
  const records: CanonRecord[] = [];
  const secretBlocked: Array<{ id: string; title: string; hits: string[] }> = [];
  let skippedNoEvidence = 0;
  for (const c of candidates) {
    const mem = c as Parameters<typeof recordFromMemory>[0];
    if (!mem?.id || seen.has(mem.id)) continue;
    seen.add(mem.id);
    const rec = recordFromMemory(mem, root, nowIso);
    if (!rec) {
      skippedNoEvidence++;
      continue;
    }
    // THE SECRET GATE. This file gets committed, and git history is a one-way
    // door — a leaked credential is an incident, not a delete. There is no
    // override: `--all` relaxes staleness only. A memory carrying a credential
    // is a memory to forget.
    const hits = scanForSecrets(rec);
    if (hits.length > 0) {
      secretBlocked.push({
        id: rec.id,
        title: rec.title,
        hits: Array.from(new Set(hits.map((h) => `${h.label} in ${h.field}`))),
      });
      continue;
    }
    records.push(rec);
  }

  // Promote only what holds right now. Cosmetic drift counts as holding: the
  // code is unchanged, only its formatting moved.
  let refusedStale = 0;
  let promoted = records;
  if (onlyGreen) {
    const checked = verifyCanon(records, root);
    promoted = checked
      .filter((c) => c.verdict === "verified" || c.verdict === "cosmetic")
      .map((c) => c.record);
    refusedStale = checked.length - promoted.length;
  }

  // Preserve the complete prior record for unchanged ids (stable promotedAt +
  // attestation means stable diffs), then MERGE by default so a partial local
  // brain can never erase team Canon records it has not imported. Destructive
  // replacement is available only through the explicit --replace flag.
  const existing = readCanon(root);
  if (existing.skipped > 0 && !replace && !dryRun) {
    throw new Error(
      `canon push refused to rewrite ${existing.path}: ${existing.skipped} malformed/unsupported line(s) would be lost; resolve them or use --replace explicitly`,
    );
  }
  const priorById = new Map(existing.records.map((r) => [r.id, r]));
  const stablePromoted = promoted.map((r) => {
    const prior = priorById.get(r.id);
    return prior &&
      prior.title === r.title &&
      prior.content === r.content &&
      JSON.stringify(prior.fileHashes) === JSON.stringify(r.fileHashes)
      ? prior
      : r;
  });
  const promotedIds = new Set(stablePromoted.map((r) => r.id));
  const mode = replace ? "replace" : "merge";
  const merged = mergeCanonRecords(existing.records, stablePromoted, mode);
  const preserved = merged.filter((r) => !promotedIds.has(r.id)).length;

  if (asJson) {
    console.log(
      JSON.stringify(
        {
          root,
          path: canonPath(root),
          mode,
          promoted: stablePromoted.length,
          preserved,
          total: merged.length,
          malformedLines: existing.skipped,
          refusedStale,
          skippedNoEvidence,
          secretBlocked,
          dryRun,
        },
        null,
        2,
      ),
    );
    if (!dryRun) writeCanon(root, merged);
    return;
  }

  console.log(`\nmemwarden canon push — ${root}\n`);
  console.log(`  promoted   ${stablePromoted.length} stored memories that hold against this checkout`);
  if (mode === "merge") {
    console.log(`  preserved  ${preserved} existing Canon-only records (default merge)`);
  } else {
    console.log(`  mode       replace — records absent from this brain were explicitly dropped`);
  }
  console.log(`  total      ${merged.length} records in the Canon`);
  if (existing.skipped > 0) {
    console.log(
      `  warning    ${existing.skipped} malformed/unsupported line(s) ` +
        (replace
          ? "will be dropped by explicit replace"
          : "must be resolved before a real merge"),
    );
  }
  if (refusedStale > 0) {
    console.log(
      `  refused    ${refusedStale} already stale against this checkout (use --all to promote anyway)`,
    );
  }
  if (skippedNoEvidence > 0) {
    console.log(
      `  skipped    ${skippedNoEvidence} without capture-time file hashes (nothing portable to prove)`,
    );
  }
  if (secretBlocked.length > 0) {
    console.log(
      `\n  ⛔ BLOCKED ${secretBlocked.length} memories that look like they contain credentials.\n` +
        `     This file gets committed, and git history is a one-way door — so there is\n` +
        `     no override for this gate (--all relaxes staleness only).\n`,
    );
    for (const b of secretBlocked.slice(0, 10)) {
      console.log(`     ${b.id}  ${b.title}\n       ${b.hits.join("; ")}`);
    }
    console.log(
      `\n     Inspect one with 'memwarden why <id>', then 'memwarden forget <id>' if it\n` +
        `     really holds a secret. A false positive means the memory quotes something\n` +
        `     that looks like a credential; it still should not enter the repo.\n`,
    );
  }
  if (dryRun) {
    console.log(`  --dry-run: nothing written.\n`);
    return;
  }
  const path = writeCanon(root, merged);
  console.log(
    `\n  wrote ${path}\n\n` +
      `  Commit it. Every clone can now re-verify this memory against its own\n` +
      `  checkout with 'memwarden canon verify' — no daemon, no account, no vendor.\n`,
  );
}

async function canonVerify(rest: string[]): Promise<void> {
  const root = canonRoot(rest);
  const asJson = rest.includes("--json");
  const strict = rest.includes("--strict");
  const { records, skipped, path, exists } = readCanon(root);

  if (!exists) {
    if (asJson) {
      console.log(JSON.stringify({ root, path, exists: false }, null, 2));
      return;
    }
    console.log(
      `\nno canon at ${path}\n\n` +
        `  Create one from this machine's verified memories:\n` +
        `    memwarden canon push\n`,
    );
    return;
  }

  const checked = verifyCanon(records, root);
  const verified = checked.filter((c) => c.verdict === "verified");
  const cosmetic = checked.filter((c) => c.verdict === "cosmetic");
  const stale = checked.filter((c) => c.verdict === "stale");
  const missing = checked.filter((c) => c.verdict === "missing");
  const attested = checked.filter((c) => c.record.reanchoredBy);

  if (asJson) {
    console.log(
      JSON.stringify(
        {
          root,
          path,
          total: checked.length,
          verified: verified.length,
          cosmeticDrift: cosmetic.length,
          stale: stale.length,
          unverifiable: missing.length,
          attested: attested.length,
          malformedLines: skipped,
          staleDetail: stale.map((c) => ({
            id: c.record.id,
            title: c.record.title,
            drifted: c.drifted,
          })),
        },
        null,
        2,
      ),
    );
    // Cosmetic drift must not fail CI: the code did not change, only its
    // formatting. Failing on it is how a memory gate gets deleted in week two.
    if (strict && (stale.length > 0 || missing.length > 0)) process.exit(1);
    return;
  }

  console.log(`\nmemwarden canon verify — ${root}\n`);
  console.log(`  UNCHANGED     ${verified.length} memories: every listed file is byte-identical to capture`);
  if (cosmetic.length > 0) {
    console.log(`  REFORMATTED   ${cosmetic.length} whose files only changed formatting (code unchanged)`);
  }
  console.log(`  DRIFTED       ${stale.length} reference code that genuinely changed or vanished`);
  if (missing.length > 0) {
    console.log(`  UNVERIFIABLE  ${missing.length} carry no hashes (cannot be checked — never treated as good)`);
  }
  if (attested.length > 0) {
    console.log(`  (of these, ${attested.length} were re-anchored by a human, not proven from capture)`);
  }
  if (skipped > 0) {
    console.log(
      `\n  ⚠ MALFORMED ${skipped} unreadable line(s) — likely an unresolved merge conflict in\n` +
        `    ${path}. Those records are NOT being checked. Resolve them.`,
    );
  }
  console.log("");
  for (const c of stale.slice(0, 10)) {
    console.log(`  [drifted]  ${c.record.title}\n             files: ${c.drifted.join(", ")}`);
  }
  if (stale.length > 10) console.log(`  ... and ${stale.length - 10} more`);
  console.log(
    stale.length > 0
      ? `\n  Drifted memory is refused at recall, not silently injected — nothing is\n` +
          `  quietly wrong. To fix the canon: re-capture on a current checkout and\n` +
          `  'canon push', or 'canon reanchor' to assert it still holds, or drop the\n` +
          `  dead records in review.\n`
      : `\n  Scope of this claim: a matching hash proves each listed file is unchanged\n` +
          `  since capture. It does not prove the memory is correct, and it only covers\n` +
          `  files recorded at capture time — a memory about how two modules interact\n` +
          `  can read green when only one was listed.\n`,
  );
  if (strict && (stale.length > 0 || missing.length > 0)) process.exit(1);
}

async function canonReanchor(rest: string[]): Promise<void> {
  const root = canonRoot(rest);
  const asJson = rest.includes("--json");
  const yes = rest.includes("--yes");
  const { records, path, exists } = readCanon(root);
  if (!exists) {
    console.log(`no canon at ${path} — nothing to re-anchor.`);
    return;
  }

  const checked = verifyCanon(records, root);
  const needy = checked.filter((c) => c.verdict === "stale" || c.verdict === "cosmetic");
  if (needy.length === 0) {
    console.log(`\nnothing to re-anchor — every record already matches this checkout.\n`);
    return;
  }

  // Re-anchoring asserts "I checked, this memory still holds". That is a human
  // claim, so it must be a deliberate act, and it is recorded as attestation
  // rather than proof.
  if (!yes && !asJson) {
    console.log(
      `\nmemwarden canon reanchor — ${root}\n\n` +
        `  ${needy.length} record(s) no longer match this checkout:\n`,
    );
    for (const c of needy.slice(0, 15)) {
      console.log(`    [${c.verdict}]  ${c.record.title}\n              ${c.drifted.join(", ")}`);
    }
    console.log(
      `\n  Re-anchoring recomputes their hashes against YOUR checkout and stamps you\n` +
        `  as the person asserting each memory is still true. That is an attestation,\n` +
        `  not capture-time proof, and 'canon verify' reports it that way.\n\n` +
        `  Read them first. Re-run with --yes to proceed.\n`,
    );
    return;
  }

  const by =
    process.env["MEMWARDEN_ATTEST_AS"] ??
    process.env["GIT_AUTHOR_NAME"] ??
    process.env["USER"] ??
    "unknown";
  const nowIso = new Date().toISOString();
  const byId = new Map(records.map((r) => [r.id, r]));
  let reanchored = 0;
  let undeadDropped = 0;
  for (const c of needy) {
    const next = reanchorRecord(c.record, root, by, nowIso);
    if (!next) {
      // A record whose files are gone cannot be re-anchored; leave it in place
      // and let review drop it rather than silently deleting a team's memory.
      undeadDropped++;
      continue;
    }
    byId.set(next.id, next);
    reanchored++;
  }
  const out = [...byId.values()];

  if (asJson) {
    console.log(JSON.stringify({ root, path, reanchored, unresolvable: undeadDropped, by }, null, 2));
    writeCanon(root, out);
    return;
  }
  writeCanon(root, out);
  console.log(
    `\n  re-anchored  ${reanchored} record(s) as "${by}"\n` +
      (undeadDropped > 0
        ? `  unresolvable ${undeadDropped} reference files that no longer exist — drop them in review\n`
        : "") +
      `\n  Commit it. 'canon verify' will show these as attested rather than proven.\n`,
  );
}

async function canonPull(rest: string[]): Promise<void> {
  const root = canonRoot(rest);
  const asJson = rest.includes("--json");
  const { records, path, exists } = readCanon(root);
  if (!exists) {
    console.log(`no canon at ${path} — nothing to pull.`);
    return;
  }

  // A canon is attacker-reachable: anyone who can land a commit can add records
  // that agents will read. Two defenses here, because "we frame recall as
  // untrusted data" is not enough when the label next to it says verified.
  //
  //   1. Only records that actually hold against THIS checkout are loaded.
  //      Unverifiable records (no hashes) are pure payload with zero
  //      evidentiary value — loading one is indistinguishable from injection.
  //   2. It is not silent. The records are shown and confirmation is required,
  //      so ingesting someone else's prose into your agents is a deliberate act.
  //
  // The durable answer is CODEOWNERS on .memwarden/ plus review (documented in
  // the generated .memwarden/README.md); signing is the eventual fix.
  const checked = verifyCanon(records, root);
  // Exact raw matches enter as verified; normalized-only matches enter as
  // explicitly cosmetic/current. Both commitments are stored, so recall keeps
  // the distinction instead of laundering CRLF conversion into "verified".
  const loadable = checked.filter(
    (candidate) =>
      candidate.verdict === "verified" || candidate.verdict === "cosmetic",
  );
  const yes = rest.includes("--yes");
  if (!yes && !asJson) {
    console.log(
      `\nmemwarden canon pull — ${root}\n\n` +
        `  ${loadable.length} of ${checked.length} record(s) match raw or normalized capture commitments and would\n` +
        `  be loaded into this machine's memory with honest trust labels:\n`,
    );
    for (const c of loadable.slice(0, 15)) {
      console.log(`    ${c.record.title}`);
    }
    if (loadable.length > 15) console.log(`    ... and ${loadable.length - 15} more`);
    const rejected = checked.length - loadable.length;
    if (rejected > 0) {
      console.log(
        `\n  ${rejected} refused (source-drifted or unverifiable) — they will not be loaded.`,
      );
    }
    console.log(
      `\n  These are claims written by whoever committed them, and your agents will\n` +
        `  read them. Review them, then re-run with --yes.\n`,
    );
    return;
  }

  let loaded = 0;
  let refused = checked.length - loadable.length;
  for (const candidate of loadable) {
    const record = candidate.record;
    // Re-run local verification immediately before each import, after any
    // confirmation delay. The daemon repeats the raw/normalized check at its
    // core boundary immediately before writing.
    const fresh = verifyCanon([record], root)[0];
    if (
      !fresh ||
      (fresh.verdict !== "verified" && fresh.verdict !== "cosmetic")
    ) {
      refused++;
      continue;
    }
    const res = await fetch(`${DAEMON_URL}/memwarden/canon/import`, {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({ root, record }),
    });
    if (res.ok) loaded++;
    else refused++;
  }

  if (asJson) {
    console.log(JSON.stringify({ root, path, loaded, refused }, null, 2));
    return;
  }
  console.log(
    `\nmemwarden canon pull — ${root}\n\n` +
      `  loaded    ${loaded} verified/cosmetic-current memories into this machine's brain\n` +
      (refused > 0
        ? `  refused   ${refused} without a local raw or normalized commitment match\n`
        : "") +
      `\n  Your agents now start with the team's source-current canon instead of nothing.\n`,
  );
}

// --- `memwarden fleet` ---------------------------------------------
//
// Fleet mode: the coordination surface for many agents sharing one brain.
// `fleet status` is the live swarm view — which agents are active in this
// project right now, what each is touching, and when they were last seen
// (#26). Registry rows come from mem::observe (src/functions/fleet.ts);
// orchestrators consume the same REST route via `--json`.

async function fleet(rest: string[]): Promise<void> {
  const [sub, ...args] = rest;
  if (sub !== "status") {
    console.log(
      "usage: memwarden fleet status [--cwd dir] [--json]   # agents active in this project right now",
    );
    process.exit(sub ? 1 : 0);
  }
  return fleetStatus(args);
}

/** "2m ago" for the last-seen column; falls back to the raw stamp. */
function agoLabel(iso: string): string {
  const t = Date.parse(iso);
  if (!Number.isFinite(t)) return iso;
  const s = Math.max(0, Math.round((Date.now() - t) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  return `${Math.round(s / 3600)}h ago`;
}

async function fleetStatus(rest: string[]): Promise<void> {
  const cwdIdx = rest.indexOf("--cwd");
  const project =
    cwdIdx !== -1 && rest[cwdIdx + 1]
      ? resolve(rest[cwdIdx + 1]!)
      : process.cwd();
  const asJson = rest.includes("--json");

  const res = await fetch(`${DAEMON_URL}/memwarden/fleet/status`, {
    method: "POST",
    headers: authHeaders(),
    body: JSON.stringify({ project }),
  });
  if (!res.ok) throw new Error(`fleet status failed: HTTP ${res.status}`);
  const r = (await res.json()) as {
    project: string;
    agents: Array<{
      sessionId: string;
      agentId?: string;
      host?: string;
      branch?: string;
      files: string[];
      captureCount: number;
      lastSeen: string;
    }>;
  };

  if (asJson) {
    console.log(JSON.stringify(r, null, 2));
    return;
  }

  console.log(`\nmemwarden fleet — ${project}\n`);
  if (r.agents.length === 0) {
    console.log(
      `  no agents active in this project in the last 15m.\n` +
        `  (agents appear here as their captures reach the daemon)\n`,
    );
    return;
  }
  for (const a of r.agents) {
    const who = (a.host ?? "unknown").padEnd(13);
    const id = a.agentId ?? a.sessionId.slice(0, 16);
    const branch = a.branch ? `  on ${a.branch}` : "";
    console.log(
      `  ● ${who} ${id}${branch}  — ${a.captureCount} captures, last seen ${agoLabel(a.lastSeen)}`,
    );
    if (a.files.length > 0) {
      const recent = a.files.slice(-3).reverse();
      const more = a.files.length - recent.length;
      console.log(
        `      touching: ${recent.join(", ")}${more > 0 ? ` (+${more} more)` : ""}`,
      );
    }
  }
  console.log("");
}

// --- `memwarden status` --------------------------------------------
//
// One honest snapshot: daemon + live stats, semantic recall, the vector
// backend ACTUALLY serving search, and per tool Detected -> Configured ->
// Live. "Configured" is read straight from the config files on disk (MCP
// entry, hook command); "Live" is the daemon's per-host heartbeat — a hook
// that actually ran and reached the daemon. Wired-but-never-live is the
// interesting failure this surfaces (tool needs a restart, or Codex hooks
// not yet trust-pinned).

interface StatsBody {
  /** The serving process. Absent from pre-0.2.1 daemons and library servers. */
  daemon?: { pid: number; supervisor: "launchd" | "systemd" | null; dataDir: string };
  /** When `memwarden compact` last ran, and the recency window it kept. */
  lastCompact?: { at: string; pruned: boolean; keepDays: number | null; dbBytes?: number | null } | null;
  memories?: number;
  observations?: number;
  sessions?: number;
  vectors?: number;
  vectorBackend?: string | null;
  embedding?: { provider: string; dimensions: number } | null;
  compression?: { algorithm: string; bits: number; ratio: number } | null;
  hosts?: Array<{ host?: string; lastSeen?: string }>;
  firewall?: {
    /** Absent when a new CLI is querying a pre-v2 daemon. */
    schemaVersion?: number;
    days: number;
    recalls: number;
    refused: number;
    injected: number;
    served?: {
      verified: number;
      cosmetic: number;
      sourced: number;
      unsourced: number;
      legacyUnclassified: number;
    };
    dejafix: number;
    hasData: boolean;
  } | null;
}

function ownVersion(): string {
  try {
    const pkg = JSON.parse(
      readFileSync(join(dirname(SELF), "..", "..", "package.json"), "utf8"),
    ) as { version?: string };
    return pkg.version ?? "unknown";
  } catch {
    return "unknown";
  }
}

/**
 * The serving daemon when it runs outside the installed launchd/systemd
 * service for this brain (an MCP server or other tool revived it first), or
 * null when it is supervised, unknown (pre-0.2.1 daemon), or no service is
 * installed.
 */
function unsupervisedDaemon(
  stats: StatsBody | null,
  dataDir: string,
): { pid: number; service: InstalledService } | null {
  const d = stats?.daemon;
  if (!d || d.supervisor !== null) return null;
  const service = installedService();
  if (!service || !serviceServes(service, DAEMON_URL, d.dataDir || dataDir)) return null;
  return { pid: d.pid, service };
}

async function status(rest: string[]): Promise<void> {
  const home = homedir();
  const dataDir = process.env.MEMWARDEN_DATA_DIR ?? join(home, ".memwarden");
  const version = ownVersion();
  const asJson = rest.includes("--json");

  // daemon + live stats (livez is unauthenticated; stats needs the secret)
  let stats: StatsBody | null = null;
  let daemonUp = false;
  try {
    const res = await fetch(`${DAEMON_URL}/memwarden/livez`, {
      signal: AbortSignal.timeout(5000),
    });
    daemonUp = res.ok;
  } catch {
    daemonUp = false;
  }
  if (daemonUp) {
    try {
      const res = await fetch(`${DAEMON_URL}/memwarden/stats`, {
        headers: authHeaders(),
        signal: AbortSignal.timeout(5000),
      });
      if (res.ok) stats = (await res.json()) as StatsBody;
    } catch {
      // stats stay null; daemon line still prints
    }
  }
  const lastSeen = new Map<string, string>();
  for (const h of stats?.hosts ?? []) {
    if (h.host && h.lastSeen) lastSeen.set(h.host, h.lastSeen);
  }

  // Per-tool rows: MCP state comes from the schema-exact unmerge check, the
  // hook column from each host adapter's own config file, live from the
  // daemon heartbeat. Antigravity rides the ~/.gemini family's hooks.
  interface ToolRow {
    id: string;
    label: string;
    detected: boolean;
    mcp: string;
    hooks: string;
    lastSeen: string | null;
  }
  const toolRows: ToolRow[] = TOOLS.map((t) => {
    const hookAdapter =
      hostHookById(t.id) ??
      (t.id === "antigravity" ? hostHookById("gemini") : undefined);
    const heartbeatId = hookAdapter ? hookAdapter.id : t.id;
    return {
      id: t.id,
      label: t.label,
      detected: t.detect(home),
      mcp: toolWireState(t, home),
      hooks: hookAdapter
        ? hookAdapter.wired(home)
          ? t.id === "antigravity"
            ? "via gemini"
            : "wired"
          : "—"
        : "AGENTS.md",
      lastSeen: lastSeen.get(heartbeatId) ?? null,
    };
  });
  // Gemini CLI has a hook adapter but no MCP adapter of its own (the
  // antigravity row covers the shared ~/.gemini MCP config).
  const gemini = hostHookById("gemini");
  if (gemini) {
    toolRows.push({
      id: "gemini",
      label: "Gemini CLI",
      detected: gemini.detect(home),
      mcp: "—",
      hooks: gemini.wired(home) ? "wired" : "—",
      lastSeen: lastSeen.get("gemini") ?? null,
    });
  }

  if (asJson) {
    console.log(
      JSON.stringify(
        {
          version,
          daemon: { up: daemonUp, url: DAEMON_URL, dataDir },
          stats,
          tools: toolRows,
        },
        null,
        2,
      ),
    );
    return;
  }

  console.log(`\nmemwarden status  (v${version})\n`);
  console.log(
    `  daemon    ${daemonUp ? "✓ running" : "✗ not running"}  ${DAEMON_URL}  brain: ${dataDir}` +
      (daemonUp && !stats ? "  (stats unavailable — daemon busy or secret mismatch?)" : ""),
  );
  const svcNow = installedService();
  if (svcNow && !svcNow.programOk && serviceServes(svcNow, DAEMON_URL, dataDir)) {
    console.log(
      `            ⚠ the ${svcNow.kind} service launches a node or memwarden that no longer exists\n` +
        `              (${svcNow.program.join(" ") || "unreadable"}), so it cannot restart the brain.\n` +
        `              Fix: 'memwarden up' rewrites it for this install.`,
    );
  }
  const unsupervised = unsupervisedDaemon(stats, dataDir);
  if (unsupervised) {
    console.log(
      `            ⚠ pid ${unsupervised.pid} runs outside ${unsupervised.service.kind} (another tool started it), ` +
        `so nothing restarts it if it crashes.\n` +
        `              Fix: 'memwarden up' hands it over to ${unsupervised.service.kind}.`,
    );
  }
  if (stats) {
    console.log(
      `  memory    ${stats.observations ?? 0} captures, ${stats.memories ?? 0} memories, ${stats.sessions ?? 0} sessions, ${stats.vectors ?? 0} vectors`,
    );
    // Self-diagnosis. A store with thousands of raw captures and zero distilled
    // memories is BROKEN, not idle — that exact state (15,771 observations, 0
    // memories) shipped in 0.0.5 and went unnoticed for weeks because status
    // reported it as though it were normal. A number a user cannot interpret is
    // not honesty. Say what is wrong and what to run.
    const obs = stats.observations ?? 0;
    const mems = stats.memories ?? 0;
    if (obs >= 200 && mems === 0) {
      console.log(
        `            ⚠ ${obs} captures but 0 distilled memories — distillation is not running.\n` +
          `              Upgrade (npm i -g memwarden@latest) and restart: 'memwarden down && memwarden up'.`,
      );
    }
    // What the firewall DID. Without this line memwarden's core value is
    // invisible: it blocked stale memory for six weeks on the maintainer's own
    // machine and never once said so. Silent protection reads as no protection.
    const fw = stats.firewall;
    if (fw && fw.hasData) {
      const breakdown = fw.served
        ? [
            { label: "verified", value: fw.served.verified },
            { label: "cosmetic", value: fw.served.cosmetic },
            { label: "sourced", value: fw.served.sourced },
            { label: "unsourced", value: fw.served.unsourced },
            {
              label: "legacy/unclassified",
              value: fw.served.legacyUnclassified,
            },
          ]
            .filter(({ value }) => value > 0)
            .map(({ label, value }) => `${value} ${label}`)
            .join(", ")
        : "";
      const parts = [
        `${fw.refused} stale refused`,
        `${fw.injected} memories served${breakdown ? ` (${breakdown})` : ""}`,
      ];
      if (fw.dejafix > 0) parts.push(`${fw.dejafix} déjà-fix hits`);
      console.log(
        `  firewall  ${fw.refused > 0 ? "🛡" : "✓"} ${parts.join(" · ")}` +
          `  (last ${fw.days}d, ${fw.recalls} recalls)`,
      );
    }
    // Storage honesty: a resident daemon that quietly grows to hundreds of MB
    // is a bad neighbor, and the footprint is invisible unless we print it.
    const bytes = dirSizeBytes(dataDir);
    if (bytes > 0) {
      const MB = 1024 * 1024;
      const human = (n: number): string =>
        n >= 1024 * MB ? `${(n / (1024 * MB)).toFixed(1)}GB` : `${Math.round(n / MB)}MB`;
      // Itemized, because a single total tells you nothing about what to DO.
      // The two costs have different fixes and suggesting the wrong one is
      // worse than saying nothing: compact cannot shrink the model runtime.
      // The db is a FILE (plus its -wal/-shm siblings); dirSizeBytes only
      // walks directories and would report 0 for it.
      const fileBytes = (p: string): number => {
        try {
          return statSync(p).size;
        } catch {
          return 0;
        }
      };
      const dbBytes =
        fileBytes(join(dataDir, "memwarden.db")) +
        fileBytes(join(dataDir, "memwarden.db-wal")) +
        fileBytes(join(dataDir, "memwarden.db-shm"));
      const runtimeBytes = dirSizeBytes(join(dataDir, "runtime"));
      const heavy = bytes >= 300 * MB;
      console.log(`  storage   ${heavy ? "⚠" : "✓"} ${human(bytes)} at ${dataDir}`);
      if (dbBytes > 0 || runtimeBytes > 0) {
        console.log(
          `              ${human(dbBytes)} memory + oplog · ${human(runtimeBytes)} embedding runtime`,
        );
      }
      // Only advise the lever that would actually help the dominant cost. Right
      // after a pruning compaction the remainder is mostly history inside the
      // recency window, so repeating the advice would be noise: say when the
      // next run will actually reclaim something instead.
      const last = stats?.lastCompact;
      const windowEnds =
        last?.pruned && typeof last.keepDays === "number"
          ? Date.parse(last.at) + last.keepDays * 86_400_000
          : NaN;
      const floor = typeof last?.dbBytes === "number" ? last.dbBytes : undefined;
      if (dbBytes >= 150 * MB && Number.isFinite(windowEnds) && windowEnds > Date.now()) {
        console.log(
          `              compacted ${last!.at.slice(0, 10)}; the last ${last!.keepDays} days of history are kept,` +
            ` so 'memwarden compact --prune-history' reclaims more after ${new Date(windowEnds).toISOString().slice(0, 10)}`,
        );
      } else if (dbBytes >= 150 * MB && floor !== undefined && dbBytes < floor + 100 * MB) {
        // Compaction cannot go below this: the tamper-evident chain keeps one
        // hashed row per write it has ever recorded.
        console.log(
          `              compacted ${last!.at.slice(0, 10)}; what remains is mostly the tamper-evident chain` +
            ` (one hashed row per write), which compaction keeps`,
        );
      } else if (dbBytes >= 150 * MB) {
        console.log(
          `              shrink the oplog: 'memwarden compact --prune-history'` +
            ` (drops superseded payload copies; the chain still verifies)`,
        );
      }
      if (runtimeBytes >= 250 * MB) {
        console.log(
          `              the runtime is carrying binaries for other platforms:` +
            ` rerun 'memwarden up' to prune them`,
        );
      }
    }
    console.log(
      stats.embedding
        ? `  semantic  ✓ ${stats.embedding.provider} (${stats.embedding.dimensions}d)`
        : `  semantic  ✗ lexical-only (BM25) — run 'memwarden up' to install local embeddings`,
    );
    // The backend label comes from the daemon's live VectorBackend — never a
    // guess, so a native backend that failed to load shows its TS fallback.
    const backend = stats.vectorBackend ?? "typescript";
    console.log(
      stats.compression
        ? `  vectors   ${stats.compression.algorithm} ${stats.compression.bits}-bit, ${stats.compression.ratio}x smaller (${backend})`
        : `  vectors   ${backend}`,
    );
  } else {
    const { LocalEmbeddingProvider } = await import(
      "../embedding/local-embedding.js"
    );
    const avail = await LocalEmbeddingProvider.isAvailable();
    console.log(
      avail
        ? `  semantic  ✓ embedding runtime installed (daemon down — from local check)`
        : `  semantic  ✗ embedding runtime not installed — 'memwarden up' installs it`,
    );
  }

  console.log("");
  console.log(
    `  ${"tool".padEnd(13)} ${"detected".padEnd(9)} ${"mcp".padEnd(10)} ${"hooks".padEnd(12)} live`,
  );
  const procs = runningProcessNames();
  for (const r of toolRows) {
    // Without a reachable daemon there is no heartbeat to consult — "never
    // seen" would be a claim we can't back. And when the tool is wired,
    // provably running, and its hooks have never phoned home, say the
    // actionable thing outright.
    let live = "—";
    if (r.lastSeen) {
      live = `live (${relativeTime(r.lastSeen)})`;
    } else if (r.hooks !== "AGENTS.md" && daemonUp) {
      live =
        r.hooks !== "—" && toolRunState(r.id, procs) === "running"
          ? "never seen — restart it (running with the old config)"
          : "never seen";
    }
    console.log(
      `  ${r.label.padEnd(13)} ${(r.detected ? "yes" : "no").padEnd(9)} ${r.mcp.padEnd(10)} ${r.hooks.padEnd(12)} ${live}`,
    );
  }

  const agentsPath = join(process.cwd(), "AGENTS.md");
  let agentsOn = false;
  try {
    agentsOn =
      existsSync(agentsPath) &&
      readFileSync(agentsPath, "utf8").includes("<!-- memwarden:start -->");
  } catch {
    // treated as off
  }
  console.log(
    `\n  AGENTS.md ${agentsOn ? "✓ memwarden block present (this project)" : "- no memwarden block (this project)"}`,
  );
  console.log(
    `\n  wired = config on disk points at memwarden; live = a hook from that\n` +
      `  host actually reached the daemon. Wired but never live usually means\n` +
      `  the tool needs a restart (or, for Codex, /hooks trust-pinning).\n`,
  );
}

async function footprint(rest: string[]): Promise<void> {
  const res = await fetch(`${DAEMON_URL}/memwarden/footprint`, {
    headers: authHeaders(),
    redirect: "error",
    signal: AbortSignal.timeout(2500),
  });
  if (res.status === 404) throw new Error("footprint is unavailable on this daemon");
  if (!res.ok) throw new Error(`footprint failed: HTTP ${res.status}`);
  const { schemaVersion, sampledAt, daemon, sqlite } = (await res.json()) as
    import("../observability/footprint.js").FootprintSnapshot;
  if (schemaVersion !== 1) throw new Error("unsupported footprint format");
  if (rest.includes("--json")) {
    // Only expose the documented aggregate fields, including for a manually
    // configured daemon URL.
    console.log(JSON.stringify({
      schemaVersion,
      sampledAt,
      daemon: { rssBytes: daemon.rssBytes, uptimeSeconds: daemon.uptimeSeconds },
      sqlite: sqlite ? {
        mainBytes: sqlite.mainBytes,
        walBytes: sqlite.walBytes,
        shmBytes: sqlite.shmBytes,
        totalBytes: sqlite.totalBytes,
      } : null,
    }));
    return;
  }
  const mib = (bytes: number): string => (bytes / 1024 ** 2).toFixed(1);
  console.log(`Daemon: ${mib(daemon.rssBytes)} MiB RSS · ${daemon.uptimeSeconds}s uptime`);
  console.log(sqlite ? `SQLite: ${mib(sqlite.totalBytes)} MiB (DB, WAL, SHM)` : "SQLite: unavailable");
}

function printUsage(): void {
  console.log(
    "usage:\n" +
      "  memwarden up [--all] [--agents-md] [--lexical-only] [--url URL] [--secret S]\n" +
      "                                                    # start daemon + wire every installed tool (--lexical-only skips local embeddings)\n" +
      "  memwarden down [--all] [--data]                 # stop service; --all unwires every tool + hooks, --data deletes the brain\n" +
      "  memwarden footprint [--json]                    # daemon RSS and SQLite file sizes; no store scan\n" +
      "  memwarden status [--json]                       # daemon, semantic, vector backend, per-tool detected/mcp/hooks/live\n" +
      "  memwarden connect [claude-code|cursor|cline|windsurf] [--with-hooks] [--url URL] [--secret S]\n" +
      "  memwarden doctor [path] [--all-projects] [--fix-stale] [--erase]\n" +
      "                                                    # audit; --fix-stale forgets every stale memory\n" +
      "  memwarden why <observationId> [--root path] [--content] [--json]  # explain why a memory is verified/stale/refused\n" +
      "  memwarden audit <store> [--root repo] [--json] [--html [out.html]]  # audit a FOREIGN store (claude-mem db, CLAUDE.md, Mem0 json)\n" +
      "  memwarden adopt <store> [--root repo] [--project path] [--agent name] [--dry-run] [--json]  # seed a foreign store into the brain (labeled sourced_unverified)\n" +
      "  memwarden exclude [path] | include [path] | exclude --list   # per-project: no capture, no injection\n" +
      "  memwarden forget <observationId> [--erase] [--json]  # delete one memory, get a tamper-evident receipt; --erase nulls its oplog content too\n" +
      "  memwarden compact [--dry-run] [--prune-history [--keep-days N]] [--json]\n" +
      "                                                    # erase forgotten memories from the oplog, migrate the chain, VACUUM;\n" +
      "                                                    # --prune-history also drops superseded versions (keeps the last N days, default 7)\n" +
      "  memwarden repair --legacy [--apply] [--limit N] # re-extract memories distilled from pre-0.0.8 captures\n" +
      "  memwarden repair --plain [--apply] [--limit N]  # retire plain commands/searches/reads promoted before 0.2.0\n" +
      "                                                    # (tool-name title, raw JSON body); dry run unless --apply\n" +
      "  memwarden canon push | verify | pull            # git-native verified memory: promote to .memwarden/canon.jsonl,\n" +
      "                                                    re-verify it against any checkout, load it into this brain\n" +
      "  memwarden fleet status [--cwd dir] [--json]     # live swarm view: agents active in this project\n" +
      "  memwarden dejafix lookup [--cwd dir] < err.txt  # find a verified prior fix for an error\n" +
      '  memwarden dejafix record --fix "…" [--file f] [--root-cause s] < err.txt\n' +
      "  memwarden export <file>\n" +
      "  memwarden import <file>\n" +
      "  memwarden --version | --help",
  );
}

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  switch (cmd) {
    case "--version":
    case "-v":
    case "version":
      console.log(ownVersion());
      return;
    case "--help":
    case "-h":
    case "help":
      printUsage();
      return;
    case "up":
      return up(rest);
    case "down":
      return down(rest);
    case "status":
      return status(rest);
    case "footprint":
      return footprint(rest);
    case "connect":
      return connect(rest);
    case "hook":
      return hook(rest);
    case "doctor":
      return doctor(rest);
    case "why":
      return why(rest);
    case "audit":
      return audit(rest);
    case "adopt":
      return adopt(rest);
    case "exclude":
      return exclude(rest);
    case "include":
      return include(rest);
    case "forget":
      return forget(rest);
    case "compact":
      return compact(rest);
    case "repair":
      return repair(rest);
    case "fleet":
      return fleet(rest);
    case "canon":
      return canon(rest);
    case "dejafix":
      return dejafix(rest);
    case "export":
      return exportBrain(rest[0]);
    case "import":
      return importBrain(rest[0]);
    default:
      printUsage();
      process.exit(cmd ? 1 : 0);
  }
}

main().catch((err) => {
  console.error(`[memwarden] ${err instanceof Error ? err.message : err}`);
  process.exit(1);
});
