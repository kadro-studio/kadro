// Background jobs (editing proxies, and the tool copies a task id can cancel: stabilisation, smooth slow
// motion, noise reduction) take turns here (Settings → Performance): at most `maxJobs` at once, and none
// starts while an export runs when `holdJobs` is on. With no limit a job starts at once, in the same call,
// exactly as before. No job in a slot ever waits for another slotted job, so the queue cannot deadlock.
export interface SlotOptions {
  /** Aborting removes a job that still waits: it then rejects with Error('Cancelled') and never runs. */
  signal?: AbortSignal;
  /** Called once when the job has to wait (not when it starts at once). */
  onQueued?: () => void;
  /** Waits in front of the proxies (a tool copy the user asked for). */
  front?: boolean;
}
interface Waiting {
  start: () => void;
  front: boolean;
  drop: () => void;
}
let maxJobs = 0;
let holdJobs = false;
let exporting = false;
let running = 0;
const queue: Waiting[] = [];
const mayStart = () => !(holdJobs && exporting) && (maxJobs === 0 || running < maxJobs);
function pump(): void {
  while (queue.length && mayStart()) queue.shift()!.start();
}
/**
 * Runs `job` once it may start: at once (in this call) when nothing waits and the limits allow it, else in
 * turn. Tool copies (`front`) wait before the proxies. Settles as `job` does.
 */
export function withJobSlot<T>(job: () => Promise<T>, opts: SlotOptions = {}): Promise<T> {
  const run = (): Promise<T> => {
    running++;
    let p: Promise<T>;
    try {
      p = job();
    } catch (e) {
      p = Promise.reject(e);
    }
    return p.finally(() => {
      running--;
      pump();
    });
  };
  if (mayStart() && queue.length === 0) return run();
  return new Promise<T>((resolve, reject) => {
    const w: Waiting = {
      front: !!opts.front,
      start: () => {
        opts.signal?.removeEventListener('abort', w.drop);
        run().then(resolve, reject);
      },
      drop: () => {
        const i = queue.indexOf(w);
        if (i >= 0) queue.splice(i, 1);
        reject(new Error('Cancelled'));
        pump();
      },
    };
    if (opts.signal?.aborted) return reject(new Error('Cancelled'));
    opts.signal?.addEventListener('abort', w.drop, { once: true });
    const at = w.front ? queue.findIndex((x) => !x.front) : -1;
    if (at >= 0) queue.splice(at, 0, w);
    else queue.push(w);
    opts.onQueued?.();
  });
}
/** The limits (0 = no limit); jobs already running count, and waiting jobs start if they now may. */
export function setJobLimits(l: { maxJobs: number; holdJobs: boolean }): void {
  maxJobs = l.maxJobs;
  holdJobs = l.holdJobs;
  pump();
}
/** Whether an export runs (perf.ts); waiting jobs start if they now may. */
export function setExporting(on: boolean): void {
  exporting = on;
  pump();
}
/** The window is gone or the app quits: every waiting job rejects with Error('Cancelled') and never starts. */
export function dropWaiting(): void {
  for (const w of queue.splice(0)) w.drop();
}
export const slotState = () => ({ running, queued: queue.length, maxJobs, holdJobs, exporting });
