import { describe, expect, it, vi } from 'vitest';

import {
  createRateLimiter,
  RateLimitedError,
  rateLimitOf,
  retryAfterMsOf,
} from './rate-limit';

/**
 * A clock the test turns by hand.
 *
 * Backoff and pacing are schedules, and a schedule is only checkable if the waits
 * are observable: each sleep is recorded with the moment it was asked for and
 * released when the clock reaches it, so a test asserts *when* a call fires
 * instead of sleeping through it.
 */
function createClock() {
  let at = 0;
  let nextId = 0;
  const waits: Array<{ ms: number; askedAt: number }> = [];
  const pending: Array<{ id: number; fireAt: number; resolve: () => void }> =
    [];

  const settle = async () => {
    // Macrotask turns, not microtasks: a retry loop chains through a promise per
    // attempt, and each turn here flushes whatever the chain queued.
    for (let turn = 0; turn < 8; turn++) {
      await new Promise<void>(resolve => {
        setTimeout(resolve, 0);
      });
    }
  };

  const sleep = (ms: number) => {
    nextId += 1;
    const id = nextId;
    return new Promise<void>(resolve => {
      waits.push({ ms, askedAt: at });
      pending.push({ id, fireAt: at + ms, resolve });
    });
  };

  return {
    waits,
    now: () => at,
    sleep,
    /** Move the clock to the next wait, for as long as the code is waiting. */
    async drain() {
      for (let guard = 0; guard < 200; guard++) {
        await settle();
        const due = pending.sort(
          (a, b) => a.fireAt - b.fireAt || a.id - b.id,
        )[0];
        if (!due) {
          break;
        }
        pending.splice(pending.indexOf(due), 1);
        at = Math.max(at, due.fireAt);
        due.resolve();
      }
      await settle();
    },
    /** Pass time without anyone waiting for it, which is how a window expires. */
    async elapse(ms: number) {
      at += ms;
      await settle();
    },
  };
}

/** The shape the SDK throws for a rate limit, minus the SDK. */
function rateLimited(retryAfter?: Record<string, string>) {
  return Object.assign(new Error('Too Many Requests'), {
    name: 'TooManyRequestsResponseError',
    statusCode: 429,
    headers: new Headers(retryAfter ?? {}),
  });
}

function limiterFor(overrides = {}) {
  const clock = createClock();
  const limiter = createRateLimiter({
    now: clock.now,
    sleep: clock.sleep,
    random: () => 0,
    minIntervalMs: 0,
    maxConcurrent: 8,
    baseDelayMs: 1000,
    maxDelayMs: 30_000,
    budgetMs: 60_000,
    maxRetryAfterMs: 20_000,
    resultTtlMs: 0,
    ...overrides,
  });
  return { clock, limiter };
}

