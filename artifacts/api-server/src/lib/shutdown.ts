import type { Server } from "node:http";

/** Stop scheduling immediately, then drain the selected batch before closing its database. */
export function startDrainingInterval(task: () => Promise<void>, intervalMs: number,
  onError: (error: unknown) => void) {
  let stopped = false;
  let active: Promise<void> | undefined;
  const run = () => {
    if (stopped || active) return;
    active = Promise.resolve().then(task);
    void active.finally(() => { active = undefined; }).catch(onError);
  };
  run();
  const timer = setInterval(run, intervalMs);
  timer.unref();
  return async () => {
    stopped = true;
    clearInterval(timer);
    await active;
  };
}

/** Drain HTTP requests and the recovery batch before closing the shared pools. */
export function createServerShutdown(server: Server, stopWorker: () => unknown | Promise<unknown>,
  closeDatabase: () => Promise<unknown>) {
  let pending: Promise<void> | undefined;
  return () => pending ??= (async () => {
    const stopped = Promise.resolve().then(stopWorker);
    const closed = new Promise<void>((resolve, reject) => {
      server.close(error => error ? reject(error) : resolve());
    });
    await Promise.all([stopped, closed]);
    await closeDatabase();
  })();
}
