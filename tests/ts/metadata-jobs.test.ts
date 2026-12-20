import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { enqueueMetadataRefresh, startMetadataJobs } from "../../src/ts/metadata-jobs.js";

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, writeFile: vi.fn(fs.writeFile) };
});

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "godoo-metadata-"));
  const executable = join(directory, "scanner");
  const manifest = {
    schemaVersion: 1,
    target: { url: "https://odoo.test", database: "testdb", uuid: "test-id", version: "18.0" },
    generatedAt: "2026-01-01T00:00:00.000Z",
    fingerprint: "a".repeat(64),
    models: {},
  };
  const config = {
    ODOO_METADATA_DIR: directory,
    ODOO_METADATA_URL: manifest.target.url,
    ODOO_METADATA_DATABASE: manifest.target.database,
    ODOO_METADATA_USERNAME: "scanner",
    ODOO_METADATA_PASSWORD: "fixture-key",
    ODOO_METADATA_EXECUTABLE: executable,
  };
  const snapshot = join(directory, "audience.json");
  const log = vi.fn();
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  onTestFinished(async () => {
    vi.useRealTimers();
    await rm(directory, { recursive: true, force: true });
  });
  async function start() {
    const job = await startMetadataJobs(config, log);
    onTestFinished(job.close);
    return job.audience;
  }
  async function respond(value: typeof manifest | null) {
    await writeFile(
      executable,
      `#!/usr/bin/env node
const { ODOO_URL, ODOO_DB, ODOO_USER, ODOO_PASSWORD } = process.env;
if (process.argv[2] !== "audience-manifest" || ODOO_URL !== "https://odoo.test" ||
    ODOO_DB !== "testdb" || ODOO_USER !== "scanner" || ODOO_PASSWORD !== "fixture-key") process.exit(1);
console.log(${JSON.stringify(JSON.stringify(value))});
`,
      { mode: 0o700 },
    );
  }
  return { directory, snapshot, manifest, log, start, respond };
}

function waitForScan(assertion: () => void | Promise<void>) {
  return vi.waitFor(assertion, { timeout: 3600 });
}

const period = 5 * 60_000;

test("Node automatically publishes private metadata at startup and when it changes", async () => {
  const { snapshot, manifest, start, respond } = await fixture();
  await respond(manifest);
  const audience = await start();
  const caller = {
    url: "https://odoo.test/",
    database: "testdb",
    username: "caller",
    password: "key",
  };
  expect(audience.matches(caller, "testdb")).toBe(true);
  expect(audience.matches(caller, "otherdb")).toBe(false);
  expect(audience.matches({ ...caller, url: "https://other.test/" }, "testdb")).toBe(false);
  expect(audience.matches({ ...caller, username: "scanner" }, "testdb")).toBe(false);
  expect(audience.read()).toEqual({ status: "unavailable" });
  await waitForScan(() => expect(audience.read()).toEqual({ status: "fresh", manifest }));
  expect((await stat(snapshot)).mode & 0o777).toBe(0o600);
  expect(JSON.parse(await readFile(snapshot, "utf8"))).toEqual(manifest);

  const changed = { ...manifest, fingerprint: "b".repeat(64) };
  await respond(changed);
  vi.advanceTimersByTime(period);
  await waitForScan(() => expect(audience.read()).toEqual({ status: "fresh", manifest: changed }));
  expect(JSON.parse(await readFile(snapshot, "utf8"))).toEqual(changed);

  await rm(snapshot);
  vi.advanceTimersByTime(period);
  await waitForScan(async () => {
    expect(JSON.parse(await readFile(snapshot, "utf8"))).toEqual(changed);
  });
});

test.each([false, true])(
  "failed scans retry and only verified evidence can go stale (stored snapshot: %s)",
  async (stored) => {
    const { manifest, snapshot, start, respond, log } = await fixture();
    if (stored) await writeFile(snapshot, JSON.stringify(manifest), { mode: 0o600 });
    await respond(null);
    const audience = await start();
    await waitForScan(() =>
      expect(log).toHaveBeenCalledWith(expect.objectContaining({ event: "metadata_scan_failed" })),
    );
    expect(audience.read()).toEqual({ status: "unavailable" });

    await respond(manifest);
    vi.advanceTimersByTime(period);
    await waitForScan(() => expect(audience.read()).toEqual({ status: "fresh", manifest }));

    await respond(null);
    vi.advanceTimersByTime(period);
    await waitForScan(() => expect(audience.read()).toEqual({ status: "stale", manifest }));

    await respond(manifest);
    vi.advanceTimersByTime(period);
    await waitForScan(() => expect(audience.read()).toEqual({ status: "fresh", manifest }));
  },
);

test("an early queued scan discards the old UUID even if publishing fails", async () => {
  const { directory, snapshot, manifest, start, respond } = await fixture();
  await respond(manifest);
  const audience = await start();
  await waitForScan(() => expect(audience.read()).toEqual({ status: "fresh", manifest }));

  const replacement = { ...manifest, target: { ...manifest.target, uuid: "new-id" } };
  await respond(replacement);
  expect(await enqueueMetadataRefresh(directory)).toEqual({ status: "queued" });
  expect(await enqueueMetadataRefresh(directory)).toEqual({ status: "already-queued" });
  vi.mocked(writeFile).mockRejectedValueOnce(new Error("Disk full"));
  vi.advanceTimersByTime(10_000);
  await waitForScan(() => expect(audience.read()).toEqual({ status: "unavailable" }));
  await waitForScan(async () =>
    expect(stat(join(directory, "refresh.running"))).rejects.toMatchObject({ code: "ENOENT" }),
  );

  await expect(stat(snapshot)).rejects.toMatchObject({ code: "ENOENT" });
  vi.advanceTimersByTime(period);
  await waitForScan(() =>
    expect(audience.read()).toEqual({ status: "fresh", manifest: replacement }),
  );
  expect(JSON.parse(await readFile(snapshot, "utf8"))).toEqual(replacement);
});
