# retry-kit

Zero-dependency retry for Node 18+: exponential / linear / fixed backoff,
full / equal jitter, `AbortSignal` cancellation, an overall time budget,
per-attempt timeouts, and callbacks for deciding what's worth retrying.
One file, no install-time surprises.

## Why

Flaky networks, 503s, rate limits, a database that is briefly unavailable —
the fix is almost always "try again, but not immediately, and not forever."
Hand-rolled retry loops tend to get the details wrong: no jitter (every
client retries in lockstep and stampedes the recovering service), no cap,
no way to cancel, retrying errors that will never succeed (400s), or
hanging forever on one stuck attempt. `retry-kit` is that loop, done
carefully, in ~200 lines you can read.

## Install

```bash
npm install retry-kit
```

Or just copy `src/index.js` into your project — it has no dependencies.

## Usage

```js
import { retry } from 'retry-kit';

const data = await retry(() => fetchJson('https://api.example.com/data'), {
  retries: 5,
  baseDelay: 200,
  onRetry: ({ attempt, delay, error }) =>
    console.warn(`attempt ${attempt} failed (${error.message}), retry in ${Math.round(delay)} ms`),
});
```

Only retry what's transient — a 400 will still be a 400 in 200 ms:

```js
const res = await retry(
  async ({ signal }) => {
    const r = await fetch(url, { signal });
    if (r.status >= 400) throw Object.assign(new Error(`HTTP ${r.status}`), { status: r.status });
    return r;
  },
  {
    retries: 4,
    timeout: 10_000, // overall budget across attempts and sleeps
    attemptTimeout: 3_000, // no single attempt may hang longer than this
    shouldRetry: (err) => err.status === undefined || err.status >= 500 || err.status === 429,
  },
);
```

Cancel from the outside with an `AbortSignal` — it interrupts the backoff
sleep immediately and is forwarded to your function:

```js
const controller = new AbortController();
const promise = retry(fn, { signal: controller.signal });
controller.abort(); // promise rejects with an AbortError
```

Bake in shared defaults for a whole codebase:

```js
import { createRetry } from 'retry-kit';

const retryHttp = createRetry({ retries: 4, baseDelay: 100, maxDelay: 2_000 });
await retryHttp(() => fetchJson(url));
await retryHttp(() => fetchJson(url), { retries: 0 }); // per-call override
```

Preview the delay schedule (pure function, handy for logging/tests):

```js
import { backoffDelay } from 'retry-kit';

backoffDelay(1, { baseDelay: 100, jitter: 'none' }); // 100
backoffDelay(3, { baseDelay: 100, jitter: 'none' }); // 400
```

Runnable examples live in [`examples/`](examples/): `basic.js`, `http.js`
(fake fetch, runs offline), `abort.js`.

## API

### `retry(fn, options?) → Promise<value>`

Calls `fn({ attempt, signal })` until it succeeds. `attempt` is 1-based;
`signal` aborts when the caller's `signal` aborts or `attemptTimeout`
elapses, so cooperative code (`fetch`, etc.) can cancel its own work.
When retries run out, the budget is spent, or `shouldRetry` returns
`false`, the **last error is thrown unchanged**.

| option | default | meaning |
|---|---|---|
| `retries` | `3` | retries after the first attempt (3 = up to 4 attempts) |
| `maxAttempts` | — | alias counting total attempts including the first |
| `strategy` | `'exponential'` | `'exponential'`, `'linear'`, `'fixed'`, or `(attempt, options) => ms` |
| `baseDelay` | `100` | ms; delay before the first retry, before jitter |
| `maxDelay` | `30000` | ms; cap on the raw delay, applied before jitter |
| `factor` | `2` | exponential multiplier: `baseDelay * factor^(attempt-1)` |
| `step` | `baseDelay` | linear increment: `baseDelay + step * (attempt-1)` |
| `jitter` | `'full'` | `'full'`, `'equal'`, or `'none'` (see below) |
| `timeout` | — | ms; overall budget. A retry sleep that would end past the deadline is never started; the last error is thrown instead |
| `attemptTimeout` | — | ms; hard cap per attempt. A timed-out attempt counts as a failure; if retries run out, a `TimeoutError` is thrown |
| `signal` | — | `AbortSignal`; aborting rejects promptly (even mid-sleep) with `signal.reason` |
| `shouldRetry` | — | `(error, attempt) => boolean \| Promise<boolean>`; return `false` to give up immediately |
| `onRetry` | — | `({ error, attempt, delay, retriesLeft }) => void`, called before each sleep. If it throws, retrying stops and that error propagates |
| `random` | `Math.random` | injectable RNG, for deterministic jitter in tests |

### Jitter

Given the capped delay `cap`:

- **`full`** (default): `random() * cap` — the AWS Architecture Blog
  recommendation; spreads retries widest, best against thundering herds.
- **`equal`**: `cap / 2 + random() * cap / 2` — keeps half the delay
  guaranteed, randomizes the rest.
- **`none`**: exactly `cap` — deterministic; use when a server told you
  precisely how long to wait.

### `createRetry(defaultOptions) → retry`

Returns a `retry` with defaults baked in; per-call options override.
Invalid defaults throw immediately, not on first use.

### `backoffDelay(attempt, options?) → number`

The delay in ms before retry number `attempt` (1 = first retry), using
the same options as `retry`. Pure except for `random`.

## Notes

- **Abort/timeout vs. uncooperative work:** if `fn` ignores the signal it
  may keep running in the background after `retry` has rejected; its late
  result or rejection is discarded. Pass the signal through to `fetch`
  and friends to actually stop the work.
- **`timeout` is a budget, not a guillotine:** it is checked between
  attempts and never interrupts a running attempt. Use `attemptTimeout`
  to cap individual attempts.
- Non-`Error` thrown values are retried and rethrown as-is.

## Tests

```bash
npm test   # node --test, 23 tests
```

## License

MIT
