// retry-kit — zero-dependency retry with backoff, jitter, abort and budgets.
// Node 18+. ESM.

const STRATEGIES = new Set(['exponential', 'linear', 'fixed']);
const JITTERS = new Set(['full', 'equal', 'none']);

const DEFAULTS = {
  retries: 3, // retries after the first attempt (so up to 4 attempts)
  strategy: 'exponential',
  baseDelay: 100, // ms; delay before the first retry (before jitter)
  maxDelay: 30_000, // ms; cap applied before jitter
  factor: 2, // exponential multiplier
  step: undefined, // linear increment; defaults to baseDelay
  jitter: 'full',
  timeout: undefined, // ms; overall budget, checked between attempts
  attemptTimeout: undefined, // ms; hard cap per attempt
  signal: undefined, // AbortSignal
  shouldRetry: undefined, // (error, attempt) => boolean | Promise<boolean>
  onRetry: undefined, // ({ error, attempt, delay, retriesLeft }) => void
  random: Math.random, // injectable for deterministic tests
};

function normalize(options = {}) {
  if (options === null || typeof options !== 'object') {
    throw new TypeError('options must be an object');
  }
  const opts = { ...DEFAULTS, ...options };

  // maxAttempts is an alias: total attempts including the first one.
  if (options.maxAttempts !== undefined) {
    if (!Number.isInteger(options.maxAttempts) || options.maxAttempts < 1) {
      throw new RangeError('maxAttempts must be an integer >= 1');
    }
    opts.retries = options.maxAttempts - 1;
  }
  if (!Number.isInteger(opts.retries) || opts.retries < 0) {
    throw new RangeError('retries must be an integer >= 0');
  }
  if (typeof opts.strategy !== 'function' && !STRATEGIES.has(opts.strategy)) {
    throw new RangeError(
      `strategy must be 'exponential', 'linear', 'fixed', or a function, got ${String(opts.strategy)}`,
    );
  }
  if (!JITTERS.has(opts.jitter)) {
    throw new RangeError(`jitter must be 'full', 'equal', or 'none', got ${String(opts.jitter)}`);
  }
  for (const key of ['baseDelay', 'maxDelay', 'timeout', 'attemptTimeout']) {
    if (opts[key] !== undefined && (!Number.isFinite(opts[key]) || opts[key] < 0)) {
      throw new RangeError(`${key} must be a finite number >= 0`);
    }
  }
  if (!Number.isFinite(opts.factor) || opts.factor <= 0) {
    throw new RangeError('factor must be a finite number > 0');
  }
  if (opts.step !== undefined && (!Number.isFinite(opts.step) || opts.step < 0)) {
    throw new RangeError('step must be a finite number >= 0');
  }
  if (opts.step === undefined) opts.step = opts.baseDelay;
  for (const key of ['shouldRetry', 'onRetry', 'random']) {
    if (opts[key] !== undefined && typeof opts[key] !== 'function') {
      throw new TypeError(`${key} must be a function`);
    }
  }
  return opts;
}

/**
 * Delay in ms before retry number `attempt` (1 = first retry).
 * Pure and exported so callers can preview/log the schedule.
 * The raw strategy value is capped at maxDelay, then jitter is applied:
 *   full:  random() * cap            (AWS-style, best for thundering herds)
 *   equal: cap / 2 + random() * cap / 2
 *   none:  cap
 */
export function backoffDelay(attempt, options = {}) {
  if (!Number.isInteger(attempt) || attempt < 1) {
    throw new RangeError('attempt must be an integer >= 1');
  }
  const opts = normalize(options);
  let raw;
  if (typeof opts.strategy === 'function') {
    raw = opts.strategy(attempt, opts);
    if (!Number.isFinite(raw) || raw < 0) {
      throw new RangeError('custom strategy must return a finite number >= 0');
    }
  } else if (opts.strategy === 'fixed') {
    raw = opts.baseDelay;
  } else if (opts.strategy === 'linear') {
    raw = opts.baseDelay + opts.step * (attempt - 1);
  } else {
    raw = opts.baseDelay * opts.factor ** (attempt - 1);
  }
  const cap = Math.min(raw, opts.maxDelay);
  if (opts.jitter === 'none') return cap;
  if (opts.jitter === 'equal') return cap / 2 + opts.random() * (cap / 2);
  return opts.random() * cap; // full
}

