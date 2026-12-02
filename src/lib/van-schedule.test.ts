import assert from 'node:assert/strict';
import test from 'node:test';
import { departureBlock } from './van-departure.js';
import { dateProblem, formPage, requestEmail } from './van-schedule.js';

const route = { name: '<Wales>', date: '', deliveryDate: null, stops: [{ postcode: 'CF10 1EP', customerName: 'Sam Test', load: { pieces: 2, weightKg: 61.4 } }] } as any;

test('the dates must be real, not past, and in order', () => {
  assert.equal(dateProblem('2026-12-04', '2026-12-08', '2026-12-02'), '');
  assert.equal(dateProblem('2026-12-04', '2026-12-04', '2026-12-04'), '');
  assert.ok(dateProblem('2026-12-01', '2026-12-08', '2026-12-02'));
  assert.ok(dateProblem('2026-12-04', '2026-12-03', '2026-12-02'));
  assert.ok(dateProblem('2026-02-30', '2026-03-01', '2026-01-01'));
  assert.ok(dateProblem('2026-12-04', '', '2026-12-02'));
});

test('the email and page give postcodes and load, not names', () => {
  const email = requestEmail(route, 'https://example.test/schedule/abc');
  assert.ok(email.text.includes('1. CF10 1EP, 2 pieces, about 61 kg'));
  assert.ok(email.text.includes('https://example.test/schedule/abc'));
  assert.ok(email.text.includes('No dates are set yet.'));
  const html = formPage(route, '2026-12-02');
  assert.ok(html.includes('&lt;Wales&gt;'));
  assert.ok(html.includes('method="post"'));
  assert.ok(!email.text.includes('Sam Test') && !html.includes('Sam Test'));
});

test('a pending run cannot be marked as left', () => {
  assert.equal(departureBlock('', '2026-12-02', []), 'This run has no pickup date yet.');
});
