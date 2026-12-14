import type { Domain, OdooClient } from "@godoo-dev/client";
import { attachmentMaxBytes } from "./artifacts.js";
import { PublicError } from "./errors.js";
import type { Credentials, Operation, Runtime } from "./types.js";

export type WebdavMode = "ro" | "rw";

const MODEL_RE = /^[a-z0-9_]+(?:\.[a-z0-9_]+)*$/;
const ID_RE = /^[1-9][0-9]*$/;
const RANGE_RE = /^bytes=(\d*)-(\d*)$/;
// biome-ignore lint/suspicious/noControlCharactersInRegex: strip XML 1.0 illegal control characters
const XML_CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

const RO_ALLOW = "OPTIONS, PROPFIND, GET, HEAD";
const RW_DETACHED_ALLOW = "OPTIONS, PROPFIND, GET, HEAD, PUT, DELETE, MOVE";
const RW_CHATTER_FILE_ALLOW = "OPTIONS, PROPFIND, GET, HEAD, DELETE";
const RW_CHATTER_DIR_ALLOW = "OPTIONS, PROPFIND";
const MUTATING_METHODS = new Set([
  "PUT",
  "DELETE",
  "MOVE",
  "MKCOL",
  "COPY",
  "PROPPATCH",
  "LOCK",
  "UNLOCK",
]);

const ATTACHMENT_FIELDS = [
  "id",
  "name",
  "mimetype",
  "file_size",
  "create_date",
  "write_date",
  "checksum",
] as const;

interface AttachmentRecord {
  id: number;
  name?: string | false;
  mimetype?: string | false;
  file_size?: number | false;
  create_date?: string | false;
  write_date?: string | false;
  checksum?: string | false;
}

interface MailMessageRecord {
  id: number;
  date?: string | false;
  attachment_ids?: number[];
}

interface DavFileEntry {
  readonly id: number;
  readonly displayName: string;
  readonly rawName: string;
  readonly mimetype: string;
  readonly fileSize: number;
  readonly createDate: Date | null;
  readonly writeDate: Date | null;
  readonly etag: string;
}

interface ChatterDirEntry {
  readonly dirName: string;
  readonly messageId: number;
  readonly date: Date | null;
  readonly files: readonly DavFileEntry[];
  readonly byName: ReadonlyMap<string, DavFileEntry>;
}

interface RecordNamespace {
  readonly model: string;
  readonly id: number;
  readonly detached: readonly DavFileEntry[];
  readonly detachedByName: ReadonlyMap<string, DavFileEntry>;
  readonly detachedBaseNames: ReadonlySet<string>;
  readonly chatterDirs: readonly ChatterDirEntry[];
  readonly chatterByName: ReadonlyMap<string, ChatterDirEntry>;
}

type ParsedPath =
  | {
      readonly ok: true;
      readonly kind: "root";
      readonly model: string;
      readonly id: number;
      readonly trailingSlash: boolean;
    }
  | {
      readonly ok: true;
      readonly kind: "entry";
      readonly model: string;
      readonly id: number;
      readonly name: string;
      readonly trailingSlash: boolean;
    }
  | {
      readonly ok: true;
      readonly kind: "chatter_file";
      readonly model: string;
      readonly id: number;
      readonly dir: string;
      readonly name: string;
      readonly trailingSlash: boolean;
    }
  | { readonly ok: false; readonly status: 400 | 404; readonly message: string };

interface DavPropItem {
  readonly href: string;
  readonly isCollection: boolean;
  readonly size?: number;
  readonly contentType?: string;
  readonly lastModified?: Date | null;
  readonly creationDate?: Date | null;
  readonly etag?: string;
}

export type WithOperationFn = <T>(
  request: Request,
  runtime: Runtime,
  creds: Credentials,
  callback: (operation: Operation) => Promise<T>,
  ledgerResult?: boolean,
) => Promise<T>;

function baseHeaders(extra?: Record<string, string>): Record<string, string> {
  return {
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    ...extra,
  };
}

function textResponse(status: number, body: string | null, extra?: Record<string, string>) {
  return new Response(body, {
    status,
    headers: baseHeaders({ "Content-Type": "text/plain; charset=utf-8", ...extra }),
  });
}

export function resolveWebdavMode(
  request: Request,
  runtime: Runtime,
): { mode: WebdavMode } | { error: Response } {
  const serverRaw = (runtime.config.ODOO_WEBDAV_MODE ?? "").trim().toLowerCase();
  if (serverRaw !== "" && serverRaw !== "ro" && serverRaw !== "header" && serverRaw !== "rw") {
    return { error: textResponse(503, "WebDAV mode is not configured correctly") };
  }
  const headerRaw = (request.headers.get("x-odoo-webdav-mode") ?? "").trim().toLowerCase();
  if (headerRaw !== "" && headerRaw !== "ro" && headerRaw !== "rw") {
    return { error: textResponse(400, "Invalid X-Odoo-Webdav-Mode header") };
  }
  if (serverRaw === "" || serverRaw === "ro") return { mode: "ro" };
  if (serverRaw === "header") return { mode: headerRaw === "rw" ? "rw" : "ro" };
  return { mode: headerRaw === "ro" ? "ro" : "rw" };
}

