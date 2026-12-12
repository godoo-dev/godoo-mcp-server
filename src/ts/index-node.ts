import { createPinnedFetch } from "./external-node.js";
import { createHandler as createCoreHandler } from "./server.js";
import type { Runtime } from "./types.js";

export * from "./server.js";

/** Node entry point: caller URLs use the DNS-pinning transport unless one is supplied. */
export function createHandler(runtime: Runtime) {
  return createCoreHandler({
    ...runtime,
    externalFetch: runtime.externalFetch ?? createPinnedFetch(),
  });
}
