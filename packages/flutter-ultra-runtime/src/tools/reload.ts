// Hot reload and hot restart for an attached session.
//
// `flutter run` and `flutter attach` register `reloadSources` and `hotRestart`
// services on the VM service (flutter_tools/lib/src/vmservice.dart). Those
// recompile the changed sources and reassemble the widgets. The VM's own
// `reloadSources` does neither, so it is only used when nothing is registered.

import { InvalidToolInputError } from '@flutter-ultra/mcp-runtime';
import {
  ConnectionTimeoutError,
  RpcError,
  type VmServiceClient,
} from '@flutter-ultra/vm-service-client';

const FLUTTER_TOOL_ALIAS = 'Flutter Tools';

// Just under the tools' ceilings (60 s and 90 s), so the call reports the
// timeout itself. The transport's default of 30 s is too short for a large app.
const RELOAD_TIMEOUT_MS = 55_000;
const RESTART_TIMEOUT_MS = 85_000;

interface ReloadReport {
  success?: boolean;
  notices?: Array<{ message?: string }>;
}

export async function mainIsolateId(client: VmServiceClient, action: string): Promise<string> {
  const vm = await client.getVM();
  const isolateId = vm.isolates[0]?.id;
  if (!isolateId) throw new InvalidToolInputError(`Session has no isolates; cannot ${action}.`);
  return isolateId;
}

export async function hotReload(client: VmServiceClient, isolateId: string) {
  const method = client.getRegisteredService('reloadSources', FLUTTER_TOOL_ALIAS);
  if (method) {
    const result = await call(client, method, 'Hot reload', RELOAD_TIMEOUT_MS, {
      isolateId,
      force: false,
      pause: false,
    });
    return { method, reassembled: true, result };
  }

  const result = await call(client, 'reloadSources', 'Hot reload', RELOAD_TIMEOUT_MS, {
    isolateId,
    force: false,
    pause: false,
  });
  const report = result as ReloadReport;
  if (report.success !== true) {
    const reasons = (report.notices ?? []).flatMap((n) => (n.message ? [n.message] : []));
    throw new Error(
      `Hot reload failed: ${reasons.join('; ') || 'the VM rejected the new sources'}. ` +
        'No flutter tool reload service is registered; is `flutter run` still running?',
    );
  }
  // A VM reload swaps code but does not rebuild; a non-Flutter isolate has no
  // reassemble extension.
  let reassembled = true;
  try {
    await client.callServiceExtension('ext.flutter.reassemble', { isolateId });
  } catch {
    reassembled = false;
  }
  return { method: 'reloadSources', reassembled, result };
}

export async function hotRestart(client: VmServiceClient) {
  const method = client.getRegisteredService('hotRestart', FLUTTER_TOOL_ALIAS);
  if (!method) {
    throw new Error(
      'Hot restart failed: the flutter tool registered no hotRestart service (it does not on web). ' +
        'Press R in the `flutter run` terminal, or for a launch_app job call daemon_restart with fullRestart: true.',
    );
  }
  const result = await call(client, method, 'Hot restart', RESTART_TIMEOUT_MS, { pause: false });
  return { method, result };
}

/** `app.restart` answers `{code, message}`; a non-zero code is a failed reload. */
export function assertDaemonRestartSucceeded(result: unknown): void {
  const { code, message } = (result ?? {}) as { code?: number; message?: string };
  if (code !== undefined && code !== 0) {
    throw new Error(`Reload failed (code ${code}): ${message ?? 'no message'}`);
  }
}

async function call(
  client: VmServiceClient,
  method: string,
  label: string,
  timeoutMs: number,
  args: Record<string, string | boolean>,
) {
  try {
    return await client.callServiceExtension(method, { args, timeoutMs });
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err);
    let hint = '';
    if (err instanceof ConnectionTimeoutError) {
      hint = ' It may still be running; check the flutter run output before retrying.';
    } else if (err instanceof RpcError) {
      hint = ' See the flutter run output for compile errors.';
    }
    throw new Error(`${label} failed: ${reason}.${hint}`);
  }
}
