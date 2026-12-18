// Replacing a file on Windows fails with EPERM, EACCES or EBUSY while another program has it open, even
// only to read it: an antivirus scanning a file just written, a cloud-sync client, the search indexer, a
// backup tool. They let go within moments, so the step is tried again for a short while before the error
// is passed on. Any other error, and every error on other systems, is passed on at once.
import fs from 'node:fs';

const HELD = new Set(['EPERM', 'EACCES', 'EBUSY']);

/** Runs `op`, and again while it fails because a file is held open (Windows), for up to `waitMs`. */
export async function whileHeld<T>(op: () => Promise<T>, waitMs = 3000): Promise<T> {
  const start = Date.now();
  for (let delay = 10; ; delay = Math.min(delay * 2, 250)) {
    try {
      return await op();
    } catch (e) {
      const code = (e as NodeJS.ErrnoException | null)?.code;
      if (process.platform !== 'win32' || !code || !HELD.has(code) || Date.now() - start + delay > waitMs) throw e;
      await new Promise((r) => setTimeout(r, delay));
    }
  }
}

/** fs.promises.rename that waits out another program holding either file open (see above). */
export const renameRetrying = (from: string, to: string): Promise<void> => whileHeld(() => fs.promises.rename(from, to));
