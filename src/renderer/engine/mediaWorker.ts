// Client for the media worker processes (see src/worker). Frame data goes over
// MessagePorts straight to the workers; if a port is not connected yet the call
// falls back to the main-process IPC handlers, which run the same code.
import { api } from '../api';
import { WORKER_STOPPED } from '../core/readProblem';
import { t } from '../i18n';
import type { DecoderSpec, ExportResult, ExportSpec, MatteSpec } from '../../shared/api';

type Role = 'decode' | 'encode';

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
}

const ports: Partial<Record<Role, MessagePort>> = {};
/**
 * Calls waiting for an answer, by the port they went out on. A worker answers only on its own
 * port: when it stops (it crashed or was killed; main starts a new one and sends its port), the
 * calls still waiting on the old port reject, or an export would wait for them for ever.
 */
const pending = new Map<MessagePort, Map<number, Pending>>();
let seq = 1;

/**
 * The error of a call whose worker stopped before answering. The export and Remove background
 * both show it, so its words name no action: "Try again" (the dialog's title says which). Its
 * name (WORKER_STOPPED) tells the export that no file is to blame.
 */
function stopped(role: Role): Error {
  const e = new Error(t(role === 'encode' ? 'export.workerStopped' : 'export.decoderStopped'));
  e.name = WORKER_STOPPED;
  return e;
}

/** The worker behind `port` is gone: what still waits on it rejects, and so does every later call. */
function drop(port: MessagePort, role: Role): void {
  const calls = pending.get(port);
  if (!calls) return;
  pending.delete(port);
  const e = stopped(role);
  for (const p of calls.values()) p.reject(e);
}

window.addEventListener('message', (ev) => {
  const data = ev.data as { type?: string; role?: Role } | null;
  if (ev.source !== window || data?.type !== 'vr-media-port' || !data.role || !ev.ports[0]) return;
  const role = data.role;
  const port = ev.ports[0];
  const old = ports[role];
  if (old) {
    old.close();
    drop(old, role);
  }
  const calls = new Map<number, Pending>();
  pending.set(port, calls);
  port.onmessage = (m) => {
    const { id, result, error } = m.data as { id: number; result?: unknown; error?: string };
    const p = calls.get(id);
    if (!p) return;
    calls.delete(id);
    if (error !== undefined) p.reject(new Error(error));
    else p.resolve(result);
  };
  // Where the browser tells that the other end is gone, the calls end at once, before the new port arrives.
  port.addEventListener('close', () => drop(port, role));
  port.start();
  ports[role] = port;
});

function call<T>(role: Role, method: keyof typeof api & string, args: unknown[]): Promise<T> {
  const port = ports[role];
  if (!port) return (api[method] as (...a: unknown[]) => Promise<T>)(...args);
  const calls = pending.get(port);
  // Its worker is gone and the new one has not sent its port yet.
  if (!calls) return Promise.reject(stopped(role));
  return new Promise<T>((resolve, reject) => {
    const id = seq++;
    calls.set(id, { resolve: resolve as (v: unknown) => void, reject });
    port.postMessage({ id, method, args });
  });
}

export function workersConnected(): boolean {
  return !!ports.decode && pending.has(ports.decode) && !!ports.encode && pending.has(ports.encode);
}

export const mediaWorker = {
  decoderOpen: (spec: DecoderSpec) => call<string>('decode', 'decoderOpen', [spec]),
  decoderRead: (id: string) => call<Uint8Array | null>('decode', 'decoderRead', [id]),
  decoderClose: (id: string) => call<void>('decode', 'decoderClose', [id]),
  exportStart: (spec: ExportSpec) => call<string>('encode', 'exportStart', [spec]),
  // Not transferred: Electron drops messages that transfer ArrayBuffers to a
  // Node process, so the frame is copied into the message instead.
  exportFrame: (jobId: string, data: Uint8Array) => call<void>('encode', 'exportFrame', [jobId, data]),
  exportFinish: (jobId: string) => call<ExportResult>('encode', 'exportFinish', [jobId]),
  exportCancel: (jobId: string) => call<void>('encode', 'exportCancel', [jobId]),
  matteStart: (spec: MatteSpec) => call<string>('encode', 'matteStart', [spec]),
};
