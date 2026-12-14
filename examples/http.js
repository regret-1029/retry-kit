// HTTP-flavoured usage: only retry transient failures (5xx / network),
// never retry 4xx, cap each attempt, and give the whole thing a budget.
// Uses a fake fetch so it runs offline. Run: node examples/http.js
import { createRetry } from '../src/index.js';

let calls = 0;
async function fakeFetch(url, { signal } = {}) {
  calls++;
  if (signal?.aborted) throw signal.reason;
  if (calls === 1) return { status: 503, body: 'try later' };
  if (calls === 2) throw new TypeError('fetch failed: ECONNRESET');
  return { status: 200, body: `hello from ${url}` };
}

class HttpError extends Error {
  constructor(status) {
    super(`HTTP ${status}`);
    this.status = status;
  }
}

const retryHttp = createRetry({
  retries: 4,
  baseDelay: 100,
  maxDelay: 2_000,
  timeout: 10_000, // overall budget across attempts + sleeps
  attemptTimeout: 3_000, // no single request may hang longer than this
  shouldRetry: (err) => !(err instanceof HttpError) || err.status >= 500,
  onRetry: ({ attempt, delay, error }) =>
    console.log(`  attempt ${attempt}: ${error.message} — retry in ${Math.round(delay)} ms`),
});

const res = await retryHttp(async ({ signal }) => {
  const r = await fakeFetch('https://api.example.com/data', { signal });
  if (r.status >= 400) throw new HttpError(r.status);
  return r;
});

console.log('final:', res);
