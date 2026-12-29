import type { OdooClient } from "@godoo-dev/client";
import type { McpServer } from "@modelcontextprotocol/server";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { audienceManifest } from "../../src/ts/audience.js";
import { getCatalogSnapshot, getModelEntryFromCache } from "../../src/ts/catalog.js";
import { PublicError } from "../../src/ts/errors.js";
import {
  htmlBody,
  publicOdooUrl,
  recordLinks,
  registerTools,
  validateModelCallArguments,
} from "../../src/ts/tools.js";
import type { Operation, Runtime, ToolHandler } from "../../src/ts/types.js";

function tools(client: Partial<OdooClient> = {}, runtime: Runtime = { config: {} }) {
  const registered = new Map<
    string,
    { schema: z.ZodObject<z.ZodRawShape>; handler: ToolHandler }
  >();
  registerTools({
    server: {} as McpServer,
    runtime,
    register(name, schema, handler) {
      registered.set(name, { schema: z.object(schema as z.ZodRawShape), handler });
    },
  });
  const markWrite = vi.fn();
  const operation: Operation = {
    client: client as OdooClient,
    creds: {
      url: "https://odoo.test",
      database: "testdb",
      username: "tester",
      password: "private",
    },
    runtime,
    signal: new AbortController().signal,
    markWrite,
  };
  return {
    registered,
    markWrite,
    async invoke(name: string, args: Record<string, unknown> = {}) {
      const tool = registered.get(name);
      if (!tool) throw new Error(`Missing tool ${name}`);
      return tool.handler(tool.schema.parse(args), operation);
    },
  };
}

