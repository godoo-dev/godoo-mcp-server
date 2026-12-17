import { PublicError } from "./errors.ts";
import { createStorage } from "./storage.ts";
import type { Config, ObjectStore, Runtime } from "./types.ts";

export const MAX_ARTIFACT_BYTES = 100 * 1024 * 1024;
export const WORKER_ATTACHMENT_MAX_BYTES = 25 * 1024 * 1024;
const MANAGED_KEY = /^exports\/v1\/([1-9][0-9]*)\/[0-9a-f]{32}\.(?:json|bin)$/;
export const UPLOAD_KEY = /^uploads\/v1\/([1-9][0-9]*)\/[0-9a-f]{64}\.bin$/;

/** `ODOO_EXPORT_PROVIDER=inline`: the operator's gateway, not object storage, takes large results. */
export function inlineDelivery(config: Config): boolean {
  return config.ODOO_EXPORT_PROVIDER?.trim().toLowerCase() === "inline";
}

/** A tool result whose bytes travel once, as an MCP embedded resource beside the receipt. */
export class InlineResource {
  constructor(
    readonly receipt: Record<string, unknown>,
    readonly resource: { uri: string; mimeType: string; blob: string },
  ) {}
}

function exportError(message: string): PublicError {
  return new PublicError(message, "export_failed");
}

function settings(runtime: Runtime): { ttl: number; grace: number; retention: number } {
  const integer = (value: string | undefined, fallback: number): number => {
    if (value === undefined) return fallback;
    if (!/^[+-]?\d+$/.test(value.trim())) throw new Error("Invalid duration");
    return Number(value);
  };
  const ttl = integer(runtime.config.ODOO_EXPORT_URL_TTL_MINUTES, 60);
  const grace = integer(runtime.config.ODOO_EXPORT_CLEANUP_GRACE_MINUTES, 30);
  const retention = (ttl + grace) * 60;
  if (
    !Number.isSafeInteger(ttl) ||
    ttl < 1 ||
    ttl > 10080 ||
    !Number.isSafeInteger(grace) ||
    grace < 0 ||
    !Number.isSafeInteger(retention) ||
    !Number.isFinite(new Date(now(runtime).getTime() + retention * 1000).getTime())
  ) {
    throw new Error("Invalid duration");
  }
  return { ttl: ttl * 60, grace: grace * 60, retention };
}

function positiveInteger(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  if (!/^\+?\d+$/.test(value.trim())) throw new Error("Invalid integer");
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 1) throw new Error("Invalid integer");
  return number;
}

/** Bytes an attachment may have in either direction; never above the artifact limit. */
export function attachmentMaxBytes(runtime: Runtime): number {
  try {
    const configured = positiveInteger(runtime.config.ODOO_ATTACHMENT_MAX_BYTES);
    return Math.min(
      configured ?? runtime.attachmentMaxBytesDefault ?? MAX_ARTIFACT_BYTES,
      MAX_ARTIFACT_BYTES,
    );
  } catch {
    throw exportError("Attachment size limit is not configured correctly");
  }
}

function uploadTtlSeconds(runtime: Runtime): number {
  const minutes = positiveInteger(runtime.config.ODOO_UPLOAD_URL_TTL_MINUTES) ?? 15;
  if (minutes > 60) throw new Error("Invalid duration");
  return minutes * 60;
}

function now(runtime: Runtime): Date {
  return runtime.now?.() ?? new Date();
}

function storage(runtime: Runtime): ObjectStore {
  return runtime.storage ?? createStorage(runtime.config, runtime.fetch);
}

function httpsUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "https:" && Boolean(url.hostname) && !url.username && !url.password;
  } catch {
    return false;
  }
}

