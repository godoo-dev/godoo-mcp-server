import {
  OdooAccessError,
  OdooAuthError,
  OdooMissingError,
  OdooNetworkError,
  OdooProtocolError,
  OdooRpcError,
  OdooSafetyError,
} from "@godoo-dev/client";
import { EFFECTS, type Effect, resolveRpcEffects } from "@godoo-dev/client/effects";
import { z } from "zod";
import { audienceBinding, targetUrl } from "./audience.js";
import { CODE_RPC_LIMITS, type CodePort, metadataRefreshMessage } from "./code-contract.js";
import { codeJsonDepth } from "./code-json.js";
import type { Operation } from "./types.js";

const name = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[a-zA-Z_][a-zA-Z0-9_.]*$/);
const effects = z.array(z.enum(EFFECTS)).max(EFFECTS.length);
const manifest = z
  .object({
    schemaVersion: z.literal(1),
    source: z.string().min(1).max(1024),
    declarations: z.array(z.object({ model: name, method: name, effects }).strict()).max(10000),
  })
  .strict();
const grant = z
  .object({
    model: name,
    method: name,
    effects,
    maxCalls: z.number().int().min(1).max(CODE_RPC_LIMITS.attempts).optional(),
    args: z.array(z.unknown()).optional(),
    kwargs: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();
const policySchema = z
  .object({
    schemaVersion: z.literal(1),
    targets: z
      .array(
        z
          .object({
            url: z.string().min(1).max(2048),
            database: z.string().min(1).max(256),
            uids: z.array(z.number().int().positive()).min(1).max(10000),
            effective: manifest,
            addons: z.array(manifest).max(100).optional(),
            grants: z.array(grant).max(10000),
            refreshMetadata: z.boolean().optional(),
          })
          .strict(),
      )
      .max(100),
  })
  .strict();
const requestSchema = z
  .object({
    model: name,
    method: name,
    args: z.array(z.unknown()),
    kwargs: z.record(z.string(), z.unknown()),
  })
  .strict();

type Policy = z.infer<typeof policySchema>;
type Grant = z.infer<typeof grant>;
export interface CodeLedgerEntry {
  id: number;
  model: string;
  method: string;
  effects: readonly Effect[];
  outcome: "acknowledged" | "rejected" | "policy_refused" | "not_dispatched" | "unknown";
  category?: string;
}
export interface CodeGate extends CodePort {
  snapshot(): CodeLedgerEntry[];
  status(): "success" | "failed" | "uncertain";
}

const encoder = new TextEncoder();
function bytes(value: string): number {
  return encoder.encode(value).byteLength;
}
function failure(category: string, message: string): string {
  return JSON.stringify({ ok: false, error: { category, message } });
}
function readPolicy(input: unknown): Policy | undefined {
  try {
    const encoded = typeof input === "string" ? input : JSON.stringify(input);
    if (
      !encoded ||
      encoded.length > CODE_RPC_LIMITS.policyBytes ||
      bytes(encoded) > CODE_RPC_LIMITS.policyBytes
    )
      return;
    const parsed = policySchema.safeParse(JSON.parse(encoded));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return;
  }
}
/** JSON equality ignores object key ordering; array order and all values remain significant. */
function sameJson(left: unknown, right: unknown): boolean {
  const pending: [unknown, unknown][] = [[left, right]];
  while (pending.length) {
    const pair = pending.pop();
    if (!pair) break;
    const [a, b] = pair;
    if (a === b) continue;
    if (!queueChildren(a, b, pending)) return false;
  }
  return true;
}
/** Queue the child pairs of two unequal values; false when their containers already differ. */
function queueChildren(a: unknown, b: unknown, pending: [unknown, unknown][]): boolean {
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const entries = Object.entries(a);
  if (entries.length !== Object.keys(b).length) return false;
  for (const [key, value] of entries) {
    if (!Object.hasOwn(b, key)) return false;
    pending.push([value, (b as Record<string, unknown>)[key]]);
  }
  return true;
}
type RpcRequest = z.infer<typeof requestSchema>;
function oversizedArgument(encoded: unknown): boolean {
  return (
    typeof encoded !== "string" ||
    encoded.length > CODE_RPC_LIMITS.argumentBytes ||
    bytes(encoded) > CODE_RPC_LIMITS.argumentBytes
  );
}
function parseRequest(encoded: string): RpcRequest | undefined {
  try {
    if (!codeJsonDepth(encoded)) throw new Error("Invalid JSON depth");
    const request = requestSchema.parse(JSON.parse(encoded));
    if (
      Object.hasOwn(request.kwargs, "context") &&
      (request.kwargs.context === null ||
        typeof request.kwargs.context !== "object" ||
        Array.isArray(request.kwargs.context))
    )
      throw new Error("Invalid context");
    return request;
  } catch {
    return;
  }
}
function findGrant(
  grants: readonly Grant[] | undefined,
  used: ReadonlyMap<Grant, number>,
  request: RpcRequest,
  effects: readonly Effect[],
): Grant | undefined {
  return grants?.find(
    (candidate) =>
      candidate.model === request.model &&
      candidate.method === request.method &&
      contains(candidate.effects, effects) &&
      (used.get(candidate) ?? 0) < (candidate.maxCalls ?? CODE_RPC_LIMITS.attempts) &&
      (candidate.args === undefined || sameJson(candidate.args, request.args)) &&
      (candidate.kwargs === undefined || sameJson(candidate.kwargs, request.kwargs)),
  );
}

function contains(ceiling: readonly Effect[], actual: readonly Effect[]): boolean {
  return actual.every((effect) => ceiling.includes(effect));
}
function effectful(effects: readonly Effect[]): boolean {
  return effects.some((effect) => effect !== "read");
}
function definiteRejection(error: unknown): boolean {
  return (
    error instanceof OdooRpcError &&
    !(error instanceof OdooNetworkError) &&
    !(error instanceof OdooProtocolError)
  );
}
function errorCategory(error: unknown): string {
  if (error instanceof OdooAccessError) return "access_denied";
  if (error instanceof OdooAuthError) return "auth_failed";
  if (error instanceof OdooMissingError) return "missing_record";
  return "odoo_rejected";
}

/**
 * Bind one execution to host-trusted policy and an already authenticated caller.
 * policyOverride is an embedding-host input, never a code_execute argument.
 */
export function createCodeGate(
  operation: Operation,
  requestedEffects: readonly Effect[],
  policyOverride?: unknown,
): CodeGate {
  const policy = readPolicy(policyOverride ?? operation.runtime.config.ODOO_CODE_POLICY);
  const url = targetUrl(operation.creds.url);
  const uid = operation.client.getSession()?.uid;
  const candidates = policy?.targets.filter(
    (target) =>
      url !== undefined &&
      targetUrl(target.url) === url &&
      target.database === operation.creds.database &&
      target.uids.includes(uid ?? -1),
  );
  // Ambiguous duplicate target entries must not select the most permissive policy.
  const target = candidates?.length === 1 ? candidates[0] : undefined;
  const requestedValid =
    Array.isArray(requestedEffects) && requestedEffects.every((effect) => EFFECTS.includes(effect));
  const callerEffects = requestedValid ? Object.freeze([...requestedEffects]) : [];
  const entries: CodeLedgerEntry[] = [];
  const used = new Map<Grant, number>();
  const stopped = new AbortController();
  const signal = AbortSignal.any([operation.signal, stopped.signal]);
  let closed = false;
  let failed = false;
  let uncertain = false;
  let resultBytes = 0;
  let argumentBytes = 0;
  type Pending = {
    entry: CodeLedgerEntry;
    dispatched: boolean;
    mutating: boolean;
    metadata?: boolean;
  };
  type Admission = { invoke: () => Promise<unknown>; pending: Pending };
  let metadataUsed = false;
  let active: Pending | undefined;
  const queued: { pending: Pending; resolve: (admitted: boolean) => void }[] = [];

  /** Freeze the outcome of the attempt holding the dispatch slot when the gate closes. */
  function finalizeActive(): void {
    if (active?.dispatched) {
      active.entry.outcome = "unknown";
      active.entry.category = unknownCategory(active);
      if (active.mutating) uncertain = true;
      failed = true;
    } else if (active?.entry.outcome === "not_dispatched") {
      active.entry.category = "gate_closed";
      failed = true;
    }
  }
  function close(reason: string): void {
    if (closed) return;
    closed = true;
    if (reason !== "execution_finished") failed = true;
    finalizeActive();
    for (const item of queued) {
      item.pending.entry.category = "gate_closed";
      item.resolve(false);
      failed = true;
    }
    queued.length = 0;
    stopped.abort(reason);
    // The embedding transport must combine this execution cancellation with the request signal.
    operation.abort?.(reason);
    operation.signal.removeEventListener("abort", onAbort);
  }
  const onAbort = () => close("cancelled");
  operation.signal.addEventListener("abort", onAbort, { once: true });
  if (operation.signal.aborted) onAbort();

  function refuse(
    entry: CodeLedgerEntry,
    category: string,
    message: string,
    policyRefusal = false,
  ): string {
    failed = true;
    entry.outcome = policyRefusal ? "policy_refused" : "not_dispatched";
    entry.category = category;
    return failure(category, message);
  }
  /** Record one attempt and decide admission; a string is the refusal envelope. */
  function admit(encoded: string): Admission | string {
    if (entries.length >= CODE_RPC_LIMITS.attempts) {
      close("rpc_limit");
      return failure("rpc_limit", "Code Mode RPC attempt limit exceeded");
    }
    const entry: CodeLedgerEntry = {
      id: entries.length + 1,
      model: "",
      method: "",
      effects: [],
      outcome: "not_dispatched",
    };
    entries.push(entry);
    if (encoded === metadataRefreshMessage) return admitMetadata(entry, encoded);
    const request = readRequest(entry, encoded);
    if (typeof request === "string") return request;
    return authorize(entry, request);
  }
  function checkDispatch(entry: CodeLedgerEntry, encoded: string): string | undefined {
    if (closed || signal.aborted)
      return refuse(entry, "gate_closed", "Code Mode RPC dispatch is closed");
    argumentBytes += typeof encoded === "string" ? bytes(encoded) : 0;
    if (oversizedArgument(encoded) || argumentBytes > CODE_RPC_LIMITS.totalArgumentBytes) {
      close("argument_limit");
      return refuse(entry, "argument_limit", "Code Mode RPC arguments exceed the size limit");
    }
  }
  function admitMetadata(entry: CodeLedgerEntry, encoded: string): Admission | string {
    entry.method = "refresh-metadata";
    const rejected = checkDispatch(entry, encoded);
    if (rejected) return rejected;
    if (!target?.refreshMetadata || !callerEffects.includes("mutate") || metadataUsed)
      return refuse(
        entry,
        "policy_denied",
        "Host policy does not authorize this metadata refresh",
        true,
      );
    const binding = audienceBinding(operation);
    if (!binding)
      return refuse(
        entry,
        "metadata_unavailable",
        "Metadata refresh is unavailable for this target",
      );
    metadataUsed = true;
    return {
      invoke: () => binding.enqueue(signal),
      pending: { entry, dispatched: false, mutating: true, metadata: true },
    };
  }
  function readRequest(entry: CodeLedgerEntry, encoded: string): RpcRequest | string {
    const rejected = checkDispatch(entry, encoded);
    if (rejected) return rejected;
    return (
      parseRequest(encoded) ?? refuse(entry, "invalid_rpc", "Invalid Code Mode model RPC request")
    );
  }
  function authorize(entry: CodeLedgerEntry, request: RpcRequest): Admission | string {
    entry.model = request.model;
    entry.method = request.method;
    entry.effects = resolveRpcEffects(
      request.model,
      request.method,
      target ? { effective: target.effective, addons: target.addons } : {},
    );
    const matching = findGrant(target?.grants, used, request, entry.effects);
    if (!requestedValid || !contains(callerEffects, entry.effects) || !matching)
      return refuse(
        entry,
        "policy_denied",
        "Host policy does not authorize this Odoo RPC and its effects",
        true,
      );
    const pending = { entry, dispatched: false, mutating: effectful(entry.effects) };
    // Reserve this exact grant when admitting the attempt, including queued work.
    // Guest Promise.all is supported, while actual transport dispatch stays serial.
    used.set(matching, (used.get(matching) ?? 0) + 1);
    return {
      invoke: () =>
        operation.client.call(request.model, request.method, request.args, request.kwargs),
      pending,
    };
  }
  /** Odoo has acknowledged the RPC. Delivery/serialization failures cannot undo that fact. */
  function acknowledge(pending: Pending, value: unknown): string {
    const { entry } = pending;
    if (closed) return failure(entry.category ?? "gate_closed", "Code Mode RPC dispatch is closed");
    pending.dispatched = false;
    entry.outcome = "acknowledged";
    let envelope: string;
    try {
      envelope = JSON.stringify({ ok: true, value });
    } catch {
      entry.category = "result_serialization";
      failed = true;
      return failure("result_serialization", "Odoo RPC result could not be serialized");
    }
    const size = bytes(envelope);
    resultBytes += size;
    if (size > CODE_RPC_LIMITS.resultBytes || resultBytes > CODE_RPC_LIMITS.totalResultBytes) {
      entry.category = "result_limit";
      close("result_limit");
      return failure("result_limit", "Code Mode RPC results exceed the size limit");
    }
    return envelope;
  }
  function settleFailure(pending: Pending, error: unknown): string {
    const { entry } = pending;
    failed = true;
    if (closed)
      return failure(
        entry.category ?? "gate_closed",
        uncertain ? unknownMessage(pending) : "Code Mode RPC dispatch is closed",
      );
    pending.dispatched = false;
    if (error instanceof OdooSafetyError) {
      entry.outcome = "not_dispatched";
      entry.category = "write_not_approved";
      return failure("write_not_approved", "Odoo operation was not approved");
    }
    return !pending.metadata && definiteRejection(error)
      ? reject(entry, error)
      : settleUnknown(pending);
  }
  function reject(entry: CodeLedgerEntry, error: unknown): string {
    entry.outcome = "rejected";
    entry.category = errorCategory(error);
    return failure(
      entry.category,
      entry.category === "access_denied" ? "Odoo access denied" : "Odoo rejected the request",
    );
  }
  /** A transport failure after dispatch leaves the RPC outcome unknown. */
  function settleUnknown(pending: Pending): string {
    const { entry } = pending;
    entry.outcome = "unknown";
    entry.category = unknownCategory(pending);
    if (pending.mutating) {
      uncertain = true;
      close("unknown_write");
    }
    return failure(entry.category, unknownMessage(pending));
  }
  function unknownCategory(pending: Pending): string {
    if (pending.metadata) return "metadata_enqueue_unknown";
    return pending.mutating ? "unknown_write" : "connection_failed";
  }
  function unknownMessage(pending: Pending): string {
    if (pending.metadata) return "Metadata enqueue outcome is unknown";
    return pending.mutating
      ? "Odoo write outcome is unknown; do not retry automatically"
      : "Odoo connection failed";
  }
  /** Hand the dispatch slot to the next queued attempt, in FIFO order. */
  function release(pending: Pending): void {
    if (active !== pending) return;
    active = undefined;
    if (closed) return;
    const next = queued.shift();
    if (!next) return;
    // Reserve the slot before waking the continuation so fresh callers cannot jump FIFO.
    active = next.pending;
    next.resolve(true);
  }

  return {
    signal,
    close,
    snapshot: () => entries.map((entry) => ({ ...entry, effects: [...entry.effects] })),
    status: () => (uncertain ? "uncertain" : failed ? "failed" : "success"),
    async dispatch(encoded) {
      const admission = admit(encoded);
      if (typeof admission === "string") return admission;
      const { invoke, pending } = admission;
      if (active) {
        const admitted = await new Promise<boolean>((resolve) => queued.push({ pending, resolve }));
        // close() finalized queued entries synchronously. Do not mutate them after handback.
        if (!admitted || closed || signal.aborted)
          return failure("gate_closed", "Code Mode RPC dispatch is closed");
      } else active = pending;
      let abortListener: (() => void) | undefined;
      try {
        signal.throwIfAborted();
        // Policy and arguments are detached snapshots; this grant was reserved on admission.
        if (pending.mutating && !pending.metadata) operation.markWrite();
        pending.dispatched = true;
        const cancelled = new Promise<never>((_resolve, reject) => {
          abortListener = () => reject(new Error("Execution cancelled"));
          signal.addEventListener("abort", abortListener, { once: true });
          if (signal.aborted) abortListener();
        });
        const value = await Promise.race([invoke(), cancelled]);
        return acknowledge(pending, value);
      } catch (error) {
        return settleFailure(pending, error);
      } finally {
        if (abortListener) signal.removeEventListener("abort", abortListener);
        release(pending);
      }
    },
  };
}
