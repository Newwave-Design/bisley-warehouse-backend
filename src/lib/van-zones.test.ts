import { test } from 'node:test';
import assert from 'node:assert/strict';
import { zoneOf } from './van-zones.js';

test('postcode areas fall in their zone', () => {
  assert.equal(zoneOf('PR1 0DN'), 'North West and North Wales');
  assert.equal(zoneOf('b15 3he'), 'Midlands');
  assert.equal(zoneOf('BA1 1UD'), 'South Wales and Severn');
  assert.equal(zoneOf('E1W 2AN'), 'London and South East');
  assert.equal(zoneOf('NE46 1UQ'), 'Yorkshire and North East');
});

test('places that are not a day run have no zone', () => {
  for (const postcode of ['BT1 1AA', 'IM1 1AA', 'JE2 3AB', 'IV1 1AA', 'TR21 0AA', '', 'nonsense']) assert.equal(zoneOf(postcode), null, postcode);
});
