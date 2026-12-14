// Basic usage: retry a flaky operation with exponential backoff + jitter.
// Run: node examples/basic.js
import { retry } from '../src/index.js';

let calls = 0;
async function flakyService() {
  calls++;
  if (calls < 3) throw new Error('503 Service Unavailable');
  return { status: 'ok', calls };
}

const result = await retry(flakyService, {
  retries: 5,
  baseDelay: 100,
  onRetry: ({ attempt, delay, error }) =>
    console.log(`attempt ${attempt} failed (${error.message}), retrying in ${Math.round(delay)} ms`),
});

console.log('result:', result);
