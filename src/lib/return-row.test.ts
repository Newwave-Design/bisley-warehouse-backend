import { test } from 'node:test';
import assert from 'node:assert/strict';
import { claimCourier, claimWords, costTotal, reasonTag, rowStatus } from './return-row.js';

test('reason tag: the fault staff set wins over the first reason', () => {
  assert.equal(reasonTag({ return_reason: 'Damaged', fault: 'manufacturing' }), 'Faulty product');
  assert.equal(reasonTag({ return_reason: 'Faulty', fault: 'courier' }), 'Damaged in transit');
  assert.equal(reasonTag({ return_reason: 'Change of mind' }), 'Change of mind');
  assert.equal(reasonTag({ return_reason: 'Damaged' }), 'Damaged in transit');
  assert.equal(reasonTag({ return_reason: 'Faulty' }), 'Faulty product');
  assert.equal(reasonTag({ return_reason: 'Wrong item' }), 'Wrong item');
  assert.equal(reasonTag({ return_reason: 'Courier problem', courier_problem: 'lost' }), 'Lost in transit');
  assert.equal(reasonTag({ return_reason: 'Change of mind', items: [{ item_condition: 'Faulty' }] }), 'Faulty product');
});

test('claim courier reads the name on the order', () => {
  assert.equal(claimCourier('APC Overnight'), 'APC');
  assert.equal(claimCourier('proovia'), 'PROOVIA');
  assert.equal(claimCourier('MP Services'), 'MP');
  assert.equal(claimCourier('Royal Mail'), null);
  assert.equal(claimWords({ kind: 'carrier', courier: 'DX' }), 'Claim with DX');
  assert.equal(claimWords({ kind: 'carrier' }), 'Claim with courier');
  assert.equal(claimWords({ kind: 'bisley' }), 'Claim with Bisley');
});

test('row status and filter', () => {
  assert.deepEqual(rowStatus({ desk_status: 'closed' }, 'Closed'), { status: 'Closed', bucket: 'closed' });
  assert.deepEqual(rowStatus({ desk_status: 'to_decide', claims: [{ kind: 'carrier', status: 'sent', courier: 'APC' }] }, 'To decide'), { status: 'Claim with APC', bucket: 'claims' });
  assert.deepEqual(rowStatus({ desk_status: 'claim', claims: [{ kind: 'bisley', status: 'paid' }] }, ''), { status: 'Claim to raise', bucket: 'claims' });
  assert.deepEqual(rowStatus({ desk_status: 'to_refund', items: [{ quantity_requested: 2, quantity_received: 2 }] }, ''), { status: 'Back in stock · refund to pay', bucket: 'refunds' });
  assert.deepEqual(rowStatus({ desk_status: 'to_refund', items: [{ quantity_requested: 2, quantity_received: 0 }] }, ''), { status: 'Refund to pay', bucket: 'refunds' });
  assert.deepEqual(rowStatus({ desk_status: 'to_inspect' }, ''), { status: 'Received', bucket: 'decide' });
  assert.deepEqual(rowStatus({ desk_status: 'due_back', how_back: 'collection' }, 'Collection to book'), { status: 'Collection to book', bucket: 'collect' });
  assert.deepEqual(rowStatus({ desk_status: 'due_back', how_back: 'post' }, 'Collection to book'), { status: 'Due back by post', bucket: 'due' });
  assert.deepEqual(rowStatus({ desk_status: 'due_back', how_back: 'collection' }, 'Collection booked'), { status: 'Collection booked', bucket: 'collect' });
  assert.deepEqual(rowStatus({ desk_status: 'due_back', how_back: 'collection' }, 'Collection day passed'), { status: 'Due back', bucket: 'due' });
});

test('cost total is unit cost times units, null with no costs', () => {
  assert.equal(costTotal([{ unit_cost: '41.50', quantity_requested: 2 }, { unit_cost: null, quantity_requested: 1 }, { unit_cost: 10, quantity_requested: 1 }]), 93);
  assert.equal(costTotal([{ unit_cost: null }]), null);
});
