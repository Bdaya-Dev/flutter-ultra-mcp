#!/usr/bin/env node
/**
 * Check the npm tarball the way a user gets it: pack it, install it into an
 * empty folder, then start every server in its .mcp.json and ask for the tool
 * list. Exits non-zero if anything the package points at is missing.
 *
 * Usage:  npm run bundle && npm run verify:package
 */

import { execSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const { name } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
const work = mkdtempSync(join(tmpdir(), 'flutter-ultra-pack-'));
const install = join(work, 'install');
const data = join(work, 'data');

/** initialize + tools/list against one server process. */
function listTools(command, args, env) {
  return new Promise((done, fail) => {
    const child = spawn(command, args, { cwd: work, env, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (err, tools) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const report = () => {
        if (err) fail(new Error(`${err}\n${stderr.slice(-2000)}`));
        else done(tools);
      };
      // Wait for the process to go: Windows cannot delete its working folder.
      if (child.exitCode !== null || child.signalCode !== null) return report();
      child.once('exit', report);
      child.kill();
    };
    const timer = setTimeout(() => finish('no tools/list answer within 30s'), 30_000);
    const send = (msg) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n');

    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.on('exit', (code) => finish(`server exited with code ${code}`));
    child.stdin.on('error', () => {});
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      const lines = stdout.split('\n');
      stdout = lines.pop() ?? '';
      for (const line of lines) {
        if (!line.startsWith('{')) continue;
        const msg = JSON.parse(line);
        if (msg.error) finish(`JSON-RPC error: ${msg.error.message}`);
        else if (msg.id === 1) {
          send({ method: 'notifications/initialized' });
          send({ id: 2, method: 'tools/list' });
        } else if (msg.id === 2) finish(null, msg.result.tools);
      }
    });
    send({
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'verify-package', version: '0.0.0' },
      },
    });
  });
}

const failures = [];
try {
  mkdirSync(install);
  writeFileSync(join(install, 'package.json'), '{"private":true}\n');
  // --ignore-scripts: pack what is on disk, as built and bundled by the caller.
  const packed = JSON.parse(
    execSync(`npm pack --json --ignore-scripts --pack-destination "${work}"`, {
      cwd: root,
      encoding: 'utf8',
    }),
  );
  const tarball = join(work, packed[0].filename);
  execSync(`npm install "${tarball}" --no-audit --no-fund`, { cwd: install, stdio: 'inherit' });

  const pluginRoot = join(install, 'node_modules', ...name.split('/'));
  const vars = { CLAUDE_PLUGIN_ROOT: pluginRoot, CLAUDE_PLUGIN_DATA: data };
  const expand = (text) => text.replace(/\$\{(\w+)\}/g, (all, key) => vars[key] ?? all);
  const json = (file) => JSON.parse(readFileSync(join(pluginRoot, file), 'utf8'));

  // Claude Code loads hooks/hooks.json from the plugin root by convention.
  if (!existsSync(join(pluginRoot, 'hooks/hooks.json'))) {
    failures.push('hooks/hooks.json is not in the package');
  }

  const servers = Object.entries(json('.mcp.json').mcpServers);
  for (const [server, config] of servers) {
    const env = { ...process.env };
    for (const [key, value] of Object.entries(config.env ?? {})) env[key] = expand(value);
    try {
      const tools = await listTools(config.command, config.args.map(expand), env);
      if (tools.length === 0) throw new Error('tools/list returned no tools');
      console.log(`ok   ${server}: ${tools.length} tools`);
    } catch (err) {
      failures.push(`${server}: ${err.message}`);
    }
  }
  if (servers.length === 0) failures.push('.mcp.json lists no servers');
} finally {
  try {
    rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  } catch (err) {
    console.warn(`could not remove ${work}: ${err.message}`);
  }
}

if (failures.length > 0) {
  console.error(`\nThe packed package is broken:\n\n${failures.join('\n\n')}`);
  process.exit(1);
}
console.log('\nThe packed package installs and every server starts.');
