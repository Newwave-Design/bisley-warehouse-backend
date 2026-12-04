import assert from 'node:assert/strict'
import test from 'node:test'
import { refusedEmail, refusedTo } from './van-refuse.js'

const stop = { pickListNumber: 'PL-20261014-0302', customerName: 'Sam Test', phone: '07700 900000', addressLines: ['1 Test Street', 'Preston'], postcode: 'PR1 1AA', items: [{ sku: 'A', title: 'Fern Locker', qty: 1, weightKg: 30, heavy: true, sizeKnown: true }], mpDelivery: '2026-12-09' }

test('the refused email tells Mark which drop came off which van, with both dates and no money', () => {
  const email = refusedEmail({ name: 'Preston', date: '2026-12-08', status: 'LOCKED', runSheetAt: '2026-12-03T10:00:00Z' }, stop as any, 'Away that week', 'Matt')
  assert.equal(email.subject, 'Customer refused van delivery: PL-20261014-0302 off Preston')
  for (const words of ['Sam Test', 'PR1 1AA', '1 x Fern Locker', 'Collection: Tuesday 8 December 2026', 'Delivery: Wednesday 9 December 2026', 'What they said: Away that week', 'Recorded by: Matt', 'Send it again', 'labels and load']) {
    assert.ok(email.text.includes(words), words)
  }
  assert.ok(!/£|\bnet\b|value/i.test(email.text))
  assert.ok(!email.text.includes('\n\n\n'))
})

test('a pending van with no run sheet says neither', () => {
  const email = refusedEmail({ name: 'Pending 1', date: '', status: 'PLANNED', runSheetAt: null }, { ...stop, mpDelivery: null } as any, '', 'Matt')
  assert.ok(email.text.includes('Collection: not set') && !email.text.includes('run sheet') && !email.text.includes('What they said'))
})

test('Mark is told unless VAN_REFUSED_TO says otherwise', () => {
  const was = process.env.VAN_REFUSED_TO
  delete process.env.VAN_REFUSED_TO
  assert.deepEqual(refusedTo(), ['mark@ovara.co.uk'])
  process.env.VAN_REFUSED_TO = 'mark@ovara.co.uk, sales@example.com, nonsense'
  assert.deepEqual(refusedTo(), ['mark@ovara.co.uk', 'sales@example.com'])
  if (was === undefined) delete process.env.VAN_REFUSED_TO
  else process.env.VAN_REFUSED_TO = was
})
