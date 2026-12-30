import { describe, expect, it } from "vitest";
import { createHandler, protocolVersion, withOperation } from "../../src/ts/server.js";
import contracts from "../../src/ts/tool-contracts.json" with { type: "json" };
import type { ObjectStore } from "../../src/ts/types.js";

const credentials = {
  "X-Odoo-Url": "https://private.example",
  "X-Odoo-Database": "private-db",
  "X-Odoo-Username": "private-user",
  "X-Odoo-Password": "private-secret",
};
function rpcRequest(
  method: string,
  params: Record<string, unknown> = {},
  headers: Record<string, string> = {},
) {
  return new Request("https://mcp.test/mcp", {
    method: "POST",
    headers: {
      ...credentials,
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "MCP-Protocol-Version": protocolVersion,
      "MCP-Method": method,
      ...(params.name
        ? { "MCP-Name": String(params.name) }
        : params.uri
          ? { "MCP-Name": String(params.uri) }
          : {}),
      ...headers,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params: {
        ...params,
        _meta: {
          "io.modelcontextprotocol/protocolVersion": protocolVersion,
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
    }),
  });
}
async function rpcValue(response: Response) {
  const text = await response.text();
  return JSON.parse(
    text
      .split(/\r?\n/)
      .find((line) => line.startsWith("data:"))
      ?.slice(5) || text,
  );
}

describe("public MCP contract", () => {
  it("advertises the baseline tools and input contracts with no session affinity", async () => {
    const handler = createHandler({ config: {} });
    const response = await handler.fetch(rpcRequest("tools/list"));
    expect(response.status).toBe(200);
    expect(response.headers.has("mcp-session-id")).toBe(false);
    expect(response.headers.get("x-request-id")).toMatch(/^[0-9a-f-]{36}$/);
    const value = await rpcValue(response);
    expect(value.result.tools).toHaveLength(Object.keys(contracts).length);
    for (const tool of value.result.tools) {
      const expected = contracts[tool.name as keyof typeof contracts];
      expect(tool.inputSchema).toEqual(expected.inputSchema);
      expect(tool.annotations).toEqual(expected.annotations);
      expect(tool.description).toEqual(expected.description);
      if (["record_create", "record_update"].includes(tool.name)) {
        expect(tool.description).toContain("document_save");
      }
      if (tool.name === "model_call") expect(tool.description).not.toContain("safety guard");
      expect(tool.outputSchema).toEqual(expected.outputSchema);
      if (tool.name === "record_search" || tool.name === "record_read") {
        expect(tool.inputSchema.properties.max_return_bytes.default).toBe(65536);
        expect(tool.description).toContain("65536 UTF-8 JSON bytes");
      }
    }
    await handler.close();
  });
  it("searches users by a name domain and rejects a top-level name before authentication", async () => {
    const name = "users_search_users";
    const domain = [["name", "ilike", "Example"]];
    const users = [{ id: 7, name: "Example User" }];
    const signals: (AbortSignal | undefined)[] = [];
    let search: unknown[] | undefined;
    const handler = createHandler({
      config: {},
      fetch: odooFetch((body) => {
        search = body.params.args.slice(3);
        return users;
      }, signals),
    });
    const listing = await rpcValue(await handler.fetch(rpcRequest("tools/list")));
    const tool = listing.result.tools.find((item: { name: string }) => item.name === name);
    expect(tool.description).toMatch(/domain/i);
    expect(tool.inputSchema.additionalProperties).toBe(false);
    expect(Object.keys(tool.inputSchema.properties).sort()).toEqual([
      "domain",
      "fields",
      "limit",
      "offset",
    ]);

    const invalid = await rpcValue(
      await handler.fetch(rpcRequest("tools/call", { name, arguments: { name: "Example" } })),
    );
    expect(invalid.result.isError).toBe(true);
    expect(invalid.result.content[0].text).toMatch(/\bname\b/);
    expect(signals).toHaveLength(0);

    const valid = await rpcValue(
      await handler.fetch(rpcRequest("tools/call", { name, arguments: { domain } })),
    );
    expect(valid.result.structuredContent).toEqual({ users, count: 1 });
    expect(search).toEqual([
      "res.users",
      "search_read",
      [domain],
      expect.objectContaining({ limit: 80, offset: 0 }),
    ]);
    await handler.close();
  });
  it("validates and logs guidance search locally without an Odoo operation", async () => {
    const events: Record<string, unknown>[] = [];
    let calls = 0;
    const handler = createHandler({
      config: {},
      log: (event) => events.push(event),
      fetch: async () => {
        calls++;
        throw new Error("Must not contact Odoo");
      },
    });
    const search = async (args: Record<string, unknown>) =>
      (
        await rpcValue(
          await handler.fetch(
            rpcRequest("tools/call", { name: "guidance_search", arguments: args }),
          ),
        )
      ).result;
    expect(contracts.guidance_search.annotations).toEqual({
      readOnlyHint: true,
      openWorldHint: false,
    });
    expect((await search({ query: "record" })).structuredContent.results).toHaveLength(5);
    expect(events.filter((e) => e.tool === "guidance_search")).toEqual([
      expect.objectContaining({ event: "tool_call_started" }),
      expect.objectContaining({ event: "tool_call_finished", outcome: "success" }),
    ]);
    expect((await search({ query: "record", limit: 1 })).structuredContent.results).toHaveLength(1);
    expect((await search({ query: "x".repeat(256), limit: 20 })).structuredContent).toEqual({
      results: [],
    });
    for (const args of [
      {},
      { query: "  " },
      { query: "x".repeat(257) },
      { query: "x", extra: true },
      ...[0, 21, 1.2, "5"].map((limit) => ({ query: "x", limit })),
    ]) {
      expect((await search(args)).isError).toBe(true);
    }
    expect(calls).toBe(0);
    await handler.close();
  });
  it("serves every guidance topic identically through resources and tools without Odoo", async () => {
    const handler = createHandler({
      config: {},
      fetch: async () => {
        throw new Error("Must not contact Odoo");
      },
    });
    const index = await rpcValue(
      await handler.fetch(rpcRequest("resources/read", { uri: "skill://index.json" })),
    );
    const topics = JSON.parse(index.result.contents[0].text).topics;
    topics.push({ path: "modules/workflows.md", url: "skill://odoo/modules/workflows.md" });
    for (const topic of topics) {
      const resource = await rpcValue(
        await handler.fetch(rpcRequest("resources/read", { uri: topic.url })),
      );
      const tool = await rpcValue(
        await handler.fetch(
          rpcRequest("tools/call", { name: "guidance_get", arguments: { path: topic.path } }),
        ),
      );
      expect(tool.result.isError).not.toBe(true);
      expect(tool.result.content[0].text).toEqual(resource.result.contents[0].text);
      expect(tool.result.content[0].text.length).toBeGreaterThan(100);
    }
    await handler.close();
  });
  it("requires credentials, validates modern envelopes, and preserves safe request IDs", async () => {
    const handler = createHandler({ config: {} });
    expect((await handler.fetch(new Request("https://mcp.test/healthz"))).status).toBe(200);
    expect((await handler.fetch(new Request("https://mcp.test/mcp"))).status).toBe(401);
    const bad = rpcRequest("tools/list", {}, { "MCP-Method": "tools/call" });
    expect((await handler.fetch(bad)).status).toBe(400);
    const requestId = "0084a94f-b12b-4019-b5e6-62f6fe71ef10";
    const response = await handler.fetch(
      rpcRequest("server/discover", {}, { "x-request-id": requestId }),
    );
    expect(response.headers.get("x-request-id")).toBe(requestId);
    expect((await rpcValue(response)).result.supportedVersions).toEqual([protocolVersion]);
    await handler.close();
  });
  it("negotiates 2025-03-26, 2025-06-18, and 2025-11-25 statelessly while rejecting unsupported versions and missing credentials", async () => {
    const handler = createHandler({ config: {} });
    for (const version of ["2025-03-26", "2025-06-18", "2025-11-25"] as const) {
      const init = await handler.fetch(
        new Request("https://mcp.test/mcp", {
          method: "POST",
          headers: {
            ...credentials,
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: version,
              capabilities: {},
              clientInfo: { name: "probe", version: "1" },
            },
          }),
        }),
      );
      expect(init.status).toBe(200);
      expect(init.headers.has("mcp-session-id")).toBe(false);
      expect((await rpcValue(init)).result.protocolVersion).toBe(version);

      const initialized = await handler.fetch(
        new Request("https://mcp.test/mcp", {
          method: "POST",
          headers: {
            ...credentials,
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            "MCP-Protocol-Version": version,
          },
          body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
        }),
      );
      expect(initialized.status).toBe(202);

      const list = await handler.fetch(
        new Request("https://mcp.test/mcp", {
          method: "POST",
          headers: {
            ...credentials,
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            "MCP-Protocol-Version": version,
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
        }),
      );
      expect(list.status).toBe(200);
      expect(list.headers.has("mcp-session-id")).toBe(false);
      expect((await rpcValue(list)).result.tools).toHaveLength(Object.keys(contracts).length);
    }

    for (const unsupported of ["2024-11-05", "1999-01-01"]) {
      const rejected = await handler.fetch(
        new Request("https://mcp.test/mcp", {
          method: "POST",
          headers: {
            ...credentials,
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            "MCP-Protocol-Version": unsupported,
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} }),
        }),
      );
      expect(rejected.status).toBe(400);
    }

    const unauthInit = await handler.fetch(
      new Request("https://mcp.test/mcp", {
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
            clientInfo: { name: "probe", version: "1" },
          },
        }),
      }),
    );
    expect(unauthInit.status).toBe(401);
    expect((await unauthInit.json()).error).toBe("missing_credentials");

    const getMcp = await handler.fetch(
      new Request("https://mcp.test/mcp", {
        method: "GET",
        headers: { ...credentials, "MCP-Protocol-Version": "2025-03-26" },
      }),
    );
    expect(getMcp.status).toBe(405);

    await handler.close();
  });
  it("rejects invalid model context before authentication and sanitizes auth errors", async () => {
    let calls = 0;
    const events: Record<string, unknown>[] = [];
    const handler = createHandler({
      config: {},
      log: (event) => events.push(event),
      fetch: async () => {
        calls++;
        throw new Error("private-secret");
      },
    });
    const invalid = await rpcValue(
      await handler.fetch(
        rpcRequest("tools/call", {
          name: "model_call",
          arguments: { model: "res.partner", method: "create", kwargs: { context: [] } },
        }),
      ),
    );
    expect(invalid.result.isError).toBe(true);
    expect(calls).toBe(0);
    const failed = await rpcValue(
      await handler.fetch(rpcRequest("tools/call", { name: "users_whoami", arguments: {} })),
    );
    expect(failed.result.content[0].text).toBe("Odoo authentication connection failed");
    expect(JSON.stringify(events)).not.toContain("private");
    await handler.close();
  });
  it("propagates cancellation to upstream without cross-request state", async () => {
    const controller = new AbortController();
    let signal: AbortSignal | undefined;
    let start: (() => void) | undefined;
    const started = new Promise<void>((resolve) => {
      start = resolve;
    });
    const handler = createHandler({
      config: {},
      fetch: async (_input, init) => {
        signal = init?.signal || undefined;
        start?.();
        await new Promise((_, reject) =>
          signal?.addEventListener("abort", () => reject(signal?.reason), { once: true }),
        );
        throw new Error("unreachable");
      },
    });
    const request = new Request(rpcRequest("tools/call", { name: "users_whoami", arguments: {} }), {
      signal: controller.signal,
    });
    const response = await handler.fetch(request);
    await started;
    controller.abort();
    expect(signal?.aborted).toBe(true);
    await response.body?.cancel();
    await handler.close();
  });

  it.each(["caller", "response"])(
    "rolls back an upload that commits after %s cancellation and records no success",
    async (cancellation) => {
      const controller = new AbortController();
      let start: (() => void) | undefined;
      let release: (() => void) | undefined;
      let finish: (() => void) | undefined;
      const started = new Promise<void>((resolve) => {
        start = resolve;
      });
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      const finished = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const objects = new Set<string>();
      const events: Record<string, unknown>[] = [];
      let uploadSignal: AbortSignal | undefined;
      let cleanupSignal: AbortSignal | undefined;
      const store: ObjectStore = {
        sign: async () => "https://private.test/owned-export",
        signUpload: async () => "https://private.test/owned-export",
        get: async () => new Uint8Array(),
        async put(key, _content, _metadata, signal) {
          uploadSignal = signal;
          start?.();
          // Native R2 does not accept a signal: cancellation must wait until
          // this late commit settles, then remove only the invocation's key.
          await held;
          objects.add(key);
        },
        head: async (key) => ({ key, lastModified: new Date() }),
        async *list() {},
        async delete(key, signal) {
          cleanupSignal = signal;
          signal?.throwIfAborted();
          objects.delete(key);
        },
      };
      const handler = createHandler({
        config: {},
        storage: store,
        log(event) {
          events.push(event);
          if (event.event === "tool_call_finished") finish?.();
        },
        fetch: async (_input, init) => {
          const body = JSON.parse(String(init?.body));
          return Response.json({
            jsonrpc: "2.0",
            id: body.id,
            result: body.params.service === "common" ? 2 : [{ id: 1, name: "Private row" }],
          });
        },
      });
      try {
        const response = await handler.fetch(
          new Request(
            rpcRequest("tools/call", {
              name: "record_read",
              arguments: { model: "res.partner", ids: [1], max_return_bytes: 0 },
            }),
            { signal: controller.signal },
          ),
        );
        await started;
        if (cancellation === "caller") controller.abort();
        else await response.body?.cancel();
        expect(uploadSignal?.aborted).toBe(true);
        release?.();
        await finished;
        expect(objects.size).toBe(0);
        expect(cleanupSignal).toBeInstanceOf(AbortSignal);
        expect(cleanupSignal).not.toBe(uploadSignal);
        expect(cleanupSignal?.aborted).toBe(false);
        expect(events.find((event) => event.event === "tool_call_finished")).toMatchObject({
          outcome: "error",
          category: "export_failed",
        });
        expect(JSON.stringify(events)).not.toContain("Private row");
        if (cancellation === "caller") await response.body?.cancel();
      } finally {
        release?.();
        await handler.close();
      }
    },
  );
});

