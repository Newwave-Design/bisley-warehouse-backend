import assert from 'node:assert/strict'
import test from 'node:test'
import { vanPrice, withoutVanPrice } from './van-price.js'

test('furthest drop miles at £2 plus £20 a drop', () => {
  // 80.47 km is 50 miles.
  assert.deepEqual(vanPrice(80.4672, 6), { furthestMiles: 50, price: 220 })
})

test('miles are whole miles', () => {
  assert.deepEqual(vanPrice(16.9, 1), { furthestMiles: 11, price: 42 })
})

test('no drops costs nothing', () => {
  assert.deepEqual(vanPrice(0, 0), { furthestMiles: 0, price: 0 })
  assert.deepEqual(vanPrice(NaN, 2), { furthestMiles: 0, price: 40 })
})

test('the price is taken out of a van, however deep', () => {
  const body = { route: { name: 'Preston', totals: { km: 80, vanPrice: { furthestMiles: 50, price: 220 } } }, routes: [{ totals: { vanPrice: { price: 1 } } }] }
  assert.deepEqual(withoutVanPrice(body), { route: { name: 'Preston', totals: { km: 80 } } , routes: [{ totals: {} }] })
  assert.equal(body.route.totals.vanPrice.price, 220)
})
