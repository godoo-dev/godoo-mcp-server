import {
  type Domain,
  documentRead,
  documentSave,
  documentSchema,
  documentSearchRead,
  formatRecordUrl,
} from "@godoo-dev/client";
import MarkdownIt from "markdown-it";
import { z } from "zod";
import {
  attachmentMaxBytes,
  deleteUpload,
  deliverArtifact,
  deliverRecordResult,
  InlineResource,
  inlineDelivery,
  prepareUpload,
  readUpload,
  requireManagedStorage,
  sha256Hex,
} from "./artifacts.js";
import { audienceAnnotations } from "./audience.js";
import { PublicError } from "./errors.js";
import { externalRequest, parseExternalUrl, readBoundedBody } from "./external-url.js";
import {
  compileDomain,
  discover,
  prepareCreate,
  prepareUpdate,
  readProperties,
} from "./properties.js";
import type { Operation, Registration, ToolArguments } from "./types.js";

const object = z.record(z.string(), z.unknown());
const properties = z.record(z.string(), object).nullable().optional();
const domain = z.array(z.unknown()).nullable().optional();
const fields = z.array(z.string()).nullable().optional();
const ids = z.array(z.number().int());
const limit = z.number().int().default(80);
const offset = z.number().int().default(0);
const maxReturnBytes = z.number().int().nonnegative().nullable().default(500);
const bodyFormat = z.enum(["md", "html", "txt"]).default("md");
const markdown = new MarkdownIt("commonmark", { html: true, breaks: true, xhtmlOut: true }).enable([
  "table",
  "strikethrough",
]);

/** Public navigation links must never include credentials or URL capabilities. */
export function publicOdooUrl(value: string): string | null {
  try {
    const url = new URL(value);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString().replace(/\/+$/, "");
  } catch {
    return null;
  }
}

/**
 * Canonical record links; an invalid base URL, model or id yields no link instead of an error.
 * @see atlas:base/url-record-basic
 */
export function recordLinks(
  url: string,
  model: string,
  recordIds: number[],
): Record<string, string> {
  const base = publicOdooUrl(url);
  if (base === null) return {};
  const links: Record<string, string> = {};
  for (const id of recordIds) {
    try {
      links[String(id)] = formatRecordUrl(base, model, id);
    } catch {
      // Skip records whose model or id cannot form a valid link.
    }
  }
  return links;
}

/** Called by the outer request wrapper before creating/authenticating a client. */
export function validateModelCallArguments(args: ToolArguments): void {
  const kwargs = args.kwargs;
  if (kwargs && typeof kwargs === "object" && !Array.isArray(kwargs) && "context" in kwargs) {
    const context = kwargs.context;
    if (context === null || typeof context !== "object" || Array.isArray(context)) {
      throw new PublicError("kwargs.context must be an object", "invalid_arguments");
    }
  }
}

export function htmlBody(body: string, format: "md" | "html" | "txt"): string {
  if (!body.trim()) throw new PublicError("Message body must not be empty", "invalid_arguments");
  if (format === "md") return markdown.render(body);
  if (format === "html") return body;
  const escaped = body
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#x27;");
  return `<p>${escaped.replaceAll("\n", "<br>")}</p>`;
}

interface AttachmentMetadata {
  name?: string | false;
  mimetype?: string | false;
  file_size?: number | false;
  type?: string | false;
}