describe('recognizing a rate limit', () => {
  it('reads the provider status the SDK carries', () => {
    expect(rateLimitOf(rateLimited())).toEqual({ retryAfterMs: null });
  });

  it('reads the wrapped message of a log line, which has no status left', () => {
    const wrapped = new Error(
      'OpenRouter request failed: TooManyRequestsResponseError: HTTP 429: text-embedding-3-small East US 2: Azure system memory utilization exceeds the call rate limit',
    );

    expect(rateLimitOf(wrapped)).not.toBeNull();
  });

  it('leaves an ordinary failure alone', () => {
    expect(
      rateLimitOf(Object.assign(new Error('bad request'), { statusCode: 400 })),
    ).toBeNull();
    expect(
      rateLimitOf(new Error('OpenRouter returned no embedding vector')),
    ).toBeNull();
    expect(rateLimitOf(undefined)).toBeNull();
    expect(rateLimitOf('429')).toBeNull();
  });

  it('prefers the sub-second header the OpenAI-compatible endpoints send', () => {
    const error = rateLimited({ 'retry-after-ms': '250', 'retry-after': '5' });

    expect(retryAfterMsOf(error)).toBe(250);
    expect(rateLimitOf(error)).toEqual({ retryAfterMs: 250 });
  });

  it('reads a retry-after of seconds, and an HTTP date relative to now', () => {
    expect(retryAfterMsOf(rateLimited({ 'retry-after': '3' }))).toBe(3000);
    expect(
      retryAfterMsOf(
        rateLimited({ 'Retry-After': '2' }),
        Date.UTC(2026, 11, 11, 12),
      ),
    ).toBe(2000);
    const date = new Date(Date.UTC(2026, 11, 11, 12, 0, 30)).toUTCString();

    expect(
      retryAfterMsOf(
        rateLimited({ 'retry-after': date }),
        Date.UTC(2026, 11, 11, 12),
      ),
    ).toBe(30_000);
    expect(
      retryAfterMsOf(
        rateLimited({ 'retry-after': date }),
        Date.UTC(2026, 11, 11, 12, 0, 25),
      ),
    ).toBe(5000);
  });

  it('treats a header it cannot parse as no header at all', () => {
    expect(retryAfterMsOf(rateLimited({ 'retry-after': 'soon' }))).toBeNull();
    expect(retryAfterMsOf(rateLimited({ 'retry-after': '' }))).toBeNull();
    expect(retryAfterMsOf(rateLimited())).toBeNull();
    expect(retryAfterMsOf(new Headers())).toBeNull();
  });
});

describe('coalescing identical requests', () => {
  it('asks once when two callers want the same vector', async () => {
    const { clock, limiter } = limiterFor();
    const task = vi.fn(async () => {
      await clock.sleep(10);
      return ['vector'];
    });

    const first = limiter.run('same', task);
    const second = limiter.run('same', task);
    await clock.drain();

    expect(await first).toEqual(['vector']);
    expect(await second).toEqual(['vector']);
    expect(task).toHaveBeenCalledTimes(1);
  });

  it('keeps a result for the same text only for the width of a run', async () => {
    const { limiter } = limiterFor({ resultTtlMs: 5000 });
    const task = vi.fn(async () => ['vector']);

    await limiter.run('same', task);
    await limiter.run('same', task);
    expect(task).toHaveBeenCalledTimes(1);

    // Different text is a different vector, and nothing about a cached answer
    // may leak into it.
    await limiter.run('other', task);
    expect(task).toHaveBeenCalledTimes(2);
  });

  it('re-asks once the window passes and never caches a failure', async () => {
    const { clock, limiter } = limiterFor({ resultTtlMs: 5000 });
    const task = vi.fn(async () => ['vector']);

    await limiter.run('same', task);
    await clock.elapse(6000);
    await limiter.run('same', task);
    expect(task).toHaveBeenCalledTimes(2);

    const failing = vi.fn(async () => {
      throw new Error('no vector');
    });
    await expect(limiter.run('broken', failing)).rejects.toThrow('no vector');
    await expect(limiter.run('broken', failing)).rejects.toThrow('no vector');
    expect(failing).toHaveBeenCalledTimes(2);
  });
});

describe('pacing upstream calls', () => {
  it('spaces the start of calls instead of firing a burst', async () => {
    const { clock, limiter } = limiterFor({ minIntervalMs: 400 });
    const started: number[] = [];
    const task = vi.fn(async () => {
      started.push(clock.now());
      return ['vector'];
    });

    const calls = ['a', 'b', 'c'].map(key => limiter.run(key, task));
    await clock.drain();
    await Promise.all(calls);

    expect(started).toEqual([0, 400, 800]);
  });

  it('keeps only as many calls in flight as it allows', async () => {
    const { clock, limiter } = limiterFor({ maxConcurrent: 1 });
    const gates = [deferred(), deferred()];
    const started: string[] = [];
    const calls = ['a', 'b'].map((key, index) =>
      limiter.run(key, async () => {
        started.push(key);
        await gates[index].promise;
        return index;
      }),
    );

    await clock.drain();
    expect(started).toEqual(['a']);

    gates[0].resolve();
    await clock.drain();
    gates[1].resolve();
    await expect(Promise.all(calls)).resolves.toEqual([0, 1]);
    expect(started).toEqual(['a', 'b']);
    expect(limiter.queued()).toBe(0);
  });
});

