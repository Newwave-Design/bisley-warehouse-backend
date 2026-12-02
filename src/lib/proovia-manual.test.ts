import assert from 'node:assert/strict';
import test from 'node:test';
import { isManualProoviaRef, manualDates, manualProoviaDue, manualProoviaQuote, manualProoviaRef, prooviaLabelFormat } from './proovia-manual.js';
import { parseServiceCode, prooviaCustomerTracking } from './proovia.js';

test('offers working days only, ground and first floor', () => {
  // Christmas Eve 2026 is a Thursday; the 25th and 28th are bank holidays.
  const quote = manualProoviaQuote(new Date('2026-12-24T09:00:00Z'));
  assert.deepEqual(quote.collectionDates.slice(0, 2).map((day) => day.date), ['24/12/2026', '29/12/2026']);
  assert.deepEqual(quote.services.map((service) => parseServiceCode(service.code).level), ['ground', 'first_floor']);
});

test('takes a collection date and a delivery date', () => {
  const now = new Date('2026-12-02T10:00:00Z');
  assert.deepEqual(manualDates('2026-12-05', '2026-12-08', now), { collection: '05/12/2026', delivery: '08/12/2026' });
  assert.deepEqual(manualDates('03/12/2026', '', now), { collection: '03/12/2026', delivery: null });
  assert.ok('error' in manualDates('2026-12-01', '2026-12-08', now));
  assert.ok('error' in manualDates('2026-12-08', '2026-12-05', now));
  assert.ok('error' in manualDates('2026-02-31', '', now));
});

test('keeps its own reference out of customer tracking', () => {
  const ref = manualProoviaRef();
  assert.equal(isManualProoviaRef(ref), true);
  assert.equal(prooviaCustomerTracking(ref), null);
});

test('accepts a PDF or a picture and nothing else', () => {
  assert.equal(prooviaLabelFormat(Buffer.from('%PDF-1.7 label')), 'PDF');
  assert.equal(prooviaLabelFormat(Buffer.from([0xff, 0xd8, 0xff, 0xe0])), 'JPG');
  assert.equal(prooviaLabelFormat(Buffer.from('<html>')), null);
});

test('counts as on its way from the collection day, London time', () => {
  const evening = new Date('2026-12-07T23:30:00Z');
  assert.equal(manualProoviaDue('08/12/2026', evening), false);
  assert.equal(manualProoviaDue('07/12/2026', evening), true);
  assert.equal(manualProoviaDue('', evening), false);
});
