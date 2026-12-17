import { Readable } from "node:stream";
import type { OdooClient } from "@godoo-dev/client";
import type { McpServer } from "@modelcontextprotocol/server";
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  attachmentMaxBytes,
  InlineResource,
  MAX_ARTIFACT_BYTES,
  WORKER_ATTACHMENT_MAX_BYTES,
} from "../../src/ts/artifacts.ts";
import { createPinnedFetch } from "../../src/ts/external-node.ts";
import {
  blockedAddress,
  type ExternalFetch,
  externalRequest,
  parseExternalUrl,
  parseIpv6,
  readBoundedBody,
} from "../../src/ts/external-url.ts";
import contracts from "../../src/ts/tool-contracts.json" with { type: "json" };
import { registerTools } from "../../src/ts/tools.ts";
import type { ObjectStore, Operation, Runtime, ToolHandler } from "../../src/ts/types.ts";

const START = new Date("2026-11-02T12:00:00Z");
const UPLOAD = `uploads/v1/2700/${"b".repeat(64)}.bin`;
const SECRET_URL = "https://bucket.example.com/object?X-Amz-Signature=private-capability";

function output(name: keyof typeof contracts) {
  return z.fromJSONSchema(contracts[name].outputSchema as Parameters<typeof z.fromJSONSchema>[0]);
}

function memoryStore() {
  const objects = new Map<string, Uint8Array>();
  const store: ObjectStore = {
    sign: vi.fn(async (key: string) => `https://private.test/${key}?get`),
    signUpload: vi.fn(async (key: string) => `https://private.test/${key}?put`),
    get: vi.fn(async (key: string, maxBytes: number) => {
      const content = objects.get(key);
      if (!content) throw Object.assign(new Error("missing"), { name: "NotFoundError" });
      return readBoundedBody(new Response(content as BodyInit), maxBytes);
    }),
    put: vi.fn(async (key: string, content: Uint8Array) => {
      objects.set(key, content);
    }),
    head: vi.fn(async (key: string) => ({ key, lastModified: START })),
    async *list() {},
    delete: vi.fn(async (key: string) => {
      objects.delete(key);
    }),
  };
  return { objects, store };
}

function harness(
  client: Partial<Record<keyof OdooClient, unknown>>,
  runtime: Partial<Runtime> = {},
) {
  const { objects, store } = memoryStore();
  const log = vi.fn();
  const full: Runtime = { config: {}, storage: store, now: () => START, log, ...runtime };
  const registered = new Map<string, { schema: z.ZodObject; handler: ToolHandler }>();
  registerTools({
    server: {} as McpServer,
    runtime: full,
    register(name, schema, handler) {
      registered.set(name, { schema: z.object(schema as z.ZodRawShape).strict(), handler });
    },
  });
  const markWrite = vi.fn();
  const operation: Operation = {
    client: client as unknown as OdooClient,
    creds: { url: "https://odoo.test", database: "db", username: "u", password: "p" },
    runtime: full,
    signal: new AbortController().signal,
    markWrite,
  };
  return {
    objects,
    store,
    log,
    markWrite,
    async invoke(name: string, args: Record<string, unknown>) {
      const tool = registered.get(name);
      if (!tool) throw new Error(`Missing tool ${name}`);
      return tool.handler(tool.schema.parse(args), operation);
    },
  };
}

function bodyStream(chunks: Uint8Array[], onCancel = vi.fn()) {
  let index = 0;
  return {
    onCancel,
    stream: new ReadableStream<Uint8Array>({
      pull(controller) {
        if (index < chunks.length) controller.enqueue(chunks[index++]);
        else controller.close();
      },
      cancel: onCancel,
    }),
  };
}

