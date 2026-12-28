// hot_reload / hot_restart / daemon reload against a mock VM service.
//
// The mock speaks real JSON-RPC over a WebSocket, so the tools run through the
// same session registry and VmServiceClient they use against a live app.

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { MockVmServer } from '../../../shared/vm-service-client/tests/mock-server.js';
import { createRuntimeServer } from '../src/index.js';

type ToolReply = { isError?: boolean; content: Array<{ text: string }> };

const VM = {
  type: 'VM',
  name: 'vm',
  architectureBits: 64,
  hostCPU: 'x64',
  operatingSystem: 'windows',
  targetCPU: 'x64',
  version: '3.14.3',
  pid: 1,
  startTime: 0,
  isolates: [{ type: '@Isolate', id: 'isolates/1', name: 'main' }],
  isolateGroups: [],
};

let vm: MockVmServer;
let stateDir: string;
let client: Client;
let calls: Array<{ method: string; params: unknown }>;
let registered: Array<{ service: string; method: string; alias: string }>;

type RpcReply = { result: unknown } | { error: { code: number; message: string } };

function record(method: string, reply: () => RpcReply | Promise<RpcReply>) {
  vm.on(method, (params) => {
    calls.push({ method, params });
    return reply();
  });
}

beforeEach(async () => {
  stateDir = mkdtempSync(join(tmpdir(), 'flutter-ultra-reload-'));
  process.env['FLUTTER_ULTRA_STATE_DIR'] = stateDir;
  calls = [];
  registered = [];
  vm = new MockVmServer();
  vm.on('setClientName', () => ({ result: { type: 'Success' } }));
  vm.on('getVM', () => ({ result: VM }));
  vm.on('streamListen', (params) => {
    // Like DDS, replay the registered services to a new Service subscriber.
    if ((params as { streamId: string }).streamId === 'Service') {
      for (const s of registered) {
        vm.broadcast('streamNotify', {
          streamId: 'Service',
          event: { type: 'Event', kind: 'ServiceRegistered', timestamp: 1, ...s },
        });
      }
    }
    return { result: { type: 'Success' } };
  });
});

afterEach(async () => {
  vi.useRealTimers();
  await client?.close();
  await vm.stop();
  delete process.env['FLUTTER_ULTRA_STATE_DIR'];
  rmSync(stateDir, { recursive: true, force: true });
});

async function attach(): Promise<string> {
  const uri = await vm.start();
  const runtime = await createRuntimeServer({ keepAliveIntervalMs: 0 });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await runtime.server.mcp.connect(serverSide);
  client = new Client({ name: 'reload-test', version: '0.0.0' });
  await client.connect(clientSide);

  const attached = (await client.callTool({
    name: 'attach',
    arguments: { uri },
  })) as ToolReply;
  const { sessionId } = JSON.parse(attached.content[0]!.text) as { sessionId: string };

  return sessionId;
}

async function callTool(name: string, sessionId?: string) {
  const id = sessionId ?? (await attach());
  const reply = (await client.callTool(
    { name, arguments: { sessionId: id } },
    undefined,
    // Longer than any tool ceiling, so the MCP client never gives up first.
    { timeout: 600_000 },
  )) as ToolReply;
  return { isError: reply.isError === true, text: reply.content[0]!.text };
}

describe('hot_reload', () => {
  it('reports an error when the VM answers success:false', async () => {
    record('reloadSources', () => ({
      result: {
        type: 'ReloadReport',
        success: false,
        notices: [{ message: 'Error while starting Kernel isolate task' }],
      },
    }));

    const reply = await callTool('hot_reload');

    expect(reply.isError).toBe(true);
    expect(reply.text).toContain('Error while starting Kernel isolate task');
  });

  it('calls the reload service the flutter tool registered, whatever its prefix', async () => {
    registered = [{ service: 'reloadSources', method: 's7.reloadSources', alias: 'Flutter Tools' }];
    record('s7.reloadSources', () => ({ result: { type: 'Success' } }));
    record('reloadSources', () => ({ result: { type: 'ReloadReport', success: true } }));

    const reply = await callTool('hot_reload');

    expect(reply.isError).toBe(false);
    expect(calls.map((c) => c.method)).toEqual(['s7.reloadSources']);
    expect(calls[0]!.params).toEqual({ isolateId: 'isolates/1', force: false, pause: false });
  });

  it('reassembles the widget tree when it has to reload through the VM', async () => {
    record('reloadSources', () => ({ result: { type: 'ReloadReport', success: true } }));
    record('ext.flutter.reassemble', () => ({ result: {} }));

    const reply = await callTool('hot_reload');

    expect(reply.isError).toBe(false);
    expect(calls.map((c) => c.method)).toEqual(['reloadSources', 'ext.flutter.reassemble']);
  });
});

