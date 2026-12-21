import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sampleFootprint } from "../src/observability/footprint.js";

let dir: string;
let db: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "memwarden-footprint-"));
  db = join(dir, "test-secret-path.db");
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe("daemon footprint", () => {
  it("measures only DB and sidecar byte lengths and reveals no path/content", async () => {
    await writeFile(db, "test-secret-value");
    await writeFile(db + "-wal", Buffer.alloc(101));
    await writeFile(db + "-shm", Buffer.alloc(52));
    await writeFile(join(dir, "unrelated"), Buffer.alloc(8192));
    const result = await sampleFootprint(db);

    expect(result.schemaVersion).toBe(1);
    expect(new Date(result.sampledAt).toISOString()).toBe(result.sampledAt);
    expect(result.daemon.rssBytes).toBeGreaterThan(0);
    expect(result.daemon.uptimeSeconds).toBeGreaterThanOrEqual(0);
    expect(result.sqlite).toEqual({ mainBytes: 17, walBytes: 101, shmBytes: 52, totalBytes: 170 });
    expect(JSON.stringify(result)).not.toContain("test-secret-");
  });

  it("reports absent sidecars as zero, and missing or non-file DB as unavailable", async () => {
    expect((await sampleFootprint(db)).sqlite).toBeNull();
    await writeFile(db, "data");
    expect((await sampleFootprint(db)).sqlite).toEqual({
      mainBytes: 4,
      walBytes: 0,
      shmBytes: 0,
      totalBytes: 4,
    });
    await mkdir(db + "-shm");
    expect((await sampleFootprint(db)).sqlite).toBeNull();
    expect((await sampleFootprint(null)).sqlite).toBeNull();
  });
});