function extractRawPathname(rawUrl: string): string {
  const schemeIdx = rawUrl.indexOf("://");
  const afterScheme = schemeIdx === -1 ? rawUrl : rawUrl.slice(schemeIdx + 3);
  const slashIdx = schemeIdx === -1 ? 0 : afterScheme.indexOf("/");
  if (slashIdx === -1) return "/";
  const pathAndQuery = afterScheme.slice(slashIdx);
  const qIdx = pathAndQuery.indexOf("?");
  const hIdx = pathAndQuery.indexOf("#");
  const endIdx = Math.min(
    qIdx === -1 ? pathAndQuery.length : qIdx,
    hIdx === -1 ? pathAndQuery.length : hIdx,
  );
  return pathAndQuery.slice(0, endIdx);
}

function decodeSegment(raw: string): string | null {
  if (!raw || raw.includes("\\") || raw.includes("\0")) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return null;
  }
  if (
    !decoded ||
    decoded === "." ||
    decoded === ".." ||
    decoded.includes("/") ||
    decoded.includes("\\") ||
    decoded.includes("\0")
  ) {
    return null;
  }
  return decoded;
}

export function parseWebdavPathname(rawPathname: string): ParsedPath {
  if (rawPathname === "/webdav" || rawPathname === "/webdav/") {
    return { ok: false, status: 404, message: "Record path /webdav/<model>/<id>/ is required" };
  }
  if (!rawPathname.startsWith("/webdav/")) {
    return { ok: false, status: 404, message: "Not Found" };
  }
  const rest = rawPathname.slice("/webdav/".length);
  const trailingSlash = rest.endsWith("/");
  const trimmed = trailingSlash ? rest.slice(0, -1) : rest;
  const rawSegments = trimmed.split("/");
  if (rawSegments.some((segment) => decodeSegment(segment) === null)) {
    return { ok: false, status: 400, message: "Invalid WebDAV path segment" };
  }
  if (rawSegments.length < 2) {
    return { ok: false, status: 404, message: "Record path /webdav/<model>/<id>/ is required" };
  }
  if (rawSegments.length > 4) {
    return { ok: false, status: 404, message: "Not Found" };
  }
  const model = decodeSegment(rawSegments[0]);
  const idRaw = decodeSegment(rawSegments[1]);
  if (!model || !MODEL_RE.test(model) || !idRaw || !ID_RE.test(idRaw)) {
    return { ok: false, status: 404, message: "Invalid model or record ID" };
  }
  const id = Number(idRaw);
  if (!Number.isSafeInteger(id)) {
    return { ok: false, status: 404, message: "Invalid record ID" };
  }
  if (rawSegments.length === 2) {
    return { ok: true, kind: "root", model, id, trailingSlash };
  }
  const first = decodeSegment(rawSegments[2]);
  if (!first) return { ok: false, status: 400, message: "Invalid WebDAV path segment" };
  if (rawSegments.length === 3) {
    return { ok: true, kind: "entry", model, id, name: first, trailingSlash };
  }
  const second = decodeSegment(rawSegments[3]);
  if (!second) return { ok: false, status: 400, message: "Invalid WebDAV path segment" };
  return { ok: true, kind: "chatter_file", model, id, dir: first, name: second, trailingSlash };
}

