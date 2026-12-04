import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { enqueueMetadataRefresh, startMetadataJobs } from "../../src/ts/metadata-jobs.js";

test("the Node queue runs the designated scanner, stores a private manifest and binds it to one database", async () => {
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
  await writeFile(
    executable,
    `#!/usr/bin/env node
const { ODOO_URL, ODOO_DB, ODOO_USER, ODOO_PASSWORD } = process.env;
if (process.argv[2] !== "audience-manifest" || ODOO_URL !== "https://odoo.test" ||
    ODOO_DB !== "testdb" || ODOO_USER !== "scanner" || ODOO_PASSWORD !== "fixture-key") process.exit(1);
console.log(${JSON.stringify(JSON.stringify(manifest))});
`,
    { mode: 0o700 },
  );
  expect(await enqueueMetadataRefresh(directory)).toEqual({ status: "queued" });
  expect(await enqueueMetadataRefresh(directory)).toEqual({ status: "already-queued" });
  const job = await startMetadataJobs(config);
  try {
    const caller = {
      url: "https://odoo.test/",
      database: "testdb",
      username: "caller",
      password: "key",
    };
    expect(job.audience.matches(caller, "testdb")).toBe(true);
    expect(job.audience.matches(caller, "otherdb")).toBe(false);
    expect(job.audience.matches({ ...caller, url: "https://other.test/" }, "testdb")).toBe(false);
    expect(job.audience.matches({ ...caller, username: "scanner" }, "testdb")).toBe(false);
    expect(job.audience.read()).toEqual({ status: "unavailable" });
    await vi.waitFor(() => expect(job.audience.read()).toEqual({ status: "fresh", manifest }), {
      timeout: 3600,
    });
    const snapshot = join(directory, "audience.json");
    expect((await stat(snapshot)).mode & 0o777).toBe(0o600);
    expect(JSON.parse(await readFile(snapshot, "utf8"))).toEqual(manifest);

    const command = await readFile(executable, "utf8");
    await writeFile(executable, command.replace(manifest.fingerprint, "b".repeat(64)));
    vi.setSystemTime(Date.now() + 5 * 60_000);
    await vi.waitFor(() => expect(job.audience.read()).toEqual({ status: "stale", manifest }), {
      timeout: 3600,
    });
  } finally {
    vi.useRealTimers();
    job.close();
    await rm(directory, { recursive: true, force: true });
  }
});