describe("external URL policy", () => {
  it.each([
    "http://example.com/object",
    "https://user:secret@example.com/object",
    "ftp://example.com/object",
    "https://localhost/object",
    "https://localhost./object",
    "https://api.localhost/object",
    "https://printer.local/object",
    "https://metadata.google.internal/computeMetadata",
    "https://intranet/object",
    "https://127.0.0.1/object",
    "https://127.0.0.1./object",
    "https://127.1/object",
    "https://2130706433/object",
    "https://0x7f.0.0.1/object",
    "https://0177.0.0.1/object",
    "https://0x7f000001/object",
    "https://10.0.0.8/object",
    "https://172.16.4.4/object",
    "https://172.31.255.255/object",
    "https://192.168.1.1/object",
    "https://169.254.169.254/latest/meta-data",
    "https://100.64.0.1/object",
    "https://0.0.0.0/object",
    "https://192.0.0.1/object",
    "https://192.0.2.1/object",
    "https://192.88.99.1/object",
    "https://198.51.100.1/object",
    "https://203.0.113.255/object",
    "https://255.255.255.254/object",
    "https://255.255.255.255/object",
    "https://[2001:db8::1]/object",
    "https://[2001:db8:ffff::1]/object",
    "https://[100::1]/object",
    "https://[100::ffff:1]/object",
    "https://[2001::1]/object",
    "https://[2001:2::1]/object",
    "https://[2001:10::1]/object",
    "https://[2001:2f:ffff::1]/object",
    "https://[2001:20::1]/object",
    "https://[2001:2f::1]/object",
    "https://[::]/object",
    "https://[::1]/object",
    "https://[::ffff:127.0.0.1]/object",
    "https://[::ffff:a9fe:a9fe]/object",
    "https://[64:ff9b::a00:1]/object",
    "https://[fe80::1]/object",
    "https://[fd12:3456::1]/object",
    "https://[fc00::1]/object",
    "not a url",
  ])("refuses %s without echoing it", (value) => {
    let message = "";
    try {
      parseExternalUrl(value);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toBe("External URL is not allowed");
  });

  it.each([
    "https://bucket.s3.eu-west-1.amazonaws.com/key?X-Amz-Signature=abc",
    "https://account.r2.cloudflarestorage.com/bucket/key",
    "https://storage.googleapis.com/bucket/key.",
    "https://example.com./object",
    "https://93.184.216.34/object",
    "https://172.32.0.1/object",
    "https://[2606:4700:4700::1111]/object",
    "https://[::ffff:93.184.216.34]/object",
    "https://191.255.255.255/object",
    "https://192.0.1.1/object",
    "https://192.0.3.1/object",
    "https://192.88.98.1/object",
    "https://192.88.100.1/object",
    "https://198.51.99.1/object",
    "https://198.51.101.1/object",
    "https://203.0.112.1/object",
    "https://203.0.114.1/object",
    "https://[2001:db7::1]/object",
    "https://[2001:db9::1]/object",
    "https://[100:0:0:1::1]/object",
    "https://[2001:1::1]/object",
    "https://[2001:2:1::1]/object",
    "https://[2001:30::1]/object",
    "https://[2001:f::1]/object",
  ])("allows public HTTPS %s", (value) => {
    expect(parseExternalUrl(value).protocol).toBe("https:");
  });

  it("parses IPv6 forms and classifies literals", () => {
    expect(parseIpv6("::ffff:127.0.0.1")).toEqual([0, 0, 0, 0, 0, 0xffff, 0x7f00, 1]);
    expect(parseIpv6("1:2:3:4:5:6:7:8")).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(parseIpv6("1::2::3")).toBeUndefined();
    expect(blockedAddress("8.8.8.8")).toBe(false);
    expect(blockedAddress("fe80::1%eth0")).toBe(true);
    expect(blockedAddress("example.com")).toBeUndefined();
  });
});

describe("bounded bodies", () => {
  it("refuses a declared oversize body before reading it", async () => {
    const { stream, onCancel } = bodyStream([new Uint8Array(4)]);
    const response = new Response(stream, { headers: { "Content-Length": "11" } });
    await expect(readBoundedBody(response, 10)).rejects.toMatchObject({
      category: "attachment_too_large",
    });
    expect(onCancel).toHaveBeenCalled();
  });

  it("cancels an undeclared stream as soon as it passes the limit", async () => {
    const pulls: number[] = [];
    let cancelled = false;
    let sent = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls.push(sent);
        sent += 4;
        controller.enqueue(new Uint8Array(4));
      },
      cancel() {
        cancelled = true;
      },
    });
    await expect(readBoundedBody(new Response(stream), 10)).rejects.toMatchObject({
      category: "attachment_too_large",
    });
    expect(cancelled).toBe(true);
    expect(sent).toBeLessThanOrEqual(16);
  });

  it("aborts the transport and cancels the body separately on overflow", async () => {
    for (const declared of [false, true]) {
      let transport: AbortSignal | undefined;
      let cancelled = false;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.enqueue(new Uint8Array(4));
        },
        cancel() {
          cancelled = true;
        },
      });
      const caller = new AbortController();
      const response = await externalRequest(
        async (_url, init) => {
          transport = init.signal;
          return new Response(stream, declared ? { headers: { "Content-Length": "99" } } : {});
        },
        "https://example.com/object",
        { method: "GET", signal: caller.signal },
      );
      expect(transport?.aborted).toBe(false);
      await expect(readBoundedBody(response, 10, caller.signal)).rejects.toMatchObject({
        category: "attachment_too_large",
      });
      expect(transport?.aborted).toBe(true);
      expect(cancelled).toBe(true);
      expect(caller.signal.aborted).toBe(false);
    }
  });

  it("propagates caller aborts to the transport signal", async () => {
    let transport: AbortSignal | undefined;
    const caller = new AbortController();
    await externalRequest(
      async (_url, init) => {
        transport = init.signal;
        return new Response("ok");
      },
      "https://example.com/object",
      { method: "GET", signal: caller.signal },
    );
    caller.abort();
    expect(transport?.aborted).toBe(true);
  });

  it("cancels a pending read as soon as the caller aborts", async () => {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull: () => new Promise<void>(() => undefined),
      cancel() {
        cancelled = true;
      },
    });
    const caller = new AbortController();
    const outcome = expect(
      readBoundedBody(new Response(stream), 10, caller.signal),
    ).rejects.toMatchObject({ name: "AbortError" });
    await new Promise((resolve) => setTimeout(resolve, 10));
    caller.abort();
    await outcome;
    expect(cancelled).toBe(true);
  });

  it("returns exactly the limit", async () => {
    const { stream } = bodyStream([new Uint8Array([1, 2]), new Uint8Array([3])]);
    expect(await readBoundedBody(new Response(stream), 3)).toEqual(new Uint8Array([1, 2, 3]));
  });
});

