import { createServer, request as httpRequest, type Server } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import { createNodeRequestListener } from "../../src/ts/node-http.js";
import { createHandler } from "../../src/ts/server.js";

const CREDS_HEADERS = {
  "X-Odoo-Url": "https://odoo.test",
  "X-Odoo-Database": "test-db",
  "X-Odoo-Username": "alice",
  "X-Odoo-Password": "secret",
};

interface MockAttachment {
  id: number;
  name: string;
  mimetype: string;
  res_model: string;
  res_id: number;
  res_field: string | false;
  type: "binary" | "url";
  file_size: number;
  create_date: string;
  write_date: string;
  checksum: string;
  datas: string;
}

interface MockMessage {
  id: number;
  model: string;
  res_id: number;
  date: string;
  attachment_ids: number[];
}

interface MockOdooState {
  records: Map<string, Set<number>>;
  attachments: Map<number, MockAttachment>;
  messages: MockMessage[];
  nextId: number;
  calls: { model: string; method: string; args: unknown[]; kwargs: Record<string, unknown> }[];
  authError?: boolean;
  accessDeniedModel?: string;
  missingErrorModel?: string;
  vanishOnDatasReadId?: number;
}

function matchesClause(item: Record<string, unknown>, clause: unknown): boolean {
  if (!Array.isArray(clause) || clause.length !== 3) return true;
  const [field, op, expected] = clause as [string, string, unknown];
  const actual = item[field];
  if (op === "=") return actual === expected;
  if (op === "in") return Array.isArray(expected) && expected.includes(actual);
  if (op !== "!=") return true;
  if (expected !== false) return actual !== expected;
  return Array.isArray(actual) ? actual.length > 0 : Boolean(actual);
}

function matchesDomain(item: Record<string, unknown>, domain: readonly unknown[]): boolean {
  return domain.every((clause) => matchesClause(item, clause));
}

function pickFields(att: MockAttachment, fields: readonly string[]): Record<string, unknown> {
  const rec = att as unknown as Record<string, unknown>;
  return Object.fromEntries(fields.map((field) => [field, rec[field]]));
}

function createMockAttachment(state: MockOdooState, vals: Record<string, unknown>): number {
  const id = state.nextId++;
  const datas = typeof vals.datas === "string" ? vals.datas : "";
  const rawBytes = Buffer.from(datas, "base64");
  state.attachments.set(id, {
    id,
    name: String(vals.name ?? `attachment-${id}`),
    mimetype: String(vals.mimetype ?? "application/octet-stream"),
    res_model: String(vals.res_model ?? ""),
    res_id: Number(vals.res_id ?? 0),
    res_field: false,
    type: "binary",
    file_size: rawBytes.byteLength,
    create_date: "2026-12-14 10:00:00",
    write_date: "2026-12-14 10:00:00",
    checksum: `sha-${id}-${rawBytes.byteLength}`,
    datas,
  });
  return id;
}

function searchReadAttachments(
  state: MockOdooState,
  args: unknown[],
  kwargs: Record<string, unknown>,
) {
  const domain = (args[0] as unknown[]) ?? [];
  const fields = (kwargs.fields as string[]) ?? [];
  return [...state.attachments.values()]
    .filter((att) => matchesDomain(att as unknown as Record<string, unknown>, domain))
    .map((att) => pickFields(att, fields));
}

function readAttachments(state: MockOdooState, args: unknown[], kwargs: Record<string, unknown>) {
  const ids = (args[0] as number[]) ?? [];
  const fields = (args[1] as string[]) ?? (kwargs.fields as string[]) ?? [];
  return ids
    .filter((id) => !(fields.includes("datas") && id === state.vanishOnDatasReadId))
    .map((id) => state.attachments.get(id))
    .filter((att): att is MockAttachment => Boolean(att))
    .map((att) => pickFields(att, fields));
}

function handleAttachmentRpc(
  state: MockOdooState,
  method: string,
  args: unknown[],
  kwargs: Record<string, unknown>,
): unknown {
  if (method === "search_read") return searchReadAttachments(state, args, kwargs);
  if (method === "read") return readAttachments(state, args, kwargs);
  if (method === "create") {
    return createMockAttachment(state, (args[0] as Record<string, unknown>) ?? {});
  }
  if (method === "write") {
    const vals = (args[1] as Record<string, unknown>) ?? {};
    for (const id of (args[0] as number[]) ?? []) {
      updateMockAttachment(state.attachments.get(id), vals);
    }
    return true;
  }
  if (method === "unlink") {
    for (const id of (args[0] as number[]) ?? []) state.attachments.delete(id);
    return true;
  }
  return [];
}

function updateMockAttachment(
  att: MockAttachment | undefined,
  vals: Record<string, unknown>,
): void {
  if (!att) return;
  if (typeof vals.name === "string") att.name = vals.name;
  if (typeof vals.mimetype === "string") att.mimetype = vals.mimetype;
  if (typeof vals.datas === "string") {
    att.datas = vals.datas;
    att.file_size = Buffer.from(vals.datas, "base64").byteLength;
    att.checksum = `sha-${att.id}-${att.file_size}`;
  }
  att.write_date = "2026-12-14 11:00:00";
}