/** Read metadata first so oversized content is refused without reading `datas`. */
async function readAttachment(
  client: Operation["client"],
  id: number,
  maxBytes: number,
): Promise<{ error: string; id: number } | { content: Uint8Array; metadata: AttachmentMetadata }> {
  const records = await client.read<AttachmentMetadata>(
    "ir.attachment",
    [id],
    ["name", "mimetype", "file_size", "type"],
  );
  if (!records.length) return { error: "attachment_not_found", id };
  const metadata = records[0];
  const declared = typeof metadata.file_size === "number" ? metadata.file_size : 0;
  if (declared > maxBytes) throw attachmentTooLarge(maxBytes);
  if (metadata.type === "url" && !declared) return { error: "attachment_has_no_content", id };
  // atlas: base/field-types-taxonomy
  const [record] = await client.read<{ datas?: string | false }>("ir.attachment", [id], ["datas"]);
  const data = record?.datas;
  if (!data) return { error: "attachment_has_no_content", id };
  // Base64 never decodes to more than 3/4 of its length: refuse before decoding.
  const padding = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  if (Math.floor((data.length * 3) / 4) - padding > maxBytes) throw attachmentTooLarge(maxBytes);
  const content = fromBase64(data);
  // file_size may be stale; the decoded bytes are authoritative.
  if (content.byteLength > maxBytes) throw attachmentTooLarge(maxBytes);
  if (!content.byteLength) return { error: "attachment_has_no_content", id };
  return { content, metadata };
}

type Base64Native = {
  fromBase64?: (value: string) => Uint8Array;
};

function fromBase64(value: string): Uint8Array {
  const native = (Uint8Array as unknown as Base64Native).fromBase64;
  const compact = value.replace(/\s+/g, "");
  if (typeof native === "function") return native(compact);
  if (typeof Buffer === "function") return new Uint8Array(Buffer.from(compact, "base64"));
  return Uint8Array.from(atob(compact), (character) => character.charCodeAt(0));
}

function toBase64(bytes: Uint8Array): string {
  const native = (bytes as unknown as { toBase64?: () => string }).toBase64;
  if (typeof native === "function") return native.call(bytes);
  if (typeof Buffer === "function")
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  return btoa(binary);
}

function attachmentTooLarge(maxBytes: number): PublicError {
  return new PublicError(
    `Attachment exceeds the ${maxBytes} byte attachment limit`,
    "export_failed",
  );
}

function recordIds(records: Record<string, unknown>[]): number[] {
  return records.flatMap((record) => (typeof record.id === "number" ? [record.id] : []));
}

function truth(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0;
  if (value && typeof value === "object") return Object.keys(value).length > 0;
  return Boolean(value);
}

function activityId(result: unknown): number {
  let value = result;
  if (Array.isArray(value) && value.length === 1 && typeof value[0] === "number") value = value[0];
  if (typeof value === "string") {
    const match = /^(?:mail\.activity\(([1-9][0-9]*),?\)|([1-9][0-9]*))$/.exec(value);
    if (match) value = Number(match[1] ?? match[2]);
  }
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new PublicError(
      "Odoo write outcome is unknown; do not retry automatically",
      "unknown_write",
    );
  }
  return value;
}

