// E2E: edit a source file of a running app, hot reload, and read the new text
// back from the app.
//
// Uses the flutter-tester device, so it needs a Flutter SDK but no display,
// browser or emulator. Runs when CI is set.

import { spawn, type ChildProcess } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const ROOT = resolve(import.meta.dirname, '../../..');
const SERVER_BIN = resolve(ROOT, 'packages/flutter-ultra-runtime/dist/bin.cjs');
const APP_DIR = resolve(ROOT, 'examples/counter-app');
const MAIN_DART = resolve(APP_DIR, 'lib/main.dart');
const ORIGINAL_TEXT = 'You have pushed the button this many times:';

let proc: ChildProcess;
let nextId = 1;
let buffer = '';
const pending = new Map<number, (msg: { result?: unknown; error?: unknown }) => void>();

function request(method: string, params: unknown): Promise<{ result?: unknown; error?: unknown }> {
  const id = nextId++;
  return new Promise((done) => {
    pending.set(id, done);
    proc.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
  });
}

async function call(name: string, args: Record<string, unknown>) {
  const reply = await request('tools/call', { name, arguments: args });
  const result = reply.result as { isError?: boolean; content: Array<{ text: string }> };
  return { isError: result.isError === true, text: result.content[0]!.text };
}

async function callOk(name: string, args: Record<string, unknown>) {
  const reply = await call(name, args);
  if (reply.isError) throw new Error(`${name}: ${reply.text}`);
  return JSON.parse(reply.text) as Record<string, unknown>;
}

describe.skipIf(!process.env.CI)('E2E: hot reload shows edited source', () => {
  const source = process.env.CI ? readFileSync(MAIN_DART, 'utf8') : '';
  let jobId = '';
  let sessionId = '';

  async function widgetTree(): Promise<string> {
    const reply = await callOk('call_vm_service_method', {
      sessionId,
      method: 'ext.flutter.debugDumpApp',
      isolateId: (await callOk('call_vm_service_method', { sessionId, method: 'getVM' }).then(
        (r) => (r['result'] as { isolates: Array<{ id: string }> }).isolates[0]!.id,
      )) as string,
    });
    return (reply['result'] as { data: string }).data;
  }

  function edit(text: string): void {
    writeFileSync(MAIN_DART, source.replace(ORIGINAL_TEXT, text));
  }

  beforeAll(async () => {
    proc = spawn('node', [SERVER_BIN], {
      stdio: ['pipe', 'pipe', 'ignore'],
      env: { ...process.env, LOG_LEVEL: 'warn' },
    });
    proc.stdout!.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.startsWith('{')) continue;
        const msg = JSON.parse(line) as { id?: number };
        if (msg.id !== undefined) pending.get(msg.id)?.(msg);
      }
    });
    await request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'e2e-hot-reload', version: '0.0.0' },
    });

    const launched = await callOk('launch_app', {
      projectDir: APP_DIR,
      target: 'lib/main.dart',
      device: 'flutter-tester',
    });
    jobId = launched['jobId'] as string;
    for (let i = 0; i < 120 && !sessionId; i++) {
      await new Promise((r) => setTimeout(r, 2_000));
      const { job } = (await callOk('poll_launch_app', { jobId })) as {
        job: { stage: string; sessionId?: string; errorMessage?: string };
      };
      if (job.stage === 'failed') throw new Error(`launch failed: ${job.errorMessage}`);
      if (job.stage === 'attached' && job.sessionId) sessionId = job.sessionId;
    }
    expect(sessionId).not.toBe('');
  }, 300_000);

  afterAll(async () => {
    if (source) writeFileSync(MAIN_DART, source);
    if (jobId) await call('stop_app', { jobId });
    proc?.stdin?.end();
    proc?.kill();
  }, 60_000);

  it('hot_reload puts the new text on screen', { timeout: 120_000 }, async () => {
    expect(await widgetTree()).toContain(ORIGINAL_TEXT);

    edit('Edited for hot reload');
    await callOk('hot_reload', { sessionId });

    expect(await widgetTree()).toContain('Edited for hot reload');
  });

  it('hot_reload fails when the new source does not compile', { timeout: 120_000 }, async () => {
    writeFileSync(MAIN_DART, `${source}\nthis does not compile\n`);

    const reply = await call('hot_reload', { sessionId });

    expect(reply.isError).toBe(true);
  });

  it('hot_restart runs the edited source again', { timeout: 120_000 }, async () => {
    edit('Edited for hot restart');
    await callOk('hot_restart', { sessionId });
    // The new isolate needs a moment to build its first frame.
    await expect
      .poll(widgetTree, { timeout: 30_000, interval: 1_000 })
      .toContain('Edited for hot restart');
  });
});
