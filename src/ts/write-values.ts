import {
  type DocumentField,
  documentSave,
  documentSchema,
  OdooValidationError,
} from "@godoo-dev/client";
import type { Operation } from "./types.js";

type Values = Record<string, unknown>;
type Fields = Record<string, DocumentField>;
type ReadFields = (model: string) => Promise<Fields>;
type Target = "create" | "update" | { id?: number; specification?: Values };

function object(value: unknown): value is Values {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// atlas: base/relations-rpc-commands
// Convert only the wire format. The client checks ids, operations and nested values.
function rawCommand(value: unknown, field: string): Values {
  const error = `Expected a three-part relation command with zero in unused positions: ${field}`;
  if (!Array.isArray(value) || value.length !== 3) throw new OdooValidationError(error);
  const [code, id, data] = value;
  switch (code) {
    case 0:
      if (id === 0) return { op: "create", values: data };
      break;
    case 1:
      return { op: "update", id, values: data };
    case 2:
    case 3:
    case 4:
      if (data === 0) return { op: ["delete", "unlink", "link"][code - 2], id };
      break;
    case 5:
      if (id === 0 && data === 0) return { op: "clear" };
      break;
    case 6:
      if (id === 0) return { op: "set", ids: data };
  }
  throw new OdooValidationError(error);
}

function relationValue(value: unknown, type: string, field: string): Values | null {
  if (type !== "one2many" && type !== "many2many") {
    if (
      !["json", "properties", "properties_definition"].includes(type) &&
      Array.isArray(value) &&
      value.some(Array.isArray)
    ) {
      throw new OdooValidationError(`Expected One2many or Many2many: ${field}`);
    }
    return null;
  }
  if (object(value) && Object.hasOwn(value, "$commands")) return value;
  if (value === false || value === null) return null;
  if (!Array.isArray(value)) throw new OdooValidationError(`Expected relation commands: ${field}`);
  if (value.every((id) => Number.isSafeInteger(id) && id > 0)) return null;
  return { $commands: value.map((item) => rawCommand(item, field)) };
}

async function normalizeCommands(read: ReadFields, relation: string, items: unknown[]) {
  const commands = [];
  for (const item of items) {
    if (object(item) && (item.op === "create" || item.op === "update") && object(item.values)) {
      commands.push({ ...item, values: await normalize(read, relation, item.values) });
    } else {
      commands.push(item);
    }
  }
  return commands;
}

async function normalize(read: ReadFields, model: string, values: Values): Promise<Values> {
  const fields = await read(model);
  const result = { ...values };
  for (const [key, value] of Object.entries(values)) {
    const field = Object.hasOwn(fields, key) ? fields[key] : undefined;
    if (!field || field.readonly) continue; // The client supplies the field refusal.
    const wrapper = relationValue(value, field.type, `${model}.${key}`);
    if (!wrapper) continue;
    result[key] = wrapper;
    if (!field.relation || !Array.isArray(wrapper.$commands)) continue;
    result[key] = {
      ...wrapper,
      $commands: await normalizeCommands(read, field.relation, wrapper.$commands),
    };
  }
  return result;
}

/**
 * The client exposes its field checks and encoder through documentSave.
 * Forward document saves, but return the checked payload to CRUD callers
 * so they retain their own create/write RPCs, context and result types.
 */
export async function checkedSave(op: Operation, model: string, values: Values, target: Target) {
  const schemas = new Map<string, Fields>();
  async function read(name: string) {
    let fields = schemas.get(name);
    if (!fields) {
      fields = (await documentSchema(op.client, name)).fields;
      schemas.set(name, fields);
    }
    return fields;
  }

  const document = typeof target === "object" ? target : undefined;
  const input = await normalize(read, model, values);
  // Only a direct invoice create may supply the readonly discriminator.
  // Never relax the shared schema for nested updates of the same model.
  const extra: Values = {};
  if (
    model === "account.move" &&
    target !== "update" &&
    document?.id === undefined &&
    typeof input.move_type === "string"
  ) {
    const field = (await read(model)).move_type;
    if (field?.readonly && field.type === "selection") {
      extra.move_type = input.move_type;
      delete input.move_type;
    }
  }

  return documentSave(
    {
      async call<T>(name: string, method: string, args?: unknown[], kwargs?: Values) {
        if (method === "fields_get") return (await read(name)) as T;
        if (method !== "web_save" || !args || !object(args[1])) {
          throw new OdooValidationError("Expected document save values");
        }
        const payload = { ...args[1], ...extra };
        if (!document) return [payload] as T;
        op.markWrite();
        return op.client.call<T>(name, method, [args[0], payload], kwargs);
      },
    },
    model,
    input,
    { ...document, validate: true },
  );
}
