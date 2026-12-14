import { test } from 'node:test';
import assert from 'node:assert/strict';
import { retry, createRetry, backoffDelay } from '../src/index.js';

const fast = { baseDelay: 1, jitter: 'none' };

test('returns the value on first success without retrying', async () => {
  let calls = 0;
  const value = await retry(() => ++calls, fast);
  assert.equal(value, 1);
  assert.equal(calls, 1);
});

test('retries until success and passes 1-based attempt numbers', async () => {
  const attempts = [];
  const value = await retry(({ attempt }) => {
    attempts.push(attempt);
    if (attempt < 3) throw new Error('flaky');
    return 'ok';
  }, fast);
  assert.equal(value, 'ok');
  assert.deepEqual(attempts, [1, 2, 3]);
});

test('throws the last error unchanged when retries are exhausted', async () => {
  let calls = 0;
  await assert.rejects(
    retry(() => {
      calls++;
      throw new Error(`fail ${calls}`);
    }, { ...fast, retries: 2 }),
    /fail 3/,
  );
  assert.equal(calls, 3); // 1 attempt + 2 retries
});

test('retries: 0 means a single attempt', async () => {
  let calls = 0;
  await assert.rejects(
    retry(() => {
      calls++;
      throw new Error('nope');
    }, { ...fast, retries: 0 }),
    /nope/,
  );
  assert.equal(calls, 1);
});

test('maxAttempts counts total attempts including the first', async () => {
  let calls = 0;
  await assert.rejects(
    retry(
      () => {
        calls++;
        throw new Error('x');
      },
      { ...fast, maxAttempts: 5 },
    ),
  );
  assert.equal(calls, 5);
});

test('exponential backoff doubles up to maxDelay', () => {
  const opts = { baseDelay: 100, factor: 2, maxDelay: 500, jitter: 'none' };
  assert.deepEqual([1, 2, 3, 4, 5].map((a) => backoffDelay(a, opts)), [100, 200, 400, 500, 500]);
});

test('fixed and linear strategies', () => {
  assert.deepEqual(
    [1, 2, 3].map((a) => backoffDelay(a, { strategy: 'fixed', baseDelay: 50, jitter: 'none' })),
    [50, 50, 50],
  );
  assert.deepEqual(
    [1, 2, 3].map((a) =>
      backoffDelay(a, { strategy: 'linear', baseDelay: 50, step: 25, jitter: 'none' }),
    ),
    [50, 75, 100],
  );
  // linear step defaults to baseDelay
  assert.equal(backoffDelay(3, { strategy: 'linear', baseDelay: 40, jitter: 'none' }), 120);
});

test('custom strategy function is capped and jittered like the built-ins', () => {
  const delay = backoffDelay(2, {
    strategy: (attempt) => attempt * 1000,
    maxDelay: 1500,
    jitter: 'none',
  });
  assert.equal(delay, 1500);
});

test('full jitter stays within [0, cap], equal jitter within [cap/2, cap]', () => {
  const base = { baseDelay: 200, jitter: 'full', random: () => 0.5 };
  assert.equal(backoffDelay(1, base), 100);
  assert.equal(backoffDelay(1, { ...base, jitter: 'equal' }), 150);
  assert.equal(backoffDelay(1, { ...base, random: () => 0 }), 0);
  assert.equal(backoffDelay(1, { ...base, jitter: 'equal', random: () => 0 }), 100);
  for (let i = 0; i < 200; i++) {
    const d = backoffDelay(3, { baseDelay: 100, jitter: 'full' });
    assert.ok(d >= 0 && d <= 400, `full jitter out of range: ${d}`);
    const e = backoffDelay(3, { baseDelay: 100, jitter: 'equal' });
    assert.ok(e >= 200 && e <= 400, `equal jitter out of range: ${e}`);
  }
});

test('shouldRetry=false stops immediately; async shouldRetry works', async () => {
  let calls = 0;
  await assert.rejects(
    retry(
      () => {
        calls++;
        throw new Error('fatal');
      },
      { ...fast, retries: 5, shouldRetry: async (err) => err.message !== 'fatal' },
    ),
    /fatal/,
  );
  assert.equal(calls, 1);
});

test('shouldRetry receives the error and the failed attempt number', async () => {
  const seen = [];
  await assert.rejects(
    retry(
      ({ attempt }) => {
        throw new Error(`e${attempt}`);
      },
      {
        ...fast,
        retries: 2,
        shouldRetry: (err, attempt) => {
          seen.push([err.message, attempt]);
          return true;
        },
      },
    ),
  );
  assert.deepEqual(seen, [
    ['e1', 1],
    ['e2', 2],
  ]);
});

test('onRetry reports error, attempt, delay and retriesLeft', async () => {
  const events = [];
  await assert.rejects(
    retry(
      () => {
        throw new Error('down');
      },
      { baseDelay: 10, jitter: 'none', retries: 2, onRetry: (e) => events.push(e) },
    ),
  );
  assert.equal(events.length, 2);
  assert.equal(events[0].error.message, 'down');
  assert.deepEqual(
    events.map(({ attempt, delay, retriesLeft }) => [attempt, delay, retriesLeft]),
    [
      [1, 10, 2],
      [2, 20, 1],
    ],
  );
});