describe("operational tools", () => {
  it("registers every operational tool with strict native input types", () => {
    const { registered } = tools();
    expect(registered.size).toBe(27);
    expect(
      registered.get("record_update")?.schema.safeParse({ model: "res.partner", ids: [true] })
        .success,
    ).toBe(false);
    expect(
      registered
        .get("mail_post_message")
        ?.schema.safeParse({ model: "res.partner", res_id: 1, body: "hello", is_internal: "false" })
        .success,
    ).toBe(false);
    for (const value of [-1, 0.5, "5", true]) {
      expect(
        registered
          .get("record_read")
          ?.schema.safeParse({ model: "res.partner", ids: [1], max_return_bytes: value }).success,
      ).toBe(false);
    }
  });

  it.each([false, null, { nested: [0, false, "á"] }])(
    "preserves native model_call results: %j",
    async (value) => {
      const call = vi.fn().mockResolvedValue(value);
      const { invoke, markWrite } = tools({ call });
      const args = [[7], { extra: [false, null, 0] }];
      const kwargs = { context: { lang: "es_ES" }, option: 3 };
      expect(
        await invoke("model_call", {
          model: "custom.model",
          method: "custom_method",
          args,
          kwargs,
        }),
      ).toEqual({ result: value });
      expect(call).toHaveBeenCalledExactlyOnceWith("custom.model", "custom_method", args, kwargs);
      expect(markWrite).toHaveBeenCalledOnce();
      expect(markWrite.mock.invocationCallOrder[0]).toBeLessThan(call.mock.invocationCallOrder[0]);
    },
  );

  it("defaults omitted model_call arrays and objects without mutating inputs", async () => {
    const call = vi.fn().mockResolvedValue(false);
    const { invoke } = tools({ call });
    const input = { model: "custom.model", method: "custom_method", args: null, kwargs: null };
    await invoke("model_call", input);
    expect(call).toHaveBeenCalledExactlyOnceWith("custom.model", "custom_method", [], {});
    expect(input.args).toBeNull();
    expect(input.kwargs).toBeNull();
  });

  it.each([null, [], false, "context"])(
    "rejects invalid context before dispatch: %j",
    async (context) => {
      const call = vi.fn();
      const { invoke, markWrite } = tools({ call });
      expect(() => validateModelCallArguments({ kwargs: { context } })).toThrow(
        "kwargs.context must be an object",
      );
      await expect(
        invoke("model_call", { model: "m", method: "f", kwargs: { context } }),
      ).rejects.toThrow(PublicError);
      expect(call).not.toHaveBeenCalled();
      expect(markWrite).not.toHaveBeenCalled();
    },
  );

  it("preserves record selection and returns inline read envelopes", async () => {
    const read = vi.fn().mockResolvedValue([{ id: 7, name: "á" }]);
    const { invoke, markWrite } = tools({ read });
    expect(
      await invoke("record_read", {
        model: "res.partner",
        ids: [7],
        fields: ["name"],
        max_return_bytes: null,
      }),
    ).toEqual({
      records: [{ id: 7, name: "á" }],
      web_urls: { "7": "https://odoo.test/mail/view?model=res.partner&res_id=7" },
    });
    expect(read).toHaveBeenCalledExactlyOnceWith("res.partner", [7], ["name"]);
    expect(markWrite).not.toHaveBeenCalled();
  });

  it("preserves conditional public evidence for attachment discovery and writes", async () => {
    const model = "ir.attachment";
    const evidence = [
      {
        audience: "public",
        kind: "download",
        via: "/web/content/<id>",
        when: { public: true },
        templateGroups: false,
        fieldGroups: false,
      },
    ];
    const coverage = [{ surface: "public-attachment", views: [] }];
    const manifest = audienceManifest.parse({
      schemaVersion: 2,
      target: { url: "https://odoo.test", database: "testdb", uuid: "fixture", version: "19.0" },
      generatedAt: "2026-01-01T00:00:00.000Z",
      fingerprint: "a".repeat(64),
      models: { [model]: { coverage, fields: { datas: evidence } } },
    });
    const read = vi.fn(() => ({ status: "fresh" as "fresh" | "stale", manifest }));
    const { invoke } = tools(
      {
        call: vi
          .fn()
          .mockImplementation(async (model) =>
            model === "ir.attachment" ? { datas: { type: "binary" } } : { name: { type: "char" } },
          ),
        write: vi.fn().mockResolvedValue(true),
        getSession: () => ({ uid: 7, db: "testdb", session_id: "" }),
      },
      { config: {}, audience: { matches: () => true, read } },
    );
    expect(await invoke("discovery_get_fields", { model })).toMatchObject({
      audience: { coverage, fields: { datas: evidence } },
    });
    read.mockReturnValue({ status: "stale", manifest });
    const args = { model, ids: [1], values: { datas: "YQ==" } };
    expect(await invoke("record_update", args)).toMatchObject({
      audience: { status: "stale" },
      audience_warnings: [{ field: "datas", evidence }],
    });
    expect(
      await invoke("record_update", { ...args, model: "res.partner", values: { name: "A" } }),
    ).not.toHaveProperty("audience");
    expect(audienceManifest.safeParse({ ...manifest, schemaVersion: 1 }).success).toBe(false);
  });

  it("reports covered audience fields and flags successful writes without exposing manifest internals", async () => {
    const via = "project.portal_my_task";
    const evidence = [
      { audience: "token-link", kind: "rendered", via, templateGroups: false, fieldGroups: false },
    ];
    const coverage = { surface: "task-token-page", views: [via] };
    const manifest = audienceManifest.parse({
      schemaVersion: 1,
      target: { url: "https://odoo.test", database: "testdb", uuid: "fixture", version: "18.0" },
      generatedAt: "2026-01-01T00:00:00.000Z",
      fingerprint: "a".repeat(64),
      models: { "project.task": { coverage, fields: { description: evidence, hidden: evidence } } },
    });
    const call = vi
      .fn()
      .mockResolvedValue({ description: { type: "html" }, sequence: { type: "integer" } });
    const write = vi.fn().mockResolvedValue(true);
    const create = vi.fn().mockResolvedValue(8);
    const read = vi.fn(() => ({ status: "fresh" as "fresh" | "stale", manifest }));
    const { invoke } = tools(
      { call, write, create, getSession: () => ({ uid: 7, db: "testdb", session_id: "" }) },
      {
        config: {},
        audience: { matches: () => true, read },
      },
    );

    expect(await invoke("discovery_get_fields", { model: "project.task" })).toEqual({
      model: "project.task",
      fields: { description: { type: "html" }, sequence: { type: "integer" } },
      audience: {
        status: "fresh",
        other_fields: "no-known-exposure",
        coverage,
        fields: { description: evidence },
      },
    });
    const args = { model: "project.task", values: { description: "new text", sequence: 10 } };
    expect(await invoke("document_schema", { model: args.model })).toMatchObject({
      audience: { fields: { description: evidence } },
    });
    expect(await invoke("document_save", { ...args, id: 7 })).toMatchObject({
      audience_warnings: [{ field: "description", evidence }],
    });
    expect(await invoke("record_update", { ...args, ids: [7] })).toMatchObject({
      success: true,
      audience_warnings: [{ field: "description", evidence }],
    });
    expect(write).toHaveBeenCalledOnce();
    expect(await invoke("record_create", args)).toMatchObject({
      id: 8,
      audience_warnings: [{ field: "description", evidence }],
    });
    read.mockReturnValue({ status: "stale", manifest });
    expect(await invoke("record_update", { ...args, ids: [7] })).toMatchObject({
      success: true,
      audience: { status: "stale" },
    });
    expect(await invoke("discovery_get_fields", { model: "project.task" })).toMatchObject({
      audience: { status: "stale", fields: { description: evidence } },
    });
    const discovery = await invoke("discovery_get_fields", { model: "project.task" });
    expect(JSON.stringify(discovery)).not.toContain("no-known-exposure");
    read.mockImplementationOnce(() => {
      throw new Error("storage failed");
    });
    expect(await invoke("record_update", { ...args, ids: [7] })).toMatchObject({ success: true });
  });

  it("does not dispatch an update without values", async () => {
    const write = vi.fn();
    const { invoke, markWrite } = tools({ write });
    await expect(invoke("record_update", { model: "res.partner", ids: [7] })).rejects.toThrow(
      "Supply values or properties",
    );
    expect(write).not.toHaveBeenCalled();
    expect(markWrite).not.toHaveBeenCalled();
  });

  it.each([
    ["record_create", {}],
    ["record_update", { ids: [7, 8] }],
    ["document_save", { id: 7, validate: false }],
  ] as const)("checks ordinary and nested values before %s", async (tool, args) => {
    const call = vi.fn().mockImplementation(async (model) =>
      model === "sale.order"
        ? {
            state: { type: "selection", readonly: true },
            order_line: { type: "one2many", relation: "sale.order.line" },
            invoices: { type: "many2many", relation: "account.move", readonly: true },
          }
        : {
            state: { type: "selection", readonly: true },
            order_ids: { type: "many2many", relation: "sale.order" },
          },
    );
    const create = vi.fn();
    const write = vi.fn();
    const { invoke, markWrite } = tools({ call, create, write });
    const state = { state: "sale" };
    const change = { $commands: [{ op: "update", id: 9, values: state }] };
    for (const [values, field] of [
      [state, "sale.order.state"],
      [{ missing: true }, "sale.order.missing"],
      [{ invoices: [[2, 9, 0]] }, "sale.order.invoices"],
      [{ order_line: [[1, 9, state]] }, "sale.order.line.state"],
      [{ order_line: [[0, 0, { order_ids: change }]] }, "sale.order.state"],
      [
        { order_line: { $commands: [{ op: "create", values: { order_ids: [[1, 7, state]] } }] } },
        "sale.order.state",
      ],
    ] as const) {
      await expect(invoke(tool, { ...args, model: "sale.order", values })).rejects.toThrow(
        `Unknown or readonly field: ${field}`,
      );
    }
    expect(markWrite).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(call.mock.calls.every(([, method]) => method === "fields_get")).toBe(true);
  });

  it("refuses malformed raw commands and commands on scalar fields", async () => {
    const call = vi.fn().mockResolvedValue({
      lines: { type: "one2many", relation: "line" },
      name: { type: "char" },
    });
    const { invoke, markWrite } = tools({ call });
    for (const values of [
      { lines: [[true, 7, {}]] },
      { lines: [[2, -1, 0]] },
      { lines: [[4, 7]] },
      { lines: [[5, 1, 0]] },
      { lines: [[6, 0, [false]]] },
      { lines: [[7, 0, 0]] },
      { lines: { name: "child" } },
      { name: [[2, 7, 0]] },
    ]) {
      await expect(invoke("record_create", { model: "order", values })).rejects.toThrow(
        /command|record ID|One2many/,
      );
    }
    expect(markWrite).not.toHaveBeenCalled();
  });

  it("sends the checked commands in order and leaves JSON arrays alone", async () => {
    const call = vi.fn().mockResolvedValue({
      children: { type: "one2many", relation: "contact" },
      name: { type: "char" },
      data: { type: "json" },
    });
    const write = vi.fn().mockResolvedValue(true);
    const { invoke } = tools({ call, write });
    const data = [[1, 9, { missing: true }]];
    const links = [
      [2, 4, 0],
      [3, 5, 0],
      [4, 6, 0],
      [5, 0, 0],
      [6, 0, [7]],
    ];
    const children = [
      [0, 0, { children: { $commands: [{ op: "link", id: 8 }] } }],
      [1, 2, { name: "Child" }],
      ...links,
    ];
    await invoke("record_update", { model: "contact", ids: [1, 3], values: { data, children } });
    expect(call).toHaveBeenCalledOnce();
    expect(write).toHaveBeenCalledExactlyOnceWith(
      "contact",
      [1, 3],
      { data, children: [[0, 0, { children: [[4, 8, 0]] }], ...children.slice(1)] },
      undefined,
    );
    for (const children of [[4, 8], [], false, null]) {
      await invoke("record_update", { model: "contact", ids: [1], values: { children } });
      expect(write).toHaveBeenLastCalledWith("contact", [1], { children }, undefined);
    }
  });

  it("allows readonly move_type only when directly creating an account.move", async () => {
    const fields = { move_type: { type: "selection", readonly: true } };
    const call = vi
      .fn()
      .mockImplementation(async (_, method) => (method === "fields_get" ? fields : [{ id: 7 }]));
    const create = vi.fn().mockResolvedValue(7);
    const { invoke, markWrite } = tools({ call, create });
    const args = { model: "account.move", values: { move_type: "out_invoice" } };
    await invoke("record_create", args);
    expect(create).toHaveBeenCalledExactlyOnceWith(args.model, args.values, undefined);
    expect(await invoke("document_save", args)).toEqual({ records: [{ id: 7 }] });
    expect(call).toHaveBeenLastCalledWith(
      args.model,
      "web_save",
      [[], args.values],
      expect.anything(),
    );
    await expect(invoke("record_update", { ...args, ids: [7] })).rejects.toThrow("readonly");
    await expect(invoke("document_save", { ...args, id: 7 })).rejects.toThrow("readonly");
    await expect(invoke("record_create", { ...args, model: "other" })).rejects.toThrow("readonly");
    call.mockResolvedValue({});
    await expect(invoke("record_create", args)).rejects.toThrow("Unknown");
    expect(markWrite).toHaveBeenCalledTimes(2);
  });

  it("merges attachment filters without changing the caller's domain", async () => {
    const searchRead = vi.fn().mockResolvedValue([]);
    const { invoke } = tools({ searchRead });
    const domain = [["name", "ilike", "report"]];
    await invoke("attachments_list", { domain, res_model: "res.partner", res_id: 7 });
    expect(searchRead.mock.calls[0][1]).toEqual([
      ...domain,
      ["res_model", "=", "res.partner"],
      ["res_id", "=", 7],
    ]);
    expect(domain).toEqual([["name", "ilike", "report"]]);
  });

  it.each([41, [41], "41", "mail.activity(41,)", "mail.activity(41)"])(
    "normalizes singleton activity acknowledgment %j",
    async (result) => {
      const call = vi.fn().mockResolvedValue(result);
      const { invoke } = tools({ call });
      expect(
        await invoke("mail_schedule_activity", {
          model: "res.partner",
          res_id: 7,
          activity_type_id: 3,
          date_deadline: "2026-12-31",
        }),
      ).toEqual({ activity_id: 41 });
      expect(call).toHaveBeenCalledExactlyOnceWith("res.partner", "activity_schedule", [7], {
        activity_type_id: 3,
        date_deadline: "2026-12-31",
      });
    },
  );

  it.each([[], [41, 42], [true], ["41"], "mail.activity(41,) private-suffix", null])(
    "marks malformed activity acknowledgment uncertain without replay: %j",
    async (result) => {
      const call = vi.fn().mockResolvedValue(result);
      const { invoke } = tools({ call });
      await expect(
        invoke("mail_schedule_activity", {
          model: "res.partner",
          res_id: 7,
          activity_type_id: 3,
          date_deadline: "2026-12-31",
        }),
      ).rejects.toMatchObject({
        category: "unknown_write",
        message: "Odoo write outcome is unknown; do not retry automatically",
      });
      expect(call).toHaveBeenCalledOnce();
    },
  );
});

