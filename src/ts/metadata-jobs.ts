import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rename, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import {
  type AudienceManifest,
  type AudienceRuntime,
  audienceManifest,
  type RefreshResult,
  targetUrl,
} from "./audience.js";
import type { Config } from "./types.js";

const run = promisify(execFile);
const checkEvery = 5 * 60_000;
const expireAfter = 10 * 60_000;
const scanCooldown = 10_000;
const maximumBytes = 1024 * 1024;
interface Paths {
  pending: string;
  running: string;
  snapshot: string;
}
interface ScannerConfig {
  url: string;
  database: string;
  username: string;
  password: string;
  executable: string;
}

function code(error: unknown): string | number | undefined {
  return (error as { code?: string | number } | undefined)?.code;
}

const failures: Record<number, string> = {
  2: "scanner_configuration",
  3: "unsupported_version",
  4: "odoo_access",
};

async function paths(directory: string | undefined): Promise<Paths> {
  if (!directory || !isAbsolute(directory))
    throw new Error("A private metadata directory is required");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const info = await lstat(directory);
  if (!info.isDirectory() || info.mode & 0o077 || info.uid !== (process.getuid?.() ?? info.uid))
    throw new Error("Metadata directory must be owned by the server with private permissions");
  return {
    pending: join(directory, "refresh.pending"),
    running: join(directory, "refresh.running"),
    snapshot: join(directory, "audience.json"),
  };
}

async function enqueue(pending: string, signal?: AbortSignal): Promise<RefreshResult> {
  signal?.throwIfAborted();
  try {
    await writeFile(pending, "", { flag: "wx", mode: 0o600, signal });
    return { status: "queued" };
  } catch (error) {
    if (code(error) === "EEXIST") return { status: "already-queued" };
    throw error;
  }
}

/** The local CLI shares the same queue directory as the Node server. */
export async function enqueueMetadataRefresh(directory?: string): Promise<RefreshResult> {
  return enqueue((await paths(directory)).pending);
}

async function readSnapshot(snapshot: string): Promise<AudienceManifest> {
  const fd = await open(snapshot, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await fd.stat();
    if (!info.isFile() || info.mode & 0o077 || info.size > maximumBytes) {
      throw new Error("Invalid metadata snapshot file");
    }
    return audienceManifest.parse(JSON.parse(await fd.readFile("utf8")));
  } finally {
    await fd.close();
  }
}

