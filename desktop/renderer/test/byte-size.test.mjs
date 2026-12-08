import test from 'node:test';
import assert from 'node:assert/strict';
import { byteSize } from '../src/byteSize.js';

test('sizes read as B under 1024, then KB and MB with one decimal and no trailing .0', () => {
  for (const [bytes, shown] of [[0, '0 B'], [500, '500 B'], [1023, '1023 B'], [1024, '1 KB'], [1536, '1.5 KB'], [2048, '2 KB'],
    [1024 ** 2 - 1, '1 MB'], [1024 ** 2, '1 MB'], [2.3 * 1024 ** 2, '2.3 MB'], [2 * 1024 ** 2, '2 MB']]) assert.equal(byteSize(bytes), shown, String(bytes));
});

test('a size that is not a finite number shows nothing', () => {
  for (const value of [undefined, null, NaN, Infinity, '2048']) assert.equal(byteSize(value), '');
});