function throwModelError(state: MockOdooState, model: string): void {
  if (state.accessDeniedModel === model) {
    throw {
      code: 200,
      message: "Odoo Server Error",
      data: { name: "odoo.exceptions.AccessError", message: "Access denied" },
    };
  }
  if (state.missingErrorModel === model) {
    throw {
      code: 200,
      message: "Odoo Server Error",
      data: { name: "odoo.exceptions.MissingError", message: "Record does not exist" },
    };
  }
}

function createMockOdoo(seed?: Partial<MockOdooState>) {
  const state: MockOdooState = {
    records: seed?.records ?? new Map([["res.partner", new Set([42])]]),
    attachments: seed?.attachments ?? new Map(),
    messages: seed?.messages ?? [],
    nextId: seed?.nextId ?? 1000,
    calls: [],
    authError: seed?.authError,
    accessDeniedModel: seed?.accessDeniedModel,
    missingErrorModel: seed?.missingErrorModel,
    vanishOnDatasReadId: seed?.vanishOnDatasReadId,
  };

  function handleExecuteKw(
    model: string,
    method: string,
    args: unknown[],
    kwargs: Record<string, unknown>,
  ): unknown {
    state.calls.push({ model, method, args, kwargs });
    throwModelError(state, model);
    if (model === "ir.attachment") return handleAttachmentRpc(state, method, args, kwargs);
    if (model === "mail.message" && method === "search_read") {
      const domain = (args[0] as unknown[]) ?? [];
      return state.messages.filter((msg) =>
        matchesDomain(msg as unknown as Record<string, unknown>, domain),
      );
    }
    if (method === "read") {
      const ids = (args[0] as number[]) ?? [];
      const set = state.records.get(model);
      return set ? ids.filter((id) => set.has(id)).map((id) => ({ id })) : [];
    }
    return [];
  }

  function dispatchJsonRpc(
    id: number,
    service: string | undefined,
    method: string | undefined,
    args: unknown[],
  ): Response {
    if (service === "common") {
      return Response.json({ jsonrpc: "2.0", id, result: state.authError ? false : 7 });
    }
    if (service !== "object" || method !== "execute_kw") {
      return Response.json({ jsonrpc: "2.0", id, result: true });
    }
    try {
      const result = handleExecuteKw(
        String(args[3]),
        String(args[4]),
        (args[5] as unknown[]) ?? [],
        (args[6] as Record<string, unknown>) ?? {},
      );
      return Response.json({ jsonrpc: "2.0", id, result });
    } catch (error) {
      return Response.json({ jsonrpc: "2.0", id, error });
    }
  }

  const mockFetch: typeof fetch = async (_input, init) => {
    const payload = JSON.parse(String(init?.body ?? "{}")) as {
      id: number;
      params?: { service?: string; method?: string; args?: unknown[] };
    };
    const { service, method, args = [] } = payload.params ?? {};
    return dispatchJsonRpc(payload.id, service, method, args);
  };

  return { state, mockFetch };
}

function makeAttachment(
  overrides: Partial<MockAttachment> & { id: number; name: string },
): MockAttachment {
  const datas = overrides.datas ?? Buffer.from(`content-${overrides.id}`).toString("base64");
  const bytes = Buffer.from(datas, "base64");
  return {
    mimetype: "text/plain",
    res_model: "res.partner",
    res_id: 42,
    res_field: false,
    type: "binary",
    file_size: bytes.byteLength,
    create_date: "2026-12-10 09:00:00",
    write_date: "2026-12-11 12:30:00",
    checksum: `chk-${overrides.id}`,
    ...overrides,
    datas,
  };
}

