import { lookup as dnsLookup } from "node:dns/promises";
import type { IncomingMessage } from "node:http";
import { request as httpsRequest, type RequestOptions } from "node:https";
import { isIP } from "node:net";
import { Readable } from "node:stream";
import { checkServerIdentity } from "node:tls";
import {
  blockedAddress,
  checkedHostname,
  type ExternalFetch,
  externalTransferError,
  externalUrlError,
} from "./external-url.js";

/** Convert a 2xx Node response; anything else (including redirects) is refused. */
function webResponse(incoming: IncomingMessage): Response {
  const status = incoming.statusCode ?? 0;
  if (status < 200 || status >= 300) {
    incoming.destroy();
    throw externalTransferError();
  }
  const headers = new Headers();
  for (const [name, value] of Object.entries(incoming.headers)) {
    for (const item of Array.isArray(value) ? value : value === undefined ? [] : [value])
      headers.append(name, item);
  }
  if (status === 204 || status === 205) {
    incoming.resume();
    return new Response(null, { status, headers });
  }
  const body = Readable.toWeb(incoming) as unknown as ReadableStream<Uint8Array>;
  return new Response(body, { status, headers });
}

async function resolvePublic(
  hostname: string,
  lookup: NonNullable<PinnedFetchOptions["lookup"]>,
  blocked: (address: string) => boolean,
): Promise<{ address: string; family: number }> {
  if (isIP(hostname)) {
    if (blocked(hostname)) throw externalUrlError();
    return { address: hostname, family: isIP(hostname) };
  }
  let answers: { address: string; family: number }[];
  try {
    answers = await lookup(hostname, { all: true, verbatim: true });
  } catch {
    throw externalTransferError();
  }
  // Every answer must be public: a mixed answer is a rebinding attempt.
  if (!answers.length || answers.some((answer) => blocked(answer.address))) {
    throw externalUrlError();
  }
  return answers[0];
}

export interface PinnedFetchOptions {
  lookup?: (
    hostname: string,
    options: { all: true; verbatim: true },
  ) => Promise<{ address: string; family: number }[]>;
  request?: (
    options: RequestOptions,
    callback: (response: IncomingMessage) => void,
  ) => {
    on(event: "error", listener: (error: Error) => void): unknown;
    end(body?: Uint8Array): unknown;
    destroy(error?: Error): unknown;
  };
  /** Test seam only; production always blocks non-public addresses. */
  blocked?: (address: string) => boolean;
}

/**
 * Resolve once, validate every address and connect to a validated IP, so a
 * second DNS answer cannot redirect the connection to a private network.
 * TLS still verifies the certificate against the original hostname.
 */
export function createPinnedFetch(options: PinnedFetchOptions = {}): ExternalFetch {
  const lookup =
    options.lookup ??
    ((hostname: string, settings: { all: true; verbatim: true }) => dnsLookup(hostname, settings));
  const request = options.request ?? httpsRequest;
  const blocked = options.blocked ?? ((address: string) => blockedAddress(address) !== false);
  return async (url, init) => {
    const hostname = checkedHostname(url.hostname).replace(/^\[|\]$/g, "");
    const { address, family } = await resolvePublic(hostname, lookup, blocked);
    init.signal?.throwIfAborted();
    const headers: Record<string, string> = { ...init.headers, host: url.host };
    if (init.body !== undefined) headers["content-length"] = String(init.body.byteLength);
    return new Promise<Response>((resolve, reject) => {
      const outgoing = request(
        {
          protocol: "https:",
          host: address,
          family,
          port: url.port ? Number(url.port) : 443,
          path: `${url.pathname}${url.search}`,
          method: init.method,
          headers,
          servername: isIP(hostname) ? undefined : hostname,
          checkServerIdentity: (_host, certificate) => checkServerIdentity(hostname, certificate),
          signal: init.signal,
          agent: false,
        },
        (incoming) => {
          try {
            resolve(webResponse(incoming));
          } catch (error) {
            reject(error);
          }
        },
      );
      outgoing.on("error", () => reject(externalTransferError()));
      outgoing.end(init.body);
    });
  };
}
