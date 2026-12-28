import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { keepListedSchemas } from './listedSchema.js';

async function listedInputSchema(shape: z.ZodRawShape) {
  const server = new McpServer({ name: 'test', version: '0.0.0' });
  keepListedSchemas(server);
  server.registerTool('t', { inputSchema: shape }, async () => ({ content: [] }));
  const client = new Client({ name: 'test', version: '0.0.0' });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  const { tools } = await client.listTools();
  await client.close();
  return tools[0]!.inputSchema;
}

describe('keepListedSchemas', () => {
  it('lists schemas the way they were listed with zod 3', async () => {
    const schema = await listedInputSchema({
      count: z.number().int(),
      defines: z.record(z.string(), z.string()),
      finder: z.discriminatedUnion('kind', [
        z.object({ kind: z.literal('key') }),
        z.object({ kind: z.literal('text') }),
      ]),
    });

    expect(schema['additionalProperties']).toBe(false);
    expect(schema.properties!['count']).toEqual({ type: 'integer' });
    expect(schema.properties!['defines']).toEqual({
      type: 'object',
      additionalProperties: { type: 'string' },
    });
    expect(schema.properties!['finder']).toMatchObject({
      anyOf: [{ additionalProperties: false }, { additionalProperties: false }],
    });
  });

  it('leaves a tool without input open', async () => {
    expect(await listedInputSchema({})).not.toHaveProperty('additionalProperties');
  });
});
