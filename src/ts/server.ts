import {
  OdooAccessError,
  OdooAuthError,
  OdooClient,
  OdooMissingError,
  OdooNetworkError,
  OdooProtocolError,
  OdooSafetyError,
  OdooTimeoutError,
  OdooValidationError,
} from "@godoo-dev/client";
import { createMcpHandler, McpServer, ResourceTemplate } from "@modelcontextprotocol/server";
import debug from "debug";
import { z } from "zod";
import { InlineResource } from "./artifacts.js";
import { getModelEntryFromCache } from "./catalog.js";
import { codeJsonDepth } from "./code-json.js";
import { codeReference, registerCodeMode } from "./code-mode.js";
import { PublicError } from "./errors.js";
import { guidance, guidanceIndex } from "./guidance.js";
import contracts from "./tool-contracts.json" with { type: "json" };
import { registerTools, validateModelCallArguments } from "./tools.js";
import type { Credentials, Operation, Runtime, ToolArguments, ToolHandler } from "./types.js";
import { handleWebdav } from "./webdav.js";

declare const __VERSION__: string;
export const version = typeof __VERSION__ === "undefined" ? "0.3.1" : __VERSION__;
export const protocolVersion = "2026-07-28";
export const supportedProtocolVersions = [
  protocolVersion,
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
] as const;
// Client debug messages can contain RPC arguments. Only bounded server-owned events are emitted.
debug.disable();

export function resolveCredentials(request: Request, runtime: Runtime): Credentials | string[] {
  const config = runtime.config;
  const url = request.headers.get("x-odoo-url") || config.ODOO_URL;
  const database = request.headers.get("x-odoo-database") || config.ODOO_DATABASE || config.ODOO_DB;
  const username =
    request.headers.get("x-odoo-username") || config.ODOO_USERNAME || config.ODOO_USER;
  const password = request.headers.get("x-odoo-password") || config.ODOO_PASSWORD;
  const missing: string[] = [];
  if (!url) missing.push("X-Odoo-Url (or ODOO_URL)");
  if (!database) missing.push("X-Odoo-Database (or ODOO_DATABASE / ODOO_DB)");
  if (!username) missing.push("X-Odoo-Username (or ODOO_USERNAME / ODOO_USER)");
  if (!password) missing.push("X-Odoo-Password (or ODOO_PASSWORD)");
  return url && database && username && password ? { url, database, username, password } : missing;
}

function safeError(
  error: unknown,
  state: {
    authenticated: boolean;
    write: boolean;
    network: boolean;
    responseLimitExceeded: boolean;
  },
) {
  if (error instanceof PublicError) return error;
  if (state.responseLimitExceeded)
    return new PublicError("Attachment exceeds the attachment size limit", "export_failed");
  if (!state.authenticated && state.network)
    return new PublicError("Odoo authentication connection failed", "auth_connection_failed");
  if (error instanceof OdooAuthError)
    return new PublicError("Odoo authentication failed", "auth_failed");
  if (error instanceof OdooAccessError)
    return new PublicError("Odoo access denied", "access_denied");
  if (error instanceof OdooMissingError)
    return new PublicError("Odoo record not found", "not_found");
  if (error instanceof OdooSafetyError)
    return new PublicError("Odoo operation was not approved", "write_not_approved");
  if (error instanceof OdooValidationError)
    return new PublicError("Odoo rejected the request", "odoo_rejected");
  if (state.write)
    return new PublicError(
      "Odoo write outcome is unknown; do not retry automatically",
      "unknown_write",
    );
  if (
    state.network ||
    error instanceof OdooNetworkError ||
    error instanceof OdooTimeoutError ||
    error instanceof OdooProtocolError
  )
    return new PublicError("Odoo connection failed", "connection_failed");
  return new PublicError("Odoo request failed", "odoo_error");
}

function concat(chunks: readonly Uint8Array[], size: number): Uint8Array<ArrayBuffer> {
  const content = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    content.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return content;
}

