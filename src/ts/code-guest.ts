import * as sdk from "@godoo-dev/client/portable";
import * as formatters from "@godoo-dev/introspection/formatters";
import * as introspection from "@godoo-dev/introspection/portable";
import structuredClone from "@ungap/structured-clone";
import URLSearchParams from "@ungap/url-search-params";
import { metadataRefreshMessage } from "./code-contract.js";

// This entire module executes inside QuickJS. No host objects cross this boundary.
const guest = globalThis as typeof globalThis & {
  __hostCall(value: string): Promise<string>;
  __hostLog(value: string): void;
  __identity: { uid: number };
};
interface ParsedUrlParts {
  protocol: string;
  username: string;
  password: string;
  hostname: string;
  port: string;
  pathname: string;
  search: string;
  hash: string;
}

function splitHostPort(hostPart: string, raw: string): { hostname: string; port: string } {
  if (hostPart.startsWith("[")) {
    const close = hostPart.indexOf("]");
    if (close === -1) throw new TypeError(`Invalid URL: ${raw}`);
    const rest = hostPart.slice(close + 1);
    if (rest && !rest.startsWith(":")) throw new TypeError(`Invalid URL: ${raw}`);
    return {
      hostname: hostPart.slice(0, close + 1).toLowerCase(),
      port: rest.startsWith(":") ? rest.slice(1) : "",
    };
  }
  const colon = hostPart.lastIndexOf(":");
  if (colon === -1) return { hostname: hostPart.toLowerCase(), port: "" };
  return { hostname: hostPart.slice(0, colon).toLowerCase(), port: hostPart.slice(colon + 1) };
}

function normalizePort(port: string, protocol: string, raw: string): string {
  if (!port) return "";
  if (!/^\d+$/.test(port) || Number(port) > 65535) throw new TypeError(`Invalid URL: ${raw}`);
  const isDefault =
    (protocol === "http:" && port === "80") || (protocol === "https:" && port === "443");
  return isDefault ? "" : port;
}

function parseAuthority(authority: string, protocol: string, raw: string) {
  const atIndex = authority.lastIndexOf("@");
  const creds = atIndex === -1 ? "" : authority.slice(0, atIndex);
  const hostPart = atIndex === -1 ? authority : authority.slice(atIndex + 1);
  const colon = creds.indexOf(":");
  const { hostname, port } = splitHostPort(hostPart, raw);
  if ((protocol === "http:" || protocol === "https:") && (!hostname || /[\s/\\]/.test(hostname))) {
    throw new TypeError(`Invalid URL: ${raw}`);
  }
  return {
    username: colon === -1 ? creds : creds.slice(0, colon),
    password: colon === -1 ? "" : creds.slice(colon + 1),
    hostname,
    port: normalizePort(port, protocol, raw),
  };
}