async function rollback(
  store: ObjectStore,
  key: string,
  runtime: Runtime,
  event = "export_object_cleanup_failed",
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cleanup = new AbortController();
  try {
    await Promise.race([
      store.delete(key, cleanup.signal),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          cleanup.abort();
          reject(new Error("Cleanup timed out"));
        }, 5000);
      }),
    ]);
  } catch {
    runtime.log?.({ event });
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export interface ArtifactOptions {
  source: Record<string, unknown>;
  mimetype?: string;
  filename?: string;
}

export async function deliverArtifact(
  content: Uint8Array,
  options: ArtifactOptions,
  runtime: Runtime,
): Promise<Record<string, unknown>> {
  if (content.byteLength > MAX_ARTIFACT_BYTES) {
    throw exportError("Content exceeds the 100 MiB artifact size limit");
  }
  let store: ObjectStore;
  let timing: ReturnType<typeof settings>;
  try {
    timing = settings(runtime);
    store = storage(runtime);
  } catch {
    throw exportError("Private export storage is not configured correctly");
  }
  const artifactId = crypto.randomUUID().replaceAll("-", "");
  const key = `exports/v1/${timing.retention}/${artifactId}.${options.filename === undefined ? "json" : "bin"}`;
  const expiresAt = new Date(Math.floor(now(runtime).getTime() / 1000) * 1000 + timing.ttl * 1000);
  try {
    runtime.signal?.throwIfAborted();
    // Sign first: provider upload time plus retention can never precede URL expiry plus grace.
    const url = await store.sign(key, timing.ttl, runtime.signal);
    runtime.signal?.throwIfAborted();
    if (!httpsUrl(url)) throw new Error("Invalid signed URL");
    const metadata: Record<string, string> = {
      "Content-Type": options.mimetype ?? "application/json",
      "Cache-Control": "no-store",
    };
    if (options.filename !== undefined) {
      const filename = encodeURIComponent(options.filename).replace(
        /[!'()*]/g,
        (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
      );
      metadata["Content-Disposition"] = `attachment; filename*=UTF-8''${filename}`;
    }
    await store.put(key, content, metadata, runtime.signal);
    runtime.signal?.throwIfAborted();
    const uploaded = await store.head(key, runtime.signal);
    runtime.signal?.throwIfAborted();
    if (now(runtime) >= expiresAt || !Number.isFinite(uploaded.lastModified.getTime())) {
      throw new Error("Expired or invalid artifact");
    }
    const sha256 = await sha256Hex(content);
    runtime.signal?.throwIfAborted();
    return {
      delivery: "artifact",
      artifact_id: artifactId,
      download_url: url,
      expires_at: expiresAt.toISOString(),
      expires_in_seconds: timing.ttl,
      size_bytes: content.byteLength,
      sha256,
      retention_seconds: timing.retention,
      cleanup_grace_seconds: timing.grace,
      delete_after: new Date(
        uploaded.lastModified.getTime() + timing.retention * 1000,
      ).toISOString(),
      source: options.source,
    };
  } catch {
    // A failed reply can follow a committed upload; delete only this invocation's random key.
    await rollback(store, key, runtime);
    throw exportError("Private export delivery failed");
  }
}

export interface RecordDeliveryOptions {
  maxReturnBytes?: number | null;
  model: string;
  tool: string;
  rowCount: number;
}

export async function deliverRecordResult(
  result: Record<string, unknown>,
  options: RecordDeliveryOptions,
  runtime: Runtime,
): Promise<Record<string, unknown>> {
  runtime.signal?.throwIfAborted();
  const bound = options.maxReturnBytes === undefined ? 500 : options.maxReturnBytes;
  const inline = inlineDelivery(runtime.config);
  if (bound === null && !inline) return result;
  if (bound !== null && (!Number.isSafeInteger(bound) || bound < 0)) {
    throw new PublicError("max_return_bytes must be a nonnegative integer or null");
  }
  let content: Uint8Array;
  try {
    content = new TextEncoder().encode(JSON.stringify(result));
  } catch {
    throw exportError("Private export delivery failed");
  }
  if (inline) {
    const limit = attachmentMaxBytes(runtime);
    if (content.byteLength > limit) {
      throw exportError(`Result exceeds the ${limit} byte inline delivery limit`);
    }
    return result;
  }
  if (bound === null || content.byteLength <= bound) return result;
  const receipt = await deliverArtifact(
    content,
    { source: { tool: options.tool, model: options.model } },
    runtime,
  );
  const properties = Object.fromEntries(
    Object.keys(result).map((name) => [
      name,
      { type: name === "records" ? "array" : name === "count" ? "integer" : "object" },
    ]),
  );
  return {
    ...receipt,
    format: "json",
    encoding: "utf-8",
    schema: { type: "object", properties },
    row_count: options.rowCount,
  };
}

/** Fail before any Odoo RPC when managed delivery cannot work. */
export function requireManagedStorage(runtime: Runtime): void {
  try {
    settings(runtime);
    storage(runtime);
  } catch {
    throw exportError("Private export storage is not configured correctly");
  }
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function sha256Hex(content: Uint8Array): Promise<string> {
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", content as BufferSource)));
}

/** Issue a short-lived presigned PUT for a random managed staging key. */
export async function prepareUpload(runtime: Runtime): Promise<Record<string, unknown>> {
  let store: ObjectStore;
  let ttl: number;
  let retention: number;
  let maxBytes: number;
  try {
    const timing = settings(runtime);
    ttl = uploadTtlSeconds(runtime);
    retention = ttl + timing.grace;
    maxBytes = attachmentMaxBytes(runtime);
    store = storage(runtime);
  } catch {
    throw exportError("Private upload storage is not configured correctly");
  }
  const key = `uploads/v1/${retention}/${hex(crypto.getRandomValues(new Uint8Array(32)))}.bin`;
  const expiresAt = new Date(Math.floor(now(runtime).getTime() / 1000) * 1000 + ttl * 1000);
  let url: string;
  try {
    url = await store.signUpload(key, ttl, runtime.signal);
  } catch {
    throw exportError("Private upload URL could not be issued");
  }
  if (!httpsUrl(url)) throw exportError("Private upload URL could not be issued");
  return {
    upload_url: url,
    upload_key: key,
    expires_at: expiresAt.toISOString(),
    expires_in_seconds: ttl,
    max_bytes: maxBytes,
  };
}

function managedUploadKey(key: string): string {
  if (!UPLOAD_KEY.test(key)) {
    throw new PublicError("upload_key is not a managed upload key", "invalid_arguments");
  }
  return key;
}

/** Read a staged upload. The object stays until the attachment exists, so callers may retry. */
export async function readUpload(
  runtime: Runtime,
  key: string,
  maxBytes: number,
): Promise<Uint8Array> {
  managedUploadKey(key);
  let store: ObjectStore;
  try {
    store = storage(runtime);
  } catch {
    throw exportError("Private upload storage is not configured correctly");
  }
  try {
    return await store.get(key, maxBytes, runtime.signal);
  } catch (error) {
    if (error instanceof PublicError && error.category !== "export_failed") throw error;
    if (error instanceof Error && error.name === "NotFoundError") {
      throw new PublicError("Managed upload was not found or has expired", "upload_not_found");
    }
    runtime.signal?.throwIfAborted();
    throw exportError("Private upload storage read failed");
  }
}

/** Best-effort removal after the attachment was created; expiry sweeps any leftover. */
export async function deleteUpload(runtime: Runtime, key: string): Promise<void> {
  managedUploadKey(key);
  let store: ObjectStore;
  try {
    store = storage(runtime);
  } catch {
    runtime.log?.({ event: "upload_object_cleanup_failed" });
    return;
  }
  await rollback(store, key, runtime, "upload_object_cleanup_failed");
}

export async function cleanupExpired(runtime: Runtime): Promise<number> {
  if (inlineDelivery(runtime.config)) return 0;
  const store = storage(runtime);
  let deleted = 0;
  deleted += await sweep(store, runtime, "exports/v1/", MANAGED_KEY);
  deleted += await sweep(store, runtime, "uploads/v1/", UPLOAD_KEY);
  return deleted;
}

async function sweep(
  store: ObjectStore,
  runtime: Runtime,
  prefix: string,
  pattern: RegExp,
): Promise<number> {
  const cutoff = now(runtime).getTime();
  let deleted = 0;
  for await (const object of store.list(prefix, runtime.signal)) {
    runtime.signal?.throwIfAborted();
    const match = pattern.exec(object.key);
    if (!match) continue;
    const duration = Number(match[1]);
    const deadline = object.lastModified.getTime() + duration * 1000;
    if (!Number.isSafeInteger(duration) || !Number.isFinite(deadline) || deadline > cutoff)
      continue;
    try {
      await store.delete(object.key, runtime.signal);
      deleted += 1;
    } catch (error) {
      if (error instanceof Error && error.name === "NotFoundError") continue;
      runtime.log?.({
        event:
          prefix === "uploads/v1/"
            ? "upload_object_cleanup_failed"
            : "export_object_cleanup_failed",
      });
    }
  }
  return deleted;
}
