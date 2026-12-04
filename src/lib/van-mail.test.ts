import assert from 'node:assert/strict'
import test from 'node:test'
import { arrivalWindow, dateEmail } from './van-mail.js'

test('the window is an hour and a half either side of the planned arrival', () => {
  assert.equal(arrivalWindow('10:40'), 'between 09:10 and 12:10')
  assert.equal(arrivalWindow(null), '')
})

test('the window never starts before the van leaves', () => {
  assert.equal(arrivalWindow('08:27', '08:00'), 'between 08:00 and 09:57')
  assert.equal(arrivalWindow('10:40', '08:00'), 'between 09:10 and 12:10')
})

test('a later MP delivery is the day the customer is told, with no time', () => {
  const stop = { customerName: 'Sam Test', pickListNumber: '', items: [], addressLines: [], postcode: 'CF10 3NQ', timing: { arrive: '10:40' }, mpDelivery: '2026-12-08' } as any
  const email = dateEmail(stop, { date: '2026-12-04', startTime: '08:00' } as any)
  assert.ok(email.text.includes('delivered on Tuesday 8 December.'))
  assert.ok(!email.text.includes('between'))
  const run = dateEmail({ ...stop, mpDelivery: '2026-12-08' }, { date: '2026-12-04', deliveryDate: '2026-12-08', startTime: '08:00' } as any)
  assert.ok(run.text.includes('by our own van on Tuesday 8 December, between 09:10 and 12:10'))
})

test('a shared run tells the customer the day, with no time', () => {
  const stop = { customerName: 'Sam Test', pickListNumber: '', items: [], addressLines: [], postcode: 'CF10 3NQ', timing: { arrive: '10:40' } } as any
  const email = dateEmail(stop, { date: '2026-12-04', startTime: '08:00', shared: true } as any)
  assert.ok(email.text.includes('by our own van on Friday 4 December.'))
  assert.ok(!email.text.includes('between'))
})
