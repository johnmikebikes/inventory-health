// One recalculation at a time in this server process. A request that arrives while one
// is running is queued to run once right after (so settings saves are never lost).
let running: Promise<unknown> | null = null;
let pending: (() => Promise<unknown>) | null = null;

export function isRecomputing() {
  return running !== null;
}

export async function withRecomputeLock<T>(fn: () => Promise<T>): Promise<T | { queued: true }> {
  if (running) {
    pending = fn;
    return { queued: true };
  }
  running = fn();
  try {
    return (await running) as T;
  } finally {
    running = null;
    const next = pending;
    pending = null;
    if (next) withRecomputeLock(next).catch((e) => console.error("Queued recompute failed", e));
  }
}
