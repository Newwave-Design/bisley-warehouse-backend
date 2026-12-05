import assert from 'node:assert/strict'
import test from 'node:test'
import { pickShippingOption } from './medusa-fulfillment.js'

const live = [
  { id: 'so_sample', name: 'Free Sample Delivery' },
  { id: 'so_custom', name: 'Custom delivery' },
  { id: 'so_large', name: 'Large Item Delivery' },
  { id: 'so_standard', name: 'Standard Delivery' },
]

test('a removed option is swapped for the current option of the same name', () => {
  assert.equal(pickShippingOption(live, 'Standard Delivery'), 'so_standard')
})

test('a removed option with no namesake still gets a delivery option, never the sample one', () => {
  assert.equal(pickShippingOption(live, 'Heavy Item Delivery (50kg)'), 'so_large')
  assert.equal(pickShippingOption([live[0], live[1]], 'Heavy Item Delivery (50kg)'), 'so_custom')
  assert.equal(pickShippingOption([live[0]], 'Heavy Item Delivery (50kg)'), undefined)
})

test('lines that need shipping and lines that do not go on separate fulfillments, shipping first', async () => {
  const { shippingGroups } = await import('./medusa-fulfillment.js')
  const items = [{ id: 'cb', quantity: 1 }, { id: 'cab', quantity: 1 }]
  assert.deepEqual(shippingGroups(items, (id) => id === 'cab'), [[{ id: 'cab', quantity: 1 }], [{ id: 'cb', quantity: 1 }]])
  assert.deepEqual(shippingGroups(items, () => true), [items])
  assert.deepEqual(shippingGroups(items, () => false), [items])
})

test('the shop refusing a reservation for lack of stock is recognised', async () => {
  const { isNotEnoughStock } = await import('./medusa-fulfillment.js')
  assert.equal(isNotEnoughStock(new Error('Medusa API error: 400 {"type":"not_allowed","message":"Not enough stock available for item iitem_1 at location sloc_1"}')), true)
  assert.equal(isNotEnoughStock(new Error('No stock reservation found')), false)
})
