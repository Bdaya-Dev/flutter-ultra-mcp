// Keeps the input schemas in tools/list in the form clients saw with zod 3.
//
// zod 4 renders the same schema differently: plain objects lose
// `additionalProperties: false`, integers and records gain bounds that say
// nothing, and discriminated unions switch from `anyOf` to `oneOf`.

import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

type Schema = Record<string, unknown>;

export function toListedSchema<T>(schema: T): T {
  if (Array.isArray(schema)) return schema.map((s: unknown) => toListedSchema(s)) as T;
  if (schema === null || typeof schema !== 'object') return schema;
  const out: Schema = { ...(schema as Schema) };

  // Only descend into keywords that hold schemas, so default values stay as they are.
  if (out['properties']) {
    out['properties'] = Object.fromEntries(
      Object.entries(out['properties'] as Schema).map(([k, v]) => [k, toListedSchema(v)]),
    );
  }
  for (const key of ['items', 'additionalProperties', 'anyOf', 'allOf', 'oneOf']) {
    if (key in out) out[key] = toListedSchema(out[key]);
  }

  if (out['oneOf']) {
    out['anyOf'] = out['oneOf'];
    delete out['oneOf'];
  }
  // A tool without any input was listed without it before, too.
  const hasProperties = Object.keys(out['properties'] ?? {}).length > 0;
  if (out['type'] === 'object' && hasProperties && !('additionalProperties' in out)) {
    out['additionalProperties'] = false;
  }
  if (out['maximum'] === Number.MAX_SAFE_INTEGER) delete out['maximum'];
  if (out['minimum'] === Number.MIN_SAFE_INTEGER) delete out['minimum'];
  if (out['format'] === 'date-time') delete out['pattern'];
  if (JSON.stringify(out['propertyNames']) === '{"type":"string"}') delete out['propertyNames'];
  return out as T;
}

/**
 * Apply `toListedSchema` to everything an McpServer lists. The SDK has no option
 * for this, so wrap the handler it installs. Call before registering any tool.
 */
export function keepListedSchemas(mcp: McpServer): void {
  const server = mcp.server;
  const install = server.setRequestHandler.bind(server);
  server.setRequestHandler = ((schema: unknown, handler: (...args: unknown[]) => unknown) => {
    if (schema !== ListToolsRequestSchema) return install(schema as never, handler as never);
    return install(ListToolsRequestSchema, async (...args) => {
      const result = (await handler(...args)) as { tools: { inputSchema: Schema }[] };
      return {
        ...result,
        tools: result.tools.map((t) => ({ ...t, inputSchema: toListedSchema(t.inputSchema) })),
      } as never;
    });
  }) as typeof server.setRequestHandler;
}