describe("Node DNS-pinned transport", () => {
  function incoming(statusCode: number, body = "ok", headers: Record<string, string> = {}) {
    return Object.assign(Readable.from([Buffer.from(body)]), { statusCode, headers });
  }

  function fakeRequest(response: ReturnType<typeof incoming>) {
    const calls: { options: Record<string, unknown>; body?: Uint8Array }[] = [];
    const request = vi.fn((options, callback) => {
      const call: (typeof calls)[number] = { options };
      calls.push(call);
      return {
        on: vi.fn(),
        destroy: vi.fn(),
        end(body?: Uint8Array) {
          call.body = body;
          queueMicrotask(() => callback(response));
        },
      };
    });
    return { calls, request };
  }

  it("connects to the validated address while preserving host, SNI and signed path", async () => {
    const { calls, request } = fakeRequest(incoming(200, "bytes", { "content-length": "5" }));
    const lookup = vi.fn(async () => [{ address: "93.184.216.34", family: 4 }]);
    const fetcher = createPinnedFetch({ lookup, request: request as never });
    const response = await fetcher(new URL("https://bucket.example.com./a%20b?X-Sig=1&x=2"), {
      method: "PUT",
      headers: { "Content-Type": "text/plain" },
      body: new Uint8Array([1, 2]),
    });
    expect(await response.text()).toBe("bytes");
    expect(lookup).toHaveBeenCalledWith("bucket.example.com", { all: true, verbatim: true });
    expect(calls[0].options).toMatchObject({
      host: "93.184.216.34",
      family: 4,
      port: 443,
      path: "/a%20b?X-Sig=1&x=2",
      method: "PUT",
      servername: "bucket.example.com",
      headers: { host: "bucket.example.com.", "content-length": "2", "Content-Type": "text/plain" },
    });
    expect(calls[0].body).toEqual(new Uint8Array([1, 2]));
    const verify = calls[0].options.checkServerIdentity as (host: string, cert: object) => unknown;
    expect(verify("93.184.216.34", { subject: { CN: "other.example" } })).toBeInstanceOf(Error);
  });

  it("refuses a hostname when any DNS answer is private", async () => {
    const { request } = fakeRequest(incoming(200));
    const fetcher = createPinnedFetch({
      lookup: async () => [
        { address: "93.184.216.34", family: 4 },
        { address: "::ffff:10.0.0.1", family: 6 },
      ],
      request: request as never,
    });
    await expect(
      fetcher(new URL("https://rebind.example.com/x"), { method: "GET" }),
    ).rejects.toThrow("External URL is not allowed");
    expect(request).not.toHaveBeenCalled();
  });

  it("never follows redirects", async () => {
    const redirect = incoming(302, "", { location: "https://169.254.169.254/" });
    const destroy = vi.spyOn(redirect, "destroy");
    const { request } = fakeRequest(redirect);
    const fetcher = createPinnedFetch({
      lookup: async () => [{ address: "93.184.216.34", family: 4 }],
      request: request as never,
    });
    await expect(fetcher(new URL("https://example.com/x"), { method: "GET" })).rejects.toThrow(
      "External object transfer failed",
    );
    expect(destroy).toHaveBeenCalled();
    expect(request).toHaveBeenCalledOnce();
  });
});