test('an error thrown by onRetry aborts retrying and propagates', async () => {
  let calls = 0;
  await assert.rejects(
    retry(
      () => {
        calls++;
        throw new Error('original');
      },
      {
        ...fast,
        retries: 5,
        onRetry: () => {
          throw new Error('logger exploded');
        },
      },
    ),
    /logger exploded/,
  );
  assert.equal(calls, 1);
});

test('pre-aborted signal rejects without calling fn', async () => {
  const controller = new AbortController();
  controller.abort();
  let calls = 0;
  await assert.rejects(
    retry(
      () => {
        calls++;
      },
      { ...fast, signal: controller.signal },
    ),
    (err) => err.name === 'AbortError',
  );
  assert.equal(calls, 0);
});

test('aborting during the backoff sleep rejects promptly', async () => {
  const controller = new AbortController();
  let calls = 0;
  const started = Date.now();
  const promise = retry(
    () => {
      calls++;
      throw new Error('flaky');
    },
    { baseDelay: 10_000, jitter: 'none', retries: 5, signal: controller.signal },
  );
  setTimeout(() => controller.abort(), 20);
  await assert.rejects(promise, (err) => err.name === 'AbortError');
  assert.equal(calls, 1);
  assert.ok(Date.now() - started < 1000, 'should not wait out the 10s sleep');
});

test('custom abort reason is preserved', async () => {
  const controller = new AbortController();
  const reason = new Error('user cancelled');
  const promise = retry(
    () => {
      throw new Error('flaky');
    },
    { baseDelay: 10_000, jitter: 'none', signal: controller.signal },
  );
  setTimeout(() => controller.abort(reason), 10);
  await assert.rejects(promise, (err) => err === reason);
});

test('fn receives a signal that aborts with the outer signal', async () => {
  const controller = new AbortController();
  let innerSignal;
  const promise = retry(
    ({ signal }) => {
      innerSignal = signal;
      return new Promise(() => {}); // never settles on its own
    },
    { ...fast, signal: controller.signal },
  );
  setTimeout(() => controller.abort(), 10);
  await assert.rejects(promise, (err) => err.name === 'AbortError');
  assert.equal(innerSignal.aborted, true);
});

test('overall timeout budget stops retrying and throws the last error', async () => {
  let calls = 0;
  const started = Date.now();
  await assert.rejects(
    retry(
      () => {
        calls++;
        throw new Error('still down');
      },
      { baseDelay: 40, jitter: 'none', retries: 100, timeout: 100 },
    ),
    /still down/,
  );
  // Attempts at ~0, ~40, ~120 would exceed the 100ms budget before sleeping.
  assert.ok(calls >= 2 && calls <= 3, `unexpected call count ${calls}`);
  assert.ok(Date.now() - started < 500);
});

test('attemptTimeout caps a hanging attempt and counts as a failure', async () => {
  let calls = 0;
  const value = await retry(
    ({ attempt }) => {
      calls++;
      if (attempt === 1) return new Promise(() => {}); // hangs
      return 'recovered';
    },
    { ...fast, attemptTimeout: 20 },
  );
  assert.equal(value, 'recovered');
  assert.equal(calls, 2);
});

test('attemptTimeout surfaces as TimeoutError when retries run out', async () => {
  await assert.rejects(
    retry(() => new Promise(() => {}), { ...fast, retries: 1, attemptTimeout: 15 }),
    (err) => err.name === 'TimeoutError' && /timed out/.test(err.message),
  );
});

test('createRetry bakes in defaults and per-call options override them', async () => {
  const retryFast = createRetry({ ...fast, retries: 1 });
  let calls = 0;
  await assert.rejects(
    retryFast(() => {
      calls++;
      throw new Error('x');
    }),
  );
  assert.equal(calls, 2);

  calls = 0;
  const value = await retryFast(
    ({ attempt }) => {
      calls++;
      if (attempt < 3) throw new Error('x');
      return 'ok';
    },
    { retries: 5 },
  );
  assert.equal(value, 'ok');
  assert.equal(calls, 3);
});

test('invalid options fail fast', async () => {
  assert.throws(() => backoffDelay(0), RangeError);
  assert.throws(() => backoffDelay(1, { strategy: 'fibonacci' }), RangeError);
  assert.throws(() => backoffDelay(1, { jitter: 'some' }), RangeError);
  assert.throws(() => createRetry({ retries: -1 }), RangeError);
  assert.throws(() => createRetry({ baseDelay: -5 }), RangeError);
  await assert.rejects(retry('not a function'), TypeError);
  await assert.rejects(retry(() => {}, { maxAttempts: 0 }), RangeError);
});

test('non-Error thrown values are retried and rethrown as-is', async () => {
  let calls = 0;
  await assert.rejects(
    retry(
      () => {
        calls++;
        throw 'string failure'; // eslint-disable-line no-throw-literal
      },
      { ...fast, retries: 1 },
    ),
    (err) => err === 'string failure',
  );
  assert.equal(calls, 2);
});
