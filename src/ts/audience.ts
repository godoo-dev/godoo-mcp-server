import { z } from "zod";
import type { Credentials, Operation } from "./types.js";

const nonempty = z.string().min(1);
const evidence = z.object({
  audience: z.literal("token-link"),
  kind: z.literal("rendered"),
  via: nonempty,
  templateGroups: z.boolean(),
  fieldGroups: z.boolean(),
});
const coverage = z.object({
  surface: z.literal("task-token-page"),
  views: z.array(nonempty),
});
export const audienceManifest = z.object({
  schemaVersion: z.literal(1),
  target: z.object({ url: nonempty, database: nonempty, uuid: nonempty, version: nonempty }),
  generatedAt: z.iso.datetime(),
  fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
  models: z.record(
    z.string(),
    z.object({
      coverage,
      fields: z.record(z.string(), z.array(evidence).min(1)),
    }),
  ),
});

export type AudienceManifest = z.infer<typeof audienceManifest>;
export type AudienceSnapshot =
  | { status: "unavailable"; manifest?: undefined }
  | { status: "fresh" | "stale"; manifest: AudienceManifest };
export type RefreshResult = { status: "queued" | "already-queued" };
export interface AudienceRuntime {
  matches(credentials: Credentials, authenticatedDatabase: string | undefined): boolean;
  read(): AudienceSnapshot;
  enqueue(signal?: AbortSignal): Promise<RefreshResult>;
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

export function audienceBinding(operation: Operation): AudienceRuntime | undefined {
  const runtime = operation.runtime.audience;
  if (runtime?.matches(operation.creds, operation.client.getSession()?.db)) return runtime;
}

export function audienceAnnotations(
  operation: Operation,
  model: string,
  fields: string[],
  mode: "discovery" | "write",
): Record<string, unknown> {
  if (mode === "write" && model !== "project.task") return {};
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
    return status !== "fresh" || mode === "discovery"
      ? { audience: { status: status === "fresh" ? "not-covered" : status } }
      : {};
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
