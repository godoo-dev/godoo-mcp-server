import { readFile } from "node:fs/promises";
import { createServer, request as httpRequest, type IncomingMessage, type Server } from "node:http";
import { Miniflare, Response as MiniflareResponse } from "miniflare";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import contracts from "../../src/ts/tool-contracts.json" with { type: "json" };

const protocol = "2026-07-28";
function rpc(
  method: string,
  params: Record<string, unknown> = {},
  target = "http://unused.invalid",
) {
  return {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": protocol,
      "MCP-Method": method,
      ...(params.name
        ? { "MCP-Name": String(params.name) }
        : params.uri
          ? { "MCP-Name": String(params.uri) }
          : {}),
      "X-Odoo-Url": target,
      "X-Odoo-Database": "worker-test",
      "X-Odoo-Username": "alice",
      "X-Odoo-Password": "disposable-key",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": protocol,
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  };
}
async function value(response: { text(): Promise<string> }): Promise<Record<string, unknown>> {
  const body = await response.text();
  return JSON.parse(
    body
      .split(/\r?\n/u)
      .find((line) => line.startsWith("data:"))
      ?.slice(5) || body,
  );
}
function object(value: unknown): Record<string, unknown> {
  expect(typeof value).toBe("object");
  expect(value).not.toBeNull();
  return value as Record<string, unknown>;
}
function array(value: unknown): Record<string, unknown>[] {
  expect(Array.isArray(value)).toBe(true);
  return value as Record<string, unknown>[];
}
function deferred() {
  let resolve: (() => void) | undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve: () => resolve?.() };
}
async function bounded(promise: Promise<unknown>, timeoutMs = 5000): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(new Error("Worker cancellation did not reach upstream")),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function upstreamRpcResult(args: unknown[]): unknown {
  if (args[4] === "echo") return { args: args[5], kwargs: args[6] };
  if (args[3] === "mail.message") return [];
  if (args[3] !== "ir.attachment") return [{ id: 7, name: "Native R2 résumé" }];
  if (args[4] === "read") {
    return [{ id: 90, datas: Buffer.from("worker-dav-bytes").toString("base64") }];
  }
  return [
    {
      id: 90,
      name: "hello.txt",
      mimetype: "text/plain",
      file_size: 16,
      create_date: "2026-12-14 08:00:00",
      write_date: "2026-12-14 08:00:00",
      checksum: "worker-chk-90",
    },
  ];
}