describe('backing off from a rejection', () => {
  it('retries with exponential backoff and jitter', async () => {
    const { clock, limiter } = limiterFor({
      maxAttempts: 4,
      baseDelayMs: 1000,
    });
    const attempts: number[] = [];
    const task = vi.fn(async () => {
      attempts.push(clock.now());
      if (attempts.length < 4) {
        throw rateLimited();
      }
      return ['vector'];
    });

    const call = limiter.run('a', task);
    await clock.drain();

    expect(await call).toEqual(['vector']);
    expect(task).toHaveBeenCalledTimes(4);
    // Half the window is jitter, so the waits grow without landing in lockstep.
    expect(clock.waits.map(wait => wait.ms)).toEqual([500, 1000, 2000]);
  });

  it('follows the provider Retry-After instead of its own schedule', async () => {
    const { clock, limiter } = limiterFor({
      baseDelayMs: 1000,
      maxAttempts: 3,
    });
    const task = vi.fn(async () => {
      throw rateLimited({ 'retry-after': '3' });
    });

    const rejected = expect(limiter.run('a', task)).rejects.toThrow(
      'Too Many Requests',
    );
    await clock.drain();
    await rejected;

    expect(task).toHaveBeenCalledTimes(3);
    // Three seconds, twice: what the provider asked for, not the 1s/2s the
    // backoff would have chosen for itself.
    expect(clock.waits.map(wait => wait.ms)).toEqual([3000, 3000]);
  });

  it('jitters the schedule instead of handing every caller the same one', async () => {
    const scheduleFor = async (value: number) => {
      const { clock, limiter } = limiterFor({
        maxAttempts: 2,
        baseDelayMs: 1000,
        random: () => value,
      });
      const rejected = expect(
        limiter.run('a', async () => {
          throw rateLimited();
        }),
      ).rejects.toThrow('Too Many Requests');
      await clock.drain();
      await rejected;
      return clock.waits.map(wait => wait.ms);
    };

    // Half of every window is the draw, so two budgets rejected in the same
    // second do not come back in the same second either.
    expect(await scheduleFor(0)).toEqual([500]);
    expect(await scheduleFor(0.5)).toEqual([750]);
    expect(await scheduleFor(1)).toEqual([1000]);
  });

  it('makes the wait a cooldown the other calls wait out too', async () => {
    const { clock, limiter } = limiterFor({
      maxAttempts: 2,
      baseDelayMs: 4000,
    });
    const started: Array<{ key: string; at: number }> = [];
    let firstFailed = false;
    const taskFor = (key: string) => async () => {
      started.push({ key, at: clock.now() });
      if (key === 'a') {
        if (!firstFailed) {
          firstFailed = true;
          throw rateLimited({ 'retry-after': '5' });
        }
        return ['a'];
      }
      return ['b'];
    };

    const a = limiter.run('a', taskFor('a'));
    await clock.drain();
    const b = limiter.run('b', taskFor('b'));
    await clock.drain();

    expect(await a).toEqual(['a']);
    expect(await b).toEqual(['b']);
    // `b` was never rate limited. It still waits out the ask `a` learned about,
    // which is the difference between one 429 per burst and one per call.
    expect(started.map(start => start.at)).toEqual([0, 5000, 5000]);
    expect(started.filter(start => start.at < 5000)).toHaveLength(1);
  });

  it('gives up after its attempts and returns the provider error', async () => {
    const { clock, limiter } = limiterFor({ maxAttempts: 3 });
    const failure = rateLimited();
    const task = vi.fn(async () => {
      throw failure;
    });

    const rejected = expect(limiter.run('a', task)).rejects.toBe(failure);
    await clock.drain();
    await rejected;

    expect(task).toHaveBeenCalledTimes(3);
    // The attempts are spent, but the wait the last rejection taught is still
    // what every other caller on this limiter honors.
    expect(limiter.cooldownUntil()).toBeGreaterThan(clock.now());
  });

  it('refuses to wait out an ask longer than the ceiling', async () => {
    const { clock, limiter } = limiterFor({ maxRetryAfterMs: 2000 });
    const task = vi.fn(async () => {
      throw rateLimited({ 'retry-after': '60' });
    });

    const rejected = expect(limiter.run('a', task)).rejects.toThrow(
      'Too Many Requests',
    );
    await clock.drain();
    await rejected;

    expect(task).toHaveBeenCalledTimes(1);
    expect(clock.waits).toEqual([]);
    // The ask still stands for everyone else: 60s of it, up to the ceiling.
    expect(limiter.cooldownUntil()).toBe(2000);
  });

  it('does not retry a failure the provider did not rate limit', async () => {
    const { clock, limiter } = limiterFor();
    const failure = Object.assign(new Error('bad model'), { statusCode: 400 });
    const task = vi.fn(async () => {
      throw failure;
    });

    const rejected = expect(limiter.run('a', task)).rejects.toBe(failure);
    await clock.drain();
    await rejected;

    expect(task).toHaveBeenCalledTimes(1);
    expect(clock.waits).toEqual([]);
  });
});

