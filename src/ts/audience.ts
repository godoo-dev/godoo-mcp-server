import { z } from "zod";
import type { Credentials, Operation } from "./types.js";

const nonempty = z.string().min(1);
const source = z.object({
  via: nonempty,
  when: z.never().optional(),
  templateGroups: z.boolean(),
  fieldGroups: z.boolean(),
});
const token = source.extend({ audience: z.literal("token-link"), kind: z.literal("rendered") });
const evidence = z.union([
  token,
  source.extend({ audience: z.enum(["email", "report"]), kind: z.literal("rendered") }),
  source.extend({ audience: z.literal("followers"), kind: z.literal("tracked") }),
  source.extend({
    audience: z.literal("public"),
    kind: z.literal("download"),
    when: z.strictObject({ public: z.literal(true) }),
  }),
]);
const coverage = z.object({
  surface: z.literal("task-token-page"),
  views: z.array(nonempty),
});
const manifest = z.object({
  target: z.object({ url: nonempty, database: nonempty, uuid: nonempty, version: nonempty }),
  generatedAt: z.iso.datetime(),
  fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
});
export const audienceManifest = z.discriminatedUnion("schemaVersion", [
  manifest.extend({
    schemaVersion: z.literal(1),
    models: z.record(
      z.string(),
      z.object({ coverage, fields: z.record(z.string(), z.array(token).min(1)) }),
    ),
  }),
  manifest.extend({
    schemaVersion: z.literal(2),
    models: z.record(
      z.string(),
      z.object({
        coverage: z
          .array(
            coverage.extend({
              surface: z.enum([
                "task-token-page",
                "mail-template",
                "qweb-report",
                "tracking",
                "public-attachment",
              ]),
            }),
          )
          .min(1),
        fields: z.record(z.string(), z.array(evidence).min(1)),
      }),
    ),
  }),
]);

export type AudienceManifest = z.infer<typeof audienceManifest>;
export type AudienceSnapshot =
  | { status: "unavailable"; manifest?: undefined }
  | { status: "fresh" | "stale"; manifest: AudienceManifest };
export type RefreshResult = { status: "queued" | "already-queued" };
export interface AudienceRuntime {
  matches(credentials: Credentials, authenticatedDatabase: string | undefined): boolean;
  read(): AudienceSnapshot;
}

export function targetUrl(value: string): string | undefined {
  try {
    const url = new URL(value);
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash
    )
      return;
    // Preserve the base path used to distinguish separate Odoo installations.
    return url.href.replace(/\/+$/, "");
  } catch {
    return;
  }
}

function audienceBinding(operation: Operation): AudienceRuntime | undefined {
  const runtime = operation.runtime.audience;
  if (runtime?.matches(operation.creds, operation.client.getSession()?.db)) return runtime;
}

export function audienceAnnotations(
  operation: Operation,
  model: string,
  fields: string[],
  mode: "discovery" | "write",
): Record<string, unknown> {
  try {
    return annotations(audienceBinding(operation)?.read(), model, fields, mode);
  } catch {
    // Audience metadata is advisory, including when Odoo already committed a write.
    return {};
  }
}

function annotations(
  snapshot: AudienceSnapshot | undefined,
  model: string,
  fields: string[],
  mode: "discovery" | "write",
): Record<string, unknown> {
  if (!snapshot) return {};
  const { status, manifest } = snapshot;
  const entry =
    manifest && Object.hasOwn(manifest.models, model) ? manifest.models[model] : undefined;
  if (!entry) {
    if (mode === "write" && (model !== "project.task" || status === "fresh")) return {};
    return { audience: { status: status === "fresh" ? "not-covered" : status } };
  }
  const exposed = fields.flatMap((field) =>
    Object.hasOwn(entry.fields, field) ? [{ field, evidence: entry.fields[field] }] : [],
  );
  if (mode === "discovery") {
    return {
      audience: {
        status,
        coverage: entry.coverage,
        ...(status === "fresh" ? { other_fields: "no-known-exposure" } : {}),
        fields: Object.fromEntries(exposed.map(({ field, evidence }) => [field, evidence])),
      },
    };
  }
  return {
    ...(status === "stale" ? { audience: { status } } : {}),
    ...(exposed.length ? { audience_warnings: exposed } : {}),
  };
}
