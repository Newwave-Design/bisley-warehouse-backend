import assert from 'node:assert/strict';
import test from 'node:test';
import { isManualProoviaRef, manualDates, manualProoviaQuote, manualProoviaRef, prooviaLabelFormat } from './proovia-manual.js';
import { parseServiceCode, prooviaCustomerTracking } from './proovia.js';

test('offers working days only, ground and first floor', () => {
  // Christmas Eve 2026 is a Thursday; the 25th and 28th are bank holidays.
  const quote = manualProoviaQuote(new Date('2026-12-24T09:00:00Z'));
  assert.deepEqual(quote.collectionDates.slice(0, 2).map((day) => day.date), ['24/12/2026', '29/12/2026']);
  assert.deepEqual(quote.services.map((service) => parseServiceCode(service.code).level), ['ground', 'first_floor']);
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

test('dates booked by hand are checked', () => {
  assert.deepEqual(manualDates('04/12/2026', '2026-12-07'), { collection: '2026-12-04', delivery: '2026-12-07' });
  assert.deepEqual(manualDates('', ''), { collection: '', delivery: '' });
  assert.throws(() => manualDates('2026-12-07', '2026-12-04'), /before/);
  assert.throws(() => manualDates('2026-02-31', ''), /not a date/);
});
