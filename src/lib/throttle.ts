export interface Throttled {
  /** Runs the function now when the interval is over, otherwise once at its end. */
  (): void;
  /** Runs a pending call now. */
  flush(): void;
  /** Drops a pending call. */
  cancel(): void;
}

/**
 * Limits how often `fn` runs: at most once per `intervalMs`, the first call at once (leading) and
 * the last call of a burst at the end of the interval (trailing), so that the final state is never
 * lost.
 */
export function throttle(fn: () => void, intervalMs: number): Throttled {
  let lastRun = Number.NEGATIVE_INFINITY;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const run = (): void => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    lastRun = Date.now();
    fn();
  };

  const throttled = (() => {
    if (timer !== null) return;
    const wait = lastRun + intervalMs - Date.now();
    if (wait <= 0) run();
    else timer = setTimeout(run, wait);
  }) as Throttled;

  throttled.flush = () => {
    if (timer !== null) run();
  };
  throttled.cancel = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };
  return throttled;
}