const operationCreds = {
  url: "https://private.example",
  database: "private-db",
  username: "private-user",
  password: "private-secret",
};
function odooFetch(
  result: (body: { params: { service: string; args: unknown[] } }) => unknown,
  signals: (AbortSignal | undefined)[] = [],
): typeof fetch {
  return async (_input, init) => {
    signals.push(init?.signal || undefined);
    const body = JSON.parse(String(init?.body));
    return Response.json({
      jsonrpc: "2.0",
      id: body.id,
      result: body.params.service === "common" ? 2 : result(body),
    });
  };
}
async function operationError(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    return error as { name: string; message: string; category: string };
  }
  throw new Error("Expected operation failure");
}
const huge = "x".repeat(2 * 1024 * 1024 + 1);
const deep = JSON.parse(`${"[".repeat(70)}${"]".repeat(70)}`);

describe("characterization of operation transport bounds", () => {
  it("passes upstream responses through unchanged", async () => {
    for (const value of [[{ id: 1 }], huge, deep]) {
      const runtime = { config: {}, fetch: odooFetch(() => value) };
      const request = new Request("https://mcp.test/mcp");
      expect(
        await withOperation(request, runtime, operationCreds, ({ client }) =>
          client.call("res.partner", "read", [[1]], {}),
        ),
      ).toEqual(value);
    }
  });

  it("classifies empty and failing upstream responses", async () => {
    const empty = await operationError(
      withOperation(
        new Request("https://mcp.test/mcp"),
        { config: {}, fetch: async () => new Response(null) },
        operationCreds,
        async () => true,
      ),
    );
    expect(empty.category).toBe("auth_connection_failed");
    const malformed = await operationError(
      withOperation(
        new Request("https://mcp.test/mcp"),
        { config: {}, fetch: async () => new Response("not json") },
        operationCreds,
        async () => true,
      ),
    );
    expect(malformed.category).toBe("auth_connection_failed");
    let calls = 0;
    const failing = await operationError(
      withOperation(
        new Request("https://mcp.test/mcp"),
        {
          config: {},
          fetch: async (input, init) => {
            calls += 1;
            if (calls > 1) throw new Error("private-secret");
            return odooFetch(() => true)(input, init);
          },
        },
        operationCreds,
        ({ client }) => client.call("res.partner", "read", [[1]], {}),
      ),
    );
    expect(failing).toMatchObject({ category: "connection_failed" });
    expect(failing.message).toBe("Odoo connection failed");
  });
});

