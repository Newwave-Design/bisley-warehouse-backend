import assert from 'node:assert/strict'
import test from 'node:test'
import { partLines, PartsSendError } from './parts-send.js'

const refused = (fn: () => unknown, words: RegExp) =>
  assert.throws(fn, (error: unknown) => error instanceof PartsSendError && error.status === 400 && words.test(error.message))

test('one sku and quantity is one line', () => {
  assert.deepEqual(partLines({ sku: ' FERN-1 ', quantity: '2' }), [{ sku: 'FERN-1', quantity: 2 }])
})

test('a list of items is a line each, and the same SKU twice is one line', () => {
  assert.deepEqual(
    partLines({ items: [{ sku: 'A', quantity: 1 }, { sku: 'B', quantity: 3 }, { sku: 'a', quantity: 2 }] }),
    [{ sku: 'A', quantity: 3 }, { sku: 'B', quantity: 3 }]
  )
})

test('items wins over sku when both are sent', () => {
  assert.deepEqual(partLines({ sku: 'X', quantity: 1, items: [{ sku: 'Y', quantity: 1 }] }), [{ sku: 'Y', quantity: 1 }])
})

test('a merged line never passes 99', () => {
  assert.equal(partLines({ items: [{ sku: 'A', quantity: 60 }, { sku: 'A', quantity: 60 }] })[0].quantity, 99)
})

test('bad lines are refused', () => {
  refused(() => partLines({}), /at least one item/)
  refused(() => partLines({ items: [] }), /at least one item/)
  refused(() => partLines({ items: [{ sku: '', quantity: 1 }] }), /SKU/)
  refused(() => partLines({ items: [{ sku: 'A', quantity: 0 }] }), /1 to 99 for A/)
  refused(() => partLines({ sku: 'A', quantity: 100 }), /1 to 99/)
  refused(() => partLines({ items: Array.from({ length: 21 }, (_, i) => ({ sku: `S${i}`, quantity: 1 })) }), /at most 20/)
})