export function registerTools({ register }: Registration): void {
  function add<Shape extends z.ZodRawShape>(
    name: string,
    schema: Shape,
    handler: (args: z.output<z.ZodObject<Shape>>, operation: Operation) => Promise<unknown>,
  ): void {
    register(name, schema, (args, operation) =>
      handler(args as z.output<z.ZodObject<Shape>>, operation),
    );
  }

  // atlas: base/web-document-read-save
  const document = { model: z.string(), specification: object.optional() };
  add("document_read", { ...document, ids: ids.min(1) }, async (args, { client }) => ({
    records: await documentRead(client, args.model, args.ids, {
      specification: args.specification,
    }),
  }));
  add(
    "document_search_read",
    { ...document, domain, limit, offset, order: z.string().optional() },
    async ({ model, domain, ...options }, { client }) =>
      documentSearchRead(client, model, (domain ?? []) as Domain, options),
  );
  add(
    "document_schema",
    {
      model: z.string(),
      depth: z.literal([0, 1, 2]).default(0),
      detail: z.enum(["basic", "full"]).default("basic"),
    },
    async ({ model, ...options }, op) => {
      const schema = await documentSchema(op.client, model, options);
      return {
        ...schema,
        ...audienceAnnotations(op, model, Object.keys(schema.fields), "discovery"),
      };
    },
  );
  add(
    "document_save",
    {
      ...document,
      id: z.number().int().positive().optional(),
      values: object,
      validate: z.boolean().default(true),
    },
    async ({ model, values, ...options }, op) => {
      // The helper may read several schemas before it dispatches the mutation.
      const records = await documentSave(
        {
          call(model, method, args, kwargs, options) {
            if (method === "web_save") op.markWrite();
            return op.client.call(model, method, args, kwargs, options);
          },
        },
        model,
        values,
        options,
      );
      return { records, ...audienceAnnotations(op, model, Object.keys(values), "write") };
    },
  );

  add("users_whoami", {}, async (_args, { client, creds }) => ({
    uid: client.getSession()?.uid,
    username: creds.username,
    database: client.getSession()?.db,
    url: publicOdooUrl(creds.url),
  }));

  add("users_search_users", { domain, fields, limit, offset }, async (args, { client }) => {
    const users = await client.searchRead("res.users", (args.domain ?? []) as Domain, {
      fields: args.fields?.length ? args.fields : ["id", "name", "login", "active", "share"],
      limit: args.limit,
      offset: args.offset,
    });
    return { users, count: users.length };
  });

  // atlas: base/introspect-list-models
  add("discovery_list_models", {}, async (_args, { client }) => ({
    models: await client.searchRead("ir.model", [], {
      fields: ["model", "name", "info"],
      limit: 500,
      order: "model",
    }),
  }));

  add(
    "discovery_get_fields",
    {
      model: z.string(),
      attributes: fields,
      record_id: z.number().int().nullable().optional(),
      property_field: z.string().nullable().optional(),
      parent_id: z.number().int().nullable().optional(),
    },
    async (args, operation) => {
      const { client } = operation;
      // atlas: base/introspect-fields-get
      const definitions = await client.call<Record<string, unknown>>(args.model, "fields_get", [], {
        attributes: args.attributes?.length
          ? args.attributes
          : ["string", "type", "required", "readonly", "help", "relation"],
      });
      const result: Record<string, unknown> = {
        model: args.model,
        fields: definitions,
        ...audienceAnnotations(operation, args.model, Object.keys(definitions), "discovery"),
      };
      if (args.record_id != null || args.property_field != null || args.parent_id != null) {
        result.properties = await discover(
          client,
          args.model,
          args.record_id ?? undefined,
          args.property_field ?? undefined,
          args.parent_id ?? undefined,
        );
      }
      return result;
    },
  );

  // atlas: base/introspect-list-menus
  add("discovery_list_menus", { domain, limit }, async (args, { client }) => {
    const menus = await client.searchRead("ir.ui.menu", (args.domain ?? []) as Domain, {
      fields: ["id", "name", "complete_name", "parent_id", "action", "sequence"],
      limit: args.limit,
      order: "sequence",
    });
    return { menus, count: menus.length };
  });

  add("action_list_actions", { domain, limit }, async (args, { client }) => {
    const server = await client.searchRead("ir.actions.server", (args.domain ?? []) as Domain, {
      fields: ["id", "name", "model_id", "binding_model_id", "code"],
      limit: args.limit,
    });
    const window = await client.searchRead("ir.actions.act_window", (args.domain ?? []) as Domain, {
      fields: ["id", "name", "res_model", "view_mode"],
      limit: args.limit,
    });
    const actions = [
      ...server.map((action) => ({ ...action, action_type: "server" })),
      ...window.map((action) => ({ ...action, action_type: "window" })),
    ];
    return { actions, count: actions.length };
  });

  // atlas: base/server-action-run-context
  add("action_execute_action", { action_id: z.number().int() }, async (args, op) => {
    op.markWrite();
    const result = await op.client.call("ir.actions.server", "run", [args.action_id], {});
    return { result: result ?? {} };
  });

  // atlas: base/rpc-method-id-prefix
  add(
    "model_call",
    {
      model: z.string().min(1),
      method: z.string().min(1),
      args: z.array(z.unknown()).nullable().optional(),
      kwargs: object.nullable().optional(),
    },
    async (args, op) => {
      validateModelCallArguments(args);
      op.markWrite();
      return {
        result: await op.client.call(
          args.model,
          args.method,
          (args.args ?? []) as Parameters<typeof op.client.call>[2],
          args.kwargs ?? {},
        ),
      };
    },
  );

  add(
    "record_search",
    {
      model: z.string(),
      domain,
      fields,
      limit,
      offset,
      order: z.string().nullable().optional(),
      max_return_bytes: maxReturnBytes,
    },
    async (args, { client, creds, runtime }) => {
      if (args.order?.split(",").some((part) => part.trim().startsWith("properties."))) {
        throw new PublicError("Ordering by friendly properties is unsupported", "property_order");
      }
      const friendly = args.fields?.some((field) => field.startsWith("properties."));
      const compiled = await compileDomain(client, args.model, args.domain ?? []);
      // atlas: base/search-domain-basic
      // atlas: base/search-paging-basic
      // atlas: base/search-ordering-basic
      let records = await client.searchRead(args.model, compiled as Domain, {
        ...(friendly ? { fields: ["id"] } : args.fields ? { fields: args.fields } : {}),
        limit: args.limit,
        offset: args.offset,
        ...(args.order ? { order: args.order } : {}),
      });
      if (friendly && args.fields)
        records = await readProperties(client, args.model, recordIds(records), args.fields);
      return deliverRecordResult(
        {
          records,
          count: records.length,
          web_urls: recordLinks(creds.url, args.model, recordIds(records)),
        },
        {
          maxReturnBytes: args.max_return_bytes,
          model: args.model,
          tool: "record_search",
          rowCount: records.length,
        },
        runtime,
      );
    },
  );

  add(
    "record_read",
    { model: z.string(), ids, fields, max_return_bytes: maxReturnBytes },
    async (args, { client, creds, runtime }) => {
      // atlas: base/read-record-basic
      const records = args.fields?.some((field) => field.startsWith("properties."))
        ? await readProperties(client, args.model, args.ids, args.fields)
        : await client.read(args.model, args.ids, args.fields ?? undefined);
      return deliverRecordResult(
        { records, web_urls: recordLinks(creds.url, args.model, recordIds(records)) },
        {
          maxReturnBytes: args.max_return_bytes,
          model: args.model,
          tool: "record_read",
          rowCount: records.length,
        },
        runtime,
      );
    },
  );

  add("record_create", { model: z.string(), values: object, properties }, async (args, op) => {
    const payload =
      args.properties == null
        ? args.values
        : await prepareCreate(op.client, args.model, args.properties, args.values);
    op.markWrite();
    // atlas: base/create-record-basic
    const id = await op.client.create(
      args.model,
      payload,
      args.properties == null ? undefined : { lang: "en_US" },
    );
    return {
      id,
      web_url: recordLinks(op.creds.url, args.model, [id])[String(id)] ?? null,
      ...audienceAnnotations(op, args.model, Object.keys(payload), "write"),
    };
  });

  add(
    "record_update",
    { model: z.string(), ids, values: object.nullable().optional(), properties },
    async (args, op) => {
      let payload = args.values ?? {};
      if (args.properties != null) {
        if (args.ids.length !== 1 || args.ids[0] <= 0) {
          throw new PublicError(
            "Property updates require exactly one positive record ID",
            "property_scope",
          );
        }
        payload = await prepareUpdate(op.client, args.model, args.ids[0], args.properties, payload);
      } else if (args.values == null) {
        throw new PublicError("Supply values or properties to update", "update_values");
      }
      op.markWrite();
      // atlas: base/write-record-basic
      const success = await op.client.write(
        args.model,
        args.ids,
        payload,
        args.properties == null ? undefined : { lang: "en_US" },
      );
      return {
        success,
        web_urls: success ? recordLinks(op.creds.url, args.model, args.ids) : {},
        ...(success ? audienceAnnotations(op, args.model, Object.keys(payload), "write") : {}),
      };
    },
  );

  // atlas: base/unlink-record-basic
  add("record_delete", { model: z.string(), ids }, async (args, op) => {
    op.markWrite();
    return { success: await op.client.unlink(args.model, args.ids) };
  });

  // atlas: mail/chatter-html-body
  // atlas: mail/chatter-note-vs-message
  // atlas: mail/chatter-follower-notifications
  // atlas: mail/message-post-return-and-defaults
  // atlas: mail/chatter-note-explicit-recipients
  // atlas: mail/chatter-mention-attributes
  const message = {
    model: z.string(),
    res_id: z.number().int(),
    body: z.string(),
    body_format: bodyFormat,
  };
  add(
    "mail_post_message",
    {
      ...message,
      is_internal: z.boolean().default(false),
      partner_ids: ids.nullable().optional(),
      attachment_ids: ids.nullable().optional(),
    },
    async (args, op) => {
      const body = htmlBody(args.body, args.body_format);
      const post = args.is_internal
        ? op.client.mail.postInternalNote.bind(op.client.mail)
        : op.client.mail.postOpenMessage.bind(op.client.mail);
      op.markWrite();
      return {
        message_id: await post(args.model, args.res_id, body, {
          partnerIds: args.partner_ids ?? [],
          // atlas: mail/chatter-attachments
          attachmentIds: args.attachment_ids ?? [],
        }),
      };
    },
  );

  add("mail_log_note", message, async (args, op) => {
    const body = htmlBody(args.body, args.body_format);
    op.markWrite();
    return { message_id: await op.client.mail.postInternalNote(args.model, args.res_id, body) };
  });

  add(
    "mail_list_messages",
    { model: z.string(), res_id: z.number().int(), limit, offset },
    async (args, { client }) => {
      const messages = await client.searchRead(
        "mail.message",
        [
          ["model", "=", args.model],
          ["res_id", "=", args.res_id],
        ],
        {
          fields: ["id", "body", "author_id", "date", "message_type", "subtype_id", "is_internal"],
          limit: args.limit,
          offset: args.offset,
          // atlas: base/search-ordering-basic
          order: "date desc",
        },
      );
      return { messages, count: messages.length };
    },
  );

  add(
    "mail_schedule_activity",
    {
      model: z.string(),
      res_id: z.number().int(),
      activity_type_id: z.number().int(),
      date_deadline: z.string(),
      note: z.string().nullable().optional(),
      user_id: z.number().int().nullable().optional(),
    },
    async (args, op) => {
      const kwargs = {
        // atlas: mail/activity-schedule-defaults-and-overrides
        activity_type_id: args.activity_type_id,
        // atlas: mail/activities-schedule-basic
        date_deadline: args.date_deadline,
        ...(args.note != null ? { note: args.note } : {}),
        ...(args.user_id != null ? { user_id: args.user_id } : {}),
      };
      op.markWrite();
      return {
        activity_id: activityId(
          await op.client.call(args.model, "activity_schedule", [args.res_id], kwargs),
        ),
      };
    },
  );

  add(
    "mail_list_activities",
    { model: z.string(), res_id: z.number().int(), limit },
    async (args, { client }) => {
      const activities = await client.searchRead(
        "mail.activity",
        [
          ["res_model", "=", args.model],
          ["res_id", "=", args.res_id],
        ],
        {
          fields: [
            "id",
            "activity_type_id",
            "date_deadline",
            "note",
            "user_id",
            "state",
            "summary",
          ],
          limit: args.limit,
        },
      );
      return { activities, count: activities.length };
    },
  );

  add(
    "mail_mark_activity_done",
    { activity_id: z.number().int(), feedback: z.string().default("") },
    async (args, op) => {
      op.markWrite();
      return {
        success: truth(
          // atlas: mail/activities-completion-and-chaining
          await op.client.call("mail.activity", "action_feedback", [args.activity_id], {
            feedback: args.feedback,
          }),
        ),
      };
    },
  );

  add(
    "attachments_list",
    {
      domain,
      limit,
      res_model: z.string().nullable().optional(),
      res_id: z.number().int().nullable().optional(),
    },
    async (args, { client }) => {
      const effective = [...(args.domain ?? [])];
      if (args.res_model != null) effective.push(["res_model", "=", args.res_model]);
      if (args.res_id != null) effective.push(["res_id", "=", args.res_id]);
      const attachments = await client.searchRead("ir.attachment", effective as Domain, {
        fields: ["id", "name", "mimetype", "file_size", "res_model", "res_id", "create_date"],
        limit: args.limit,
      });
      return { attachments, count: attachments.length };
    },
  );

  add(
    "attachments_upload_prepare",
    { filename: z.string().nullable().optional(), mimetype: z.string().nullable().optional() },
    async (_args, { runtime }) => prepareUpload(runtime),
  );

  add(
    "attachments_upload",
    {
      name: z.string(),
      res_model: z.string(),
      res_id: z.number().int().positive(),
      mimetype: z.string().nullable().optional(),
      upload_key: z.string().nullable().optional(),
      source_url: z.string().nullable().optional(),
    },
    async (args, op) => {
      const { runtime, signal } = op;
      if ((args.upload_key == null) === (args.source_url == null)) {
        throw new PublicError(
          "Supply exactly one of upload_key or source_url",
          "invalid_arguments",
        );
      }
      const maxBytes = attachmentMaxBytes(runtime);
      let content: Uint8Array;
      if (args.upload_key != null) {
        content = await readUpload(runtime, args.upload_key, maxBytes);
      } else {
        const response = await externalRequest(runtime.externalFetch, args.source_url as string, {
          method: "GET",
          signal,
        });
        content = await readBoundedBody(response, maxBytes, signal);
      }
      const sha256 = await sha256Hex(content);
      // atlas: base/field-types-taxonomy
      const datas = toBase64(content);
      op.markWrite();
      const id = await op.client.create("ir.attachment", {
        name: args.name,
        datas,
        res_model: args.res_model,
        res_id: args.res_id,
        mimetype: args.mimetype || "application/octet-stream",
      });
      if (args.upload_key != null) await deleteUpload(runtime, args.upload_key);
      return { id, size_bytes: content.byteLength, sha256 };
    },
  );

  add(
    "attachments_download",
    {
      attachment_id: z.number().int().positive(),
      upload_url: z.string().nullable().optional(),
    },
    async (args, { client, runtime, signal }) => {
      const id = args.attachment_id;
      const maxBytes = attachmentMaxBytes(runtime);
      const inline = args.upload_url == null && inlineDelivery(runtime.config);
      if (args.upload_url != null) parseExternalUrl(args.upload_url);
      else if (!inline) requireManagedStorage(runtime);
      const read = await readAttachment(client, id, maxBytes);
      if ("error" in read) return read;
      const { content, metadata } = read;
      const name = metadata.name || "attachment";
      const mimetype = metadata.mimetype || "application/octet-stream";
      const source = { tool: "attachments_download", model: "ir.attachment", id };
      const copyReceipt = async (delivery: string) => ({
        delivery,
        id,
        name,
        mimetype,
        size_bytes: content.byteLength,
        sha256: await sha256Hex(content),
        source,
      });
      if (inline) {
        return new InlineResource(await copyReceipt("inline"), {
          uri: `odoo://attachment/${id}/${encodeURIComponent(name)}`,
          mimeType: mimetype,
          blob: toBase64(content),
        });
      }
      if (args.upload_url != null) {
        const response = await externalRequest(runtime.externalFetch, args.upload_url, {
          method: "PUT",
          headers: { "Content-Type": mimetype },
          body: content,
          signal,
        });
        await response.body?.cancel().catch(() => undefined);
        return copyReceipt("external");
      }
      const receipt = await deliverArtifact(content, { source, filename: name, mimetype }, runtime);
      return { ...receipt, id, name, mimetype };
    },
  );
}
