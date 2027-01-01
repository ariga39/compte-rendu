const SWEEP_MINUTE = 17;
const MAX_TIMER_DELAY_MS = 2_147_483_647;

export interface SweepClock {
  readonly now: () => number;
  readonly setTimeout: (callback: () => void, delayMs: number) => ReturnType<typeof setTimeout>;
  readonly clearTimeout: (timer: ReturnType<typeof setTimeout>) => void;
}

export interface SweepSchedulerOptions extends Partial<SweepClock> {
  readonly onError?: (error: unknown) => void;
}

export const nextSweepAt = (nowMs: number): number => {
  const next = new Date(nowMs);
  next.setMinutes(SWEEP_MINUTE, 0, 0);
  if (next.getTime() <= nowMs) next.setHours(next.getHours() + 1);
  return next.getTime();
};

export const scheduleHourlySweep = (
  run: () => Promise<void>,
  options: SweepSchedulerOptions = {},
): { readonly stop: () => void } => {
  const now = options.now ?? Date.now;
  const setTimer = options.setTimeout ?? setTimeout;
  const clearTimer = options.clearTimeout ?? clearTimeout;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const schedule = () => {
    if (stopped) return;
    const current = now();
    const delay = Math.min(MAX_TIMER_DELAY_MS, Math.max(0, nextSweepAt(current) - current));
    timer = setTimer(() => {
      timer = undefined;
      if (stopped) return;
      void Promise.resolve()
        .then(run)
        .catch((error: unknown) => {
          try {
            options.onError?.(error);
          } catch {
            // A scheduler diagnostic cannot stop future sweeps.
          }
        })
        .finally(schedule);
    }, delay);
    (timer as unknown as { readonly unref?: () => void }).unref?.();
  };

  schedule();

  return {
    stop() {
      stopped = true;
      if (timer !== undefined) {
        clearTimer(timer);
        timer = undefined;
      }
    },
  };
};
