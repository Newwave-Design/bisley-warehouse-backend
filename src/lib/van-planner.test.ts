import assert from 'node:assert/strict'
import test from 'node:test'
import {
  DEFAULT_SHIFT, EMPTY_LOAD, LUTON, addLoads, bestOrder, cheapestInsertion, clockTime, fitInVan, loadOf, parseClock,
  planRoutes, quoteInsertion, routeTiming, unloadMinutes, type PlanRoute, type PlanStop,
} from './van-planner.js'

/** Points on a map in minutes of driving: straight-line distance between them. */
function driveOn(points: [number, number][]) {
  return (a: number, b: number) => Math.hypot(points[a][0] - points[b][0], points[a][1] - points[b][1])
}

const cabinet = { title: 'Essentials cupboard', qty: 1, weightKg: 45, widthMm: 900, depthMm: 470, heightMm: 1800 }
const box = { title: 'Insert tray', qty: 1, weightKg: 2, widthMm: 300, depthMm: 200, heightMm: 100 }

test('heavy items take floor and light items do not', () => {
  const load = loadOf([{ ...cabinet, qty: 2 }, { ...box, qty: 5 }])
  assert.equal(load.pieces, 7)
  assert.equal(load.heavyPieces, 2)
  assert.equal(load.weightKg, 100)
  assert.ok(Math.abs(load.heavyFloorM2 - 0.846) < 0.001)
  assert.equal(load.unknownPieces, 0)
})

test('an item with no size on file is assumed heavy and counted as unknown', () => {
  const load = loadOf([{ title: 'Mystery', qty: 2, weightKg: null, widthMm: null, depthMm: null, heightMm: null }])
  assert.equal(load.unknownPieces, 2)
  assert.equal(load.heavyPieces, 2)
})

test('the van refuses heavy items it has no floor for, because they are not stacked', () => {
  // 6.8 m² of usable floor. Each cabinet takes 0.423 m², so 16 fit and 17 do not, although the volume would allow it.
  const sixteen = fitInVan(LUTON, loadOf([{ ...cabinet, weightKg: 30, qty: 16 }]))
  const seventeen = fitInVan(LUTON, loadOf([{ ...cabinet, weightKg: 30, qty: 17 }]))
  assert.equal(sixteen.ok, true)
  assert.equal(seventeen.ok, false)
  assert.match(seventeen.reasons[0], /cannot be stacked/)
})

test('the van refuses a load over its payload and an item taller than the box', () => {
  assert.match(fitInVan(LUTON, loadOf([{ ...cabinet, weightKg: 120, qty: 9 }])).reasons[0], /Too heavy/)
  assert.match(fitInVan(LUTON, loadOf([{ ...cabinet, heightMm: 2400 }])).reasons[0], /tall/)
})

test('every drop is allowed ten minutes', () => {
  assert.equal(unloadMinutes(EMPTY_LOAD), 10)
  assert.equal(unloadMinutes(loadOf([cabinet])), 10)
  assert.equal(unloadMinutes(loadOf([cabinet]), true), 10)
})

test('a full day has a 30 minute break near the middle and is held to 8 hours of work', () => {
  // Four stops 60 minutes apart in a line and 30 minutes at each door: 480 minutes of work.
  const drive = driveOn([[0, 0], [60, 0], [120, 0], [180, 0], [120, 1]])
  const timing = routeTiming([1, 2, 3], () => 40, drive, DEFAULT_SHIFT)
  assert.equal(timing.workMinutes, 480)
  assert.equal(timing.overMinutes, 0)
  assert.equal(timing.breakMinutes, 30)
  // Half the work is not done until the last drop, so the break is taken there, before the long drive home.
  assert.deepEqual(timing.stops.map((stop) => stop.breakAfter), [false, false, true])
  assert.equal(clockTime(timing.stops[0].arrive), '09:00')
  assert.equal(clockTime(timing.stops[2].arrive), '12:20')
  assert.equal(clockTime(timing.finish), '16:30')
})