describe("attachment size configuration", () => {
  it("defaults by platform and caps at the artifact limit", () => {
    expect(attachmentMaxBytes({ config: {} })).toBe(MAX_ARTIFACT_BYTES);
    expect(
      attachmentMaxBytes({ config: {}, attachmentMaxBytesDefault: WORKER_ATTACHMENT_MAX_BYTES }),
    ).toBe(25 * 1024 * 1024);
    expect(attachmentMaxBytes({ config: { ODOO_ATTACHMENT_MAX_BYTES: "1024" } })).toBe(1024);
    expect(
      attachmentMaxBytes({ config: { ODOO_ATTACHMENT_MAX_BYTES: String(MAX_ARTIFACT_BYTES * 2) } }),
    ).toBe(MAX_ARTIFACT_BYTES);
    for (const value of ["0", "-1", "1.5", "lots"]) {
      expect(() => attachmentMaxBytes({ config: { ODOO_ATTACHMENT_MAX_BYTES: value } })).toThrow(
        "Attachment size limit is not configured correctly",
      );
    }
  });
});

describe("attachments_upload_prepare", () => {
  it("issues a short-lived PUT for a random 256-bit staging key", async () => {
    const { invoke, store, markWrite } = harness({});
    const first = (await invoke("attachments_upload_prepare", {
      filename: "a.pdf",
      mimetype: "application/pdf",
    })) as Record<string, unknown>;
    const second = (await invoke("attachments_upload_prepare", {})) as Record<string, unknown>;
    expect(output("attachments_upload_prepare").parse(first)).toEqual(first);
    expect(first).toMatchObject({
      upload_key: expect.stringMatching(/^uploads\/v1\/2700\/[0-9a-f]{64}\.bin$/),
      expires_at: "2026-11-02T12:15:00.000Z",
      expires_in_seconds: 900,
      max_bytes: MAX_ARTIFACT_BYTES,
    });
    expect(first.upload_key).not.toBe(second.upload_key);
    expect(store.signUpload).toHaveBeenCalledWith(first.upload_key, 900, undefined);
    expect(store.put).not.toHaveBeenCalled();
    expect(markWrite).not.toHaveBeenCalled();
  });

  it.each(["0", "61", "x"])("refuses upload TTL %s", async (value) => {
    const { invoke } = harness({}, { config: { ODOO_UPLOAD_URL_TTL_MINUTES: value } });
    await expect(invoke("attachments_upload_prepare", {})).rejects.toMatchObject({
      category: "export_failed",
    });
  });
});

