import assert from 'node:assert/strict'
import test from 'node:test'
import { sgkApiOrder, sgkApiProblems } from './sgk-api.js'

const base = {
  pickListNumber: 'PL-20261001-0161', orderDate: '2026-10-01T09:00:00Z', customerName: 'Jo Bloggs', email: 'jo@example.test',
  phone: '+44 7700 900123', driverNotes: 'Narrow stairs', nextDay: true,
  shippingAddress: { first_name: 'Jo', last_name: 'Bloggs', address_1: '1 High Street', city: 'Barnet', postal_code: 'en5 5su' },
}
const carton = { itemSku: 'BA3-av1', title: 'Cabinet', weightKg: '40', lengthCm: '60', widthCm: '50', heightCm: '110' }

test('one label per carton: boxes are listed and quantity stays 1', () => {
  const order = sgkApiOrder({ ...base, pieces: [carton, carton] })
  assert.equal(order.orderNumber, '000161OV')
  assert.equal(order.items.length, 1)
  assert.equal(order.items[0].quantity, 1)
  assert.equal(order.items[0].boxes.length, 2)
  assert.equal(order.phone, '07700900123')
  assert.match(order.driverNote || '', /next day.*Narrow stairs/)
  assert.deepEqual(sgkApiProblems(order), [])
})

test('an incomplete size is left off and stops the send', () => {
  const order = sgkApiOrder({ ...base, phone: '', pieces: [{ ...carton, heightCm: '' }] })
  assert.equal(order.items[0].boxes[0].lengthCm, undefined)
  assert.deepEqual(sgkApiProblems(order), ['no usable phone number', 'a box has no size'])
})