test('the break falls between drops when the day is evenly spread', () => {
  // A square: four 40 minute drives and 50 minutes at each of three doors.
  const drive = driveOn([[0, 0], [40, 0], [40, 40], [0, 40]])
  const timing = routeTiming([1, 2, 3], () => 50, drive, DEFAULT_SHIFT)
  assert.deepEqual(timing.stops.map((stop) => stop.breakAfter), [false, true, false])
  // Stop 2 leaves at 11:00, the break runs to 11:30, then 40 minutes to stop 3.
  assert.equal(clockTime(timing.stops[2].arrive), '12:10')
})

test('a short run has no break', () => {
  const drive = driveOn([[0, 0], [30, 0]])
  const timing = routeTiming([1], () => 20, drive, DEFAULT_SHIFT)
  assert.equal(timing.breakMinutes, 0)
  assert.equal(clockTime(timing.finish), '09:20')
})

test('the order of stops follows the road out and back', () => {
  const drive = driveOn([[0, 0], [30, 0], [10, 0], [20, 0], [20, 5]])
  const order = bestOrder([1, 2, 3, 4], drive)
  assert.ok(['2,3,1,4', '4,1,3,2', '2,3,4,1', '1,4,3,2', '2,4,1,3', '3,1,4,2'].includes(order.join(',')), order.join(','))
  const total = [0, ...order, 0].slice(1).reduce((sum, point, i) => sum + drive([0, ...order][i], point), 0)
  assert.ok(total < 62, String(total))
})

test('a drop on the way costs almost nothing to add', () => {
  const drive = driveOn([[0, 0], [100, 0], [50, 1], [0, 80]])
  assert.ok(cheapestInsertion([1], 2, drive).addedDriveMinutes < 1)
  assert.ok(cheapestInsertion([1], 3, drive).addedDriveMinutes > 100)
})

function stop(point: number, minutes = 15): [number, PlanStop] {
  return [point, { point, load: loadOf([cabinet]), serviceMinutes: minutes }]
}

function zoned(point: number, zone: string | null, age: number, minutes = 20): [number, PlanStop] {
  return [point, { point, load: loadOf([cabinet]), serviceMinutes: minutes, zone, age }]
}

const monAndTue = (): PlanRoute[] => [
  { id: 'mon', van: LUTON, shift: DEFAULT_SHIFT, order: [] },
  { id: 'tue', van: LUTON, shift: DEFAULT_SHIFT, order: [] },
]

test('each van takes one zone, starting with the zone of the oldest order', () => {
  // Two roads out of the warehouse: east (1 to 4) and north (5 to 8). The oldest order is in the north.
  const drive = driveOn([[0, 0], [45, 0], [90, 0], [135, 0], [180, 2], [0, 45], [0, 90], [0, 135], [2, 180]])
  const stops = new Map([1, 2, 3, 4, 5, 6, 7, 8].map((point) => zoned(point, point < 5 ? 'East' : 'North', point === 6 ? 1 : 10 + point)))
  const plan = planRoutes(monAndTue(), [1, 2, 3, 4, 5, 6, 7, 8], stops, drive)
  assert.equal(plan.unplaced.length, 0)
  assert.deepEqual([...plan.orders.get('mon')!].sort(), [5, 6, 7, 8])
  assert.deepEqual([...plan.orders.get('tue')!].sort(), [1, 2, 3, 4])
})

test('the oldest order goes first when there is not time for both, and the other says why', () => {
  const drive = driveOn([[0, 0], [100, 0], [0, 230]])
  const stops = new Map([zoned(1, 'East', 2), zoned(2, 'East', 1)])
  const plan = planRoutes([{ id: 'a', van: LUTON, shift: DEFAULT_SHIFT, order: [] }], [1, 2], stops, drive)
  assert.deepEqual(plan.orders.get('a'), [2])
  assert.match(plan.unplaced[0].reason, /Day too long/)
})

