import { describe, expect, it, vi } from 'vitest';
import { nextSweepAt, scheduleHourlySweep } from '../apps/standalone/src/relay-sweep';

const flush = async () => {
  for (let index = 0; index < 10; index += 1) await Promise.resolve();
  await new Promise<void>((resolve) => setImmediate(resolve));
};

describe('standalone relay hourly sweep schedule', () => {
  it('targets minute 17 of each hour', () => {
    expect(nextSweepAt(Date.parse('2026-01-01T16:00:00.000Z'))).toBe(
      Date.parse('2026-01-01T16:17:00.000Z'),
    );
    expect(nextSweepAt(Date.parse('2026-01-01T16:59:59.000Z'))).toBe(
      Date.parse('2026-01-01T17:17:00.000Z'),
    );
    expect(nextSweepAt(Date.parse('2026-01-01T17:17:00.000Z'))).toBe(
      Date.parse('2026-01-01T18:17:00.000Z'),
    );
    expect(nextSweepAt(Date.parse('2026-01-01T17:17:01.000Z'))).toBe(
      Date.parse('2026-01-01T18:17:00.000Z'),
    );
  });

  it('runs at minute 17, reschedules hourly and survives a sweep failure', async () => {
    let now = Date.parse('2026-01-01T16:00:00.000Z');
    let nextId = 1;
    const timers = new Map<number, { readonly due: number; readonly run: () => void }>();
    const run = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error('sweep failed'))
      .mockResolvedValue(undefined);
    const onError = vi.fn();
    const scheduler = scheduleHourlySweep(run, {
      now: () => now,
      setTimeout: (callback, delayMs) => {
        const id = nextId;
        nextId += 1;
        timers.set(id, { due: now + delayMs, run: callback });
        return id as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeout: (timer) => {
        timers.delete(Number(timer));
      },
      onError,
    });

    const first = [...timers.entries()][0];
    expect(first).toBeDefined();
    expect(first![1].due).toBe(Date.parse('2026-01-01T16:17:00.000Z'));
    timers.delete(first![0]);
    now = first![1].due;
    first![1].run();
    await flush();
    expect(run).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledTimes(1);

    const second = [...timers.entries()][0];
    expect(second).toBeDefined();
    expect(second![1].due).toBe(Date.parse('2026-01-01T17:17:00.000Z'));
    timers.delete(second![0]);
    now = second![1].due;
    second![1].run();
    await flush();
    expect(run).toHaveBeenCalledTimes(2);
    expect(onError).toHaveBeenCalledTimes(1);

    const third = [...timers.entries()][0];
    expect(third).toBeDefined();
    expect(third![1].due).toBe(Date.parse('2026-01-01T18:17:00.000Z'));
    scheduler.stop();
    expect(timers.size).toBe(0);
  });

  it('stops a pending reschedule without running another sweep', async () => {
    let now = Date.parse('2026-01-01T16:55:00.000Z');
    let nextId = 1;
    const timers = new Map<number, { readonly due: number; readonly run: () => void }>();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = () => resolve();
    });
    const run = vi.fn(async () => {
      await gate;
    });
    const scheduler = scheduleHourlySweep(run, {
      now: () => now,
      setTimeout: (callback, delayMs) => {
        const id = nextId;
        nextId += 1;
        timers.set(id, { due: now + delayMs, run: callback });
        return id as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeout: (timer) => {
        timers.delete(Number(timer));
      },
    });
    const first = [...timers.entries()][0]!;
    timers.delete(first[0]);
    now = first[1].due;
    first[1].run();
    await flush();
    expect(run).toHaveBeenCalledTimes(1);
    scheduler.stop();
    release();
    await flush();
    expect(timers.size).toBe(0);
  });
});