function abortReason(signal) {
  // signal.reason is an AbortError DOMException unless a custom reason was given.
  return signal.reason ?? new DOMException('The operation was aborted', 'AbortError');
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(abortReason(signal));
    if (ms <= 0) return resolve();
    const onAbort = () => {
      clearTimeout(timer);
      reject(abortReason(signal));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Run one attempt. The function receives { attempt, signal } where signal
 * aborts when the caller's signal aborts or attemptTimeout elapses, so
 * cooperative code (e.g. fetch) can cancel its own work. Even if the
 * function ignores the signal, retry() stops waiting on abort/timeout —
 * the underlying work may still finish in the background.
 */
async function runAttempt(fn, attempt, opts) {
  if (opts.signal?.aborted) throw abortReason(opts.signal);

  const controller = new AbortController();
  const onOuterAbort = () => controller.abort(abortReason(opts.signal));
  opts.signal?.addEventListener('abort', onOuterAbort, { once: true });

  let timer;
  let timedOut = false;
  const guards = [];
  if (opts.signal) {
    guards.push(
      new Promise((_, reject) => {
        opts.signal.addEventListener('abort', () => reject(abortReason(opts.signal)), {
          once: true,
        });
      }),
    );
  }
  if (opts.attemptTimeout !== undefined) {
    guards.push(
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          const err = new Error(`attempt ${attempt} timed out after ${opts.attemptTimeout} ms`);
          err.name = 'TimeoutError';
          controller.abort(err);
          reject(err);
        }, opts.attemptTimeout);
      }),
    );
  }

  try {
    const work = Promise.resolve().then(() => fn({ attempt, signal: controller.signal }));
    // If a guard wins the race, swallow the loser's late rejection.
    work.catch(() => {});
    return guards.length ? await Promise.race([work, ...guards]) : await work;
  } catch (err) {
    // A cooperative fn rejecting because we aborted it for timeout should
    // surface as the TimeoutError, not as a generic AbortError.
    if (timedOut && err?.name === 'AbortError') {
      const timeoutErr = new Error(
        `attempt ${attempt} timed out after ${opts.attemptTimeout} ms`,
      );
      timeoutErr.name = 'TimeoutError';
      throw timeoutErr;
    }
    throw err;
  } finally {
    clearTimeout(timer);
    opts.signal?.removeEventListener('abort', onOuterAbort);
  }
}

/**
 * Call `fn` until it succeeds, retries run out, the overall `timeout`
 * budget is spent, `shouldRetry` says no, or `signal` aborts.
 * On exhaustion the last error is thrown unchanged.
 */
export async function retry(fn, options = {}) {
  if (typeof fn !== 'function') throw new TypeError('fn must be a function');
  const opts = normalize(options);
  const deadline = opts.timeout === undefined ? Infinity : Date.now() + opts.timeout;

  for (let attempt = 1; ; attempt++) {
    try {
      return await runAttempt(fn, attempt, opts);
    } catch (error) {
      if (opts.signal?.aborted) throw abortReason(opts.signal);
      const retriesLeft = opts.retries - (attempt - 1);
      if (retriesLeft <= 0) throw error;
      if (opts.shouldRetry && !(await opts.shouldRetry(error, attempt))) throw error;
      if (opts.signal?.aborted) throw abortReason(opts.signal);

      const delay = backoffDelay(attempt, opts);
      // Budget check: never start a sleep that ends past the deadline.
      if (Date.now() + delay > deadline) throw error;

      opts.onRetry?.({ error, attempt, delay, retriesLeft });
      await sleep(delay, opts.signal);
    }
  }
}

/**
 * Bake in shared defaults: const retryHttp = createRetry({ retries: 5 });
 * Per-call options override the defaults.
 */
export function createRetry(defaultOptions = {}) {
  normalize(defaultOptions); // fail fast on bad defaults
  return (fn, options = {}) => retry(fn, { ...defaultOptions, ...options });
}

export default retry;
