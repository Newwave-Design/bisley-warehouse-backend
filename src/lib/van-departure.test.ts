import { test } from 'node:test';
import assert from 'node:assert/strict';
import { departureBlock, ukToday } from './van-departure.js';

const stop = (pickListNumber: string, orderStatus: string | null) => ({ pickListNumber, orderStatus });

test('a van for today or earlier with good orders may leave', () => {
  const stops = [stop('PL-1', 'PICKED'), stop('PL-2', 'PENDING'), stop('PL-3', 'DISPATCHED'), stop('', null)];
  assert.equal(departureBlock('2026-12-02', '2026-12-02', stops), '');
  assert.equal(departureBlock('2026-12-01', '2026-12-02', stops), '');
});

test('a van for a later day may not leave', () => {
  assert.match(departureBlock('2026-12-04', '2026-12-02', [stop('PL-1', 'PICKED')]), /later day/);
});

test('orders that cannot ship hold the van', () => {
  const words = departureBlock('2026-12-02', '2026-12-02', [stop('PL-1', 'PICKED'), stop('PL-2', 'AWAITING_STOCK'), stop('PL-3', 'CANCELLED')]);
  assert.equal(words, 'PL-2 is waiting for stock, PL-3 is cancelled. Take them off the van first.');
});

test('today is the UK day, not the UTC one', () => {
  assert.equal(ukToday(new Date('2026-06-30T23:30:00Z')), '2026-07-01');
});