test('another zone waits for another van, and a place with no zone is never planned', () => {
  const drive = driveOn([[0, 0], [30, 0], [0, 30], [10, 10]])
  const stops = new Map([zoned(1, 'East', 1), zoned(2, 'North', 2), zoned(3, null, 0)])
  const plan = planRoutes([{ id: 'a', van: LUTON, shift: DEFAULT_SHIFT, order: [] }], [1, 2, 3], stops, drive)
  assert.deepEqual(plan.orders.get('a'), [1])
  const why = new Map(plan.unplaced.map((entry) => [entry.point, entry.reason]))
  assert.match(why.get(2)!, /No van left for North/)
  assert.match(why.get(3)!, /Not a day run/)
})

test('a van that has stops keeps to their zone, even with older orders elsewhere', () => {
  const drive = driveOn([[0, 0], [30, 0], [0, 30], [40, 0]])
  const stops = new Map([zoned(1, 'East', 5), zoned(2, 'North', 1), zoned(3, 'East', 9)])
  const plan = planRoutes([{ id: 'a', van: LUTON, shift: DEFAULT_SHIFT, order: [1] }], [2, 3], stops, drive)
  assert.deepEqual([...plan.orders.get('a')!].sort(), [1, 3])
})

test('planning tops up a van that already has stops before starting an empty one', () => {
  const drive = driveOn([[0, 0], [60, 0], [30, 0], [0, 60]])
  const stops = new Map([stop(1), stop(2), stop(3)])
  const plan = planRoutes([
    { id: 'empty', van: LUTON, shift: DEFAULT_SHIFT, order: [] },
    { id: 'started', van: LUTON, shift: DEFAULT_SHIFT, order: [1] },
  ], [2], stops, drive)
  assert.equal(plan.placed.get(2), 'started')
  assert.deepEqual(plan.orders.get('empty'), [])
})

test('planning keeps a drop off a van it is not allowed on', () => {
  const drive = driveOn([[0, 0], [30, 0], [35, 0]])
  const stops = new Map([stop(1), stop(2)])
  const plan = planRoutes([
    { id: 'mon', van: LUTON, shift: DEFAULT_SHIFT, order: [] },
    { id: 'tue', van: LUTON, shift: DEFAULT_SHIFT, order: [] },
  ], [1, 2], stops, drive, (point, routeId) => (point === 2 && routeId === 'mon' ? 'Customer named Tuesday' : null))
  assert.equal(plan.placed.get(1), 'mon')
  assert.equal(plan.placed.get(2), 'tue')
})

test('a quote says what a drop adds and changes nothing', () => {
  const drive = driveOn([[0, 0], [60, 0], [30, 0]])
  const stops = new Map([stop(1), stop(2)])
  const route: PlanRoute = { id: 'a', van: LUTON, shift: DEFAULT_SHIFT, order: [1] }
  const quote = quoteInsertion(route, [2], stops, drive)
  assert.equal(quote.fits, true)
  assert.equal(quote.addedMinutes, 15)
  assert.equal(quote.position, 0)
  assert.deepEqual(route.order, [1])
})

test('loads add up', () => {
  assert.equal(addLoads([loadOf([cabinet]), loadOf([box])]).pieces, 2)
})

test('clock times', () => {
  assert.equal(parseClock('07:30'), 450)
  assert.equal(parseClock('7.30'), null)
  assert.equal(clockTime(450), '07:30')
})

test('with no drive back, the run goes from the nearest drop to the furthest', () => {
  // Drops along one road, 10, 20, 30 and 40 minutes out. The drive back counts for nothing.
  const out = [0, 30, 10, 40, 20];
  const drive = (a: number, b: number) => (b === 0 && a !== 0 ? 0 : Math.abs(out[a] - out[b]));
  assert.deepEqual(bestOrder([1, 2, 3, 4], drive), [2, 4, 1, 3]);
});
