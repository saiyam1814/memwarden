// Point-in-time daemon footprint for low-overhead sampling. No store queries,
// recursive walks, timers, or output that identifies a workspace.
import { stat } from "node:fs/promises";

export interface FootprintSnapshot {
  schemaVersion: 1;
  sampledAt: string;
  daemon: { rssBytes: number; uptimeSeconds: number };
  sqlite: { mainBytes: number; walBytes: number; shmBytes: number; totalBytes: number } | null;
}

async function fileBytes(path: string): Promise<number | null | undefined> {
  try {
    const info = await stat(path);
    return info.isFile() ? info.size : null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    return null;
  }
}

export async function sampleFootprint(dbPath: string | null): Promise<FootprintSnapshot> {
  const daemon = {
    // Unlike memoryUsage(), the RSS-only call need not scan process pages.
    rssBytes: process.memoryUsage.rss(),
    uptimeSeconds: Math.floor(process.uptime()),
  };
  const sampledAt = new Date().toISOString();
  let sqlite: FootprintSnapshot["sqlite"] = null;
  if (dbPath !== null) {
    const [main, wal, shm] = await Promise.all(
      [dbPath, dbPath + "-wal", dbPath + "-shm"].map(fileBytes),
    );
    // Sidecar files may legitimately be absent. An unreadable/non-file
    // target, or absence of the actual database, isn't a measured zero.
    if (typeof main === "number" && wal !== null && shm !== null) {
      const walBytes = wal ?? 0;
      const shmBytes = shm ?? 0;
      sqlite = { mainBytes: main, walBytes, shmBytes, totalBytes: main + walBytes + shmBytes };
    }
  }
  return { schemaVersion: 1, sampledAt, daemon, sqlite };
}