function parseOdooUtcDate(value?: string | false): Date | null {
  if (!value) return null;
  const normalized = value.includes("T") ? value : value.replace(" ", "T");
  const iso = normalized.endsWith("Z") ? normalized : `${normalized}Z`;
  const parsed = new Date(iso);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function utcDatePrefix(date: Date | null): string {
  return date ? date.toISOString().slice(0, 10) : "0000-00-00";
}

function sanitizeFilename(rawName: string | false | undefined, id: number): string {
  const cleaned = (rawName || "").replace(XML_CONTROL_RE, "").replace(/[/\\]/g, "_").trim();
  if (!cleaned || cleaned === "." || cleaned === "..") return `attachment-${id}`;
  return cleaned;
}

function disambiguateName(baseName: string, id: number): string {
  const dotIdx = baseName.lastIndexOf(".");
  if (dotIdx > 0 && dotIdx < baseName.length - 1) {
    return `${baseName.slice(0, dotIdx)} (${id})${baseName.slice(dotIdx)}`;
  }
  return `${baseName} (${id})`;
}

function toDavFile(record: AttachmentRecord, displayName: string): DavFileEntry {
  const createDate = parseOdooUtcDate(record.create_date);
  const writeDate = parseOdooUtcDate(record.write_date) ?? createDate;
  const fileSize =
    typeof record.file_size === "number" && record.file_size >= 0 ? record.file_size : 0;
  const etagToken =
    typeof record.checksum === "string" && record.checksum
      ? record.checksum
      : `${record.id}-${writeDate?.getTime() ?? 0}-${fileSize}`;
  return {
    id: record.id,
    displayName,
    rawName: typeof record.name === "string" ? record.name : displayName,
    mimetype:
      typeof record.mimetype === "string" && record.mimetype
        ? record.mimetype
        : "application/octet-stream",
    fileSize,
    createDate,
    writeDate,
    etag: `"${etagToken.replace(/"/g, "")}"`,
  };
}

function allocateNames(
  records: readonly AttachmentRecord[],
  reserved: Set<string>,
): DavFileEntry[] {
  const sorted = [...records].sort((a, b) => a.id - b.id);
  const sanitized = sorted.map((record) => ({
    record,
    baseName: sanitizeFilename(record.name, record.id),
  }));
  const counts = new Map<string, number>();
  for (const item of sanitized) {
    counts.set(item.baseName, (counts.get(item.baseName) ?? 0) + 1);
  }
  const assigned = new Map<number, string>();
  for (const item of sanitized) {
    if (counts.get(item.baseName) === 1 && !reserved.has(item.baseName)) {
      assigned.set(item.record.id, item.baseName);
      reserved.add(item.baseName);
    }
  }
  for (const item of sanitized) {
    if (assigned.has(item.record.id)) continue;
    let candidate = disambiguateName(item.baseName, item.record.id);
    while (reserved.has(candidate)) {
      candidate = `${candidate} (${item.record.id})`;
    }
    assigned.set(item.record.id, candidate);
    reserved.add(candidate);
  }
  return sorted.map((record) =>
    toDavFile(record, assigned.get(record.id) ?? `attachment-${record.id}`),
  );
}

async function fetchMissingMessageAttachments(
  client: OdooClient,
  messages: readonly MailMessageRecord[],
  known: Map<number, AttachmentRecord>,
): Promise<void> {
  const missing = new Set<number>();
  for (const message of messages) {
    for (const attId of message.attachment_ids ?? []) {
      if (!known.has(attId)) missing.add(attId);
    }
  }
  if (!missing.size) return;
  const extra = await client.searchRead<AttachmentRecord>(
    "ir.attachment",
    [
      ["id", "in", [...missing]],
      ["res_field", "=", false],
      ["type", "=", "binary"],
    ] as Domain,
    { fields: [...ATTACHMENT_FIELDS], order: "id asc" },
  );
  for (const record of extra) known.set(record.id, record);
}

async function loadRecordNamespace(
  client: OdooClient,
  model: string,
  id: number,
): Promise<RecordNamespace | null> {
  const existing = await client.read<{ id: number }>(model, [id], ["id"]);
  if (!existing.length) return null;

  const messages = await client.searchRead<MailMessageRecord>(
    "mail.message",
    [
      ["model", "=", model],
      ["res_id", "=", id],
      ["attachment_ids", "!=", false],
    ] as Domain,
    { fields: ["id", "date", "attachment_ids"], order: "date asc, id asc" },
  );

  const recordAttachments = await client.searchRead<AttachmentRecord>(
    "ir.attachment",
    [
      ["res_model", "=", model],
      ["res_id", "=", id],
      ["res_field", "=", false],
      ["type", "=", "binary"],
    ] as Domain,
    { fields: [...ATTACHMENT_FIELDS], order: "id asc" },
  );

  const byId = new Map<number, AttachmentRecord>();
  for (const record of recordAttachments) byId.set(record.id, record);
  await fetchMissingMessageAttachments(client, messages, byId);

  const chatterAttachmentIds = new Set<number>();
  const chatterDirs: ChatterDirEntry[] = [];
  const chatterByName = new Map<string, ChatterDirEntry>();
  const rootReserved = new Set<string>();

  for (const message of messages) {
    const linked: AttachmentRecord[] = [];
    for (const attId of message.attachment_ids ?? []) {
      const record = byId.get(attId);
      if (record) {
        linked.push(record);
        chatterAttachmentIds.add(attId);
      }
    }
    if (!linked.length) continue;
    const date = parseOdooUtcDate(message.date);
    const dirName = `${utcDatePrefix(date)}-${message.id}`;
    const files = allocateNames(linked, new Set<string>());
    const entry: ChatterDirEntry = {
      dirName,
      messageId: message.id,
      date,
      files,
      byName: new Map(files.map((file) => [file.displayName, file])),
    };
    chatterDirs.push(entry);
    chatterByName.set(dirName, entry);
    rootReserved.add(dirName);
  }

  const detachedRaw = recordAttachments.filter((record) => !chatterAttachmentIds.has(record.id));
  const detachedBaseNames = new Set(
    detachedRaw.map((record) => sanitizeFilename(record.name, record.id)),
  );
  const detached = allocateNames(detachedRaw, rootReserved);
  const detachedByName = new Map(detached.map((file) => [file.displayName, file]));

  return { model, id, detached, detachedByName, detachedBaseNames, chatterDirs, chatterByName };
}

function escapeXml(value: string): string {
  return value
    .replace(XML_CONTROL_RE, "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&apos;");
}

function encodeHref(segments: readonly string[], isCollection: boolean): string {
  const path = `/${segments.map((segment) => encodeURIComponent(segment)).join("/")}`;
  return isCollection ? `${path}/` : path;
}

function formatPropItem(item: DavPropItem): string {
  const props: string[] = [
    item.isCollection ? "<D:resourcetype><D:collection/></D:resourcetype>" : "<D:resourcetype/>",
  ];
  if (!item.isCollection && item.size !== undefined) {
    props.push(`<D:getcontentlength>${item.size}</D:getcontentlength>`);
  }
  if (!item.isCollection && item.contentType) {
    props.push(`<D:getcontenttype>${escapeXml(item.contentType)}</D:getcontenttype>`);
  }
  if (item.lastModified) {
    props.push(
      `<D:getlastmodified>${escapeXml(item.lastModified.toUTCString())}</D:getlastmodified>`,
    );
  }
  if (item.creationDate) {
    props.push(`<D:creationdate>${escapeXml(item.creationDate.toISOString())}</D:creationdate>`);
  }
  if (item.etag) {
    props.push(`<D:getetag>${escapeXml(item.etag)}</D:getetag>`);
  }
  return `<D:response><D:href>${escapeXml(item.href)}</D:href><D:propstat><D:prop>${props.join("")}</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`;
}

function propfindResponse(items: readonly DavPropItem[]): Response {
  const xml = `<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">${items.map(formatPropItem).join("")}</D:multistatus>`;
  return new Response(xml, {
    status: 207,
    headers: baseHeaders({ "Content-Type": "application/xml; charset=utf-8" }),
  });
}

function filePropItem(baseSegments: readonly string[], file: DavFileEntry): DavPropItem {
  return {
    href: encodeHref([...baseSegments, file.displayName], false),
    isCollection: false,
    size: file.fileSize,
    contentType: file.mimetype,
    lastModified: file.writeDate,
    creationDate: file.createDate,
    etag: file.etag,
  };
}

function latestTimestamp(ns: RecordNamespace): Date | null {
  let latest: Date | null = null;
  const consider = (date: Date | null) => {
    if (date && (!latest || date.getTime() > latest.getTime())) latest = date;
  };
  for (const file of ns.detached) consider(file.writeDate);
  for (const dir of ns.chatterDirs) {
    consider(dir.date);
    for (const file of dir.files) consider(file.writeDate);
  }
  return latest;
}

function parseDepth(request: Request): "0" | "1" | "invalid" | "infinity" {
  const raw = request.headers.get("depth")?.trim().toLowerCase();
  if (!raw || raw === "1") return "1";
  if (raw === "0") return "0";
  if (raw === "infinity") return "infinity";
  return "invalid";
}

function rootPropItems(ns: RecordNamespace, depth: "0" | "1"): DavPropItem[] {
  const rootSegments = ["webdav", ns.model, String(ns.id)];
  const items: DavPropItem[] = [
    {
      href: encodeHref(rootSegments, true),
      isCollection: true,
      lastModified: latestTimestamp(ns),
    },
  ];
  if (depth !== "1") return items;
  for (const dir of ns.chatterDirs) {
    items.push({
      href: encodeHref([...rootSegments, dir.dirName], true),
      isCollection: true,
      lastModified: dir.date,
      creationDate: dir.date,
    });
  }
  for (const file of ns.detached) items.push(filePropItem(rootSegments, file));
  return items;
}

function chatterDirPropItems(
  rootSegments: readonly string[],
  dir: ChatterDirEntry,
  depth: "0" | "1",
): DavPropItem[] {
  const dirSegments = [...rootSegments, dir.dirName];
  const items: DavPropItem[] = [
    {
      href: encodeHref(dirSegments, true),
      isCollection: true,
      lastModified: dir.date,
      creationDate: dir.date,
    },
  ];
  if (depth === "1") {
    for (const file of dir.files) items.push(filePropItem(dirSegments, file));
  }
  return items;
}

function handlePropfind(
  request: Request,
  path: Extract<ParsedPath, { ok: true }>,
  ns: RecordNamespace,
): Response {
  const depth = parseDepth(request);
  if (depth === "infinity") {
    return new Response(
      '<?xml version="1.0" encoding="utf-8"?><D:error xmlns:D="DAV:"><D:propfind-finite-depth/></D:error>',
      { status: 403, headers: baseHeaders({ "Content-Type": "application/xml; charset=utf-8" }) },
    );
  }
  if (depth === "invalid") return textResponse(400, "Invalid Depth header");

  const rootSegments = ["webdav", ns.model, String(ns.id)];
  if (path.kind === "root") return propfindResponse(rootPropItems(ns, depth));
  if (path.kind === "entry") {
    const chatterDir = ns.chatterByName.get(path.name);
    if (chatterDir) return propfindResponse(chatterDirPropItems(rootSegments, chatterDir, depth));
    const detached = ns.detachedByName.get(path.name);
    if (!detached || path.trailingSlash) return textResponse(404, "Not Found");
    return propfindResponse([filePropItem(rootSegments, detached)]);
  }
  const chatterDir = ns.chatterByName.get(path.dir);
  const file = chatterDir?.byName.get(path.name);
  if (!chatterDir || !file || path.trailingSlash) return textResponse(404, "Not Found");
  return propfindResponse([filePropItem([...rootSegments, chatterDir.dirName], file)]);
}

function resolveFileTarget(
  path: Extract<ParsedPath, { ok: true }>,
  ns: RecordNamespace,
):
  | { kind: "file"; file: DavFileEntry; chatter: boolean }
  | { kind: "collection" }
  | { kind: "missing" } {
  if (path.kind === "root") return { kind: "collection" };
  if (path.kind === "entry") {
    if (ns.chatterByName.has(path.name)) return { kind: "collection" };
    if (path.trailingSlash) return { kind: "missing" };
    const detached = ns.detachedByName.get(path.name);
    return detached ? { kind: "file", file: detached, chatter: false } : { kind: "missing" };
  }
  const chatterDir = ns.chatterByName.get(path.dir);
  if (!chatterDir || path.trailingSlash) return { kind: "missing" };
  const file = chatterDir.byName.get(path.name);
  return file ? { kind: "file", file, chatter: true } : { kind: "missing" };
}

function fileDownloadHeaders(file: DavFileEntry, length: number): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": file.mimetype,
    "Content-Length": String(length),
    "Accept-Ranges": "bytes",
    ETag: file.etag,
    "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(file.displayName)}`,
  };
  if (file.writeDate) headers["Last-Modified"] = file.writeDate.toUTCString();
  return baseHeaders(headers);
}