describe("characterization of tool call outcomes and logging", () => {
  async function callTool(
    name: string,
    args: Record<string, unknown>,
    runtime: Record<string, unknown> = {},
    headers: Record<string, string> = {},
  ) {
    const events: Record<string, unknown>[] = [];
    const handler = createHandler({
      config: {},
      fetch: async () => {
        throw new Error("private-secret");
      },
      ...runtime,
      log: (event) => events.push(event),
    });
    const response = await handler.fetch(
      rpcRequest("tools/call", { name, arguments: args }, headers),
    );
    const value = await rpcValue(response);
    await handler.close();
    const finished = events.find((event) => event.event === "tool_call_finished");
    return { response, value, events, finished };
  }

  it("returns an ordinary page inline without storage or a byte override", async () => {
    const records = Array.from({ length: 80 }, (_, i) => ({ id: i + 1, name: `Partner ${i + 1}` }));
    const fetch = odooFetch(() => records);
    const args = { model: "res.partner", fields: ["name"] };
    const search = await callTool("record_search", args, { fetch });
    const ids = records.map(({ id }) => id);
    const read = await callTool("record_read", { ...args, ids }, { fetch });
    expect(search.value.result.structuredContent).toMatchObject({ records, count: 80 });
    expect(read.value.result.structuredContent.records).toEqual(records);
    for (const { value } of [read, search]) {
      expect(Object.keys(value.result.structuredContent.web_urls)).toHaveLength(80);
    }
  });

  it("passes document projections and paging as the authenticated caller", async () => {
    const model = "res.partner";
    const specification = { child_ids: { fields: { name: {} } } };
    const domain = [["name", "=", "Parent"]];
    const calls: unknown[][] = [];
    const records = [{ id: 7, child_ids: [{ id: 8, name: "Child" }] }];
    const fetch = odooFetch(({ params }) => {
      calls.push(params.args);
      return params.args[4] === "web_read" ? records : { records, length: 4 };
    });
    const read = await callTool("document_read", { model, ids: [7], specification }, { fetch });
    expect(read.value.result.structuredContent).toEqual({ records });
    const page = { domain, limit: 1, offset: 2, order: "id", specification };
    const search = await callTool("document_search_read", { model, ...page }, { fetch });
    expect(search.value.result.structuredContent).toEqual({ records, length: 4 });
    const caller = ["private-db", 2, "private-secret", model];
    expect(calls).toMatchObject([
      [...caller, "web_read", [[7]], { specification }],
      [...caller, "web_search_read", [], page],
    ]);
  });

  it("checks fields before a document save even with validate false", async () => {
    const args = { model: "res.partner", id: 7, values: { name: "Example" } };
    const methods: unknown[] = [];
    const fetch = odooFetch(({ params }) => {
      methods.push(params.args[4]);
      return params.args[4] === "fields_get" ? {} : [{ id: 7 }];
    });
    const refused = await callTool("document_save", args, { fetch });
    expect(refused.finished?.category).toBe("odoo_rejected");
    expect(refused.value.result.content[0].text).toBe(
      "Odoo rejected the request: Unknown or readonly field: res.partner.name",
    );
    expect(methods).toEqual(["fields_get"]);
    const retry = await callTool("document_save", { ...args, validate: false }, { fetch });
    expect(retry.value.result.content).toEqual(refused.value.result.content);
    expect(methods).toEqual(["fields_get", "fields_get"]);
  });

  it.each([
    [
      "UserError",
      "  Cannot confirm.\r\nCheck debug settings.\nTraceback (most recent call last):\nprivate",
      "Cannot confirm.\nCheck debug settings.",
    ],
    ["ValidationError", "Invalid\u0000quantity\n  DEBUG: private", "Invalid quantity"],
    ["UserError", "x".repeat(512), "x".repeat(512)],
    ["ValidationError", "🌍".repeat(513), `${"🌍".repeat(511)}…`],
    ["UserError", '  File "/private", line 42', ""],
    ["UserError", undefined, ""],
  ] as const)(
    "returns only the bounded %s reason on a rejected write (%#)",
    async (name, message, reason) => {
      const { value, events, finished } = await rejectedSave(`odoo.exceptions.${name}`, message);
      const text = reason ? `Odoo rejected the request: ${reason}` : "Odoo rejected the request";
      expect(value.result).toMatchObject({ isError: true, content: [{ type: "text", text }] });
      expect(finished).toMatchObject({ category: "odoo_rejected", outcome: "error" });
      expect(JSON.stringify(events)).not.toContain("private");
      if (reason) expect(JSON.stringify(events)).not.toContain(reason.split("\n")[0]);
    },
  );

  it.each([
    ["odoo.exceptions.AccessError", "access_denied", "Odoo access denied"],
    ["odoo.exceptions.AccessDenied", "auth_failed", "Odoo authentication failed"],
    ["jsonschema.ValidationError", "odoo_rejected", "Odoo rejected the request"],
  ])("keeps %s distinct and private", async (name, category, text) => {
    const { value, finished } = await rejectedSave(name, "private");
    expect(value.result.content[0].text).toBe(text);
    expect(finished?.category).toBe(category);
  });

  function rejectedSave(name: string, message: unknown) {
    const fetch: typeof globalThis.fetch = async (_input, init) => {
      const { id, params } = JSON.parse(String(init?.body));
      if (params.service === "common") return Response.json({ jsonrpc: "2.0", id, result: 2 });
      if (params.args[4] === "fields_get") {
        return Response.json({ jsonrpc: "2.0", id, result: { name: { type: "char" } } });
      }
      const data = {
        name,
        message,
        debug: "private",
        arguments: ["private"],
      };
      return Response.json({ jsonrpc: "2.0", id, error: { code: 200, message: "private", data } });
    };
    return callTool(
      "document_save",
      { model: "res.partner", values: { name: "Example" }, validate: false },
      { fetch },
    );
  }

  it("reports uncertainty only after dispatching the document write", async () => {
    const args = { model: "res.partner", values: { name: "Example" } };
    const fetch = odooFetch(() => {
      throw new Error("disconnected");
    });
    const checked = await callTool("document_save", args, { fetch });
    expect(checked.finished?.category).toBe("connection_failed");
    const dispatched = await callTool("document_save", args, {
      fetch: odooFetch(({ params }) => {
        if (params.args[4] === "fields_get") return { name: { type: "char" } };
        throw new Error("disconnected");
      }),
    });
    expect(dispatched.finished?.category).toBe("unknown_write");
  });

  it("serves local tools without Odoo and reports unknown paths as public errors", async () => {
    const reference = await callTool("guidance_get", {});
    expect(reference.value.result.isError).not.toBe(true);
    expect(reference.finished).toMatchObject({ outcome: "success", category: "success" });
    for (const [name, args, text] of [
      [
        "guidance_get",
        { path: "missing.md" },
        "Unknown guidance path; use a path listed in the guidance index",
      ],
      [
        "model_call",
        { model: "res.partner", method: "read", kwargs: { context: "x" } },
        "kwargs.context must be an object",
      ],
    ] as const) {
      const { value, finished, events } = await callTool(name, args);
      expect(value.result).toMatchObject({ isError: true, content: [{ type: "text", text }] });
      expect(finished).toMatchObject({
        event: "tool_call_finished",
        tool: name,
        outcome: "error",
        category: "invalid_arguments",
      });
      expect(events[0]).toMatchObject({ event: "tool_call_started", tool: name });
      expect(typeof finished?.elapsed_ms).toBe("number");
    }
  });

  it.each([
    [
      "unreachable host",
      async () => {
        throw new Error("private-secret");
      },
    ],
    ["HTTP 502", async () => new Response("Bad Gateway", { status: 502 })],
    ["invalid RPC envelope", async () => Response.json({})],
  ] as const)("reports a sign-in connection failure for %s", async (_, fetch) => {
    const { value, finished } = await callTool("users_whoami", {}, { fetch });
    expect(value.result.content[0].text).toBe("Odoo authentication connection failed");
    expect(finished).toMatchObject({ outcome: "error", category: "auth_connection_failed" });
  });

  it("reports a refused login when Odoo returns false", async () => {
    const fetch: typeof globalThis.fetch = async (_input, init) => {
      const { id } = JSON.parse(String(init?.body));
      return Response.json({ jsonrpc: "2.0", id, result: false });
    };
    const { value, finished } = await callTool("users_whoami", {}, { fetch });
    expect(value.result.content[0].text).toBe("Odoo authentication failed");
    expect(finished).toMatchObject({ outcome: "error", category: "auth_failed" });
  });

  it.each([
    "psycopg2.OperationalError",
    "builtins.KeyError",
    "odoo.exceptions.AccessError",
    "odoo.exceptions.MissingError",
    "odoo.exceptions.UserError",
    "odoo.exceptions.ValidationError",
  ])("reports %s during sign-in as a private server error", async (name) => {
    const { value, events, finished } = await failedSignIn(name);
    expect(value.result).toMatchObject({
      isError: true,
      content: [
        {
          type: "text",
          text: "Odoo authentication could not complete; check the database name and the Odoo server",
        },
      ],
    });
    expect(finished).toMatchObject({ outcome: "error", category: "auth_server_error" });
    expect(JSON.stringify([value, events])).not.toMatch(/private|Traceback/);
  });

  it("reports AccessDenied during sign-in as a refused login", async () => {
    const { value, finished } = await failedSignIn("odoo.exceptions.AccessDenied");
    expect(value.result.content[0].text).toBe("Odoo authentication failed");
    expect(finished).toMatchObject({ outcome: "error", category: "auth_failed" });
  });

  function failedSignIn(name: string) {
    const fetch: typeof globalThis.fetch = async (_input, init) => {
      const { id } = JSON.parse(String(init?.body));
      const data = {
        name,
        message: "private message",
        debug: "Traceback (most recent call last):\nprivate",
        arguments: ["private"],
      };
      return Response.json({ jsonrpc: "2.0", id, error: { code: 200, message: "private", data } });
    };
    return callTool("users_whoami", {}, { fetch });
  }

  it("carries an inline attachment once, as an embedded resource beside the receipt", async () => {
    const fetch = odooFetch((body) =>
      JSON.stringify(body).includes('"datas"')
        ? [{ id: 7, datas: "aGVsbG8=" }]
        : [{ id: 7, name: "r.txt", mimetype: "text/plain", file_size: 5, type: "binary" }],
    );
    const { value } = await callTool(
      "attachments_download",
      { attachment_id: 7 },
      { fetch, config: { ODOO_EXPORT_PROVIDER: "inline" } },
    );
    const { content, structuredContent } = value.result;
    expect(structuredContent).toMatchObject({ delivery: "inline", id: 7, size_bytes: 5 });
    expect(content).toEqual([
      { type: "text", text: JSON.stringify(structuredContent) },
      {
        type: "resource",
        resource: { uri: "odoo://attachment/7/r.txt", mimeType: "text/plain", blob: "aGVsbG8=" },
      },
    ]);
  });

  it("logs the normalized request ID", async () => {
    const supplied = "0084A94F-B12B-4019-B5E6-62F6FE71EF10";
    const valid = await callTool("guidance_get", {}, {}, { "x-request-id": supplied });
    expect(valid.response.headers.get("x-request-id")).toBe(supplied.toLowerCase());
    expect(valid.finished?.request_id).toBe(supplied.toLowerCase());
    const invalid = await callTool("guidance_get", {}, {}, { "x-request-id": "not-a-uuid" });
    const generated = invalid.response.headers.get("x-request-id");
    expect(generated).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(generated).not.toBe("not-a-uuid");
    expect(invalid.finished?.request_id).toBe(generated);
  });
});