/** Buffer a Code Mode upstream reply under the host bound before the SDK parses it. */
async function boundedResponse(
  response: Response,
  body: ReadableStream<Uint8Array>,
  transport: AbortController,
): Promise<Response> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      // Bound the host before the SDK parses arbitrary upstream JSON.
      if (size > 2 * 1024 * 1024) throw new Error("RPC response limit");
      chunks.push(chunk.value);
    }
  } catch (error) {
    transport.abort();
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
  const content = concat(chunks, size);
  if (!codeJsonDepth(new TextDecoder().decode(content))) throw new Error("RPC JSON depth limit");
  return new Response(content, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

/** Buffer an upstream reply under a strict byte bound before the SDK parses JSON. */
async function boundedBytesResponse(
  response: Response,
  body: ReadableStream<Uint8Array>,
  transport: AbortController,
  maxBytes: number,
  onLimitExceeded: () => void,
): Promise<Response> {
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > maxBytes) {
        onLimitExceeded();
        throw new PublicError("Attachment exceeds the attachment size limit", "export_failed");
      }
      chunks.push(chunk.value);
    }
  } catch (error) {
    transport.abort();
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    reader.releaseLock();
  }
  return new Response(concat(chunks, size), {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

export async function withOperation<T>(
  request: Request,
  runtime: Runtime,
  creds: Credentials,
  callback: (operation: Operation) => Promise<T>,
  ledgerResult = false,
): Promise<T> {
  const state = {
    authenticated: false,
    write: false,
    network: false,
    responseLimitExceeded: false,
  };
  let responseBound: number | undefined;
  const timeout = Number(runtime.config.ODOO_REQUEST_TIMEOUT_MS || 120000);
  const signals: AbortSignal[] = [
    request.signal,
    AbortSignal.timeout(Number.isFinite(timeout) && timeout > 0 ? timeout : 120000),
  ];
  if (runtime.signal) signals.push(runtime.signal);
  const signal = AbortSignal.any(signals);
  const transport = new AbortController();
  const upstream: typeof fetch = async (input, init) => {
    try {
      const response = await (runtime.fetch || fetch)(input, {
        ...init,
        signal: AbortSignal.any([signal, transport.signal]),
      });
      if (responseBound !== undefined && response.body) {
        return await boundedBytesResponse(response, response.body, transport, responseBound, () => {
          state.responseLimitExceeded = true;
        });
      }
      if (!ledgerResult || !response.body) return response;
      return await boundedResponse(response, response.body, transport);
    } catch (error) {
      if (!(error instanceof PublicError)) state.network = true;
      throw error;
    }
  };
  const client = new OdooClient({ ...creds, fetch: upstream });
  try {
    await client.authenticate();
    state.authenticated = true;
    const value = await callback({
      client,
      creds,
      runtime: { ...runtime, signal },
      signal,
      abort: (reason) => transport.abort(reason),
      markWrite: () => {
        state.write = true;
      },
      setResponseBound: (maxBytes) => {
        responseBound = maxBytes;
      },
    });
    if (!ledgerResult) signal.throwIfAborted();
    return value;
  } catch (error) {
    throw safeError(error, state);
  } finally {
    client.logout();
  }
}

function result(value: unknown) {
  if (value instanceof InlineResource) {
    return {
      content: [
        { type: "text" as const, text: JSON.stringify(value.receipt) },
        { type: "resource" as const, resource: value.resource },
      ],
      structuredContent: value.receipt,
    };
  }
  const structuredContent =
    typeof value === "string" ? { result: value } : (value as Record<string, unknown>);
  return {
    content: [
      { type: "text" as const, text: typeof value === "string" ? value : JSON.stringify(value) },
    ],
    structuredContent,
  };
}

function validateToolArguments(name: string, args: ToolArguments): void {
  if (name === "model_call") validateModelCallArguments(args);
}

function requireToolValue(value: unknown): void {
  if (value === undefined)
    throw new PublicError("Unknown guidance path; use a path listed in the guidance index");
}

function isLocalTool(name: string): boolean {
  return name === "guidance_get" || name === "code_reference";
}

function localToolValue(name: string, args: ToolArguments): unknown {
  return name === "code_reference"
    ? codeReference(String(args.section || "index"))
    : guidance.get(String(args.path || "SKILL.md"));
}

function toolCategory(name: string, value: unknown): string {
  if (name !== "code_execute" || !value || typeof value !== "object" || !("status" in value))
    return "success";
  if (value.status === "uncertain") return "unknown_write";
  return value.status === "failed" ? "code_failed" : "success";
}

function toolOutcome(category: string): string {
  if (category === "success") return "success";
  return category === "unknown_write" ? "uncertain" : "error";
}

function publicToolError(error: unknown): PublicError {
  return error instanceof PublicError
    ? error
    : new PublicError("Tool operation failed", "internal_error");
}

const requestIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function requestIdFor(supplied: string): string {
  return requestIdPattern.test(supplied) ? supplied.toLowerCase() : crypto.randomUUID();
}

/** Read a Code Mode request body, or undefined when it exceeds the pre-parse bound. */
async function readCodeBody(
  stream: ReadableStream<Uint8Array>,
): Promise<Uint8Array<ArrayBuffer> | undefined> {
  const reader = stream.getReader();
  const parts: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      length += part.value.byteLength;
      if (length > 512 * 1024) {
        await reader.cancel();
        break;
      }
      parts.push(part.value);
    }
  } finally {
    reader.releaseLock();
  }
  if (length > 512 * 1024) return undefined;
  return concat(parts, length);
}

