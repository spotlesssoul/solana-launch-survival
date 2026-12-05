// Token-bucket rate limiter with a FIFO queue.
// schedule(fn) runs fn when a token is available; calls are spaced so the
// sustained rate never exceeds `perMin`. Bursts are absorbed by the queue.
export function createLimiter(perMin, label) {
  const intervalMs = Math.ceil(60000 / perMin);
  let nextSlot = 0; // earliest ms a call may start
  let chain = Promise.resolve();

  function schedule(fn) {
    const run = chain.then(async () => {
      const now = Date.now();
      const wait = Math.max(0, nextSlot - now);
      nextSlot = Math.max(now, nextSlot) + intervalMs;
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      return fn();
    });
    // Keep the chain alive even if one call rejects.
    chain = run.catch(() => {});
    return run;
  }

  return { schedule, label, perMin };
}