describe("built native Cloudflare Worker", () => {
  let worker: Miniflare;
  let upstream: Server;
  let upstreamUrl: string;
  let workerUrl: string;
  let directWorkerUrl: string;
  let writes = 0;
  const s3Uploads: { url: string; content: string; authorization: string | null }[] = [];
  const writeStarted = deferred();
  const writeClosed = deferred();

  async function s3Endpoint(request: import("miniflare").Request) {
    if (request.method === "HEAD")
      return new MiniflareResponse(null, {
        status: 200,
        headers: { "last-modified": new Date().toUTCString() },
      });
    expect(request.method).toBe("PUT");
    s3Uploads.push({
      url: request.url,
      content: await request.text(),
      authorization: request.headers.get("authorization"),
    });
    return new MiniflareResponse(null, { status: 200 });
  }

  async function forwardOutbound(request: import("miniflare").Request) {
    const response = await fetch(request.url, {
      method: request.method,
      headers: Object.fromEntries(request.headers),
      body: request.body ? await request.arrayBuffer() : undefined,
    });
    return new MiniflareResponse(await response.arrayBuffer(), {
      status: response.status,
      headers: Object.fromEntries(response.headers),
    });
  }

  beforeAll(async () => {
    upstream = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk) => chunks.push(chunk));
      request.on("end", () => {
        const rpc = JSON.parse(Buffer.concat(chunks).toString()) as {
          id: number;
          params: { service: string; args: unknown[] };
        };
        const args = rpc.params.args;
        if (rpc.params.service === "common") {
          response.setHeader("Content-Type", "application/json");
          response.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result: 11 }));
          return;
        }
        if (args[4] === "hold_write") {
          writes += 1;
          response.writeHead(200, { "Content-Type": "application/json" });
          response.write('{"jsonrpc":"2.0","id":');
          response.on("close", () => writeClosed.resolve());
          writeStarted.resolve();
          return;
        }
        const result = upstreamRpcResult(args);
        response.setHeader("Content-Type", "application/json");
        response.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, result }));
      });
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const address = upstream.address();
    if (!address || typeof address === "string") throw new Error("Missing disposable HTTP port");
    upstreamUrl = `http://127.0.0.1:${address.port}`;
    // Loading the actual candidate bundle also rejects unsupported Node imports.
    const bundle = await readFile("dist/worker.mjs", "utf8");
    const wasm = await readFile("dist/quickjs.wasm");
    worker = new Miniflare({
      host: "127.0.0.1",
      port: 0,
      cf: false,
      enableDevRegistry: false,
      unsafeTriggerHandlers: true,
      logRequests: false,
      telemetry: { enabled: false },
      workers: [
        {
          dev: { unsafeDirectSockets: [{ host: "127.0.0.1", port: 0 }] },
          config: {
            name: "native-mcp",
            compatibilityDate: "2026-11-02",
            compatibilityFlags: ["enable_request_signal"],
            manifest: {
              mainModule: "worker.mjs",
              modules: {
                "worker.mjs": { type: "esm", contents: bundle },
                "quickjs.wasm": { type: "wasm", contents: await readFile("dist/quickjs.wasm") },
              },
            },
            env: {
              EXPORTS: { type: "r2", name: "private-exports" },
              ODOO_EXPORT_PROVIDER: { type: "text", value: "r2" },
              ODOO_EXPORT_BUCKET: { type: "text", value: "private-exports" },
              ODOO_EXPORT_ENDPOINT: {
                type: "text",
                value: "https://worker-test.r2.cloudflarestorage.com",
              },
              AWS_ACCESS_KEY_ID: { type: "text", value: "disposable-access" },
              AWS_SECRET_ACCESS_KEY: { type: "text", value: "disposable-secret" },
              ODOO_REQUEST_TIMEOUT_MS: { type: "text", value: "60000" },
              ODOO_CODE_POLICY: {
                type: "text",
                value: JSON.stringify({
                  schemaVersion: 1,
                  targets: [
                    {
                      url: upstreamUrl,
                      database: "worker-test",
                      uids: [11],
                      effective: {
                        schemaVersion: 1,
                        source: "worker-fixture",
                        declarations: [
                          { model: "res.partner", method: "read", effects: ["read"] },
                          { model: "res.partner", method: "echo", effects: ["read"] },
                        ],
                      },
                      grants: [
                        { model: "res.partner", method: "read", effects: ["read"] },
                        { model: "res.partner", method: "echo", effects: ["read"] },
                      ],
                    },
                  ],
                }),
              },
            },
          },
        },
        ...["missing-signer", "s3-with-binding", "inline-with-binding"].map((name) => ({
          config: {
            name,
            compatibilityDate: "2026-11-02",
            compatibilityFlags: ["enable_request_signal"],
            manifest: {
              mainModule: "worker.mjs",
              modules: {
                "worker.mjs": { type: "esm" as const, contents: bundle },
                "quickjs.wasm": { type: "wasm" as const, contents: wasm },
              },
            },
            env: {
              EXPORTS: { type: "r2" as const, name },
              ...(name === "s3-with-binding"
                ? {
                    ODOO_EXPORT_PROVIDER: { type: "text" as const, value: "s3" },
                    ODOO_EXPORT_BUCKET: { type: "text" as const, value: "s3-exports" },
                    ODOO_EXPORT_ENDPOINT: {
                      type: "text" as const,
                      value: "https://s3-test.invalid",
                    },
                    AWS_ACCESS_KEY_ID: { type: "text" as const, value: "disposable-access" },
                    AWS_SECRET_ACCESS_KEY: { type: "text" as const, value: "disposable-secret" },
                  }
                : name === "inline-with-binding"
                  ? { ODOO_EXPORT_PROVIDER: { type: "text" as const, value: "inline" } }
                  : {}),
            },
          },
          ...(name === "s3-with-binding"
            ? {
                dev: {
                  outboundService: {
                    type: "fetcher" as const,
                    async handler(request: import("miniflare").Request) {
                      if (new URL(request.url).hostname === "s3-test.invalid")
                        return await s3Endpoint(request);
                      return await forwardOutbound(request);
                    },
                  },
                },
              }
            : {}),
        })),
      ],
    });
    workerUrl = (await worker.ready).origin;
    directWorkerUrl = (await worker.unsafeGetDirectURL("native-mcp")).origin;
  }, 30000);

  afterAll(async () => {
    await worker?.dispose();
    upstream?.closeAllConnections();
    await new Promise<void>((resolve) => upstream?.close(() => resolve()));
  });

  it("loads without nodejs_compat and exposes every baseline tool and guidance resource", async () => {
    const response = await worker.dispatchFetch("https://mcp.test/mcp", rpc("tools/list"));
    expect(response.status).toBe(200);
    expect(response.headers.has("mcp-session-id")).toBe(false);
    const tools = array(object((await value(response)).result).tools);
    expect(tools).toHaveLength(Object.keys(contracts).length);
    for (const tool of tools) {
      const expected = contracts[tool.name as keyof typeof contracts];
      expect(tool.inputSchema).toEqual(expected.inputSchema);
      expect(tool.annotations).toEqual(expected.annotations);
    }
    const resourceList = await value(
      await worker.dispatchFetch("https://mcp.test/mcp", rpc("resources/list")),
    );
    expect(
      array(object(resourceList.result).resources).some(
        (item) => item.uri === "skill://index.json",
      ),
    ).toBe(true);
    const index = await value(
      await worker.dispatchFetch(
        "https://mcp.test/mcp",
        rpc("resources/read", { uri: "skill://index.json" }),
      ),
    );
    const topics = JSON.parse(String(array(object(index.result).contents)[0].text)).topics as {
      path: string;
      url: string;
    }[];
    expect(topics.length).toBeGreaterThan(5);
    for (const topic of topics) {
      const resource = await value(
        await worker.dispatchFetch(
          "https://mcp.test/mcp",
          rpc("resources/read", { uri: topic.url }),
        ),
      );
      const tool = await value(
        await worker.dispatchFetch(
          "https://mcp.test/mcp",
          rpc("tools/call", { name: "guidance_get", arguments: { path: topic.path } }),
        ),
      );
      expect(array(object(tool.result).content)[0].text).toEqual(
        array(object(resource.result).contents)[0].text,
      );
    }
    const templates = await value(
      await worker.dispatchFetch("https://mcp.test/mcp", rpc("resources/templates/list")),
    );
    expect(
      array(object(templates.result).resourceTemplates).map((item) => item.uriTemplate),
    ).toEqual(
      expect.arrayContaining([
        "skill://odoo/{+path}",
        "odoo://model/{name}",
        "odoo://action/{id}",
        "odoo://menu/{id}",
      ]),
    );
  });

  it("preserves native model arguments and JSON results through workerd fetch", async () => {
    const args = [[7], { nested: [false, null, 0, "á"] }];
    const kwargs = { context: { lang: "es_ES" }, option: false };
    const result = await value(
      await worker.dispatchFetch(
        "https://mcp.test/mcp",
        rpc(
          "tools/call",
          { name: "model_call", arguments: { model: "res.partner", method: "echo", args, kwargs } },
          upstreamUrl,
        ),
      ),
    );
    expect(object(result.result).structuredContent).toEqual({ result: { args, kwargs } });
  });

  it("executes the native SDK in a fresh WASM sandbox through actual MCP HTTP", async () => {
    const call = async (code: string, extra: Record<string, unknown> = {}) =>
      object(
        object(
          (
            await value(
              await worker.dispatchFetch(
                "https://mcp.test/mcp",
                rpc(
                  "tools/call",
                  { name: "code_execute", arguments: { code, max_return_bytes: null, ...extra } },
                  upstreamUrl,
                ),
              ),
            )
          ).result,
        ).structuredContent,
      );
    expect(
      await call(
        "const rows=await client.read('res.partner',[7],['name']); return {rows,uid:client.getSession().uid,fetch:typeof fetch};",
      ),
    ).toMatchObject({
      status: "success",
      result: { uid: 11, fetch: "undefined", rows: [{ id: 7, name: "Native R2 résumé" }] },
      ledger: [{ outcome: "acknowledged" }],
    });
    expect(
      await call(
        "try{await client.call('res.partner','unlink',[[7]],{}, {safetyLevel:'READ'});}catch{} return true;",
      ),
    ).toMatchObject({ status: "failed", ledger: [{ outcome: "policy_refused" }] });
    const reference = object(
      object(
        (
          await value(
            await worker.dispatchFetch(
              "https://mcp.test/mcp",
              rpc("tools/call", {
                name: "code_reference",
                arguments: { section: "type/BoundClientConfig" },
              }),
            ),
          )
        ).result,
      ).structuredContent,
    );
    expect(reference.declaration).toContain("rpc: ModelRpc");
    const resource = await value(
      await worker.dispatchFetch(
        "https://mcp.test/mcp",
        rpc("resources/read", { uri: "skill://sdk/type/BoundClientConfig" }),
      ),
    );
    expect(JSON.parse(String(array(object(resource.result).contents)[0].text))).toEqual(reference);
    const artifact = await call("return {text:'résumé'.repeat(200)};", { max_return_bytes: 500 });
    expect(artifact.status).toBe("success");
    expect(object(artifact.result).delivery).toBe("artifact");
  });

  it("contains repeated hostile native WASM executions and admits healthy siblings", async () => {
    const call = async (code: string) =>
      object(
        object(
          (
            await value(
              await worker.dispatchFetch(
                "https://mcp.test/mcp",
                rpc(
                  "tools/call",
                  { name: "code_execute", arguments: { code, max_return_bytes: null } },
                  upstreamUrl,
                ),
              ),
            )
          ).result,
        ).structuredContent,
      );
    for (let i = 0; i < 12; i++) {
      const bad = await call(
        i % 2
          ? "while(true){}"
          : "const a=[]; for(let i=0;i<100000;i++)a.push(new Array(10000).fill(i));",
      );
      expect(bad.status).toBe("failed");
      expect(await call("return 42;")).toMatchObject({ status: "success", result: 42 });
    }
  });

  it("meters native BigInt and bulk memory work while retaining sibling responsiveness", async () => {
    const programs = [
      "const n=BigInt('9'.repeat(100000));return (n*n).toString().length;",
      "const a=new Uint8Array(8000000);for(let i=0;i<10000;i++)a.copyWithin(0,1);return 1;",
      "return 'x'.repeat(4000000).replaceAll('x','aa').length;",
    ];
    for (const code of programs) {
      const started = performance.now();
      const running = worker.dispatchFetch(
        "https://mcp.test/mcp",
        rpc(
          "tools/call",
          { name: "code_execute", arguments: { code, max_return_bytes: null } },
          upstreamUrl,
        ),
      );
      const health = await worker.dispatchFetch("https://mcp.test/healthz");
      expect(health.status).toBe(200);
      expect(performance.now() - started).toBeLessThan(1000);
      const result = object(object((await value(await running)).result).structuredContent);
      expect(result.status).toBe("failed");
      expect(["fuel_limit", "cpu_limit"]).toContain(result.error);
      expect(performance.now() - started).toBeLessThan(1500);
    }
  });

  it("writes exact artifact bytes through the native R2 binding and returns only a signed receipt", async () => {
    const result = await value(
      await worker.dispatchFetch(
        "https://mcp.test/mcp",
        rpc(
          "tools/call",
          {
            name: "record_search",
            arguments: { model: "res.partner", fields: ["name"], max_return_bytes: 0 },
          },
          upstreamUrl,
        ),
      ),
    );
    const receipt = object(object(result.result).structuredContent);
    expect(receipt.delivery).toBe("artifact");
    expect(JSON.stringify(result)).not.toContain("Native R2 résumé");
    expect(receipt.expires_in_seconds).toBe(3600);
    expect(receipt.retention_seconds).toBe(5400);
    const url = new URL(String(receipt.download_url));
    expect(url.protocol).toBe("https:");
    expect(url.hostname).toBe("worker-test.r2.cloudflarestorage.com");
    expect(url.searchParams.get("X-Amz-Expires")).toBe("3600");
    expect(url.searchParams.get("X-Amz-Signature")).toMatch(/^[0-9a-f]{64}$/u);
    const bucket = await worker.getR2Bucket("EXPORTS");
    const stored = await bucket.get(`exports/v1/5400/${receipt.artifact_id}.json`);
    expect(stored).not.toBeNull();
    if (!stored) throw new Error("Missing native R2 artifact");
    const bytes = new Uint8Array(await stored.arrayBuffer());
    expect(bytes.byteLength).toBe(receipt.size_bytes);
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    expect(
      Array.from(new Uint8Array(digest), (item) => item.toString(16).padStart(2, "0")).join(""),
    ).toBe(receipt.sha256);
    expect(JSON.parse(new TextDecoder().decode(bytes))).toEqual({
      records: [{ id: 7, name: "Native R2 résumé" }],
      count: 1,
      web_urls: { "7": `${upstreamUrl}/mail/view?model=res.partner&res_id=7` },
    });
    expect(stored?.httpMetadata?.contentType).toBe("application/json");
    expect(stored?.httpMetadata?.cacheControl).toBe("no-store");
  });

  it("keeps health, discovery and inline tools available when an R2 binding lacks signing credentials", async () => {
    const native = await worker.getWorker("missing-signer");
    expect(await (await native.fetch("https://mcp.test/healthz")).json()).toEqual({ status: "ok" });
    const listing = await value(await native.fetch("https://mcp.test/mcp", rpc("tools/list")));
    expect(array(object(listing.result).tools)).toHaveLength(Object.keys(contracts).length);
    const inline = await value(
      await native.fetch(
        "https://mcp.test/mcp",
        rpc(
          "tools/call",
          {
            name: "model_call",
            arguments: { model: "res.partner", method: "echo", args: [7] },
          },
          upstreamUrl,
        ),
      ),
    );
    expect(object(inline.result).structuredContent).toEqual({ result: { args: [7], kwargs: {} } });
    const exported = await value(
      await native.fetch(
        "https://mcp.test/mcp",
        rpc(
          "tools/call",
          {
            name: "record_search",
            arguments: { model: "res.partner", fields: ["id", "name"], max_return_bytes: 0 },
          },
          upstreamUrl,
        ),
      ),
    );
    expect(object(exported.result).isError).toBe(true);
    expect(JSON.stringify(exported)).not.toContain("Native R2 résumé");
  });

  it("honors an explicit S3 provider when an unused R2 binding remains configured", async () => {
    const native = await worker.getWorker("s3-with-binding");
    const exported = await value(
      await native.fetch(
        "https://mcp.test/mcp",
        rpc(
          "tools/call",
          {
            name: "record_search",
            arguments: { model: "res.partner", fields: ["id", "name"], max_return_bytes: 0 },
          },
          upstreamUrl,
        ),
      ),
    );
    const receipt = object(object(exported.result).structuredContent);
    expect(receipt.delivery).toBe("artifact");
    expect(new URL(String(receipt.download_url)).hostname).toBe("s3-test.invalid");
    expect(s3Uploads).toHaveLength(1);
    expect(s3Uploads[0]?.url).toContain("/s3-exports/exports/v1/5400/");
    expect(s3Uploads[0]?.authorization).toMatch(/^AWS4-HMAC-SHA256 /u);
    expect(s3Uploads[0]?.content).toContain("Native R2 résumé");
    const unusedBucket = await worker.getR2Bucket("EXPORTS", "s3-with-binding");
    expect((await unusedBucket.list()).objects).toEqual([]);
  });

  it("returns results inline under an explicit inline provider despite an R2 binding", async () => {
    const native = await worker.getWorker("inline-with-binding");
    const exported = await value(
      await native.fetch(
        "https://mcp.test/mcp",
        rpc(
          "tools/call",
          {
            name: "record_search",
            arguments: { model: "res.partner", fields: ["id", "name"], max_return_bytes: 0 },
          },
          upstreamUrl,
        ),
      ),
    );
    expect(object(object(exported.result).structuredContent)).toHaveProperty("records");
    const unusedBucket = await worker.getR2Bucket("EXPORTS", "inline-with-binding");
    expect((await unusedBucket.list()).objects).toEqual([]);
  });

  it("runs scheduled cleanup against native R2 without deleting unexpired or unmanaged keys", async () => {
    const bucket = await worker.getR2Bucket("EXPORTS");
    const expired = `exports/v1/1/${"a".repeat(32)}.bin`;
    const unexpired = `exports/v1/5400/${"b".repeat(32)}.json`;
    await bucket.put(expired, "expired");
    await bucket.put(unexpired, "retain");
    await bucket.put("unrelated", "retain");
    await bucket.put("exports/v1/1/not-managed.json", "retain");
    await new Promise((resolve) => setTimeout(resolve, 1200));
    const response = await fetch(`${workerUrl}/cdn-cgi/local/scheduled?cron=*+*+*+*+*`);
    expect(response.status).toBe(200);
    expect(await bucket.head(expired)).toBeNull();
    expect(await bucket.head(unexpired)).not.toBeNull();
    expect(await bucket.head("unrelated")).not.toBeNull();
    expect(await bucket.head("exports/v1/1/not-managed.json")).not.toBeNull();
  });

  it("cancels a disconnected native HTTP mutation on the next heartbeat without replay", async () => {
    const options = rpc(
      "tools/call",
      { name: "model_call", arguments: { model: "res.partner", method: "hold_write" } },
      upstreamUrl,
    );
    let connection: ReturnType<typeof httpRequest> | undefined;
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      connection = httpRequest(
        `${directWorkerUrl}/mcp`,
        { method: options.method, headers: options.headers },
        resolve,
      );
      connection.on("error", reject);
      connection.end(options.body);
    });
    response.on("error", () => undefined);
    response.resume();
    await bounded(writeStarted.promise);
    response.destroy();
    connection?.destroy();
    // workerd detects a quiet socket disconnect when the 15s SSE heartbeat
    // writes again. The 60s Odoo timeout cannot satisfy this 20s bound.
    await bounded(writeClosed.promise, 20000);
    expect(writes).toBe(1);
    const healthy = await worker.dispatchFetch("https://mcp.test/healthz");
    expect(await healthy.json()).toEqual({ status: "ok" });
  });

  it("serves WebDAV PROPFIND and GET in default read-only mode on the native Worker", async () => {
    const headers = {
      "X-Odoo-Url": upstreamUrl,
      "X-Odoo-Database": "worker-test",
      "X-Odoo-Username": "alice",
      "X-Odoo-Password": "disposable-key",
    };
    const propRes = await worker.dispatchFetch("https://mcp.test/webdav/res.partner/7/", {
      method: "PROPFIND",
      headers: { ...headers, Depth: "1" },
    });
    expect(propRes.status).toBe(207);
    expect(await propRes.text()).toContain("/webdav/res.partner/7/hello.txt");

    const getRes = await worker.dispatchFetch("https://mcp.test/webdav/res.partner/7/hello.txt", {
      method: "GET",
      headers,
    });
    expect(getRes.status).toBe(200);
    expect(await getRes.text()).toBe("worker-dav-bytes");

    const putRes = await worker.dispatchFetch("https://mcp.test/webdav/res.partner/7/blocked.txt", {
      method: "PUT",
      headers: { ...headers, "X-Odoo-Webdav-Mode": "rw" },
      body: "blocked",
    });
    expect(putRes.status).toBe(403);
  });

  it("negotiates 2025-03-26, 2025-06-18, and 2025-11-25 statelessly on the native Worker", async () => {
    const headers = {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "X-Odoo-Url": upstreamUrl,
      "X-Odoo-Database": "worker-test",
      "X-Odoo-Username": "alice",
      "X-Odoo-Password": "disposable-key",
    };
    for (const ver of ["2025-03-26", "2025-06-18", "2025-11-25"]) {
      const init = await worker.dispatchFetch("https://mcp.test/mcp", {
        method: "POST",
        headers,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: ver,
            capabilities: {},
            clientInfo: { name: "worker-probe", version: "1" },
          },
        }),
      });
      expect(init.status).toBe(200);
      expect(init.headers.has("mcp-session-id")).toBe(false);
      expect(object((await value(init)).result).protocolVersion).toBe(ver);

      const list = await worker.dispatchFetch("https://mcp.test/mcp", {
        method: "POST",
        headers: { ...headers, "MCP-Protocol-Version": ver },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
      });
      expect(list.status).toBe(200);
      expect(list.headers.has("mcp-session-id")).toBe(false);
      expect(array(object((await value(list)).result).tools)).toHaveLength(
        Object.keys(contracts).length,
      );
    }

    const rejected = await worker.dispatchFetch("https://mcp.test/mcp", {
      method: "POST",
      headers: { ...headers, "MCP-Protocol-Version": "2024-11-05" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} }),
    });
    expect(rejected.status).toBe(400);

    const unauth = await worker.dispatchFetch("https://mcp.test/mcp", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 4,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "worker-probe", version: "1" },
        },
      }),
    });
    expect(unauth.status).toBe(401);
  });
});
