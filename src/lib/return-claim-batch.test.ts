import { test } from 'node:test';
import assert from 'node:assert/strict';
import { batchEmail, batchPage, batchTotal, sheetRows, type BatchCase, type BatchData } from './return-claim-batch.js';

const one: BatchCase = {
  claimId: 'c1', rma: 'RMA-1', order: 'PL-100', customer: 'A <b>Customer</b>', postcode: 'AB1 2CD', carrier: 'APC', tracking: 'T1', delivered: '2026-12-01', reported: '2026-12-02', opened: '2026-12-02',
  tag: 'Damaged in transit', fault: 'courier', note: 'Box crushed',
  items: [{ sku: 'SKU1', title: 'Cabinet', qty: 2, unitCost: 41.5 }, { sku: 'SKU2', title: 'Shelf', qty: 1, unitCost: null }],
  photos: [{ key: 'd-00000000-0000-0000-0000-000000000001', label: 'Outer box' }],
};
const kept: BatchCase = { ...one, claimId: 'c2', rma: 'RMA-2', order: 'PL-101', items: [], photos: [], note: '' };
const data: BatchData = { id: 'b', token: 'tok', kind: 'carrier', courier: 'APC', status: 'open', sentTo: null, sentAt: null, createdAt: '2026-12-05T10:00:00.000Z', cases: [one, kept] };

test('sheet has a row per item, a row for a case with no items, and a total', () => {
  const rows = sheetRows(data.cases);
  assert.equal(rows.length, 4);
  assert.deepEqual(rows[0].slice(9, 16), ['SKU1', 'Cabinet', 2, 41.5, 83, 1, 'Box crushed']);
  assert.deepEqual(rows[1].slice(9, 16), ['SKU2', 'Shelf', 1, '', '', '', '']);
  assert.equal(rows[2][10], 'Customer kept the goods');
  assert.equal(rows[3][0], 'Total');
  assert.equal(rows[3][13], 83);
  assert.equal(batchTotal(data.cases), 83);
});

test('email names the orders, the total and the link', () => {
  const mail = batchEmail(data, '');
  assert.match(mail.subject, /Damage claim: 2 orders \(PL-100, PL-101\)/);
  assert.match(mail.body, /Total: £83\.00/);
  assert.match(mail.body, /\/claim\/tok/);
});

test('page escapes what it shows and links only its own photos', () => {
  const html = batchPage(data);
  assert.ok(html.includes('A &lt;b&gt;Customer&lt;/b&gt;'));
  assert.ok(!html.includes('<b>Customer</b>'));
  assert.ok(html.includes('/claim/tok/photo/d-00000000-0000-0000-0000-000000000001'));
  assert.ok(html.includes('Claim with APC'));
  assert.ok(batchPage(null).includes('Claim not found'));
});
