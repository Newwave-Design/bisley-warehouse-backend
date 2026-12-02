/**
 * Stops a slow read being started again by everyone who asks for it. While a read for a key is running, every later
 * caller shares one more read that starts when it finishes. So at most one runs and one waits, and nobody is given
 * data that was read before they asked.
 */
export function shareReads<T>(read: (key: string) => Promise<T>): (key: string) => Promise<T> {
  const running = new Map<string, Promise<T>>();
  const waiting = new Map<string, Promise<T>>();

  const start = (key: string): Promise<T> => {
    const run = read(key);
    running.set(key, run);
    const done = () => { if (running.get(key) === run) running.delete(key); };
    run.then(done, done);
    return run;
  };

  return (key) => {
    const queued = waiting.get(key);
    if (queued) return queued;
    const current = running.get(key);
    if (!current) return start(key);
    const next = () => { waiting.delete(key); return start(key); };
    const after = current.then(next, next);
    waiting.set(key, after);
    return after;
  };
}

/** Times the steps of a slow job and logs them only when the whole of it was slow, finished or not. */
export function stepTimer(name: string, slowMs = 5000) {
  const started = Date.now();
  const steps: string[] = [];
  const stuck = setTimeout(() => console.warn(`[slow] ${name} still running after 30s. Done so far: ${steps.join(', ') || 'nothing'}`), 30_000);
  stuck.unref?.();
  return {
    step(label: string) { steps.push(`${label} ${Date.now() - started}ms`); },
    end() {
      clearTimeout(stuck);
      const total = Date.now() - started;
      if (total >= slowMs) console.warn(`[slow] ${name} took ${total}ms: ${steps.join(', ')}`);
    },
  };
}