function parseRelativeUrl(raw: string, base?: string | URL): ParsedUrlParts {
  if (base === undefined) throw new TypeError(`Invalid URL: ${raw}`);
  const resolved = new GuestURL(base);
  const rel = /^([^?#]*)(\?[^#]*)?(#.*)?$/.exec(raw);
  if (!rel) throw new TypeError(`Invalid URL: ${raw}`);
  const relPath = rel[1] ?? "";
  return {
    protocol: resolved.protocol,
    username: resolved.username,
    password: resolved.password,
    hostname: resolved.hostname,
    port: resolved.port,
    pathname: relPath.startsWith("/")
      ? relPath
      : `${resolved.pathname.replace(/[^/]*$/, "")}${relPath}`,
    search: rel[2] ?? "",
    hash: rel[3] ?? "",
  };
}

function parseUrlParts(raw: string, base?: string | URL): ParsedUrlParts {
  const match = /^([a-zA-Z][a-zA-Z\d+.-]*):(\/\/)?([^/?#]*)([^?#]*)(\?[^#]*)?(#.*)?$/.exec(raw);
  if (!match) return parseRelativeUrl(raw, base);
  const protocol = `${match[1].toLowerCase()}:`;
  const isHttp = protocol === "http:" || protocol === "https:";
  const authority = match[3] ?? "";
  if (isHttp && (!match[2] || !authority)) throw new TypeError(`Invalid URL: ${raw}`);
  return {
    protocol,
    ...parseAuthority(authority, protocol, raw),
    pathname: match[4] || (isHttp ? "/" : ""),
    search: match[5] ?? "",
    hash: match[6] ?? "",
  };
}

// Minimal URL implementation for QuickJS (which provides no WHATWG URL global).
class GuestURL {
  protocol: string;
  username: string;
  password: string;
  hostname: string;
  port: string;
  pathname: string;
  search: string;
  hash: string;

  constructor(input: string | URL, base?: string | URL) {
    const parts = parseUrlParts(String(input).trim(), base);
    this.protocol = parts.protocol;
    this.username = parts.username;
    this.password = parts.password;
    this.hostname = parts.hostname;
    this.port = parts.port;
    this.pathname = parts.pathname;
    this.search = parts.search;
    this.hash = parts.hash;
  }

  get host(): string {
    return this.port ? `${this.hostname}:${this.port}` : this.hostname;
  }

  get origin(): string {
    return this.protocol === "http:" || this.protocol === "https:"
      ? `${this.protocol}//${this.host}`
      : "null";
  }

  get searchParams(): URLSearchParams {
    return new URLSearchParams(this.search);
  }

  get href(): string {
    const auth =
      this.username || this.password
        ? `${this.username}${this.password ? `:${this.password}` : ""}@`
        : "";
    const authority = this.host ? `//${auth}${this.host}` : "";
    const search = this.search && !this.search.startsWith("?") ? `?${this.search}` : this.search;
    const hash = this.hash && !this.hash.startsWith("#") ? `#${this.hash}` : this.hash;
    return `${this.protocol}${authority}${this.pathname}${search}${hash}`;
  }

  toString(): string {
    return this.href;
  }

  toJSON(): string {
    return this.href;
  }
}

globalThis.structuredClone = structuredClone as typeof globalThis.structuredClone;
globalThis.URLSearchParams = URLSearchParams;
if (typeof globalThis.URL === "undefined") {
  globalThis.URL = GuestURL as unknown as typeof globalThis.URL;
}
const call = guest.__hostCall;
const log = guest.__hostLog;
const client = sdk.createBoundClient({
  session: guest.__identity,
  safety: null,
  async rpc<T>(model: string, method: string, args: sdk.RpcArg[], kwargs: Record<string, unknown>) {
    const response = JSON.parse(await call(JSON.stringify({ model, method, args, kwargs })));
    if (response.ok) return response.value as T;
    const { message, category } = response.error;
    let error: Error;
    if (category === "access_denied") error = new sdk.OdooAccessError(message);
    else if (category === "missing_record") error = new sdk.OdooMissingError(message);
    else if (category === "auth_failed") error = new sdk.OdooAuthError(message);
    else if (category === "odoo_rejected") error = new sdk.OdooValidationError(message);
    else if (category === "policy_denied") {
      error = new sdk.OdooSafetyError({ name: "rpc", model, level: "WRITE", description: message });
    } else error = new sdk.OdooProtocolError(message);
    Object.assign(error, { category });
    throw error;
  },
});
Object.assign(globalThis, {
  client,
  sdk,
  introspection,
  formatters,
  introspect: new introspection.Introspector(client),
  async refreshMetadata(...args: unknown[]) {
    if (args.length > 0) throw new TypeError("refreshMetadata takes no arguments");
    const response = JSON.parse(await call(metadataRefreshMessage));
    if (response.ok) return response.value;
    throw Object.assign(new Error(response.error.message), { category: response.error.category });
  },
  console: Object.fromEntries(
    ["log", "warn", "error", "info", "debug"].map((name) => [
      name,
      (...values: unknown[]) => log(values.map(String).join(" ")),
    ]),
  ),
});
delete (guest as Partial<typeof guest>).__hostCall;
delete (guest as Partial<typeof guest>).__hostLog;
delete (guest as Partial<typeof guest>).__identity;
