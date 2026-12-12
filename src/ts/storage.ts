import { AwsClient } from "aws4fetch";
import { PublicError } from "./errors.ts";
import { readBoundedBody, transferSignal } from "./external-url.ts";
import type { Config, ObjectStore, StoredObject } from "./types.ts";

function failure(message = "Private export storage operation failed"): PublicError {
  return new PublicError(message, "export_failed");
}

/** Shared credential work may outlive a caller; it must not hold that caller open. */
async function waiting<T>(operation: Promise<T>, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  if (!signal) return operation;
  let abort: (() => void) | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_resolve, reject) => {
        abort = () => reject(signal.reason);
        signal.addEventListener("abort", abort, { once: true });
      }),
    ]);
  } finally {
    if (abort) signal.removeEventListener("abort", abort);
  }
}

function encode(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function path(value: string): string {
  return value.split("/").map(encode).join("/");
}

function endpoint(value: string): URL {
  const url = new URL(value);
  if (
    url.protocol !== "https:" ||
    !url.hostname ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw failure("Private export storage is not configured correctly");
  }
  return url;
}

function missing(): Error {
  const error = new Error("Stored artifact not found");
  error.name = "NotFoundError";
  return error;
}

function checkedDate(value: string | null | undefined): Date {
  const date = new Date(value ?? "");
  if (!Number.isFinite(date.getTime())) throw failure();
  return date;
}

async function check(response: Response): Promise<Response> {
  if (response.ok) return response;
  await response.body?.cancel();
  if (response.status === 404) throw missing();
  throw failure();
}

function xml(value: string): string {
  return value.replace(
    /&(#x[0-9a-f]+|#[0-9]+|amp|lt|gt|quot|apos);/gi,
    (_match, entity: string) => {
      if (entity.startsWith("#x"))
        return String.fromCodePoint(Number.parseInt(entity.slice(2), 16));
      if (entity.startsWith("#")) return String.fromCodePoint(Number(entity.slice(1)));
      return ({ amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" } as Record<string, string>)[
        entity
      ];
    },
  );
}

function element(document: string, name: string): string | undefined {
  const match = new RegExp(`<${name}(?:\\s[^>]*)?>([\\s\\S]*?)</${name}>`).exec(document);
  return match ? xml(match[1]) : undefined;
}

function* listedObjects(document: string): Generator<StoredObject> {
  for (const match of document.matchAll(/<Contents(?:\s[^>]*)?>([\s\S]*?)<\/Contents>/g)) {
    const key = element(match[1], "Key");
    if (key === undefined) throw failure();
    yield { key, lastModified: checkedDate(element(match[1], "LastModified")) };
  }
}

/** The cursor for the following page; truncated listings must advance. */
function nextCursor(
  truncated: boolean,
  next: string | undefined,
  cursor: string | undefined,
): string | undefined {
  if (!truncated) return undefined;
  if (!next || next === cursor) throw failure();
  return next;
}

export type AwsCredentialsResolver = () => Promise<{
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
}>;

function s3Storage(
  config: Config,
  fetchImpl: typeof fetch,
  resolveCredentials?: AwsCredentialsResolver,
): ObjectStore {
  const bucket = config.ODOO_EXPORT_BUCKET;
  const accessKeyId = config.AWS_ACCESS_KEY_ID;
  const secretAccessKey = config.AWS_SECRET_ACCESS_KEY;
  if (!bucket || (!resolveCredentials && (!accessKeyId || !secretAccessKey))) throw failure();
  const r2 = config.ODOO_EXPORT_PROVIDER?.toLowerCase() === "r2";
  const region = r2 ? "auto" : config.AWS_REGION || config.AWS_DEFAULT_REGION || "us-east-1";
  const address =
    config.ODOO_EXPORT_ENDPOINT || (!r2 && (config.AWS_ENDPOINT_URL_S3 || config.AWS_ENDPOINT_URL));
  if (r2 && !address) throw failure();
  const base = endpoint(address || `https://s3.${region}.amazonaws.com`);
  base.pathname = `${base.pathname.replace(/\/$/, "")}/${encode(bucket)}`;
  const client = async (signal?: AbortSignal): Promise<AwsClient> => {
    try {
      signal?.throwIfAborted();
      // The provider owns caching and refresh. Resolve before every signature so
      // long-running Node instances do not retain an expired workload identity.
      const credentials = resolveCredentials
        ? await waiting(resolveCredentials(), signal)
        : { accessKeyId, secretAccessKey, sessionToken: config.AWS_SESSION_TOKEN };
      if (!credentials.accessKeyId || !credentials.secretAccessKey) throw failure();
      return new AwsClient({
        accessKeyId: credentials.accessKeyId,
        secretAccessKey: credentials.secretAccessKey,
        sessionToken: credentials.sessionToken,
        region,
        service: "s3",
        retries: 0,
      });
    } catch {
      throw failure();
    }
  };
  const url = (key?: string): URL => {
    const result = new URL(base);
    if (key !== undefined) result.pathname += `/${path(key)}`;
    return result;
  };
  const request = async (
    target: URL,
    init: RequestInit,
    signal?: AbortSignal,
  ): Promise<Response> => {
    signal?.throwIfAborted();
    const signed = await (await client(signal)).sign(target, { ...init, signal });
    signal?.throwIfAborted();
    return check(await fetchImpl(signed));
  };
  const presign = async (
    method: "GET" | "PUT",
    key: string,
    expiresInSeconds: number,
    signal?: AbortSignal,
  ): Promise<string> => {
    signal?.throwIfAborted();
    const target = url(key);
    target.searchParams.set("X-Amz-Expires", String(expiresInSeconds));
    const signed = await (await client(signal)).sign(target, {
      method,
      aws: { signQuery: true },
    });
    signal?.throwIfAborted();
    return signed.url;
  };
  return {
    sign: (key, expiresInSeconds, signal) => presign("GET", key, expiresInSeconds, signal),
    signUpload: (key, expiresInSeconds, signal) => presign("PUT", key, expiresInSeconds, signal),
    async get(key, maxBytes, signal) {
      const transfer = transferSignal(signal);
      const response = await request(url(key), { method: "GET" }, transfer.signal);
      return readBoundedBody(response, maxBytes, signal, transfer.controller);
    },
    async put(key, content, metadata, signal) {
      const response = await request(
        url(key),
        {
          method: "PUT",
          headers: metadata,
          body: content as BodyInit,
        },
        signal,
      );
      await response.body?.cancel();
      signal?.throwIfAborted();
    },
    async head(key, signal) {
      const response = await request(url(key), { method: "HEAD" }, signal);
      signal?.throwIfAborted();
      return { key, lastModified: checkedDate(response.headers.get("last-modified")) };
    },
    async *list(prefix, signal) {
      let cursor: string | undefined;
      do {
        const target = url();
        target.searchParams.set("list-type", "2");
        target.searchParams.set("prefix", prefix);
        if (cursor) target.searchParams.set("continuation-token", cursor);
        const response = await request(target, { method: "GET" }, signal);
        const document = await response.text();
        signal?.throwIfAborted();
        if (!/<ListBucketResult(?:\s|>)/.test(document)) throw failure();
        yield* listedObjects(document);
        cursor = nextCursor(
          element(document, "IsTruncated") === "true",
          element(document, "NextContinuationToken"),
          cursor,
        );
      } while (cursor);
    },
    async delete(key, signal) {
      const response = await request(url(key), { method: "DELETE" }, signal);
      await response.body?.cancel();
    },
  };
}

function bytesBase64(bytes: Uint8Array): string {
  let value = "";
  for (const byte of bytes) value += String.fromCharCode(byte);
  return btoa(value);
}

function base64Url(bytes: Uint8Array): string {
  return bytesBase64(bytes).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function gcsStorage(config: Config, fetchImpl: typeof fetch): ObjectStore {
  const bucket = config.ODOO_EXPORT_BUCKET;
  const account = JSON.parse(config.GOOGLE_SERVICE_ACCOUNT_KEY || "{}") as Record<string, unknown>;
  if (
    !bucket ||
    typeof account.client_email !== "string" ||
    typeof account.private_key !== "string"
  ) {
    throw failure();
  }
  const email = account.client_email;
  const pem = account.private_key;
  let signingKey: Promise<CryptoKey> | undefined;
  const rsaSign = async (value: string): Promise<Uint8Array> => {
    signingKey ??= crypto.subtle.importKey(
      "pkcs8",
      Uint8Array.from(
        atob(pem.replace(/-----BEGIN PRIVATE KEY-----|-----END PRIVATE KEY-----|\s/g, "")),
        (character) => character.charCodeAt(0),
      ),
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["sign"],
    );
    return new Uint8Array(
      await crypto.subtle.sign(
        "RSASSA-PKCS1-v1_5",
        await signingKey,
        new TextEncoder().encode(value),
      ),
    );
  };
  let cachedToken: { value: string; expiresAt: number } | undefined;
  let pendingToken: Promise<string> | undefined;
  const accessToken = async (signal?: AbortSignal): Promise<string> => {
    signal?.throwIfAborted();
    if (cachedToken && Date.now() < cachedToken.expiresAt - 60000) return cachedToken.value;
    pendingToken ??= (async () => {
      const issued = Math.floor(Date.now() / 1000);
      const header = base64Url(
        new TextEncoder().encode(JSON.stringify({ alg: "RS256", typ: "JWT" })),
      );
      const claims = base64Url(
        new TextEncoder().encode(
          JSON.stringify({
            iss: email,
            scope: "https://www.googleapis.com/auth/devstorage.read_write",
            aud: "https://oauth2.googleapis.com/token",
            iat: issued,
            exp: issued + 3600,
          }),
        ),
      );
      const unsigned = `${header}.${claims}`;
      const assertion = `${unsigned}.${base64Url(await rsaSign(unsigned))}`;
      const response = await check(
        await fetchImpl("https://oauth2.googleapis.com/token", {
          // This token exchange is shared; one caller must not cancel its peers.
          signal: AbortSignal.timeout(120000),
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
            assertion,
          }),
        }),
      );
      const token = (await response.json()) as { access_token?: string; expires_in?: number };
      if (
        !token.access_token ||
        !Number.isFinite(token.expires_in) ||
        (token.expires_in ?? 0) <= 0
      ) {
        throw failure();
      }
      cachedToken = {
        value: token.access_token,
        expiresAt: Date.now() + (token.expires_in ?? 0) * 1000,
      };
      return token.access_token;
    })().finally(() => {
      pendingToken = undefined;
    });
    return waiting(pendingToken, signal);
  };
  const api = `https://storage.googleapis.com/storage/v1/b/${encode(bucket)}/o`;
  const request = async (
    target: string | URL,
    init: RequestInit,
    signal?: AbortSignal,
  ): Promise<Response> => {
    signal?.throwIfAborted();
    const headers = new Headers(init.headers);
    headers.set("Authorization", `Bearer ${await accessToken(signal)}`);
    signal?.throwIfAborted();
    return check(await fetchImpl(target, { ...init, headers, signal }));
  };
  const presign = async (
    method: "GET" | "PUT",
    key: string,
    expiresInSeconds: number,
    signal?: AbortSignal,
  ): Promise<string> => {
    signal?.throwIfAborted();
    const timestamp = new Date().toISOString().replace(/[:-]|\.\d{3}/g, "");
    const scope = `${timestamp.slice(0, 8)}/auto/storage/goog4_request`;
    const pairs = [
      ["X-Goog-Algorithm", "GOOG4-RSA-SHA256"],
      ["X-Goog-Credential", `${email}/${scope}`],
      ["X-Goog-Date", timestamp],
      ["X-Goog-Expires", String(expiresInSeconds)],
      ["X-Goog-SignedHeaders", "host"],
    ];
    const query = pairs
      .map(([key, value]) => `${encode(key)}=${encode(value)}`)
      .sort()
      .join("&");
    const canonicalPath = `/${encode(bucket)}/${path(key)}`;
    const canonical = `${method}\n${canonicalPath}\n${query}\nhost:storage.googleapis.com\n\nhost\nUNSIGNED-PAYLOAD`;
    const signature = await rsaSign(
      `GOOG4-RSA-SHA256\n${timestamp}\n${scope}\n${await sha256(canonical)}`,
    );
    signal?.throwIfAborted();
    const hex = Array.from(signature, (byte) => byte.toString(16).padStart(2, "0")).join("");
    return `https://storage.googleapis.com${canonicalPath}?${query}&X-Goog-Signature=${hex}`;
  };
  return {
    sign: (key, expiresInSeconds, signal) => presign("GET", key, expiresInSeconds, signal),
    signUpload: (key, expiresInSeconds, signal) => presign("PUT", key, expiresInSeconds, signal),
    async get(key, maxBytes, signal) {
      const transfer = transferSignal(signal);
      const response = await request(
        `${api}/${encode(key)}?alt=media`,
        { method: "GET" },
        transfer.signal,
      );
      return readBoundedBody(response, maxBytes, signal, transfer.controller);
    },
    async put(key, content, metadata, signal) {
      const start = new URL(
        `https://storage.googleapis.com/upload/storage/v1/b/${encode(bucket)}/o`,
      );
      start.searchParams.set("uploadType", "resumable");
      const response = await request(
        start,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json; charset=utf-8",
            "X-Upload-Content-Type": metadata["Content-Type"] || "application/octet-stream",
            "X-Upload-Content-Length": String(content.byteLength),
          },
          body: JSON.stringify({
            name: key,
            contentType: metadata["Content-Type"],
            cacheControl: metadata["Cache-Control"],
            contentDisposition: metadata["Content-Disposition"],
          }),
        },
        signal,
      );
      const location = response.headers.get("location");
      await response.body?.cancel();
      if (!location) throw failure();
      const uploadUrl = new URL(location);
      if (
        uploadUrl.protocol !== "https:" ||
        uploadUrl.hostname !== "storage.googleapis.com" ||
        uploadUrl.username ||
        uploadUrl.password
      )
        throw failure();
      const uploaded = await request(
        location,
        { method: "PUT", body: content as BodyInit },
        signal,
      );
      await uploaded.body?.cancel();
      signal?.throwIfAborted();
    },
    async head(key, signal) {
      const response = await request(
        `${api}/${encode(key)}?fields=updated`,
        { method: "GET" },
        signal,
      );
      const object = (await response.json()) as { updated?: string };
      signal?.throwIfAborted();
      return { key, lastModified: checkedDate(object.updated) };
    },
    async *list(prefix, signal) {
      let cursor: string | undefined;
      do {
        const target = new URL(api);
        target.searchParams.set("prefix", prefix);
        target.searchParams.set("fields", "items(name,updated),nextPageToken");
        if (cursor) target.searchParams.set("pageToken", cursor);
        const response = await request(target, { method: "GET" }, signal);
        const page = (await response.json()) as {
          items?: { name: string; updated: string }[];
          nextPageToken?: string;
        };
        signal?.throwIfAborted();
        for (const item of page.items ?? []) {
          yield { key: item.name, lastModified: checkedDate(item.updated) };
        }
        if (page.nextPageToken && page.nextPageToken === cursor) throw failure();
        cursor = page.nextPageToken;
      } while (cursor);
    },
    async delete(key, signal) {
      const response = await request(`${api}/${encode(key)}`, { method: "DELETE" }, signal);
      await response.body?.cancel();
    },
  };
}