describe('keeping the wait bounded', () => {
  it('answers 429 when a slot cannot arrive inside the budget', async () => {
    const { clock, limiter } = limiterFor({
      minIntervalMs: 5000,
      budgetMs: 1000,
    });
    const task = vi.fn(async () => ['vector']);

    const first = limiter.run('a', task);
    const refused = expect(limiter.run('b', task)).rejects.toMatchObject({
      status: 429,
      reason: 'past-deadline',
      // The caller hears how long the pace actually is, not that something broke.
      retryAfterMs: 5000,
    });
    await clock.drain();

    await expect(first).resolves.toEqual(['vector']);
    await refused;
    expect(clock.now()).toBe(0);
    expect(task).toHaveBeenCalledTimes(1);
  });

  it('turns away the newest caller once the queue is full', async () => {
    const { clock, limiter } = limiterFor({
      maxConcurrent: 1,
      maxQueue: 1,
      minIntervalMs: 0,
    });
    const gate = deferred();
    const busy = limiter.run('a', async () => {
      await gate.promise;
      return 'a';
    });
    await clock.drain();

    const waiting = limiter.run('b', async () => 'b');
    await clock.drain();
    expect(limiter.queued()).toBe(1);

    await expect(limiter.run('c', async () => 'c')).rejects.toMatchObject({
      status: 429,
      reason: 'queue-full',
    });

    gate.resolve();
    await clock.drain();
    await expect(busy).resolves.toBe('a');
    await expect(waiting).resolves.toBe('b');
  });

  it('reports the wait it is asking for when it refuses', async () => {
    const { clock, limiter } = limiterFor({ maxConcurrent: 1, maxQueue: 0 });
    const gate = deferred();
    const busy = limiter.run('a', async () => {
      await gate.promise;
      return 'a';
    });
    await clock.drain();

    const error = await limiter
      .run('b', async () => 'b')
      .catch(caught => caught);
    expect(error).toBeInstanceOf(RateLimitedError);
    expect(error.reason).toBe('queue-full');
    expect(error.retryAfterMs).toBeGreaterThan(0);
    expect(error.message).toContain('saturated');

    gate.resolve();
    await clock.drain();
    await expect(busy).resolves.toBe('a');
  });
});

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => {
    resolve = res;
  });
  return { promise, resolve };
}
