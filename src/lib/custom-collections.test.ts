import test from 'node:test'
import assert from 'node:assert/strict'
import { cleanCourier, cleanDay, cleanTrackingUrl } from './custom-collections.js'

test('only Proovia and MP Services are couriers', () => {
  assert.equal(cleanCourier('Proovia'), 'PROOVIA')
  assert.equal(cleanCourier('MP Services'), 'MPSERVICES')
  assert.throws(() => cleanCourier('APC'), /Proovia or MP Services/)
  assert.throws(() => cleanCourier(''), /Proovia or MP Services/)
})

test('a date is a real day or left empty', () => {
  assert.equal(cleanDay('', 'collection date'), null)
  assert.equal(cleanDay('2026-12-04', 'collection date'), '2026-12-04')
  assert.throws(() => cleanDay('2026-02-31', 'collection date'), /not a real date/)
  assert.throws(() => cleanDay('04/12/2026', 'delivery date'), /delivery date/)
})

test('a tracking link is a web address', () => {
  assert.equal(cleanTrackingUrl('https://example.test/a'), 'https://example.test/a')
  assert.equal(cleanTrackingUrl(''), '')
  assert.throws(() => cleanTrackingUrl('javascript:alert(1)'), /http/)
})
