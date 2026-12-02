import test from 'node:test'
import assert from 'node:assert/strict'
import { csvCell, dayMinutes, endPoint, kmToLine } from './van-trip.js'

test('distance to a route is measured to the line, not only to its points', () => {
  const line: [number, number][] = [[52, -3], [52, -1]]
  assert.ok(kmToLine({ lat: 52, lng: -2 }, line) < 0.01)
  assert.ok(Math.abs(kmToLine({ lat: 52.1, lng: -2 }, line) - 11.12) < 0.1)
  // Past the end, the end is the nearest part.
  assert.ok(Math.abs(kmToLine({ lat: 52.1, lng: -1 }, line) - 11.12) < 0.1)
  assert.equal(kmToLine({ lat: 52, lng: -2 }, []), Infinity)
})

test('a day is 8 hours unless asked, and never over 12', () => {
  assert.equal(dayMinutes(undefined), 480)
  assert.equal(dayMinutes(12), 720)
  assert.equal(dayMinutes('10'), 600)
  assert.equal(dayMinutes(20), 720)
})

test('only a point around the UK is taken as a destination', () => {
  assert.deepEqual(endPoint({ lat: 53.76, lng: -2.7 }), { lat: 53.76, lng: -2.7 })
  assert.equal(endPoint(undefined), null)
  assert.equal(endPoint({ lat: 0, lng: 0 }), null)
})

test('a CSV cell cannot become a formula', () => {
  assert.equal(csvCell('=1+1'), "'=1+1")
  assert.equal(csvCell('+44 7700 900000'), "'+44 7700 900000")
  assert.equal(csvCell('1 High Street, Hereford'), '"1 High Street, Hereford"')
  assert.equal(csvCell('say "hi"'), '"say ""hi"""')
  assert.equal(csvCell(-3), '-3')
})