describe("chatter formats and navigation", () => {
  it("renders existing Markdown features and preserves explicit HTML", () => {
    expect(htmlBody("**Title**\n\n- Item", "md")).toBe(
      "<p><strong>Title</strong></p>\n<ul>\n<li>Item</li>\n</ul>\n",
    );
    expect(htmlBody("1 < 2 & 3\nnext", "md")).toBe("<p>1 &lt; 2 &amp; 3<br />\nnext</p>\n");
    expect(htmlBody("<p><b>x</b></p>", "html")).toBe("<p><b>x</b></p>");
    expect(htmlBody("<p>**x**</p> &\nnext", "txt")).toBe(
      "<p>&lt;p&gt;**x**&lt;/p&gt; &amp;<br>next</p>",
    );
    expect(() => htmlBody(" ", "md")).toThrow("Message body must not be empty");
  });

  it("removes URL capabilities and encodes record-link parameters", () => {
    expect(publicOdooUrl("https://user:secret@odoo.test/base/?token=private#fragment")).toBe(
      "https://odoo.test/base",
    );
    expect(publicOdooUrl("file:///tmp/private")).toBeNull();
    expect(recordLinks("invalid", "res.partner", [7])).toEqual({});
    expect(recordLinks("https://odoo.test", "x space", [7])).toEqual({});
    expect(recordLinks("https://odoo.test", "res.partner", [7, -1])).toEqual({
      "7": "https://odoo.test/mail/view?model=res.partner&res_id=7",
    });
  });
});

