import assert from 'node:assert/strict';
import test from 'node:test';
import { departureBlock } from './van-departure.js';
import { dateProblem, formPage, requestEmail, runSheetEmail } from './van-schedule.js';
import { updateEmail } from './van-updates.js';

const route = { name: '<Wales>', date: '', deliveryDate: null, stops: [{ postcode: 'CF10 1EP', customerName: 'Sam Test', load: { pieces: 2, weightKg: 61.4 } }] } as any;

test('the dates must be real, from tomorrow, in order, and on days we work', () => {
  assert.equal(dateProblem('2026-12-04', '2026-12-08', '2026-12-02'), '');
  assert.equal(dateProblem('2026-12-04', '2026-12-04', '2026-12-03'), '');
  assert.equal(dateProblem('2026-12-04', '2026-12-05', '2026-12-03'), '');
  assert.ok(dateProblem('2026-12-04', '2026-12-04', '2026-12-04').includes('tomorrow'));
  assert.ok(dateProblem('2026-12-05', '2026-12-07', '2026-12-02').includes('closed'));
  assert.ok(dateProblem('2026-12-25', '2026-12-29', '2026-12-02').includes('closed'));
  assert.ok(dateProblem('2026-12-04', '2026-12-06', '2026-12-02').includes('Sundays'));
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
  assert.equal(departureBlock('', '2026-12-02', []), 'This run has no collection date yet.');
});

test('the run sheet gives MP every drop in full and the driver link', () => {
  const full = { name: 'Luton 1', date: '2026-12-08', deliveryDate: '2026-12-10', load: { pieces: 2, weightKg: 61.4 }, stops: [{ customerName: 'Sam Test', phone: '07000 111222', addressLines: ['1 High Street', 'Cardiff'], postcode: 'CF10 1EP', pickListNumber: 'PL-1', items: [{ qty: 2, title: 'Cabinet' }], load: { pieces: 2, weightKg: 61.4 }, roomOfChoice: false, notes: '' }] } as any;
  const email = runSheetEmail(full, 'https://example.test/run/abc');
  assert.ok(email.subject.includes('collection Tuesday 8 December 2026'));
  assert.ok(email.text.includes('1. Sam Test, 07000 111222'));
  assert.ok(email.text.includes('1 High Street, Cardiff, CF10 1EP'));
  assert.ok(email.text.includes('Order PL-1: 2 x Cabinet'));
  assert.ok(email.text.includes('Delivery: Thursday 10 December 2026'));
  assert.ok(email.text.includes('https://example.test/run/abc'));
  assert.ok(runSheetEmail(full, '', true).text.includes('have changed'));
});

test('customer updates say what happened and carry the tracking link', () => {
  const order = { number: '161', firstName: 'Sam', link: 'https://example.test/track/x' };
  const moved = updateEmail('date', order, { day: '2026-12-10', from: '09:10', to: '12:10' });
  assert.equal(moved.subject, 'Your Bisley delivery is now on Thursday 10 December 2026');
  assert.ok(moved.text.includes('estimated between 09:10 and 12:10'));
  assert.ok(moved.text.includes('https://example.test/track/x'));
  assert.ok(updateEmail('next', order, { driver: { name: 'Mike', phone: '07872319767' } }).text.includes('Your driver is Mike - 07872319767'));
  assert.ok(updateEmail('delivered', order).text.includes('has been delivered'));
});
