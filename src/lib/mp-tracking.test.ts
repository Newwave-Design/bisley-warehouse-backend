import assert from 'node:assert/strict';
import test from 'node:test';
import { deliverySlot, trackingPage, trackingStatus, type TrackingView } from './mp-tracking.js';

const view: TrackingView = {
  orderNumber: '161', items: [{ title: '<Cabinet>', qty: 2 }], town: 'Cardiff', district: 'CF10',
  stop: { outcome: null, left: true, date: '2026-12-04' }, date: '2026-12-04', from: '09:40', to: '11:40',
};

test('the slot is one hour either side of the planned arrival', () => {
  assert.deepEqual(deliverySlot('2026-12-04', '10:40'), { date: '2026-12-04', from: '09:40', to: '11:40' });
  assert.deepEqual(deliverySlot('2026-12-04', null), { date: '2026-12-04', from: '', to: '' });
});

test('the slot shows only while the van is out', () => {
  assert.equal(trackingStatus(view).slot, 'between 09:40 and 11:40');
  assert.equal(trackingStatus({ ...view, stop: { outcome: 'delivered', left: true, date: '2026-12-04' } }).slot, '');
  assert.equal(trackingStatus({ ...view, stop: { outcome: null, left: false, date: '2026-12-07' } }).slot, '');
  assert.equal(trackingStatus({ ...view, stop: null }).heading, 'On its way');
});

test('the page escapes order text and copes with a bad link', () => {
  const html = trackingPage(view);
  assert.ok(html.includes('2 × &lt;Cabinet&gt;'));
  assert.ok(html.includes('Friday 4 December, between 09:40 and 11:40'));
  assert.ok(trackingPage(null).includes('Link not found'));
});
