import { PublicError } from "./errors.js";

/** Minimal request shape for caller-supplied object URLs. */
export interface ExternalInit {
  method: "GET" | "PUT";
  headers?: Record<string, string>;
  body?: Uint8Array;
  signal?: AbortSignal;
}
export type ExternalFetch = (url: URL, init: ExternalInit) => Promise<Response>;

/** Never echo caller URLs: signed queries are bearer capabilities. */
export function externalUrlError(): PublicError {
  return new PublicError("External URL is not allowed", "invalid_arguments");
}

export function externalTransferError(): PublicError {
  return new PublicError("External object transfer failed", "external_transfer_failed");
}

function parseIpv4Part(part: string): number | undefined {
  if (part === "") return undefined;
  if (/^0x[0-9a-f]*$/i.test(part)) return part.length === 2 ? 0 : Number.parseInt(part, 16);
  if (/^0[0-7]+$/.test(part)) return Number.parseInt(part, 8);
  if (/^(?:0|[1-9][0-9]*)$/.test(part)) return Number(part);
  return undefined;
}

/** WHATWG-style IPv4 parsing (decimal, octal, hex and shortened forms). */
export function parseIpv4(value: string): number | undefined {
  const parts = value.split(".");
  if (parts.length > 1 && parts.at(-1) === "") parts.pop();
  if (parts.length < 1 || parts.length > 4) return undefined;
  const numbers = parts.map(parseIpv4Part);
  if (numbers.some((part) => part === undefined)) return undefined;
  const values = numbers as number[];
  const last = values.pop() as number;
  if (values.some((part) => part > 255)) return undefined;
  if (last >= 256 ** (4 - values.length)) return undefined;
  let address = last;
  values.forEach((part, index) => {
    address += part * 256 ** (3 - index);
  });
  return address;
}