describe("WebDAV endpoint /webdav/<model>/<id>/", () => {
  const servers: Server[] = [];
  afterEach(async () => {
    while (servers.length) {
      const server = servers.pop();
      await new Promise<void>((resolve) => server?.close(() => resolve()));
    }
  });

  it("reuses resolveCredentials() and rejects missing credentials with 401", async () => {
    const { mockFetch } = createMockOdoo();
    const handler = createHandler({ config: {}, fetch: mockFetch });
    const res = await handler.fetch(
      new Request("https://mcp.test/webdav/res.partner/42/", { method: "PROPFIND" }),
    );
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({
      error: "missing_credentials",
      missing: [
        "X-Odoo-Url (or ODOO_URL)",
        "X-Odoo-Database (or ODOO_DATABASE / ODOO_DB)",
        "X-Odoo-Username (or ODOO_USERNAME / ODOO_USER)",
        "X-Odoo-Password (or ODOO_PASSWORD)",
      ],
    });
    await handler.close();
  });

  it("enforces fail-closed RO/RW opt-in across config/env and X-Odoo-Webdav-Mode header", async () => {
    const { state, mockFetch } = createMockOdoo();
    const cases: {
      serverMode?: string;
      headerMode?: string;
      expectedPutStatus: number;
      expectedAllowContainsPut: boolean;
    }[] = [
      {
        serverMode: undefined,
        headerMode: undefined,
        expectedPutStatus: 403,
        expectedAllowContainsPut: false,
      },
      {
        serverMode: undefined,
        headerMode: "rw",
        expectedPutStatus: 403,
        expectedAllowContainsPut: false,
      },
      {
        serverMode: "ro",
        headerMode: "rw",
        expectedPutStatus: 403,
        expectedAllowContainsPut: false,
      },
      {
        serverMode: "header",
        headerMode: undefined,
        expectedPutStatus: 403,
        expectedAllowContainsPut: false,
      },
      {
        serverMode: "header",
        headerMode: "ro",
        expectedPutStatus: 403,
        expectedAllowContainsPut: false,
      },
      {
        serverMode: "header",
        headerMode: "rw",
        expectedPutStatus: 201,
        expectedAllowContainsPut: true,
      },
      {
        serverMode: "rw",
        headerMode: undefined,
        expectedPutStatus: 201,
        expectedAllowContainsPut: true,
      },
      {
        serverMode: "rw",
        headerMode: "ro",
        expectedPutStatus: 403,
        expectedAllowContainsPut: false,
      },
    ];

    for (const [idx, c] of cases.entries()) {
      const callsBefore = state.calls.length;
      const handler = createHandler({
        config: c.serverMode ? { ODOO_WEBDAV_MODE: c.serverMode } : {},
        fetch: mockFetch,
      });
      const headers: Record<string, string> = {
        ...CREDS_HEADERS,
        ...(c.headerMode ? { "X-Odoo-Webdav-Mode": c.headerMode } : {}),
      };
      const optRes = await handler.fetch(
        new Request(`https://mcp.test/webdav/res.partner/42/f${idx}.txt`, {
          method: "OPTIONS",
          headers,
        }),
      );
      expect(optRes.status).toBe(200);
      expect(optRes.headers.get("dav")).toBe("1");
      expect(optRes.headers.get("allow")?.includes("PUT")).toBe(c.expectedAllowContainsPut);

      const putRes = await handler.fetch(
        new Request(`https://mcp.test/webdav/res.partner/42/f${idx}.txt`, {
          method: "PUT",
          headers,
          body: "hello",
        }),
      );
      expect(putRes.status).toBe(c.expectedPutStatus);
      if (c.expectedPutStatus === 403) {
        expect(state.calls.length).toBe(callsBefore);
      }
      await handler.close();
    }

    const badServer = createHandler({ config: { ODOO_WEBDAV_MODE: "bogus" }, fetch: mockFetch });
    const res503 = await badServer.fetch(
      new Request("https://mcp.test/webdav/res.partner/42/", {
        method: "PROPFIND",
        headers: CREDS_HEADERS,
      }),
    );
    expect(res503.status).toBe(503);
    await badServer.close();

    const badHeader = createHandler({ config: { ODOO_WEBDAV_MODE: "header" }, fetch: mockFetch });
    const res400 = await badHeader.fetch(
      new Request("https://mcp.test/webdav/res.partner/42/", {
        method: "PROPFIND",
        headers: { ...CREDS_HEADERS, "X-Odoo-Webdav-Mode": "admin" },
      }),
    );
    expect(res400.status).toBe(400);
    await badHeader.close();
  });

  it("lists detached and chatter-linked files with collision-free names, UTC timestamps, and no datas read", async () => {
    const attachments = new Map<number, MockAttachment>([
      [10, makeAttachment({ id: 10, name: "report.pdf", mimetype: "application/pdf" })],
      [11, makeAttachment({ id: 11, name: "report.pdf", mimetype: "application/pdf" })],
      // Detached file colliding with chatter dir name "2026-12-01-500"
      [12, makeAttachment({ id: 12, name: "2026-12-01-500" })],
      // Chatter attachment on message 500
      [20, makeAttachment({ id: 20, name: "invoice & <v1>.pdf", mimetype: "application/pdf" })],
      // Chatter attachment on message 500 owned by another record
      [
        21,
        makeAttachment({
          id: 21,
          name: "cross.txt",
          res_model: "mail.compose.message",
          res_id: 999,
        }),
      ],
      // Duplicate inside same chatter message
      [22, makeAttachment({ id: 22, name: "cross.txt" })],
      // Same filename on a different message 501 (stays clean!)
      [23, makeAttachment({ id: 23, name: "report.pdf", mimetype: "application/pdf" })],
    ]);
    const messages: MockMessage[] = [
      {
        id: 500,
        model: "res.partner",
        res_id: 42,
        date: "2026-12-01 08:15:00",
        attachment_ids: [20, 21, 22],
      },
      {
        id: 501,
        model: "res.partner",
        res_id: 42,
        date: "2026-12-02 14:00:00",
        attachment_ids: [23],
      },
      {
        id: 502,
        model: "res.partner",
        res_id: 42,
        date: "2026-12-03 00:00:00",
        attachment_ids: [],
      },
    ];
    const { state, mockFetch } = createMockOdoo({ attachments, messages });
    const handler = createHandler({ config: {}, fetch: mockFetch });

    // Root PROPFIND without trailing slash, Depth 1
    const rootRes = await handler.fetch(
      new Request("https://mcp.test/webdav/res.partner/42", {
        method: "PROPFIND",
        headers: { ...CREDS_HEADERS, Depth: "1" },
      }),
    );
    expect(rootRes.status).toBe(207);
    const rootXml = await rootRes.text();
    expect(rootXml).toContain("<D:href>/webdav/res.partner/42/</D:href>");
    expect(rootXml).toContain("<D:href>/webdav/res.partner/42/2026-12-01-500/</D:href>");
    expect(rootXml).toContain("<D:href>/webdav/res.partner/42/2026-12-02-501/</D:href>");
    // Empty message 502 is omitted
    expect(rootXml).not.toContain("2026-12-03-502");
    // Colliding detached files disambiguated with IDs
    expect(rootXml).toContain("report%20(10).pdf");
    expect(rootXml).toContain("report%20(11).pdf");
    // Detached file colliding with chatter dir name is disambiguated
    expect(rootXml).toContain("2026-12-01-500%20(12)");
    // UTC timestamps rendered
    expect(rootXml).toContain(
      "<D:getlastmodified>Fri, 11 Dec 2026 12:30:00 GMT</D:getlastmodified>",
    );
    expect(rootXml).toContain("<D:creationdate>2026-12-10T09:00:00.000Z</D:creationdate>");

    // Chatter dir 500 PROPFIND
    const dirRes = await handler.fetch(
      new Request("https://mcp.test/webdav/res.partner/42/2026-12-01-500/", {
        method: "PROPFIND",
        headers: { ...CREDS_HEADERS, Depth: "1" },
      }),
    );
    expect(dirRes.status).toBe(207);
    const dirXml = await dirRes.text();
    expect(dirXml).toContain("invoice%20%26%20%3Cv1%3E.pdf");
    expect(dirXml).toContain("cross%20(21).txt");
    expect(dirXml).toContain("cross%20(22).txt");

    // Chatter dir 501 keeps report.pdf clean (unique in its message)
    const dir501Res = await handler.fetch(
      new Request("https://mcp.test/webdav/res.partner/42/2026-12-02-501/", {
        method: "PROPFIND",
        headers: { ...CREDS_HEADERS, Depth: "1" },
      }),
    );
    expect(await dir501Res.text()).toContain("/webdav/res.partner/42/2026-12-02-501/report.pdf");

    // Depth: infinity rejected
    const infRes = await handler.fetch(
      new Request("https://mcp.test/webdav/res.partner/42/", {
        method: "PROPFIND",
        headers: { ...CREDS_HEADERS, Depth: "infinity" },
      }),
    );
    expect(infRes.status).toBe(403);

    // Verify no RPC ever requested `datas`
    const datasCalls = state.calls.filter(
      (c) =>
        c.model === "ir.attachment" &&
        JSON.stringify({ args: c.args, kwargs: c.kwargs }).includes("datas"),
    );
    expect(datasCalls).toHaveLength(0);
    await handler.close();
  });

  it("supports GET, HEAD, 0-byte files, all Range forms, and enforces attachmentMaxBytes", async () => {
    const payload = Buffer.from("0123456789");
    const attachments = new Map<number, MockAttachment>([
      [
        30,
        makeAttachment({
          id: 30,
          name: "nums.bin",
          mimetype: "application/octet-stream",
          datas: payload.toString("base64"),
        }),
      ],
      [31, makeAttachment({ id: 31, name: "empty.txt", datas: "", file_size: 0 })],
      // Stale file_size=5 but actual datas=100 bytes -> caught by upstream bound / decode bound
      [
        32,
        makeAttachment({
          id: 32,
          name: "oversized.bin",
          file_size: 5,
          datas: Buffer.alloc(200, 0x41).toString("base64"),
        }),
      ],
    ]);
    const { mockFetch } = createMockOdoo({ attachments });
    const handler = createHandler({
      config: { ODOO_ATTACHMENT_MAX_BYTES: "64" },
      fetch: mockFetch,
    });

    const headRes = await handler.fetch(
      new Request("https://mcp.test/webdav/res.partner/42/nums.bin", {
        method: "HEAD",
        headers: CREDS_HEADERS,
      }),
    );
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("content-length")).toBe("10");
    expect(headRes.headers.get("accept-ranges")).toBe("bytes");
    expect(headRes.headers.get("content-disposition")).toContain("attachment;");

    const getRes = await handler.fetch(
      new Request("https://mcp.test/webdav/res.partner/42/nums.bin", {
        method: "GET",
        headers: CREDS_HEADERS,
      }),
    );
    expect(getRes.status).toBe(200);
    expect(await getRes.text()).toBe("0123456789");

    // Closed range
    const r1 = await handler.fetch(
      new Request("https://mcp.test/webdav/res.partner/42/nums.bin", {
        method: "GET",
        headers: { ...CREDS_HEADERS, Range: "bytes=2-5" },
      }),
    );
    expect(r1.status).toBe(206);
    expect(r1.headers.get("content-range")).toBe("bytes 2-5/10");
    expect(await r1.text()).toBe("2345");

    // Open-ended range
    const r2 = await handler.fetch(
      new Request("https://mcp.test/webdav/res.partner/42/nums.bin", {
        method: "GET",
        headers: { ...CREDS_HEADERS, Range: "bytes=7-" },
      }),
    );
    expect(r2.status).toBe(206);
    expect(await r2.text()).toBe("789");

    // Suffix range
    const r3 = await handler.fetch(
      new Request("https://mcp.test/webdav/res.partner/42/nums.bin", {
        method: "GET",
        headers: { ...CREDS_HEADERS, Range: "bytes=-3" },
      }),
    );
    expect(r3.status).toBe(206);
    expect(await r3.text()).toBe("789");

    // Unsatisfiable range
    const r4 = await handler.fetch(
      new Request("https://mcp.test/webdav/res.partner/42/nums.bin", {
        method: "GET",
        headers: { ...CREDS_HEADERS, Range: "bytes=99-100" },
      }),
    );
    expect(r4.status).toBe(416);

    // 0-byte attachment
    const emptyRes = await handler.fetch(
      new Request("https://mcp.test/webdav/res.partner/42/empty.txt", {
        method: "GET",
        headers: CREDS_HEADERS,
      }),
    );
    expect(emptyRes.status).toBe(200);
    expect((await emptyRes.arrayBuffer()).byteLength).toBe(0);

    // Oversized attachment rejected with 413
    const bigRes = await handler.fetch(
      new Request("https://mcp.test/webdav/res.partner/42/oversized.bin", {
        method: "GET",
        headers: CREDS_HEADERS,
      }),
    );
    expect(bigRes.status).toBe(413);
    await handler.close();
  });

  it("supports PUT, DELETE, MOVE on detached files, DELETE on chatter files, and rejects chatter PUT/MOVE/MKCOL", async () => {
    const attachments = new Map<number, MockAttachment>([
      [40, makeAttachment({ id: 40, name: "a.txt" })],
      [41, makeAttachment({ id: 41, name: "b.txt" })],
      [50, makeAttachment({ id: 50, name: "mail.pdf" })],
    ]);
    const messages: MockMessage[] = [
      {
        id: 600,
        model: "res.partner",
        res_id: 42,
        date: "2026-12-05 10:00:00",
        attachment_ids: [50],
      },
    ];
    const { state, mockFetch } = createMockOdoo({ attachments, messages });
    const handler = createHandler({
      config: { ODOO_WEBDAV_MODE: "rw", ODOO_ATTACHMENT_MAX_BYTES: "32" },
      fetch: mockFetch,
    });

    // PUT create (201) + overwrite (204)
    const putCreate = await handler.fetch(
      new Request("https://mcp.test/webdav/res.partner/42/new.txt", {
        method: "PUT",
        headers: { ...CREDS_HEADERS, "Content-Type": "text/plain" },
        body: "v1",
      }),
    );
    expect(putCreate.status).toBe(201);

    const putOverwrite = await handler.fetch(
      new Request("https://mcp.test/webdav/res.partner/42/new.txt", {
        method: "PUT",
        headers: { ...CREDS_HEADERS, "Content-Type": "text/plain" },
        body: "v2",
      }),
    );
    expect(putOverwrite.status).toBe(204);

    // PUT oversized without Content-Length (streamed) -> 413
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(20));
        controller.enqueue(new Uint8Array(20));
        controller.close();
      },
    });
    const putTooBig = await handler.fetch(
      new Request("https://mcp.test/webdav/res.partner/42/too-big.bin", {
        method: "PUT",
        headers: CREDS_HEADERS,
        body: stream,
        duplex: "half",
      } as RequestInit),
    );
    expect(putTooBig.status).toBe(413);

    // PUT into chatter dir rejected with 405
    const putChatter = await handler.fetch(
      new Request("https://mcp.test/webdav/res.partner/42/2026-12-05-600/x.txt", {
        method: "PUT",
        headers: CREDS_HEADERS,
        body: "nope",
      }),
    );
    expect(putChatter.status).toBe(405);

    // MOVE free name with X-Forwarded-Host behind HTTPS termination -> 201
    const moveOk = await handler.fetch(
      new Request("http://internal:8000/webdav/res.partner/42/a.txt", {
        method: "MOVE",
        headers: {
          ...CREDS_HEADERS,
          "X-Forwarded-Host": "public.example",
          Destination: "https://public.example/webdav/res.partner/42/renamed.txt",
        },
      }),
    );
    expect(moveOk.status).toBe(201);
    expect(state.attachments.get(40)?.name).toBe("renamed.txt");

    // MOVE onto occupied destination: Overwrite: F -> 412, Overwrite: T -> 409, target untouched!
    const moveOccupiedF = await handler.fetch(
      new Request("https://mcp.test/webdav/res.partner/42/renamed.txt", {
        method: "MOVE",
        headers: {
          ...CREDS_HEADERS,
          Destination: "/webdav/res.partner/42/b.txt",
          Overwrite: "F",
        },
      }),
    );
    expect(moveOccupiedF.status).toBe(412);
    expect(state.attachments.has(41)).toBe(true);

    const moveOccupiedT = await handler.fetch(
      new Request("https://mcp.test/webdav/res.partner/42/renamed.txt", {
        method: "MOVE",
        headers: {
          ...CREDS_HEADERS,
          Destination: "/webdav/res.partner/42/b.txt",
          Overwrite: "T",
        },
      }),
    );
    expect(moveOccupiedT.status).toBe(409);
    expect(state.attachments.has(41)).toBe(true);

    // MOVE chatter file -> 405; MOVE into chatter dir -> 403; MKCOL -> 405
    const moveChatterSrc = await handler.fetch(
      new Request("https://mcp.test/webdav/res.partner/42/2026-12-05-600/mail.pdf", {
        method: "MOVE",
        headers: { ...CREDS_HEADERS, Destination: "/webdav/res.partner/42/stolen.pdf" },
      }),
    );
    expect(moveChatterSrc.status).toBe(405);

    const moveChatterDest = await handler.fetch(
      new Request("https://mcp.test/webdav/res.partner/42/b.txt", {
        method: "MOVE",
        headers: { ...CREDS_HEADERS, Destination: "/webdav/res.partner/42/2026-12-05-600/b.txt" },
      }),
    );
    expect(moveChatterDest.status).toBe(403);

    const mkcolRes = await handler.fetch(
      new Request("https://mcp.test/webdav/res.partner/42/subdir/", {
        method: "MKCOL",
        headers: CREDS_HEADERS,
      }),
    );
    expect(mkcolRes.status).toBe(403);

    const mkcolExisting = await handler.fetch(
      new Request("https://mcp.test/webdav/res.partner/42/2026-12-05-600/", {
        method: "MKCOL",
        headers: CREDS_HEADERS,
      }),
    );
    expect(mkcolExisting.status).toBe(405);
    expect(mkcolExisting.headers.get("allow")).toBe("OPTIONS, PROPFIND");

    // DELETE chatter file -> 204; DELETE detached file -> 204; DELETE chatter dir -> 405
    const delChatter = await handler.fetch(
      new Request("https://mcp.test/webdav/res.partner/42/2026-12-05-600/mail.pdf", {
        method: "DELETE",
        headers: CREDS_HEADERS,
      }),
    );
    expect(delChatter.status).toBe(204);
    expect(state.attachments.has(50)).toBe(false);

    const delDetached = await handler.fetch(
      new Request("https://mcp.test/webdav/res.partner/42/b.txt", {
        method: "DELETE",
        headers: CREDS_HEADERS,
      }),
    );
    expect(delDetached.status).toBe(204);
    expect(state.attachments.has(41)).toBe(false);

    const delRoot = await handler.fetch(
      new Request("https://mcp.test/webdav/res.partner/42/", {
        method: "DELETE",
        headers: CREDS_HEADERS,
      }),
    );
    expect(delRoot.status).toBe(405);
    await handler.close();
  });

  it("maps Odoo auth, access, and missing-record errors to DAV statuses", async () => {
    const authFail = createMockOdoo({ authError: true });
    const h1 = createHandler({ config: {}, fetch: authFail.mockFetch });
    expect(
      (
        await h1.fetch(
          new Request("https://mcp.test/webdav/res.partner/42/", {
            method: "PROPFIND",
            headers: CREDS_HEADERS,
          }),
        )
      ).status,
    ).toBe(401);
    await h1.close();

    const accessFail = createMockOdoo({ accessDeniedModel: "res.partner" });
    const h2 = createHandler({ config: {}, fetch: accessFail.mockFetch });
    expect(
      (
        await h2.fetch(
          new Request("https://mcp.test/webdav/res.partner/42/", {
            method: "PROPFIND",
            headers: CREDS_HEADERS,
          }),
        )
      ).status,
    ).toBe(403);
    await h2.close();

    const missing = createMockOdoo();
    const h3 = createHandler({ config: {}, fetch: missing.mockFetch });
    expect(
      (
        await h3.fetch(
          new Request("https://mcp.test/webdav/res.partner/999/", {
            method: "PROPFIND",
            headers: CREDS_HEADERS,
          }),
        )
      ).status,
    ).toBe(404);
    await h3.close();
  });

  it("preserves non-UTF-8 bytes and >4 MiB uploads through the Node HTTP adapter", async () => {
    const { mockFetch } = createMockOdoo();
    const handler = createHandler({
      config: { ODOO_WEBDAV_MODE: "rw" },
      fetch: mockFetch,
    });
    const server = createServer(createNodeRequestListener(handler));
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Missing port");
    const port = addr.port;
    const base = `http://127.0.0.1:${port}`;

    function rawRequest(
      method: string,
      path: string,
      headers: Record<string, string>,
      body?: Buffer,
    ): Promise<{ status: number; body: Buffer }> {
      return new Promise((resolve, reject) => {
        const req = httpRequest({ hostname: "127.0.0.1", port, path, method, headers }, (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk: Buffer) => chunks.push(chunk));
          res.on("end", () =>
            resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) }),
          );
        });
        req.on("error", reject);
        req.end(body);
      });
    }

    // 1. Non-UTF-8 binary round-trip
    const nonUtf8 = Buffer.from([0xff, 0x00, 0x80, 0xfe, 0x01, 0xc0, 0xaf, 0xed, 0xa0, 0x80]);
    const putBin = await rawRequest(
      "PUT",
      "/webdav/res.partner/42/raw.bin",
      { ...CREDS_HEADERS, "Content-Type": "application/octet-stream" },
      nonUtf8,
    );
    expect(putBin.status).toBe(201);

    const getBin = await rawRequest("GET", "/webdav/res.partner/42/raw.bin", CREDS_HEADERS);
    expect(getBin.status).toBe(200);
    expect(Buffer.compare(getBin.body, nonUtf8)).toBe(0);

    // 2. > 4 MiB binary upload (5 MiB)
    const fiveMiB = Buffer.alloc(5 * 1024 * 1024);
    for (let i = 0; i < fiveMiB.length; i += 4096) {
      fiveMiB[i] = 0xff;
      fiveMiB[i + 1] = i & 0xff;
    }
    const putLarge = await rawRequest(
      "PUT",
      "/webdav/res.partner/42/large.bin",
      { ...CREDS_HEADERS, "Content-Type": "application/octet-stream" },
      fiveMiB,
    );
    expect(putLarge.status).toBe(201);

    // 3. PROPFIND + MOVE over Node HTTP
    const propRes = await rawRequest("PROPFIND", "/webdav/res.partner/42/", {
      ...CREDS_HEADERS,
      Depth: "1",
    });
    expect(propRes.status).toBe(207);
    expect(propRes.body.toString("utf8")).toContain("/webdav/res.partner/42/large.bin");

    const moveRes = await rawRequest("MOVE", "/webdav/res.partner/42/raw.bin", {
      ...CREDS_HEADERS,
      Destination: `${base}/webdav/res.partner/42/moved.bin`,
    });
    expect(moveRes.status).toBe(201);
    const getMoved = await rawRequest("GET", "/webdav/res.partner/42/moved.bin", CREDS_HEADERS);
    expect(getMoved.status).toBe(200);
    expect(Buffer.compare(getMoved.body, nonUtf8)).toBe(0);

    // 4. Dot-segment traversal (inside /webdav/ and normalizing into /webdav/) rejected before URL normalization
    const dotSegRes = await rawRequest(
      "PUT",
      "/webdav/res.partner/42/../43/escape.bin",
      CREDS_HEADERS,
      Buffer.from("nope"),
    );
    expect(dotSegRes.status).toBe(400);

    const normIntoWebdav = await rawRequest(
      "PUT",
      "/foo/../webdav/res.partner/42/escape.bin",
      CREDS_HEADERS,
      Buffer.from("nope"),
    );
    expect(normIntoWebdav.status).toBe(400);

    const doubleSlashWebdav = await rawRequest(
      "PUT",
      "//../webdav/res.partner/42/escape.bin",
      CREDS_HEADERS,
      Buffer.from("nope"),
    );
    expect(doubleSlashWebdav.status).toBe(400);
    await handler.close();
  });

  it("rejects unrepresentable/colliding duplicate names on PUT and MOVE, and verifies write-then-GET", async () => {
    const attachments = new Map<number, MockAttachment>([
      [10, makeAttachment({ id: 10, name: "invoice.pdf" })],
      [11, makeAttachment({ id: 11, name: "invoice.pdf" })],
      [12, makeAttachment({ id: 12, name: "other.pdf" })],
    ]);
    const { state, mockFetch } = createMockOdoo({ attachments });
    const handler = createHandler({ config: { ODOO_WEBDAV_MODE: "rw" }, fetch: mockFetch });

    // PUT and MOVE to duplicate base name "invoice.pdf" rejected with 409
    const putDup = await handler.fetch(
      new Request("https://mcp.test/webdav/res.partner/42/invoice.pdf", {
        method: "PUT",
        headers: CREDS_HEADERS,
        body: "v3",
      }),
    );
    expect(putDup.status).toBe(409);

    const moveDup = await handler.fetch(
      new Request("https://mcp.test/webdav/res.partner/42/other.pdf", {
        method: "MOVE",
        headers: { ...CREDS_HEADERS, Destination: "/webdav/res.partner/42/invoice.pdf" },
      }),
    );
    expect(moveDup.status).toBe(409);

    // PUT with surrounding whitespace rejected with 400
    const putSpaces = await handler.fetch(
      new Request("https://mcp.test/webdav/res.partner/42/%20padded.txt%20", {
        method: "PUT",
        headers: CREDS_HEADERS,
        body: "x",
      }),
    );
    expect(putSpaces.status).toBe(400);

    // Clean PUT -> immediate GET returns 200, passes image_no_postprocess, and honors preconditions
    const putOk = await handler.fetch(
      new Request("https://mcp.test/webdav/res.partner/42/fresh.txt", {
        method: "PUT",
        headers: CREDS_HEADERS,
        body: "fresh-body",
      }),
    );
    expect(putOk.status).toBe(201);
    const createCall = state.calls.find(
      (c) => c.model === "ir.attachment" && c.method === "create",
    );
    expect(createCall?.kwargs.context).toEqual({ image_no_postprocess: true });
    const freshEtag = (
      await handler.fetch(
        new Request("https://mcp.test/webdav/res.partner/42/fresh.txt", {
          method: "HEAD",
          headers: CREDS_HEADERS,
        }),
      )
    ).headers.get("etag");
    expect(freshEtag).toBeTruthy();
    const putWeakIfNoneMatch = await handler.fetch(
      new Request("https://mcp.test/webdav/res.partner/42/fresh.txt", {
        method: "PUT",
        headers: { ...CREDS_HEADERS, "If-None-Match": `W/${freshEtag}` },
        body: "blocked",
      }),
    );
    expect(putWeakIfNoneMatch.status).toBe(412);
    const putIfNoneMatch = await handler.fetch(
      new Request("https://mcp.test/webdav/res.partner/42/fresh.txt", {
        method: "PUT",
        headers: { ...CREDS_HEADERS, "If-None-Match": "*" },
        body: "blocked",
      }),
    );
    expect(putIfNoneMatch.status).toBe(412);
    const putContentRange = await handler.fetch(
      new Request("https://mcp.test/webdav/res.partner/42/fresh.txt", {
        method: "PUT",
        headers: { ...CREDS_HEADERS, "Content-Range": "bytes 0-3/10" },
        body: "part",
      }),
    );
    expect(putContentRange.status).toBe(501);
    const delBadEtag = await handler.fetch(
      new Request("https://mcp.test/webdav/res.partner/42/fresh.txt", {
        method: "DELETE",
        headers: { ...CREDS_HEADERS, "If-Match": '"stale-etag"' },
      }),
    );
    expect(delBadEtag.status).toBe(412);
    const getFresh = await handler.fetch(
      new Request("https://mcp.test/webdav/res.partner/42/fresh.txt", {
        method: "GET",
        headers: CREDS_HEADERS,
      }),
    );
    expect(getFresh.status).toBe(200);
    expect(await getFresh.text()).toBe("fresh-body");

    // OPTIONS on record root in RW mode only advertises OPTIONS, PROPFIND
    const optRoot = await handler.fetch(
      new Request("https://mcp.test/webdav/res.partner/42/", {
        method: "OPTIONS",
        headers: CREDS_HEADERS,
      }),
    );
    expect(optRoot.headers.get("allow")).toBe("OPTIONS, PROPFIND");
    await handler.close();
  });

  it("scopes upstream GET byte bound to datas RPC (413) and maps MissingError / vanished read to 404", async () => {
    const attachments = new Map<number, MockAttachment>([
      // 100 KiB payload with stale file_size=5 -> exceeds 64 KiB upstream bound -> must be 413, not 502
      [
        70,
        makeAttachment({
          id: 70,
          name: "huge.bin",
          file_size: 5,
          datas: Buffer.alloc(100 * 1024, 0x42).toString("base64"),
        }),
      ],
      [71, makeAttachment({ id: 71, name: "empty.bin", file_size: 0, datas: "" })],
      [72, makeAttachment({ id: 72, name: "vanished.bin" })],
    ]);
    // Pad listing with 400 attachments so listing JSON exceeds 64 KiB
    for (let i = 200; i < 600; i++) {
      attachments.set(i, makeAttachment({ id: i, name: `filler-${i}-${"x".repeat(120)}.txt` }));
    }
    const { mockFetch } = createMockOdoo({ attachments, vanishOnDatasReadId: 72 });
    const handler = createHandler({
      config: { ODOO_ATTACHMENT_MAX_BYTES: "64" },
      fetch: mockFetch,
    });

    const hugeRes = await handler.fetch(
      new Request("https://mcp.test/webdav/res.partner/42/huge.bin", {
        method: "GET",
        headers: CREDS_HEADERS,
      }),
    );
    expect(hugeRes.status).toBe(413);

    // Zero-byte attachment succeeds even though listing metadata > 64 KiB
    const emptyRes = await handler.fetch(
      new Request("https://mcp.test/webdav/res.partner/42/empty.bin", {
        method: "GET",
        headers: CREDS_HEADERS,
      }),
    );
    expect(emptyRes.status).toBe(200);
    expect((await emptyRes.arrayBuffer()).byteLength).toBe(0);

    // Attachment deleted between metadata read and datas read -> 404, not 200
    const vanishedRes = await handler.fetch(
      new Request("https://mcp.test/webdav/res.partner/42/vanished.bin", {
        method: "GET",
        headers: CREDS_HEADERS,
      }),
    );
    expect(vanishedRes.status).toBe(404);
    await handler.close();

    // OdooMissingError -> 404
    const missingErr = createMockOdoo({ missingErrorModel: "res.partner" });
    const hMissing = createHandler({ config: {}, fetch: missingErr.mockFetch });
    const missingRes = await hMissing.fetch(
      new Request("https://mcp.test/webdav/res.partner/42/", {
        method: "PROPFIND",
        headers: CREDS_HEADERS,
      }),
    );
    expect(missingRes.status).toBe(404);
    await hMissing.close();
  });

  it("delivers 413 cleanly over a real Node socket when a chunked upload overflows mid-stream", async () => {
    const { mockFetch } = createMockOdoo();
    const handler = createHandler({
      config: { ODOO_WEBDAV_MODE: "rw", ODOO_ATTACHMENT_MAX_BYTES: "1024" },
      fetch: mockFetch,
    });
    const server = createServer(createNodeRequestListener(handler));
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Missing port");

    const status = await new Promise<number>((resolve, reject) => {
      const req = httpRequest(
        `http://127.0.0.1:${addr.port}/webdav/res.partner/42/stream-big.bin`,
        {
          method: "PUT",
          headers: { ...CREDS_HEADERS, "Transfer-Encoding": "chunked" },
        },
        (res) => {
          res.resume();
          res.on("end", () => resolve(res.statusCode ?? 0));
        },
      );
      req.on("error", (err) => {
        // Ignore EPIPE/ECONNRESET on write side if server already sent 413 and closed
        if ((err as NodeJS.ErrnoException).code === "EPIPE") return;
        reject(err);
      });
      req.write(Buffer.alloc(2048, 0x55));
      // Keep request open briefly while server processes overflow and responds 413
      setTimeout(() => {
        if (!req.destroyed) req.end();
      }, 200);
    });
    expect(status).toBe(413);
    await handler.close();
  });
});