async function saveSnapshot(file: string, value: AudienceManifest): Promise<void> {
  const temporary = `${file}.${randomUUID()}`;
  try {
    await writeFile(temporary, JSON.stringify(value), { flag: "wx", mode: 0o600 });
    await rename(temporary, file);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function present(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isFile();
  } catch (error) {
    if (code(error) === "ENOENT") return false;
    throw error;
  }
}

async function claim(queue: Paths): Promise<boolean> {
  // A claimed job survives interruption. New requests can still enqueue another job.
  if (await present(queue.running)) return true;
  try {
    await rename(queue.pending, queue.running);
    return true;
  } catch (error) {
    if (code(error) === "ENOENT") return false;
    throw error;
  }
}

function scanner(config: Config): ScannerConfig {
  const url = targetUrl(config.ODOO_METADATA_URL ?? "");
  const database = config.ODOO_METADATA_DATABASE;
  const username = config.ODOO_METADATA_USERNAME;
  const password = config.ODOO_METADATA_PASSWORD;
  const executable = config.ODOO_METADATA_EXECUTABLE;
  if (!url || !database || !username || !password || !executable || !isAbsolute(executable))
    throw new Error("Incomplete metadata scanner configuration");
  if (username === (config.ODOO_USERNAME || config.ODOO_USER))
    throw new Error("The metadata identity must differ from the default MCP login");
  return { url, database, username, password, executable };
}

async function generate(config: ScannerConfig, signal: AbortSignal): Promise<AudienceManifest> {
  const { stdout } = await run(config.executable, ["audience-manifest"], {
    env: {
      PATH: process.env.PATH,
      NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS,
      NODE_USE_ENV_PROXY: process.env.NODE_USE_ENV_PROXY,
      HTTP_PROXY: process.env.HTTP_PROXY,
      HTTPS_PROXY: process.env.HTTPS_PROXY,
      NO_PROXY: process.env.NO_PROXY,
      ODOO_URL: config.url,
      ODOO_DB: config.database,
      ODOO_USER: config.username,
      ODOO_PASSWORD: config.password,
    },
    timeout: 120_000,
    killSignal: "SIGKILL",
    maxBuffer: maximumBytes,
    signal,
  });
  const manifest = audienceManifest.parse(JSON.parse(stdout));
  if (!matches(manifest, config)) throw new Error("Unexpected metadata target");
  return manifest;
}

function matches(manifest: AudienceManifest, target: ScannerConfig): boolean {
  return manifest.target.url === target.url && manifest.target.database === target.database;
}

/** The Node server is the sole scanner for its private queue directory. */
export async function startMetadataJobs(
  config: Config,
  log?: (event: Record<string, unknown>) => void,
): Promise<{ audience: AudienceRuntime; close: () => void }> {
  const target = scanner(config);
  const queue = await paths(config.ODOO_METADATA_DIR);
  const controller = new AbortController();
  let saved: AudienceManifest | undefined;
  let checkedAt: number | undefined;
  let unchanged = false;
  try {
    const manifest = await readSnapshot(queue.snapshot);
    if (matches(manifest, target)) saved = manifest;
  } catch (error) {
    if (code(error) !== "ENOENT") log?.({ event: "metadata_snapshot_unavailable" });
  }

  // Only a requested refresh publishes a new artifact. Freshness checks are in memory
  // because a restarted server has to confirm the target UUID before using the file.
  async function verify(manifest: AudienceManifest, queued: boolean): Promise<void> {
    if (queued) {
      await saveSnapshot(queue.snapshot, manifest);
      saved = manifest;
    } else if (saved?.target.uuid !== manifest.target.uuid) {
      saved = undefined;
      await rm(queue.snapshot, { force: true });
    }
    unchanged = saved?.fingerprint === manifest.fingerprint;
    checkedAt = Date.now();
  }

  let lastRun = 0;
  let active = false;
  async function scan(queued: boolean): Promise<void> {
    lastRun = Date.now();
    try {
      await verify(await generate(target, controller.signal), queued);
    } catch (error) {
      unchanged = false;
      if (!controller.signal.aborted) {
        log?.({
          event: "metadata_scan_failed",
          reason: failures[Number(code(error))] ?? "scanner_failed",
        });
      }
    } finally {
      if (queued && !controller.signal.aborted) await rm(queue.running, { force: true });
    }
  }

  async function tick(): Promise<void> {
    if (active || controller.signal.aborted || Date.now() - lastRun < scanCooldown) return;
    active = true;
    try {
      const queued = await claim(queue);
      if (queued || (saved && Date.now() - lastRun >= checkEvery)) await scan(queued);
    } catch {
      log?.({ event: "metadata_queue_unavailable" });
    } finally {
      active = false;
    }
  }
  const interval = setInterval(() => void tick(), 1000).unref();
  void tick();

  const audience: AudienceRuntime = {
    matches: (credentials, authenticatedDatabase) =>
      target.url === targetUrl(credentials.url) &&
      target.database === credentials.database &&
      target.database === authenticatedDatabase &&
      target.username !== credentials.username,
    read() {
      if (!saved || checkedAt === undefined) return { status: "unavailable" };
      const age = Date.now() - checkedAt;
      return {
        status: unchanged && age >= 0 && age < expireAfter ? "fresh" : "stale",
        manifest: saved,
      };
    },
    enqueue: (signal) => enqueue(queue.pending, signal),
  };
  return {
    audience,
    close() {
      clearInterval(interval);
      controller.abort();
    },
  };
}