describe("catalog identity isolation", () => {
  it("reuses only the same authenticated user's target and returns detached data", async () => {
    const searchRead = vi.fn(
      async (model: string, _domain: unknown, options: { fields: string[] }) =>
        options.fields.includes("write_date")
          ? [{ write_date: "2026-11-02 12:00:00" }]
          : [{ model, name: "Model", info: "Private to this user" }],
    );
    const first = { searchRead, getSession: () => ({ uid: 71 }) } as unknown as OdooClient;
    const second = { searchRead, getSession: () => ({ uid: 72 }) } as unknown as OdooClient;
    const url = "https://catalog-isolation.test";
    const one = await getCatalogSnapshot(first, url, "db");
    expect(one.cached).toBe(false);
    one.models[0].name = "changed by caller";
    const cached = await getCatalogSnapshot(first, url, "db");
    expect(cached.cached).toBe(true);
    expect(cached.models[0].name).toBe("Model");
    expect(searchRead).toHaveBeenCalledTimes(7);
    expect(getModelEntryFromCache("ir.model", { url, database: "db", uid: 72 })).toBeUndefined();
    expect(
      getModelEntryFromCache("ir.model", { url, database: "different", uid: 71 }),
    ).toBeUndefined();
    expect((await getCatalogSnapshot(second, url, "db")).cached).toBe(false);
    expect(searchRead).toHaveBeenCalledTimes(11);
  });

  it("does not cache a failed schema probe or expose its error", async () => {
    const searchRead = vi.fn().mockRejectedValue(new Error("private schema detail"));
    const client = { searchRead } as unknown as OdooClient;
    expect(await getCatalogSnapshot(client, "https://catalog-failure.test", "db")).toEqual({
      schema_hash: null,
      models: [],
      cached: false,
    });
  });
});
