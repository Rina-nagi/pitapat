import test from 'node:test';
import { runSessionPages } from './session-pages-harness.mjs';

test('real renderer bottom edges page desktop, mobile and usage; errors keep rows and new searches discard late pages', { timeout: 90_000 }, () => runSessionPages({
  output: process.env.MOU_1023_SAMPLES, baseline: process.env.MOU_1023_BASELINE === '1', kinds: ['desktop', 'mobile', 'usage'],
}));