function parseSingleRange(
  header: string,
  total: number,
): { kind: "ok"; start: number; end: number } | { kind: "ignore" } | { kind: "unsatisfiable" } {
  if (header.includes(",")) return { kind: "ignore" };
  const match = RANGE_RE.exec(header.trim());
  if (!match) return { kind: "ignore" };
  const [, startStr, endStr] = match;
  if (!startStr && !endStr) return { kind: "unsatisfiable" };
  if (total === 0) return { kind: "unsatisfiable" };
  if (!startStr) {
    const suffix = Number(endStr);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) return { kind: "unsatisfiable" };
    return { kind: "ok", start: Math.max(0, total - suffix), end: total - 1 };
  }
  const start = Number(startStr);
  if (!Number.isSafeInteger(start) || start >= total) return { kind: "unsatisfiable" };
  if (!endStr) return { kind: "ok", start, end: total - 1 };
  const end = Math.min(Number(endStr), total - 1);
  if (!Number.isSafeInteger(end) || end < start) return { kind: "unsatisfiable" };
  return { kind: "ok", start, end };
}

function fromBase64(value: string): Uint8Array<ArrayBuffer> {
  const compact = value.replace(/\s+/g, "");
  if (!compact) return new Uint8Array(0);
  const native = (Uint8Array as unknown as { fromBase64?: (v: string) => Uint8Array<ArrayBuffer> })
    .fromBase64;
  if (typeof native === "function") return native(compact);
  if (typeof Buffer === "function") {
    const buf = Buffer.from(compact, "base64");
    const out = new Uint8Array(buf.byteLength);
    out.set(buf);
    return out;
  }
  return Uint8Array.from(atob(compact), (character) => character.charCodeAt(0));
}