describe("attachments_upload", () => {
  it.each([{}, { upload_key: UPLOAD, source_url: SECRET_URL }])(
    "requires exactly one source: %j",
    async (source) => {
      const create = vi.fn();
      const { invoke, markWrite, store } = harness({ create });
      await expect(
        invoke("attachments_upload", { name: "a", res_model: "res.partner", res_id: 1, ...source }),
      ).rejects.toThrow("Supply exactly one of upload_key or source_url");
      expect(store.get).not.toHaveBeenCalled();
      expect(markWrite).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
    },
  );

  it("refuses the removed inline content parameter and non-positive ids", async () => {
    const { invoke } = harness({});
    await expect(
      invoke("attachments_upload", {
        name: "a",
        res_model: "m",
        res_id: 1,
        upload_key: UPLOAD,
        content_base64: "AA==",
      }),
    ).rejects.toThrow();
    await expect(
      invoke("attachments_upload", { name: "a", res_model: "m", res_id: 0, upload_key: UPLOAD }),
    ).rejects.toThrow();
  });

  it.each([
    `exports/v1/5400/${"a".repeat(32)}.bin`,
    `uploads/v1/0/${"b".repeat(64)}.bin`,
    `uploads/v1/2700/${"B".repeat(64)}.bin`,
    `uploads/v1/2700/../${"b".repeat(61)}.bin`,
    `uploads/v1/2700/${"b".repeat(64)}.bin/extra`,
  ])("only reads managed staging keys: %s", async (key) => {
    const { invoke, store } = harness({ create: vi.fn() });
    await expect(
      invoke("attachments_upload", { name: "a", res_model: "m", res_id: 1, upload_key: key }),
    ).rejects.toThrow("upload_key is not a managed upload key");
    expect(store.get).not.toHaveBeenCalled();
    expect(store.delete).not.toHaveBeenCalled();
  });

  it("creates from a staged object, then deletes it", async () => {
    const create = vi.fn().mockResolvedValue(42);
    const { invoke, objects, store, markWrite } = harness({ create });
    objects.set(UPLOAD, new TextEncoder().encode("hello"));
    const result = await invoke("attachments_upload", {
      name: "hello.txt",
      res_model: "res.partner",
      res_id: 7,
      mimetype: "text/plain",
      upload_key: UPLOAD,
    });
    expect(output("attachments_upload").parse(result)).toEqual({
      id: 42,
      size_bytes: 5,
      sha256: "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
    });
    expect(create).toHaveBeenCalledExactlyOnceWith("ir.attachment", {
      name: "hello.txt",
      datas: "aGVsbG8=",
      res_model: "res.partner",
      res_id: 7,
      mimetype: "text/plain",
    });
    expect(markWrite.mock.invocationCallOrder[0]).toBeLessThan(create.mock.invocationCallOrder[0]);
    expect(vi.mocked(store.delete).mock.invocationCallOrder[0]).toBeGreaterThan(
      create.mock.invocationCallOrder[0],
    );
    expect(objects.has(UPLOAD)).toBe(false);
  });

  it("keeps the staged object when creation fails so the caller can retry", async () => {
    const create = vi.fn().mockRejectedValueOnce(new Error("odoo down")).mockResolvedValue(9);
    const { invoke, objects, store } = harness({ create });
    objects.set(UPLOAD, new Uint8Array([1]));
    const args = { name: "a", res_model: "m", res_id: 1, upload_key: UPLOAD };
    await expect(invoke("attachments_upload", args)).rejects.toThrow("odoo down");
    expect(store.delete).not.toHaveBeenCalled();
    expect(objects.has(UPLOAD)).toBe(true);
    expect(await invoke("attachments_upload", args)).toMatchObject({ id: 9 });
    expect(objects.has(UPLOAD)).toBe(false);
  });

  it("logs staged cleanup failure without the key and still reports success", async () => {
    const create = vi.fn().mockResolvedValue(3);
    const { invoke, objects, store, log } = harness({ create });
    objects.set(UPLOAD, new Uint8Array([1]));
    vi.mocked(store.delete).mockRejectedValue(new Error(UPLOAD));
    expect(
      await invoke("attachments_upload", {
        name: "a",
        res_model: "m",
        res_id: 1,
        upload_key: UPLOAD,
      }),
    ).toMatchObject({ id: 3 });
    expect(log).toHaveBeenCalledExactlyOnceWith({ event: "upload_object_cleanup_failed" });
  });

  it("reports a missing or oversized staged object before writing", async () => {
    const create = vi.fn();
    const { invoke, objects } = harness({ create }, { config: { ODOO_ATTACHMENT_MAX_BYTES: "4" } });
    const args = { name: "a", res_model: "m", res_id: 1, upload_key: UPLOAD };
    await expect(invoke("attachments_upload", args)).rejects.toMatchObject({
      category: "upload_not_found",
    });
    objects.set(UPLOAD, new Uint8Array(5));
    await expect(invoke("attachments_upload", args)).rejects.toMatchObject({
      category: "attachment_too_large",
    });
    expect(create).not.toHaveBeenCalled();
  });

  it("fetches a caller URL through the external transport with a stream cap", async () => {
    const create = vi.fn().mockResolvedValue(5);
    const { stream, onCancel } = bodyStream(Array.from({ length: 5 }, () => new Uint8Array(3)));
    const externalFetch = vi.fn<ExternalFetch>(async () => new Response(stream));
    const { invoke, log } = harness(
      { create },
      { externalFetch, config: { ODOO_ATTACHMENT_MAX_BYTES: "4" } },
    );
    let message = "";
    try {
      await invoke("attachments_upload", {
        name: "a",
        res_model: "m",
        res_id: 1,
        source_url: SECRET_URL,
      });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toBe("Object exceeds the 4 byte attachment limit");
    expect(onCancel).toHaveBeenCalled();
    expect(externalFetch.mock.calls[0][0].href).toBe(SECRET_URL);
    expect(externalFetch.mock.calls[0][1]).toMatchObject({ method: "GET" });
    expect(create).not.toHaveBeenCalled();
    expect(JSON.stringify(log.mock.calls)).not.toContain("private-capability");
  });

  it("creates from a caller URL and never deletes caller objects", async () => {
    const create = vi.fn().mockResolvedValue(6);
    const externalFetch = vi.fn<ExternalFetch>(async () => new Response("hello"));
    const { invoke, store } = harness({ create }, { externalFetch });
    expect(
      await invoke("attachments_upload", {
        name: "a",
        res_model: "m",
        res_id: 1,
        source_url: SECRET_URL,
      }),
    ).toMatchObject({ id: 6, size_bytes: 5 });
    expect(store.delete).not.toHaveBeenCalled();
  });

  it.each([
    ["redirect", new Response(null, { status: 302, headers: { Location: "https://x.test/" } })],
    ["error", new Response("private body", { status: 403 })],
  ])("refuses a caller URL %s response without exposing the URL", async (_name, response) => {
    const externalFetch = vi.fn<ExternalFetch>(async () => response);
    const create = vi.fn();
    const { invoke } = harness({ create }, { externalFetch });
    const failure = invoke("attachments_upload", {
      name: "a",
      res_model: "m",
      res_id: 1,
      source_url: SECRET_URL,
    });
    await expect(failure).rejects.toThrow("External object transfer failed");
    expect(create).not.toHaveBeenCalled();
  });

  it("refuses a private caller URL before any transfer", async () => {
    const externalFetch = vi.fn<ExternalFetch>();
    const { invoke } = harness({ create: vi.fn() }, { externalFetch });
    await expect(
      invoke("attachments_upload", {
        name: "a",
        res_model: "m",
        res_id: 1,
        source_url: "https://169.254.169.254/latest/meta-data/?token=secret",
      }),
    ).rejects.toThrow("External URL is not allowed");
    expect(externalFetch).not.toHaveBeenCalled();
  });
});

describe("attachments_download", () => {
  const metadata = { id: 7, name: "r.txt", mimetype: "text/plain", file_size: 5, type: "binary" };

  function reader(meta: Record<string, unknown> | undefined, datas: string | false = "aGVsbG8=") {
    return vi.fn(async (_model: string, _ids: number[], fields: string[]) =>
      fields.includes("datas") ? [{ id: 7, datas }] : meta ? [meta] : [],
    );
  }

  it("delivers a managed artifact receipt matching the contract", async () => {
    const read = reader(metadata);
    const { invoke, store } = harness({ read });
    const result = await invoke("attachments_download", { attachment_id: 7 });
    expect(output("attachments_download").parse(result)).toEqual(result);
    expect(result).toMatchObject({
      delivery: "artifact",
      id: 7,
      name: "r.txt",
      mimetype: "text/plain",
      size_bytes: 5,
      source: { tool: "attachments_download", model: "ir.attachment", id: 7 },
    });
    expect(read.mock.calls.map((call) => call[2])).toEqual([
      ["name", "mimetype", "file_size", "type"],
      ["datas"],
    ]);
    expect(store.put).toHaveBeenCalledOnce();
  });

  it("puts bytes to a caller URL with the attachment content type", async () => {
    const externalFetch = vi.fn<ExternalFetch>(async () => new Response(null, { status: 200 }));
    const { invoke, store } = harness({ read: reader(metadata) }, { externalFetch });
    const result = await invoke("attachments_download", {
      attachment_id: 7,
      upload_url: SECRET_URL,
    });
    expect(output("attachments_download").parse(result)).toEqual({
      delivery: "external",
      id: 7,
      name: "r.txt",
      mimetype: "text/plain",
      size_bytes: 5,
      sha256: "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
      source: { tool: "attachments_download", model: "ir.attachment", id: 7 },
    });
    expect(externalFetch.mock.calls[0][1]).toMatchObject({
      method: "PUT",
      headers: { "Content-Type": "text/plain" },
      body: new TextEncoder().encode("hello"),
    });
    expect(store.put).not.toHaveBeenCalled();
  });

  it("returns an inline receipt without storage, unless a caller URL is given", async () => {
    const config = { ODOO_EXPORT_PROVIDER: "inline" };
    const { invoke } = harness({ read: reader(metadata) }, { config, storage: undefined });
    const result = await invoke("attachments_download", { attachment_id: 7 });
    expect(result).toBeInstanceOf(InlineResource);
    const { receipt, resource } = result as InlineResource;
    expect(output("attachments_download").parse(receipt)).toEqual({
      delivery: "inline",
      id: 7,
      name: "r.txt",
      mimetype: "text/plain",
      size_bytes: 5,
      sha256: "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
      source: { tool: "attachments_download", model: "ir.attachment", id: 7 },
    });
    expect(resource).toEqual({
      uri: "odoo://attachment/7/r.txt",
      mimeType: "text/plain",
      blob: "aGVsbG8=",
    });
    const externalFetch = vi.fn<ExternalFetch>(async () => new Response(null, { status: 200 }));
    const external = harness({ read: reader(metadata) }, { config, externalFetch });
    expect(
      await external.invoke("attachments_download", { attachment_id: 7, upload_url: SECRET_URL }),
    ).toMatchObject({ delivery: "external" });
  });

  it("refuses a redirecting caller URL", async () => {
    const externalFetch = vi.fn<ExternalFetch>(
      async () => new Response(null, { status: 307, headers: { Location: "https://x.test" } }),
    );
    const { invoke } = harness({ read: reader(metadata) }, { externalFetch });
    await expect(
      invoke("attachments_download", { attachment_id: 7, upload_url: SECRET_URL }),
    ).rejects.toThrow("External object transfer failed");
  });

  it("preflights the destination before any Odoo read", async () => {
    const read = reader(metadata);
    const { invoke } = harness({ read }, { storage: undefined });
    await expect(invoke("attachments_download", { attachment_id: 7 })).rejects.toMatchObject({
      category: "export_failed",
    });
    const unknown = harness(
      { read },
      { storage: undefined, config: { ODOO_EXPORT_PROVIDER: "inlin" } },
    );
    await expect(
      unknown.invoke("attachments_download", { attachment_id: 7 }),
    ).rejects.toMatchObject({ category: "export_failed" });
    await expect(
      invoke("attachments_download", { attachment_id: 7, upload_url: "https://[::1]/x" }),
    ).rejects.toThrow("External URL is not allowed");
    expect(read).not.toHaveBeenCalled();
  });

  it("refuses an oversized attachment without reading datas", async () => {
    const read = reader({ ...metadata, file_size: 6 });
    const { invoke, store } = harness({ read }, { config: { ODOO_ATTACHMENT_MAX_BYTES: "5" } });
    await expect(invoke("attachments_download", { attachment_id: 7 })).rejects.toMatchObject({
      category: "export_failed",
      message: "Attachment exceeds the 5 byte attachment limit",
    });
    expect(read).toHaveBeenCalledOnce();
    expect(store.put).not.toHaveBeenCalled();
  });

  it("checks decoded size when file_size is stale", async () => {
    const { invoke, store } = harness(
      { read: reader({ ...metadata, file_size: 1 }, "aGVsbG8=") },
      { config: { ODOO_ATTACHMENT_MAX_BYTES: "4" } },
    );
    await expect(invoke("attachments_download", { attachment_id: 7 })).rejects.toMatchObject({
      category: "export_failed",
    });
    const huge = harness(
      { read: reader({ ...metadata, file_size: 1 }, "A".repeat(4000)) },
      { config: { ODOO_ATTACHMENT_MAX_BYTES: "100" } },
    );
    await expect(huge.invoke("attachments_download", { attachment_id: 7 })).rejects.toMatchObject({
      category: "export_failed",
    });
    expect(store.put).not.toHaveBeenCalled();
  });

  it.each([
    ["missing", undefined, "aGVsbG8=", "attachment_not_found"],
    ["empty datas", metadata, false, "attachment_has_no_content"],
    ["empty string", metadata, "", "attachment_has_no_content"],
    [
      "url attachment",
      { ...metadata, type: "url", file_size: 0 },
      false,
      "attachment_has_no_content",
    ],
  ] as const)("returns an error dict for %s", async (_name, meta, datas, error) => {
    const { invoke, store } = harness({ read: reader(meta, datas) });
    const result = await invoke("attachments_download", { attachment_id: 7 });
    expect(output("attachments_download").parse(result)).toEqual({ error, id: 7 });
    expect(store.put).not.toHaveBeenCalled();
  });

  it("preserves Odoo access errors", async () => {
    const denied = new Error("denied");
    const { invoke } = harness({ read: vi.fn().mockRejectedValue(denied) });
    await expect(invoke("attachments_download", { attachment_id: 7 })).rejects.toBe(denied);
  });
});
