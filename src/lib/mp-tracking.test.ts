import assert from 'node:assert/strict';
import test from 'node:test';
import { deliverySlot, safePlaceText, trackingPage, trackingStatus, type TrackingView } from './mp-tracking.js';

const view: TrackingView = {
  orderNumber: '161', items: [{ title: '<Cabinet>', qty: 2, sku: 'CAB' }], address: ['Sam Test', '1 High Street', 'Cardiff', 'CF10 1EP'],
  driver: { name: 'Mike', phone: '07872319767' }, today: '2026-12-04',
  stop: { outcome: null, left: true, date: '2026-12-04' }, date: '2026-12-04', from: '09:40', to: '11:40',
  reply: null, safePlace: '', pickListId: 'p', stopId: 's',
};

test('a safe place is one of ours, or Other with words', () => {
  assert.equal(safePlaceText('neighbour', ''), 'With a neighbour');
  assert.equal(safePlaceText('garage', 'ignored'), 'Garage / shed');
  assert.equal(safePlaceText('other', '  behind the  gate '), 'Other: behind the gate');
  assert.equal(safePlaceText('other', '   '), '');
  assert.equal(safePlaceText('porch', ''), '');
});

test('the customer can choose a safe place, and sees it once chosen', () => {
  const open = trackingPage(view);
  assert.ok(open.includes('No one in - leave it safe'));
  assert.ok(open.includes('value="neighbour"') && open.includes('value="garage"') && open.includes('name="other"'));
  const chosen = trackingPage({ ...view, reply: 'safe', safePlace: 'Other: <porch>' });
  assert.ok(chosen.includes('we will leave it: Other: &lt;porch&gt;.'));
  assert.ok(chosen.includes('Change where to leave it'));
});

test('the window is an hour and a half either side of the planned arrival', () => {
  assert.deepEqual(deliverySlot('2026-12-04', '10:40'), { date: '2026-12-04', from: '09:10', to: '12:10' });
  assert.deepEqual(deliverySlot('2026-12-04', null), { date: '2026-12-04', from: '', to: '' });
});

test('the slot shows only while the van is out', () => {
  assert.equal(trackingStatus(view).slot, 'estimated between 09:40 and 11:40');
  assert.equal(trackingStatus({ ...view, stop: { outcome: 'delivered', left: true, date: '2026-12-04' } }).slot, '');
  assert.equal(trackingStatus({ ...view, stop: { outcome: null, left: false, date: '2026-12-07' } }).slot, '');
  assert.equal(trackingStatus({ ...view, stop: null }).heading, 'On its way');
});

test('a delivery after the van day is scheduled, with its day and window', () => {
  const status = trackingStatus({ ...view, date: '2026-12-08' });
  assert.equal(status.heading, 'Scheduled for delivery');
  assert.equal(status.date, '2026-12-08');
  assert.equal(status.slot, 'estimated between 09:40 and 11:40');
});

test('the page escapes order text and copes with a bad link', () => {
  const html = trackingPage(view);
  assert.ok(html.includes('2 × &lt;Cabinet&gt;'));
  assert.ok(html.includes('Friday 4 December, estimated between 09:40 and 11:40'));
  assert.ok(html.includes('Your driver is Mike - <a href="tel:07872319767">07872319767</a>'));
  assert.ok(html.includes('1 High Street<br>Cardiff<br>CF10 1EP'));
  assert.ok(trackingPage(null).includes('Link not found'));
});

test('the driver number shows on the delivery day only', () => {
  assert.ok(!trackingPage({ ...view, date: '2026-12-08' }).includes('07872319767'));
  assert.ok(!trackingPage({ ...view, stop: { outcome: 'delivered', left: true, date: '2026-12-04' } }).includes('07872319767'));
});

test('the customer can answer about the day until it is done', () => {
  assert.ok(trackingPage({ ...view, date: '2026-12-08' }).includes('Will someone be in on Tuesday 8 December?'));
  assert.ok(trackingPage({ ...view, reply: 'confirmed' }).includes('You have confirmed'));
  assert.ok(trackingPage({ ...view, reply: 'change' }).includes('does not suit'));
  assert.ok(!trackingPage({ ...view, stop: { outcome: 'delivered', left: true, date: '2026-12-04' } }).includes('name="reply"'));
});

test('a shared run has no window: the page gives the day only', () => {
  const status = trackingStatus({ ...view, from: '', to: '' });
  assert.equal(status.slot, '');
  assert.equal(status.detail, 'Our driver will be with you during the day.');
});
