import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { defaultProvider } from "@aws-sdk/credential-provider-node";
import { cleanupExpired, inlineDelivery } from "./artifacts.js";
import { createNodeCodeExecutor } from "./code-node.js";
import { createPinnedFetch } from "./external-node.js";
import { enqueueMetadataRefresh, startMetadataJobs } from "./metadata-jobs.js";
import { createNodeRequestListener } from "./node-http.js";
import { createHandler, version } from "./server.js";
import { createStorage } from "./storage.js";
import type { Runtime } from "./types.js";

if (process.argv.includes("--version")) {
  console.log(version);
} else if (process.argv[2] === "refresh-metadata") {
  try {
    if (process.argv.length !== 3) throw new Error("No arguments are accepted");
    console.log(JSON.stringify(await enqueueMetadataRefresh(process.env.ODOO_METADATA_DIR)));
  } catch {
    console.error("Could not enqueue metadata refresh for the configured private directory");
    process.exitCode = 1;
  }
} else {
  const config = { ...process.env };
  const metadataConfig = { ...config };
  for (const key of Object.keys(config)) {
    if (key.startsWith("ODOO_METADATA_")) delete config[key];
  }
  if (config.GOOGLE_SERVICE_ACCOUNT && !config.GOOGLE_SERVICE_ACCOUNT_KEY) {
    config.GOOGLE_SERVICE_ACCOUNT_KEY = await readFile(config.GOOGLE_SERVICE_ACCOUNT, "utf8");
  }
  const runtime: Runtime = {
    config,
    executeCode: createNodeCodeExecutor(),
    externalFetch: createPinnedFetch(),
    log: (event) => console.log(JSON.stringify(event)),
  };
  if (config.ODOO_EXPORT_PROVIDER && !inlineDelivery(config)) {
    try {
      if (["r2", "s3"].includes(config.ODOO_EXPORT_PROVIDER) && !config.AWS_ACCESS_KEY_ID) {
        runtime.storage = createStorage(config, fetch, defaultProvider());
      }
      runtime.storage ||= createStorage(config);
    } catch {
      // Inline tools remain usable; exports fail safely with a public storage error.
      runtime.log?.({ event: "export_storage_unavailable" });
    }
  }
  let stopMetadata: (() => void) | undefined;
  if (metadataConfig.ODOO_METADATA_DIR) {
    try {
      const jobs = await startMetadataJobs(metadataConfig, runtime.log);
      runtime.audience = jobs.audience;
      stopMetadata = jobs.close;
    } catch {
      runtime.log?.({ event: "metadata_jobs_unavailable" });
    }
  }
  const handler = createHandler(runtime);
  const http = createServer(createNodeRequestListener(handler));
  http.requestTimeout = 0;
  http.listen(Number(config.PORT || 8000), config.HOST || "0.0.0.0");
  let sweeping = false;
  const sweep = async () => {
    if (!config.ODOO_EXPORT_PROVIDER || inlineDelivery(config) || sweeping) return;
    sweeping = true;
    try {
      await cleanupExpired(runtime);
    } catch {
      runtime.log?.({ event: "export_cleanup_sweep_failed" });
    } finally {
      sweeping = false;
    }
  };
  void sweep();
  const interval = setInterval(() => {
    void sweep();
  }, 60000);
  interval.unref();
  const shutdown = () => {
    clearInterval(interval);
    stopMetadata?.();
    http.close();
    void handler.close();
    setTimeout(() => {
      http.closeAllConnections();
      process.exit(0);
    }, 5000).unref();
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
}
