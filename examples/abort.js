// Cancellation: an AbortSignal stops retrying immediately, even mid-sleep.
// Run: node examples/abort.js
import { retry } from '../src/index.js';

const controller = new AbortController();
setTimeout(() => {
  console.log('cancelling…');
  controller.abort();
}, 250);

try {
  await retry(
    () => {
      throw new Error('still down');
    },
    {
      retries: 10,
      baseDelay: 100,
      jitter: 'none',
      signal: controller.signal,
      onRetry: ({ attempt, delay }) => console.log(`attempt ${attempt} failed, next in ${delay} ms`),
    },
  );
} catch (err) {
  console.log(`stopped: ${err.name}: ${err.message}`);
}
