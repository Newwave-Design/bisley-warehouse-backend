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