/** Stamp the request ID and stop the exchange's upstream RPCs if the response stream is cancelled. */
function relay(response: Response, requestId: string, exchange: AbortController): Response {
  const responseHeaders = new Headers(response.headers);
  responseHeaders.set("x-request-id", requestId);
  const reader = response.body?.getReader();
  const body = reader
    ? new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const chunk = await reader.read();
            if (chunk.done) controller.close();
            else controller.enqueue(chunk.value);
          } catch (error) {
            controller.error(error);
          }
        },
        async cancel(reason) {
          // Workers can cancel the response stream without aborting the
          // incoming Request. Stop the same operation's upstream RPCs.
          exchange.abort(reason);
          await reader.cancel(reason).catch(() => undefined);
        },
      })
    : null;
  return new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: responseHeaders,
  });
}

export function createHandler(runtime: Runtime) {
  const handler = createMcpHandler(
    ({ requestInfo }) => {
      if (!requestInfo) throw new Error("HTTP request is required");
      const request = requestInfo;
      const credentials = resolveCredentials(request, runtime);
      if (Array.isArray(credentials)) throw new Error("Credentials are required");
      const server = new McpServer(
        { name: "godoo-mcp-server", version },
        {
          supportedProtocolVersions: [...supportedProtocolVersions],
          capabilities: {
            tools: { listChanged: false },
            resources: { subscribe: false, listChanged: false },
          },
          instructions:
            "Stateless MCP server for Odoo. Read guidance_get (or skill://odoo/SKILL.md) for Odoo workflows. Use users_whoami to confirm identity and target URL. Database and host names do not establish an environment's safety. Guidance and tool annotations do not grant write permission or override client policy. Use code_reference for native client/introspection Code Mode and its host authorization and limits. Per-request credentials via X-Odoo-* headers.",
        },
      );
      const register = (name: string, shape: Record<string, unknown>, callback: ToolHandler) => {
        const contract = contracts[name as keyof typeof contracts];
        const object = z.object(shape as Record<string, z.ZodType>).strict();
        // Retain the Python server's advertised JSON contracts while Zod validates execution.
        const schema = {
          "~standard": {
            ...object["~standard"],
            jsonSchema: { input: () => contract.inputSchema, output: () => contract.inputSchema },
          },
        };
        server.registerTool(
          name,
          {
            title: contract.title,
            description: contract.description,
            inputSchema: schema,
            outputSchema: {
              "~standard": {
                version: 1,
                vendor: "godoo-contract",
                validate: (value: unknown) => ({ value }),
                jsonSchema: {
                  input: () => contract.outputSchema,
                  output: () => contract.outputSchema,
                },
              },
            },
            annotations: contract.annotations,
          },
          async (args) => {
            const started = performance.now();
            const request_id = request.headers.get("x-request-id") || "unknown";
            runtime.log?.({ event: "tool_call_started", request_id, tool: name });
            let category = "success";
            try {
              validateToolArguments(name, args as ToolArguments);
              const value = isLocalTool(name)
                ? localToolValue(name, args as ToolArguments)
                : await withOperation(
                    request,
                    runtime,
                    credentials,
                    (operation) => callback(args as ToolArguments, operation),
                    name === "code_execute",
                  );
              requireToolValue(value);
              category = toolCategory(name, value);
              return result(value);
            } catch (error) {
              const safe = publicToolError(error);
              category = safe.category;
              return { isError: true, content: [{ type: "text" as const, text: safe.message }] };
            } finally {
              runtime.log?.({
                event: "tool_call_finished",
                request_id,
                tool: name,
                outcome: toolOutcome(category),
                category,
                elapsed_ms: Math.round((performance.now() - started) * 100) / 100,
              });
            }
          },
        );
      };
      registerTools({ server, register, runtime });
      registerCodeMode({ server, register, runtime });
      register("guidance_get", { path: z.string().default("SKILL.md") }, async () => "");
      server.registerResource(
        "Godoo SDK Reference",
        new ResourceTemplate("skill://sdk/{+section}", { list: undefined }),
        { mimeType: "application/json" },
        async (uri, variables) => ({
          contents: [
            {
              uri: uri.href,
              mimeType: "application/json",
              text: JSON.stringify(codeReference(String(variables.section))),
            },
          ],
        }),
      );
      server.registerResource(
        "Skill Discovery Index",
        "skill://index.json",
        { mimeType: "application/json" },
        async (uri) => ({
          contents: [
            { uri: uri.href, mimeType: "application/json", text: JSON.stringify(guidanceIndex()) },
          ],
        }),
      );
      server.registerResource(
        "Odoo Skill File",
        new ResourceTemplate("skill://odoo/{+path}", { list: undefined }),
        { mimeType: "text/markdown" },
        async (uri, variables) => {
          const path = String(variables.path);
          return {
            contents: [
              {
                uri: uri.href,
                mimeType: "text/markdown",
                text: guidance.get(path) || `# Not Found\n\nSkill file '${path}' not found.`,
              },
            ],
          };
        },
      );
      for (const kind of ["model", "action", "menu"] as const) {
        const variable = kind === "model" ? "name" : "id";
        server.registerResource(
          `Odoo ${kind[0].toUpperCase()}${kind.slice(1)}`,
          new ResourceTemplate(`odoo://${kind}/{${variable}}`, { list: undefined }),
          { mimeType: "application/json" },
          async (uri, variables) => {
            const id = String(variables[variable]);
            let value: unknown;
            if (kind === "model") {
              value = await withOperation(request, runtime, credentials, async ({ client }) => {
                const uid = client.getSession()?.uid;
                return uid ? getModelEntryFromCache(id, { ...credentials, uid }) : undefined;
              });
            }
            value ||=
              kind === "model"
                ? {
                    error: "model_not_found",
                    model: id,
                    hint: "call discovery_get_fields for current field metadata",
                  }
                : kind === "action"
                  ? {
                      error: "action_not_found",
                      id,
                      hint: "call action_list_actions to list actions, then use action_execute_action to run them",
                    }
                  : {
                      error: "menu_not_found",
                      id,
                      hint: "call discovery_list_menus tool to list menus",
                    };
            return {
              contents: [
                { uri: uri.href, mimeType: "application/json", text: JSON.stringify(value) },
              ],
            };
          },
        );
      }
      return server;
    },
    {
      legacy: "stateless",
      responseMode: "sse",
      keepAliveMs: 15000,
      maxRequestBodySize: 150 * 1024 * 1024,
    },
  );
  function isWebdav(pathname: string): boolean {
    return pathname === "/webdav" || pathname.startsWith("/webdav/");
  }
  async function routeMcp(
    request: Request,
    headers: Headers,
    signal: AbortSignal,
  ): Promise<Response> {
    const mcpName = request.headers.get("mcp-name");
    if ((mcpName === "code_execute" || (!mcpName && request.method === "POST")) && request.body) {
      const body = await readCodeBody(request.body);
      if (!body) return Response.json({ error: "code_request_limit" }, { status: 413 });
      return handler.fetch(
        new Request(request.url, { method: request.method, headers, signal, body }),
      );
    }
    return handler.fetch(new Request(request, { headers, signal }));
  }
  async function route(
    request: Request,
    url: URL,
    credentials: Credentials | string[],
    headers: Headers,
    signal: AbortSignal,
  ): Promise<Response> {
    if (url.pathname === "/healthz") return Response.json({ status: "ok" });
    if (Array.isArray(credentials))
      return Response.json({ error: "missing_credentials", missing: credentials }, { status: 401 });
    if (isWebdav(url.pathname))
      return handleWebdav(request, { ...runtime, signal }, credentials, withOperation);
    if (url.pathname === "/mcp/")
      return new Response(null, { status: 307, headers: { location: "/mcp" } });
    if (url.pathname !== "/mcp") return new Response("Not Found", { status: 404 });
    return routeMcp(request, headers, signal);
  }
  return {
    close: () => handler.close(),
    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url);
      const requestId = requestIdFor(request.headers.get("x-request-id") || "");
      const headers = new Headers(request.headers);
      headers.set("x-request-id", requestId);
      const exchange = new AbortController();
      const signal = AbortSignal.any([request.signal, exchange.signal]);
      const credentials = resolveCredentials(request, runtime);
      const response = await route(request, url, credentials, headers, signal);
      return relay(response, requestId, exchange);
    },
  };
}
