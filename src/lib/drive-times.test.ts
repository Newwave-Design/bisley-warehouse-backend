import { test } from 'node:test';
import assert from 'node:assert/strict';
import { waypointBlocks } from './drive-times.js';

test('a short run is one block', () => {
  assert.deepEqual(waypointBlocks([1, 2, 3]), [[1, 2, 3]]);
});

test('a long run is split into blocks that share their end points', () => {
  assert.deepEqual(waypointBlocks([1, 2, 3, 4, 5, 6], 3), [[1, 2, 3], [3, 4, 5], [5, 6]]);
});

test('one point or none has no line to fetch', () => {
  assert.deepEqual(waypointBlocks([1]), []);
  assert.deepEqual(waypointBlocks([]), []);
});
