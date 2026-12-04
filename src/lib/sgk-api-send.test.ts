import assert from 'node:assert/strict'
import test from 'node:test'
import { labelCountProblem, postSgkOrder, sgkApiConfigured, sgkReplyOutcome, sgkSendRefusal } from './sgk-api-send.js'
import type { SgkApiOrder } from './sgk-api.js'

const env = { SGK_API_URL: 'https://sgk.example.test/', SGK_API_KEY: 'sgk.test.key' } as NodeJS.ProcessEnv
const order: SgkApiOrder = {
  orderNumber: '000161OV',
  phone: '07700900123',
  deliveryAddress: { name: 'Jo Bloggs', line1: '1 High Street', postcode: 'EN5 5SU', country: 'GB' },
  items: [{ sku: 'BA3-av1', name: 'Cabinet', quantity: 1, boxes: [{ name: 'Cabinet', weightKg: 40, lengthCm: 60, widthCm: 50, heightCm: 110 }] }],
}
const booked = { result: 'booked', order: { status: 'booked', problems: [], delivery: { sgkOrderNo: '000161OV', consignmentNo: 'SGKDI1', trackingNumber: 'SGK1', trackingUrl: 'https://track.example.test/1' } } }

test('only an https address with a key counts as set up', () => {
  assert.equal(sgkApiConfigured(env), true)
  assert.equal(sgkApiConfigured({ SGK_API_URL: 'https://sgk.example.test' }), false)
  assert.equal(sgkApiConfigured({ SGK_API_URL: 'http://sgk.example.test', SGK_API_KEY: 'k' }), false)
  assert.equal(sgkApiConfigured({}), false)
})

test('booked, updated and retrying all mean SGK has the order', () => {
  const first = sgkReplyOutcome(201, booked)
  assert.equal(first.outcome, 'booked')
  assert.equal(first.trackingUrl, 'https://track.example.test/1')
  assert.equal(sgkReplyOutcome(200, { ...booked, result: 'unchanged' }).outcome, 'booked')
  assert.equal(sgkReplyOutcome(200, { ...booked, result: 'change_not_applied' }).outcome, 'booked')
  assert.equal(sgkReplyOutcome(202, { result: 'retrying', order: { problems: [] } }).outcome, 'booked')
})

test('a refusal keeps SGK reasons', () => {
  const refused = sgkReplyOutcome(422, { result: 'refused', order: { problems: ['postcode not covered'] } })
  assert.equal(refused.outcome, 'refused')
  assert.deepEqual(refused.problems, ['postcode not covered'])
  const bad = sgkReplyOutcome(400, { error: { code: 'bad_order', message: 'The order is not valid', problems: ['deliveryAddress.postcode: required.'] } })
  assert.equal(bad.outcome, 'refused')
  assert.deepEqual(bad.problems, ['deliveryAddress.postcode: required.'])
  assert.equal(sgkReplyOutcome(409, { error: { code: 'order_cancelled', message: 'That order number was cancelled' } }).outcome, 'refused')
})

test('busy, a fault, a bad key or no answer is unknown, to send again later', () => {
  for (const status of [429, 503, 500, 409]) assert.equal(sgkReplyOutcome(status, { error: { code: 'try_again', message: 'busy' } }).outcome, 'unknown')
  assert.deepEqual(sgkReplyOutcome(401, {}).problems, ['SGK did not accept the API key'])
  assert.deepEqual(sgkReplyOutcome(0, {}).problems, ['SGK did not answer'])
  // A 2xx without a known result is not taken as booked.
  assert.equal(sgkReplyOutcome(200, {}).outcome, 'unknown')
})

test('orders sent by spreadsheet, by API, or under a used number are never sent', () => {
  const clear = { sentAt: null, onSpreadsheet: false, apiStatus: null, numberTakenBy: null }
  assert.equal(sgkSendRefusal(clear), null)
  assert.equal(sgkSendRefusal({ ...clear, apiStatus: 'refused' }), null)
  assert.equal(sgkSendRefusal({ ...clear, apiStatus: 'unknown' }), null)
  assert.equal(sgkSendRefusal({ ...clear, onSpreadsheet: true }), 'already sent to SGK by spreadsheet')
  assert.equal(sgkSendRefusal({ ...clear, sentAt: '2026-12-01T10:00:00Z' }), 'already marked sent to SGK')
  assert.equal(sgkSendRefusal({ ...clear, apiStatus: 'booked' }), 'already sent to SGK')
  assert.equal(sgkSendRefusal({ ...clear, apiStatus: 'sending' }), 'already being sent to SGK')
  assert.match(sgkSendRefusal({ ...clear, numberTakenBy: 'PL-20261201-0161' }) || '', /PL-20261201-0161/)
})

test('posts the order to /v1/orders with the key', async () => {
  let seen: { url: string; init: RequestInit } | null = null
  const fake = (async (url: string, init: RequestInit) => {
    seen = { url, init }
    return new Response(JSON.stringify(booked), { status: 201 })
  }) as unknown as typeof fetch
  const reply = await postSgkOrder(order, { fetch: fake, env })
  assert.equal(reply.outcome, 'booked')
  assert.equal(seen!.url, 'https://sgk.example.test/v1/orders')
  assert.equal(seen!.init.method, 'POST')
  assert.equal((seen!.init.headers as Record<string, string>).Authorization, 'Bearer sgk.test.key')
  assert.equal(JSON.parse(String(seen!.init.body)).orderNumber, '000161OV')
})

test('a network failure or a page that is not JSON is unknown, not booked', async () => {
  const down = (async () => { throw new Error('timeout') }) as unknown as typeof fetch
  assert.equal((await postSgkOrder(order, { fetch: down, env })).outcome, 'unknown')
  const html = (async () => new Response('<html>', { status: 502 })) as unknown as typeof fetch
  assert.equal((await postSgkOrder(order, { fetch: html, env })).outcome, 'unknown')
})

test('SGK labels are checked against the planned cartons', () => {
  assert.equal(labelCountProblem(2, 2), null)
  assert.equal(labelCountProblem(0, 2), 'SGK sent no labels')
  assert.equal(labelCountProblem(3, 2), 'SGK sent 3 labels for 2 boxes')
  assert.equal(labelCountProblem(1, 1), null)
  assert.equal(labelCountProblem(2, 1), 'SGK sent 2 labels for 1 box')
})
