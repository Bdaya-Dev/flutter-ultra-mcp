// daemon_restart must not report ok when the flutter daemon says the reload
// failed. `app.restart` resolves with {code, message} either way.

import { describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

let daemonReply: { code: number; message: string };

vi.mock('../src/launchApp.js', () => ({
  createLaunchService: () => ({
    restart: async () => daemonReply,
    shutdown: async () => {},
  }),
}));

const { createRuntimeServer } = await import('../src/index.js');

async function daemonRestart(): Promise<{ isError?: boolean; content: Array<{ text: string }> }> {
  const runtime = await createRuntimeServer({ keepAliveIntervalMs: 0 });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await runtime.server.mcp.connect(serverSide);
  const client = new Client({ name: 'daemon-restart-test', version: '0.0.0' });
  await client.connect(clientSide);
  try {
    return (await client.callTool({
      name: 'daemon_restart',
      arguments: { jobId: 'job-0000-0000' },
    })) as never;
  } finally {
    await client.close();
  }
}

describe('daemon_restart', () => {
  it('returns an error when the daemon answers a non-zero code', async () => {
    daemonReply = { code: 1, message: 'Hot reload was rejected' };
    const reply = await daemonRestart();
    expect(reply.isError).toBe(true);
    expect(reply.content[0]!.text).toContain('Hot reload was rejected');
  });

  it('returns ok when the daemon answers code 0', async () => {
    daemonReply = { code: 0, message: '' };
    const reply = await daemonRestart();
    expect(reply.isError).toBeFalsy();
  });
});