describe("characterization of HTTP routing", () => {
  it("routes health, credentials, redirects and unknown paths in order", async () => {
    const handler = createHandler({ config: {} });
    const health = await handler.fetch(new Request("https://mcp.test/healthz"));
    expect(await health.json()).toEqual({ status: "ok" });
    expect(health.headers.get("x-request-id")).toMatch(/^[0-9a-f-]{36}$/);
    const anonymous = await handler.fetch(new Request("https://mcp.test/other"));
    expect(anonymous.status).toBe(401);
    expect(await anonymous.json()).toEqual({
      error: "missing_credentials",
      missing: [
        "X-Odoo-Url (or ODOO_URL)",
        "X-Odoo-Database (or ODOO_DATABASE / ODOO_DB)",
        "X-Odoo-Username (or ODOO_USERNAME / ODOO_USER)",
        "X-Odoo-Password (or ODOO_PASSWORD)",
      ],
    });
    const redirect = await handler.fetch(
      new Request("https://mcp.test/mcp/", { headers: credentials }),
    );
    expect(redirect.status).toBe(307);
    expect(redirect.headers.get("location")).toBe("/mcp");
    expect(redirect.body).toBeNull();
    const missing = await handler.fetch(
      new Request("https://mcp.test/other", { headers: credentials }),
    );
    expect(missing.status).toBe(404);
    expect(await missing.text()).toBe("Not Found");
    await handler.close();
  });
});