describe('hot_restart', () => {
  it('calls the registered hotRestart service', async () => {
    registered = [{ service: 'hotRestart', method: 's3.hotRestart', alias: 'Flutter Tools' }];
    record('s3.hotRestart', () => ({ result: { type: 'Success' } }));

    const reply = await callTool('hot_restart');

    expect(reply.isError).toBe(false);
    expect(calls.map((c) => c.method)).toEqual(['s3.hotRestart']);
  });

  it('does not take the DWDS restart, which reruns the already compiled app', async () => {
    registered = [{ service: 'hotRestart', method: 's0.hotRestart', alias: 'DWDS' }];
    record('s0.hotRestart', () => ({ result: { type: 'Success' } }));

    const reply = await callTool('hot_restart');

    expect(reply.isError).toBe(true);
    expect(reply.text).toContain('daemon_restart');
    expect(calls).toEqual([]);
  });

  it('prefers nothing but the flutter tool when DWDS is registered too', async () => {
    registered = [
      { service: 'hotRestart', method: 's0.hotRestart', alias: 'DWDS' },
      { service: 'hotRestart', method: 's1.hotRestart', alias: 'Flutter Tools' },
    ];
    record('s0.hotRestart', () => ({ result: { type: 'Success' } }));
    record('s1.hotRestart', () => ({ result: { type: 'Success' } }));

    const reply = await callTool('hot_restart');

    expect(reply.isError).toBe(false);
    expect(calls.map((c) => c.method)).toEqual(['s1.hotRestart']);
  });

  it('fails instead of reloading when no restart service is registered', async () => {
    record('reloadSources', () => ({ result: { type: 'ReloadReport', success: true } }));

    const reply = await callTool('hot_restart');

    expect(reply.isError).toBe(true);
    expect(calls).toEqual([]);
  });
});

// The tool ceilings are 60 s (reload) and 90 s (restart); the transport's own
// default of 30 s must not cut them short.
describe.each([
  { tool: 'hot_reload', service: 'reloadSources', slowMs: 45_000, limitMs: 55_000 },
  { tool: 'hot_restart', service: 'hotRestart', slowMs: 75_000, limitMs: 85_000 },
])('slow $tool', ({ tool, service, slowMs, limitMs }) => {
  async function start() {
    const method = `s0.${service}`;
    registered = [{ service, method, alias: 'Flutter Tools' }];
    let answer!: (reply: RpcReply) => void;
    let received!: () => void;
    const called = new Promise<void>((done) => (received = done));
    record(method, () => {
      received();
      return new Promise<RpcReply>((done) => (answer = done));
    });
    const sessionId = await attach();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const reply = callTool(tool, sessionId);
    await called;
    return { reply, answer: (r: RpcReply) => answer(r) };
  }

  it(`succeeds when the answer takes ${slowMs / 1000} s`, async () => {
    const { reply, answer } = await start();
    await vi.advanceTimersByTimeAsync(slowMs);
    answer({ result: { type: 'Success' } });

    expect(await reply).toMatchObject({ isError: false });
  });

  it('says it may still be running when no answer comes', async () => {
    const { reply } = await start();
    await vi.advanceTimersByTimeAsync(limitMs);

    const { isError, text } = await reply;
    expect(isError).toBe(true);
    expect(text).toContain('may still be running');
    expect(text).not.toContain('compile errors');
  });
});