/** Parse an IPv6 literal (without brackets or zone) into eight 16-bit groups. */
export function parseIpv6(value: string): number[] | undefined {
  if (!value.includes(":") || value.includes("%")) return undefined;
  let text = value.toLowerCase();
  const dotted = /^(.*:)(\d{1,3}(?:\.\d{1,3}){3})$/.exec(text);
  if (dotted) {
    const octets = dotted[2].split(".").map(Number);
    if (octets.some((octet) => octet > 255)) return undefined;
    const high = (octets[0] * 256 + octets[1]).toString(16);
    const low = (octets[2] * 256 + octets[3]).toString(16);
    text = `${dotted[1]}${high}:${low}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return undefined;
  const parse = (segment: string): number[] | undefined => {
    if (segment === "") return [];
    const groups = segment.split(":");
    if (groups.some((group) => !/^[0-9a-f]{1,4}$/.test(group))) return undefined;
    return groups.map((group) => Number.parseInt(group, 16));
  };
  const head = parse(halves[0]);
  const rest = halves.length === 2 ? parse(halves[1]) : [];
  if (!head || !rest) return undefined;
  const fixed = head.length + rest.length;
  if (halves.length === 1) return fixed === 8 ? head : undefined;
  if (fixed > 7) return undefined;
  return [...head, ...Array<number>(8 - fixed).fill(0), ...rest];
}

function inV4(address: number, base: string, bits: number): boolean {
  const network = parseIpv4(base) as number;
  const size = 2 ** (32 - bits);
  return Math.floor(address / size) === Math.floor(network / size);
}

const BLOCKED_V4: [string, number][] = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // TEST-NET-1
  ["192.88.99.0", 24], // deprecated 6to4 relay anycast
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24], // TEST-NET-2
  ["203.0.113.0", 24], // TEST-NET-3
  ["224.0.0.0", 4],
  ["240.0.0.0", 4], // reserved, including 255.255.255.255 limited broadcast
  ["255.255.255.255", 32],
];

function blockedV4(address: number): boolean {
  return BLOCKED_V4.some(([base, bits]) => inV4(address, base, bits));
}

/** Non-globally-reachable IPv6 special-purpose ranges. */
function blockedSpecialV6(groups: number[]): boolean {
  const [first, second, third] = groups;
  if (first === 0x100) return second === 0 && third === 0 && groups[3] === 0; // discard 100::/64
  if (first !== 0x2001) return false;
  return (
    second === 0 || // Teredo 2001::/32
    (second === 0x2 && third === 0) || // benchmarking 2001:2::/48
    second === 0xdb8 || // documentation 2001:db8::/32
    (second & 0xfff0) === 0x10 || // ORCHID 2001:10::/28
    (second & 0xfff0) === 0x20 // ORCHIDv2 2001:20::/28
  );
}

function blockedV6(groups: number[]): boolean {
  const embedded = groups[6] * 65536 + groups[7];
  const zeroPrefix = (count: number) => groups.slice(0, count).every((group) => group === 0);
  if (zeroPrefix(6)) return true; // ::, ::1 and deprecated IPv4-compatible addresses
  if (zeroPrefix(5) && groups[5] === 0xffff) return blockedV4(embedded); // ::ffff:a.b.c.d
  if (
    groups[0] === 0x64 &&
    groups[1] === 0xff9b &&
    groups.slice(2, 6).every((group) => group === 0)
  )
    return blockedV4(embedded); // NAT64
  if (groups[0] === 0x2002) return blockedV4(groups[1] * 65536 + groups[2]); // 6to4
  if (blockedSpecialV6(groups)) return true;
  if ((groups[0] & 0xfe00) === 0xfc00) return true; // ULA fc00::/7
  if ((groups[0] & 0xffc0) === 0xfe80) return true; // link-local fe80::/10
  if ((groups[0] & 0xffc0) === 0xfec0) return true; // deprecated site-local
  return (groups[0] & 0xff00) === 0xff00; // multicast
}

/** True for a non-public IP literal; undefined when the value is not an IP literal. */
export function blockedAddress(value: string): boolean | undefined {
  const bare = value.replace(/^\[|\]$/g, "");
  const v6 = parseIpv6(bare);
  if (v6) return blockedV6(v6);
  if (bare.includes(":")) return true; // unparseable or zoned IPv6 is never allowed
  const v4 = parseIpv4(bare);
  return v4 === undefined ? undefined : blockedV4(v4);
}

/** Hostname policy independent of DNS. Returns the canonical hostname without trailing dots. */
export function checkedHostname(hostname: string): string {
  const host = hostname.toLowerCase().replace(/\.+$/, "");
  if (!host || host !== host.trim()) throw externalUrlError();
  const literal = blockedAddress(host);
  if (literal !== undefined) {
    if (literal) throw externalUrlError();
    return host;
  }
  if (/^[0-9.]+$/.test(host) || /^0x/i.test(host.split(".").at(-1) ?? "")) throw externalUrlError();
  if (!host.includes(".")) throw externalUrlError();
  if (/(?:^|\.)(?:localhost|local|internal|localdomain|home\.arpa)$/.test(host)) {
    throw externalUrlError();
  }
  return host;
}

/** Validate a caller-supplied object URL before any network contact. */
export function parseExternalUrl(value: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw externalUrlError();
  }
  if (url.protocol !== "https:" || !url.hostname || url.username || url.password) {
    throw externalUrlError();
  }
  checkedHostname(url.hostname);
  url.hash = "";
  return url;
}

/**
 * Default transport: hostname validation only; redirects are never followed.
 * Workers rejects `redirect: "error"`, so use `manual` and refuse any 3xx.
 */
export const defaultExternalFetch: ExternalFetch = (url, init) =>
  fetch(url, {
    method: init.method,
    headers: init.headers,
    body: init.body as BodyInit | undefined,
    signal: init.signal,
    redirect: "manual",
  });

/** Issue a request to a caller URL. Rejects redirects and non-2xx without exposing the URL. */
export async function externalRequest(
  transport: ExternalFetch | undefined,
  value: string,
  init: ExternalInit,
): Promise<Response> {
  const url = parseExternalUrl(value);
  init.signal?.throwIfAborted();
  // Transfer-scoped controller: aborting it stops the transport even when the caller never aborts.
  const transfer = new AbortController();
  const scoped: ExternalInit = {
    ...init,
    signal: init.signal ? AbortSignal.any([init.signal, transfer.signal]) : transfer.signal,
  };
  let response: Response;
  try {
    response = await (transport ?? defaultExternalFetch)(url, scoped);
  } catch (error) {
    if (error instanceof PublicError) throw error;
    init.signal?.throwIfAborted();
    throw externalTransferError();
  }
  if (response.status < 200 || response.status >= 300 || response.type === "opaqueredirect") {
    transfer.abort();
    await response.body?.cancel().catch(() => undefined);
    throw externalTransferError();
  }
  transfers.set(response, transfer);
  return response;
}

const transfers = new WeakMap<Response, AbortController>();

/** Signal for a bounded read whose transport the reader may abort on overflow. */
export function transferSignal(signal?: AbortSignal): {
  controller: AbortController;
  signal: AbortSignal;
} {
  const controller = new AbortController();
  return {
    controller,
    signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal,
  };
}

function tooLarge(maxBytes: number): PublicError {
  return new PublicError(
    `Object exceeds the ${maxBytes} byte attachment limit`,
    "attachment_too_large",
  );
}

/** Read a response body, refusing it as soon as it would exceed `maxBytes`. */
export async function readBoundedBody(
  response: Response,
  maxBytes: number,
  signal?: AbortSignal,
  transfer: AbortController | undefined = transfers.get(response),
): Promise<Uint8Array> {
  const declared = response.headers.get("content-length");
  if (declared !== null && /^\d+$/.test(declared.trim()) && Number(declared) > maxBytes) {
    transfer?.abort();
    await response.body?.cancel().catch(() => undefined);
    throw tooLarge(maxBytes);
  }
  if (!response.body) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  // Cancel the active reader at once so a pending read cannot outlive caller cancellation.
  const onAbort = () => void reader.cancel().catch(() => undefined);
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    for (;;) {
      signal?.throwIfAborted();
      const chunk = await reader.read();
      signal?.throwIfAborted();
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > maxBytes) throw tooLarge(maxBytes);
      chunks.push(chunk.value);
    }
  } catch (error) {
    transfer?.abort();
    await reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    signal?.removeEventListener("abort", onAbort);
    reader.releaseLock();
  }
  const content = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    content.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return content;
}
