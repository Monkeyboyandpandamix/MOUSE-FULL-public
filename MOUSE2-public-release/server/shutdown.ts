/**
 * Graceful shutdown (SHUTDOWN-1). Electron and service managers stop the
 * server with SIGTERM; without a handler Node exited at once, so runtime state
 * was not saved and helper processes started with stdio "ignore" (serial
 * passthrough, NTRIP, GPS inject) outlived the server and kept their serial
 * and UDP ports busy for the next start.
 */
type ShutdownTask = { name: string; run: () => void | Promise<void> };

const tasks: ShutdownTask[] = [];
let running: Promise<void> | null = null;

/** Register cleanup to run once when the server shuts down (in registration order, concurrently awaited). */
export function onShutdown(name: string, run: () => void | Promise<void>): void {
  tasks.push({ name, run });
}

/** Run every registered task once; later calls return the same promise. Never rejects. */
export function runShutdownTasks(timeoutMs = 4000): Promise<void> {
  if (running) return running;
  running = (async () => {
    const all = tasks.map(async (t) => {
      try {
        await t.run();
      } catch (err: any) {
        console.warn(`[shutdown] ${t.name} failed: ${err?.message || err}`);
      }
    });
    let timer: NodeJS.Timeout | null = null;
    await Promise.race([
      Promise.all(all),
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          console.warn(`[shutdown] cleanup still running after ${timeoutMs} ms; exiting anyway`);
          resolve();
        }, timeoutMs);
        timer.unref?.();
      }),
    ]);
    if (timer) clearTimeout(timer);
  })();
  return running;
}

/** Test seam. */
export function __resetShutdownForTests(): void {
  tasks.length = 0;
  running = null;
}
