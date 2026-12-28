// Minimal Zod-to-JSON-Schema converter for the MCP `inputSchema` field.
//
// We intentionally avoid pulling in `zod-to-json-schema` (extra dep, ~80 KB)
// because we only need to advertise the *shape* — the actual validation
// happens via Zod itself in the request handler.
//
// Recursive z.lazy() schemas (e.g. FinderSchema → descendant → FinderSchema)
// are cycle-guarded by tracking visited lazy bodies in a per-conversion set.

import type { ZodTypeAny } from 'zod';

export interface JsonSchema {
  type?: string | string[];
  properties?: Record<string, JsonSchema>;
  required?: string[];
  items?: JsonSchema;
  enum?: unknown[];
  oneOf?: JsonSchema[];
  anyOf?: JsonSchema[];
  default?: unknown;
  description?: string;
  additionalProperties?: boolean | JsonSchema;
}

export function zodToJsonSchema(schema: ZodTypeAny): JsonSchema {
  return convert(schema, new WeakSet());
}

// Normalise a tool's top-level Zod schema into a JSON Schema that MCP accepts
// as a tool `inputSchema`.
//
// MCP requires every tool's top-level `inputSchema` to be an object schema
// (`type: "object"`); Claude Code's validator rejects anything else with
// `expected "object"`. A tool whose input is a top-level union — e.g. `swipe`'s
// coordinate-vs-element form via `z.union([...])` — otherwise serialises to a
// bare `{ anyOf: [...] }` (or `{ oneOf: [...] }` for a discriminated union)
// with no top-level `type`, which fails that check. We wrap such roots so the
// schema advertises `type: "object"` while the branch constraints still apply:
// a valid instance must be an object AND match one of the union branches.
//
// Applying this at the single `defineTool` chokepoint fixes every current and
// future tool, not just the one that surfaced the bug.
export function toInputJsonSchema(schema: ZodTypeAny): JsonSchema {
  const json = zodToJsonSchema(schema);
  if (json.type === 'object') return json;
  // Top-level union (anyOf/oneOf) or any other rootless schema (e.g. a no-arg
  // tool that converted to `{}`): present an object schema to MCP while keeping
  // the original constraints.
  const wrapped: JsonSchema = { type: 'object', ...json };
  if (wrapped.properties === undefined) wrapped.properties = {};
  return wrapped;
}

// The fields of a schema's definition that this converter reads.
interface SchemaDef {
  type: string;
  element: ZodTypeAny;
  innerType: ZodTypeAny;
  defaultValue: unknown;
  options: ZodTypeAny[];
  discriminator?: string;
  valueType: ZodTypeAny;
  getter(): ZodTypeAny;
}

function defOf(schema: ZodTypeAny): SchemaDef {
  return schema.def as unknown as SchemaDef;
}

function convert(schema: ZodTypeAny, lazyBodies: WeakSet<object>): JsonSchema {
  const def = defOf(schema);
  switch (def.type) {
    case 'object':
      return convertObject(schema, lazyBodies);
    case 'string':
      return { type: 'string' };
    case 'number':
      return { type: 'number' };
    case 'boolean':
      return { type: 'boolean' };
    case 'array':
      return { type: 'array', items: convert(def.element, lazyBodies) };
    case 'enum':
      return {
        type: 'string',
        enum: (schema as unknown as { options: string[] }).options,
      };
    case 'literal':
      return {
        type: 'string',
        enum: [(schema as unknown as { value: unknown }).value],
      };
    case 'optional':
    case 'nullable':
      return convert(def.innerType, lazyBodies);
    case 'default':
      return { ...convert(def.innerType, lazyBodies), default: def.defaultValue };
    case 'union': {
      const branches = def.options.map((s) => convert(s, lazyBodies));
      return def.discriminator === undefined ? { anyOf: branches } : { oneOf: branches };
    }
    case 'record':
      return { type: 'object', additionalProperties: convert(def.valueType, lazyBodies) };
    case 'lazy': {
      // Cycle guard: each lazy node is unique in the schema graph; if we
      // recursed into the same lazy node already, break with an open schema.
      // The runtime Zod validator still enforces the actual recursive shape.
      if (lazyBodies.has(schema as unknown as object)) {
        return {};
      }
      lazyBodies.add(schema as unknown as object);
      return convert(def.getter(), lazyBodies);
    }
    case 'unknown':
    case 'any':
      return {};
    default:
      // Unrecognised — degrade to `{}` so the LLM sees the slot but loses typing.
      return {};
  }
}

function convertObject(schema: ZodTypeAny, lazyBodies: WeakSet<object>): JsonSchema {
  const shape = (schema as unknown as { shape: Record<string, ZodTypeAny> }).shape;
  const properties: Record<string, JsonSchema> = {};
  const required: string[] = [];
  for (const [key, value] of Object.entries(shape)) {
    properties[key] = convert(value, lazyBodies);
    if (!isOptional(value)) required.push(key);
  }
  const out: JsonSchema = { type: 'object', properties };
  if (required.length > 0) out.required = required;
  return out;
}

function isOptional(schema: ZodTypeAny): boolean {
  const { type } = defOf(schema);
  return type === 'optional' || type === 'default' || type === 'nullable';
}
