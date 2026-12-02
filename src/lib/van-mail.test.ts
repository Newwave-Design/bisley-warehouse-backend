import assert from 'node:assert/strict'
import test from 'node:test'
import { arrivalWindow } from './van-mail.js'

test('the window is two hours around the planned arrival', () => {
  assert.equal(arrivalWindow('10:40'), 'between 09:30 and 11:30')
  assert.equal(arrivalWindow(null), '')
})

test('the window never starts before the van leaves', () => {
  assert.equal(arrivalWindow('08:27', '08:00'), 'between 08:00 and 10:00')
  assert.equal(arrivalWindow('10:40', '08:00'), 'between 09:30 and 11:30')
})
