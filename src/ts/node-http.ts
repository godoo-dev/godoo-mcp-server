import type { IncomingMessage, RequestListener, ServerResponse } from "node:http";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { parseWebdavPathname } from "./webdav.js";

export interface FetchHandler {
  fetch(request: Request): Promise<Response>;
}

function rawPathname(rawUrl: string | undefined): string {
  if (!rawUrl) return "/";
  const qIdx = rawUrl.indexOf("?");
  return qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx);
}

function isWebdavPathname(pathname: string): boolean {
  return pathname === "/webdav" || pathname.startsWith("/webdav/");
}

function normalizesToWebdav(req: IncomingMessage): boolean {
  try {
    return isWebdavPathname(new URL(buildRequestUrl(req)).pathname);
  } catch {
    return false;
  }
}

function buildHeaders(req: IncomingMessage): Headers {
  const headers = new Headers();
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      for (const item of value) headers.append(key, item);
    } else {
      headers.set(key, value);
    }
  }
  return headers;
}

function buildRequestUrl(req: IncomingMessage): string {
  const protoHeader = req.headers["x-forwarded-proto"];
  const protoRaw = Array.isArray(protoHeader) ? protoHeader[0] : protoHeader;
  const protoCandidate = protoRaw?.split(",")[0]?.trim().toLowerCase();
  const proto = protoCandidate === "https" || protoCandidate === "http" ? protoCandidate : "http";
  const host = req.headers.host || "localhost";
  return `${proto}://${host}${req.url || "/"}`;
}

async function streamResponseBody(
  body: ReadableStream<Uint8Array>,
  res: ServerResponse,
): Promise<void> {
  const reader = body.getReader();
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      if (!res.write(chunk.value)) {
        await new Promise<void>((resolve) => res.once("drain", resolve));
      }
    }
    res.end();
  } finally {
    reader.releaseLock();
  }
}

/** Stream Node request bytes without destroying the socket if the reader cancels early (e.g. 413). */
function nodeRequestBody(req: IncomingMessage): ReadableStream<Uint8Array> {
  let onData: ((chunk: Buffer) => void) | undefined;
  let onEnd: (() => void) | undefined;
  let onError: ((error: Error) => void) | undefined;
  const detach = () => {
    if (onData) req.off("data", onData);
    if (onEnd) req.off("end", onEnd);
    if (onError) req.off("error", onError);
  };
  return new ReadableStream<Uint8Array>({
    start(controller) {
      onData = (chunk: Buffer) => {
        controller.enqueue(new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength));
        if (controller.desiredSize !== null && controller.desiredSize <= 0) req.pause();
      };
      onEnd = () => {
        detach();
        controller.close();
      };
      onError = (error: Error) => {
        detach();
        controller.error(error);
      };
      req.on("data", onData);
      req.once("end", onEnd);
      req.once("error", onError);
    },
    pull() {
      req.resume();
    },
    cancel() {
      detach();
      req.pause();
    },
  });
}

async function handleNodeWebdav(
  req: IncomingMessage,
  res: ServerResponse,
  handler: FetchHandler,
): Promise<void> {
  const abortController = new AbortController();
  const onClose = () => {
    if (!res.writableEnded) abortController.abort();
  };
  res.once("close", onClose);
  try {
    const precheck = parseWebdavPathname(rawPathname(req.url));
    if (!precheck.ok) {
      res.statusCode = precheck.status;
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.setHeader("Cache-Control", "no-store");
      res.end(precheck.message);
      return;
    }
    const method = (req.method || "GET").toUpperCase();
    const init: RequestInit & { duplex?: "half" } = {
      method,
      headers: buildHeaders(req),
      signal: abortController.signal,
    };
    if (method !== "GET" && method !== "HEAD") {
      init.body = nodeRequestBody(req);
      init.duplex = "half";
    }
    const response = await handler.fetch(new Request(buildRequestUrl(req), init));
    res.statusCode = response.status;
    response.headers.forEach((value, key) => {
      res.setHeader(key, value);
    });
    if (!req.complete && response.status >= 400) {
      res.setHeader("Connection", "close");
    }
    if (!response.body || method === "HEAD") {
      res.end();
      return;
    }
    await streamResponseBody(response.body, res);
  } catch {
    if (!res.headersSent) {
      res.statusCode = 500;
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
    }
    if (!res.writableEnded) res.end("WebDAV request failed");
  } finally {
    res.off("close", onClose);
  }
}

/** Route WebDAV through a byte-preserving Node adapter and MCP through toNodeHandler. */
export function createNodeRequestListener(handler: FetchHandler): RequestListener {
  const mcpListener = toNodeHandler(handler);
  return (req, res) => {
    const raw = rawPathname(req.url);
    if (isWebdavPathname(raw)) {
      void handleNodeWebdav(req, res, handler);
      return;
    }
    if (normalizesToWebdav(req)) {
      res.statusCode = 400;
      res.setHeader("Content-Type", "text/plain; charset=utf-8");
      res.setHeader("Cache-Control", "no-store");
      res.end("Invalid WebDAV path");
      return;
    }
    mcpListener(req, res);
  };
}