function toBase64(bytes: Uint8Array): string {
  if (!bytes.byteLength) return "";
  const native = (bytes as unknown as { toBase64?: () => string }).toBase64;
  if (typeof native === "function") return native.call(bytes);
  if (typeof Buffer === "function") {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
  }
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  }
  return btoa(binary);
}

async function readBoundedUpload(
  request: Request,
  maxBytes: number,
): Promise<Uint8Array<ArrayBuffer> | null> {
  const declared = request.headers.get("content-length");
  if (declared && /^\d+$/.test(declared.trim()) && Number(declared.trim()) > maxBytes) {
    return null;
  }
  if (!request.body) return new Uint8Array(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      total += next.value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(next.value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

function buildGetResponse(
  request: Request,
  file: DavFileEntry,
  bytes: Uint8Array<ArrayBuffer>,
): Response {
  const rangeHeader = request.headers.get("range");
  if (!rangeHeader) {
    return new Response(bytes, {
      status: 200,
      headers: fileDownloadHeaders(file, bytes.byteLength),
    });
  }
  const parsed = parseSingleRange(rangeHeader, bytes.byteLength);
  if (parsed.kind === "unsatisfiable") {
    return textResponse(416, "Range Not Satisfiable", {
      "Content-Range": `bytes */${bytes.byteLength}`,
    });
  }
  if (parsed.kind === "ok") {
    const slice = bytes.subarray(parsed.start, parsed.end + 1);
    return new Response(slice, {
      status: 206,
      headers: {
        ...fileDownloadHeaders(file, slice.byteLength),
        "Content-Range": `bytes ${parsed.start}-${parsed.end}/${bytes.byteLength}`,
      },
    });
  }
  return new Response(bytes, { status: 200, headers: fileDownloadHeaders(file, bytes.byteLength) });
}

async function handleGet(
  request: Request,
  path: Extract<ParsedPath, { ok: true }>,
  ns: RecordNamespace,
  op: Operation,
  maxBytes: number,
): Promise<Response> {
  const resolved = resolveFileTarget(path, ns);
  if (resolved.kind === "missing") return textResponse(404, "Not Found");
  if (resolved.kind === "collection") return textResponse(405, "Method Not Allowed");
  const { file } = resolved;
  if (file.fileSize > maxBytes) {
    return textResponse(413, `Attachment exceeds the ${maxBytes} byte attachment limit`);
  }
  op.setResponseBound?.(getUpstreamResponseBound(maxBytes));
  let records: { datas?: string | false }[];
  try {
    records = await op.client.read<{ datas?: string | false }>(
      "ir.attachment",
      [file.id],
      ["datas"],
    );
  } finally {
    op.setResponseBound?.(undefined);
  }
  if (!records.length) return textResponse(404, "Not Found");
  const raw = typeof records[0]?.datas === "string" ? records[0].datas : "";
  const padding = raw.endsWith("==") ? 2 : raw.endsWith("=") ? 1 : 0;
  if (Math.floor((raw.length * 3) / 4) - padding > maxBytes) {
    return textResponse(413, `Attachment exceeds the ${maxBytes} byte attachment limit`);
  }
  const bytes = fromBase64(raw);
  if (bytes.byteLength > maxBytes) {
    return textResponse(413, `Attachment exceeds the ${maxBytes} byte attachment limit`);
  }
  return buildGetResponse(request, file, bytes);
}

function validateNewDetachedName(name: string, ns: RecordNamespace): Response | null {
  if (sanitizeFilename(name, 0) !== name) {
    return textResponse(400, "Filename contains unsupported characters or surrounding whitespace");
  }
  if (ns.detachedBaseNames.has(name)) {
    return textResponse(409, "Filename collides with existing duplicate attachments");
  }
  return null;
}

function stripWeakPrefix(tag: string): string {
  return tag.startsWith("W/") ? tag.slice(2) : tag;
}

function checkWritePreconditions(
  request: Request,
  existingEtag: string | undefined,
): Response | null {
  const ifNoneMatch = request.headers.get("if-none-match")?.trim();
  if (ifNoneMatch) {
    if (ifNoneMatch === "*" && existingEtag !== undefined) {
      return textResponse(412, "Precondition Failed");
    }
    if (
      existingEtag &&
      ifNoneMatch
        .split(",")
        .some((tag) => stripWeakPrefix(tag.trim()) === stripWeakPrefix(existingEtag))
    ) {
      return textResponse(412, "Precondition Failed");
    }
  }
  const ifMatch = request.headers.get("if-match")?.trim();
  if (ifMatch) {
    if (!existingEtag) return textResponse(412, "Precondition Failed");
    if (ifMatch !== "*" && !ifMatch.split(",").some((tag) => tag.trim() === existingEtag)) {
      return textResponse(412, "Precondition Failed");
    }
  }
  return null;
}

async function handlePut(
  request: Request,
  path: Extract<ParsedPath, { ok: true }>,
  ns: RecordNamespace,
  op: Operation,
  uploadBytes: Uint8Array<ArrayBuffer>,
): Promise<Response> {
  if (path.kind !== "entry" || path.trailingSlash || ns.chatterByName.has(path.name)) {
    return textResponse(405, "PUT is only allowed on detached record attachments");
  }
  if (request.headers.has("content-range")) {
    return textResponse(501, "Partial PUT with Content-Range is not supported");
  }
  const rawType = request.headers.get("content-type")?.split(";")[0]?.trim();
  const mimetype = rawType || "application/octet-stream";
  const datas = toBase64(uploadBytes);
  const existing = ns.detachedByName.get(path.name);
  const preconditionError = checkWritePreconditions(request, existing?.etag);
  if (preconditionError) return preconditionError;
  if (existing) {
    op.markWrite();
    await op.client.write(
      "ir.attachment",
      [existing.id],
      { datas, mimetype },
      { image_no_postprocess: true },
    );
    return new Response(null, { status: 204, headers: baseHeaders() });
  }
  const invalid = validateNewDetachedName(path.name, ns);
  if (invalid) return invalid;
  op.markWrite();
  await op.client.create(
    "ir.attachment",
    {
      name: path.name,
      datas,
      res_model: ns.model,
      res_id: ns.id,
      mimetype,
    },
    { image_no_postprocess: true },
  );
  return new Response(null, { status: 201, headers: baseHeaders() });
}

async function handleDelete(
  request: Request,
  path: Extract<ParsedPath, { ok: true }>,
  ns: RecordNamespace,
  op: Operation,
): Promise<Response> {
  const resolved = resolveFileTarget(path, ns);
  if (resolved.kind === "missing") return textResponse(404, "Not Found");
  if (resolved.kind === "collection") {
    return textResponse(405, "DELETE is not allowed on collections");
  }
  const preconditionError = checkWritePreconditions(request, resolved.file.etag);
  if (preconditionError) return preconditionError;
  op.markWrite();
  await op.client.unlink("ir.attachment", [resolved.file.id]);
  return new Response(null, { status: 204, headers: baseHeaders() });
}

function parseDestinationPath(
  request: Request,
): ParsedPath | { ok: false; status: 400 | 403; message: string } {
  const raw = request.headers.get("destination")?.trim();
  if (!raw) return { ok: false, status: 400, message: "Missing Destination header" };
  if (raw.startsWith("/")) return parseWebdavPathname(extractRawPathname(raw));
  let destUrl: URL;
  try {
    destUrl = new URL(raw);
  } catch {
    return { ok: false, status: 400, message: "Invalid Destination header" };
  }
  if (destUrl.protocol !== "http:" && destUrl.protocol !== "https:") {
    return { ok: false, status: 400, message: "Invalid Destination scheme" };
  }
  const reqUrl = new URL(request.url);
  const forwardedHost = request.headers.get("x-forwarded-host")?.split(",")[0]?.trim();
  const allowedHosts = new Set(
    [reqUrl.host, request.headers.get("host")?.trim(), forwardedHost]
      .filter((value): value is string => Boolean(value))
      .map((value) => value.toLowerCase()),
  );
  if (!allowedHosts.has(destUrl.host.toLowerCase())) {
    return { ok: false, status: 403, message: "Cross-host MOVE is not permitted" };
  }
  return parseWebdavPathname(extractRawPathname(raw));
}

function validateMoveDestination(
  request: Request,
  ns: RecordNamespace,
): { ok: true; name: string } | { ok: false; response: Response } {
  const dest = parseDestinationPath(request);
  if (!dest.ok) return { ok: false, response: textResponse(dest.status, dest.message) };
  if (dest.model !== ns.model || dest.id !== ns.id) {
    return { ok: false, response: textResponse(403, "MOVE across records is not permitted") };
  }
  if (dest.kind !== "entry" || dest.trailingSlash || ns.chatterByName.has(dest.name)) {
    return {
      ok: false,
      response: textResponse(403, "MOVE destination must be a detached file in the same record"),
    };
  }
  return { ok: true, name: dest.name };
}

async function handleMove(
  request: Request,
  path: Extract<ParsedPath, { ok: true }>,
  ns: RecordNamespace,
  op: Operation,
): Promise<Response> {
  if (path.kind !== "entry" || path.trailingSlash || ns.chatterByName.has(path.name)) {
    return textResponse(405, "MOVE is only allowed on detached record attachments");
  }
  const source = ns.detachedByName.get(path.name);
  if (!source) return textResponse(404, "Not Found");
  const preconditionError = checkWritePreconditions(request, source.etag);
  if (preconditionError) return preconditionError;

  const dest = validateMoveDestination(request, ns);
  if (!dest.ok) return dest.response;

  const existingDest = ns.detachedByName.get(dest.name);
  if (existingDest) {
    if (existingDest.id === source.id) {
      return new Response(null, { status: 204, headers: baseHeaders() });
    }
    const overwrite = (request.headers.get("overwrite") ?? "T").trim().toUpperCase();
    return textResponse(
      overwrite === "F" ? 412 : 409,
      overwrite === "F"
        ? "Destination already exists"
        : "Destination already exists; atomic overwrite MOVE is not supported",
    );
  }
  const invalid = validateNewDetachedName(dest.name, ns);
  if (invalid) return invalid;
  op.markWrite();
  await op.client.write("ir.attachment", [source.id], { name: dest.name });
  return new Response(null, { status: 201, headers: baseHeaders() });
}

function allowHeaderFor(path: Extract<ParsedPath, { ok: true }>, mode: WebdavMode): string {
  if (mode === "ro") return RO_ALLOW;
  if (path.kind === "root") return RW_CHATTER_DIR_ALLOW;
  if (path.kind === "chatter_file") return RW_CHATTER_FILE_ALLOW;
  if (path.kind === "entry" && path.trailingSlash) return RW_CHATTER_DIR_ALLOW;
  return RW_DETACHED_ALLOW;
}

function mapErrorToResponse(error: unknown): Response {
  if (error instanceof PublicError) {
    switch (error.category) {
      case "auth_failed":
        return textResponse(401, error.message);
      case "access_denied":
      case "write_not_approved":
        return textResponse(403, error.message);
      case "not_found":
        return textResponse(404, error.message);
      case "odoo_rejected":
        return textResponse(422, error.message);
      case "export_failed":
        return textResponse(413, error.message);
      case "auth_connection_failed":
      case "connection_failed":
      case "unknown_write":
        return textResponse(502, error.message);
      default:
        return textResponse(500, error.message);
    }
  }
  return textResponse(500, "WebDAV request failed");
}

function getUpstreamResponseBound(maxBytes: number): number {
  return Math.ceil((maxBytes * 4) / 3) + 64 * 1024;
}

function handleHead(path: Extract<ParsedPath, { ok: true }>, ns: RecordNamespace): Response {
  const resolved = resolveFileTarget(path, ns);
  if (resolved.kind === "missing") return textResponse(404, "Not Found");
  if (resolved.kind === "collection") return textResponse(405, "Method Not Allowed");
  return new Response(null, {
    status: 200,
    headers: fileDownloadHeaders(resolved.file, resolved.file.fileSize),
  });
}

async function dispatchMethod(
  method: string,
  request: Request,
  parsed: Extract<ParsedPath, { ok: true }>,
  ns: RecordNamespace,
  op: Operation,
  maxBytes: number,
  uploadBytes?: Uint8Array<ArrayBuffer>,
): Promise<Response> {
  if (method === "PROPFIND") return handlePropfind(request, parsed, ns);
  if (method === "HEAD") return handleHead(parsed, ns);
  if (method === "GET") return handleGet(request, parsed, ns, op, maxBytes);
  if (method === "PUT") return handlePut(request, parsed, ns, op, uploadBytes ?? new Uint8Array(0));
  if (method === "DELETE") return handleDelete(request, parsed, ns, op);
  if (method === "MKCOL") {
    return resolveFileTarget(parsed, ns).kind !== "missing"
      ? textResponse(405, "Resource already exists", { Allow: allowHeaderFor(parsed, "rw") })
      : textResponse(403, "Creating collections is not permitted");
  }
  return handleMove(request, parsed, ns, op);
}

export async function handleWebdav(
  request: Request,
  runtime: Runtime,
  credentials: Credentials,
  withOperation: WithOperationFn,
): Promise<Response> {
  const modeResult = resolveWebdavMode(request, runtime);
  if ("error" in modeResult) return modeResult.error;
  const { mode } = modeResult;

  const parsed = parseWebdavPathname(extractRawPathname(request.url));
  if (!parsed.ok) return textResponse(parsed.status, parsed.message);

  const method = request.method.toUpperCase();
  if (method === "OPTIONS") {
    return new Response(null, {
      status: 200,
      headers: baseHeaders({
        DAV: "1",
        "MS-Author-Via": "DAV",
        Allow: allowHeaderFor(parsed, mode),
      }),
    });
  }
  if (mode === "ro" && MUTATING_METHODS.has(method)) {
    return textResponse(403, "WebDAV mount is read-only", { Allow: RO_ALLOW });
  }
  if (!["PROPFIND", "GET", "HEAD", "PUT", "DELETE", "MOVE", "MKCOL"].includes(method)) {
    return textResponse(405, "Method Not Allowed", { Allow: allowHeaderFor(parsed, mode) });
  }

  let maxBytes: number;
  try {
    maxBytes = attachmentMaxBytes(runtime);
  } catch (error) {
    return mapErrorToResponse(error);
  }

  let uploadBytes: Uint8Array<ArrayBuffer> | undefined;
  if (method === "PUT") {
    if (parsed.kind !== "entry" || parsed.trailingSlash) {
      return textResponse(405, "PUT is only allowed on detached record attachments");
    }
    const read = await readBoundedUpload(request, maxBytes);
    if (read === null) {
      return textResponse(413, `Attachment exceeds the ${maxBytes} byte attachment limit`);
    }
    uploadBytes = read;
  }

  try {
    return await withOperation(request, runtime, credentials, async (op) => {
      const ns = await loadRecordNamespace(op.client, parsed.model, parsed.id);
      if (!ns) return textResponse(404, "Record not found");
      return dispatchMethod(method, request, parsed, ns, op, maxBytes, uploadBytes);
    });
  } catch (error) {
    return mapErrorToResponse(error);
  }
}
