import { describe, expect, it } from 'vitest';
import { singleFlight } from './singleFlight.js';

describe('singleFlight (Phase 3 B1 — sweeps never overlap)', () => {
  it('skips ticks while a run is in flight, then runs again once it finished', async () => {
    let concurrent = 0;
    let maxConcurrent = 0;
    let runs = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const tick = singleFlight(async () => {
      runs += 1;
      concurrent += 1;
      maxConcurrent = Math.max(maxConcurrent, concurrent);
      await gate;
      concurrent -= 1;
    });

    const first = tick();
    const skipped = await Promise.all([tick(), tick(), tick()]);
    release();
    expect(await first).toBe(true);
    expect(skipped).toEqual([false, false, false]);
    expect(maxConcurrent).toBe(1);
    expect(runs).toBe(1);

    expect(await tick()).toBe(true); // a later tick runs normally
    expect(runs).toBe(2);
  });

  it('a failing run releases the guard (the next tick is not blocked forever)', async () => {
    let calls = 0;
    const tick = singleFlight(() => {
      calls += 1;
      return Promise.reject(new Error('boom'));
    });
    await tick();
    await tick();
    expect(calls).toBe(2);
  });
});
