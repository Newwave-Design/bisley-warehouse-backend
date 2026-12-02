import test from 'node:test';
import assert from 'node:assert/strict';
import { shareReads } from './share-reads.js';

const turn = () => new Promise((done) => setImmediate(done));

test('callers during a read share one later read', async () => {
  const finish: ((value: number) => void)[] = [];
  const read = shareReads(() => new Promise<number>((done) => finish.push(done)));
  const first = read('a');
  const second = read('a');
  const third = read('a');
  assert.equal(finish.length, 1);
  assert.equal(second, third);
  finish[0](1);
  assert.equal(await first, 1);
  await turn();
  assert.equal(finish.length, 2);
  const fourth = read('a');
  assert.equal(finish.length, 2);
  finish[1](2);
  assert.deepEqual(await Promise.all([second, third]), [2, 2]);
  await turn();
  finish[2](3);
  assert.equal(await fourth, 3);
});

test('a failed read does not block the next, and keys are separate', async () => {
  let calls = 0;
  const read = shareReads(async (key) => {
    calls += 1;
    if (calls === 1) throw new Error('no');
    return key;
  });
  const failed = read('a');
  const next = read('a');
  await assert.rejects(failed);
  assert.equal(await next, 'a');
  assert.equal(await read('b'), 'b');
});