export function createStorage(
  config: Config,
  fetchImpl: typeof fetch = fetch,
  resolveCredentials?: AwsCredentialsResolver,
): ObjectStore {
  try {
    const provider = config.ODOO_EXPORT_PROVIDER?.toLowerCase();
    if (!config.ODOO_EXPORT_BUCKET) throw failure();
    if (provider === "r2" || provider === "s3")
      return s3Storage(config, fetchImpl, resolveCredentials);
    if (provider === "gcs") return gcsStorage(config, fetchImpl);
    throw failure();
  } catch {
    throw failure("Private export storage is not configured correctly");
  }
}

export interface R2BucketLike {
  put(
    key: string,
    value: Uint8Array,
    options: {
      httpMetadata: { contentType?: string; cacheControl?: string; contentDisposition?: string };
    },
  ): Promise<unknown>;
  head(key: string): Promise<{ key: string; uploaded: Date } | null>;
  get(key: string): Promise<{ size: number; body: ReadableStream<Uint8Array> } | null>;
  list(options: { prefix: string; cursor?: string }): Promise<{
    objects: { key: string; uploaded: Date }[];
    truncated: boolean;
    cursor?: string;
  }>;
  delete(key: string): Promise<void>;
}

export function createR2Storage(
  bucket: R2BucketLike,
  signer: Pick<ObjectStore, "sign" | "signUpload"> | ObjectStore["sign"],
): ObjectStore {
  const signed = async (
    operation: ObjectStore["sign"] | undefined,
    key: string,
    expires: number,
    signal?: AbortSignal,
  ): Promise<string> => {
    signal?.throwIfAborted();
    if (!operation) throw failure();
    const result = await operation(key, expires, signal);
    signal?.throwIfAborted();
    return result;
  };
  return {
    sign: (key, expires, signal) =>
      signed(
        typeof signer === "function" ? signer : signer.sign.bind(signer),
        key,
        expires,
        signal,
      ),
    // A bare GET signer cannot authorize uploads; the Worker passes a full S3 signer.
    signUpload: (key, expires, signal) =>
      signed(
        typeof signer === "function" ? undefined : signer.signUpload.bind(signer),
        key,
        expires,
        signal,
      ),
    async get(key, maxBytes, signal) {
      signal?.throwIfAborted();
      const object = await bucket.get(key);
      if (!object) throw missing();
      return readBoundedBody(
        new Response(object.body, { headers: { "Content-Length": String(object.size) } }),
        maxBytes,
        signal,
      );
    },
    async put(key, content, metadata, signal) {
      signal?.throwIfAborted();
      // R2 binding operations cannot be interrupted. Await settlement before
      // reporting cancellation so artifact rollback cannot race a late upload.
      await bucket.put(key, content, {
        httpMetadata: {
          contentType: metadata["Content-Type"],
          cacheControl: metadata["Cache-Control"],
          contentDisposition: metadata["Content-Disposition"],
        },
      });
      signal?.throwIfAborted();
    },
    async head(key, signal): Promise<StoredObject> {
      signal?.throwIfAborted();
      const object = await bucket.head(key);
      signal?.throwIfAborted();
      if (!object) throw missing();
      return { key, lastModified: object.uploaded };
    },
    async *list(prefix, signal) {
      let cursor: string | undefined;
      do {
        signal?.throwIfAborted();
        const result = await bucket.list({ prefix, ...(cursor ? { cursor } : {}) });
        signal?.throwIfAborted();
        for (const object of result.objects)
          yield { key: object.key, lastModified: object.uploaded };
        cursor = nextCursor(result.truncated, result.cursor, cursor);
      } while (cursor);
    },
    async delete(key, signal) {
      signal?.throwIfAborted();
      await bucket.delete(key);
      signal?.throwIfAborted();
    },
  };
}
