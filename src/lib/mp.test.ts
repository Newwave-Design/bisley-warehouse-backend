import assert from 'node:assert/strict';
import test from 'node:test';
import { mpCartonLabels, mpDay } from './mp.js';

test('one label per carton, numbered, with who, what and where', () => {
  const jobs = mpCartonLabels({
    orderNumber: '161', name: 'Alex Example', lines: ['1 Test Street', 'Testtown'], postcode: 'AB1 2CD', collectionDate: '2026-12-07',
    cartons: [{ title: 'Two drawer cabinet', sku: 'CAB-2' }, { title: 'Plinth', sku: 'PL-1' }],
  });
  assert.equal(jobs.length, 2);
  for (const part of ['Alex Example', '1 Test Street', 'AB1 2CD', 'ORDER #161', '07/12/2026', 'Two drawer cabinet', '^FD1/2^FS', '^FXRoute MED']) {
    assert.ok(jobs[0].includes(part), part);
  }
  assert.ok(jobs[1].includes('^FD2/2^FS') && jobs[1].includes('Plinth'));
});

test('typed text cannot add printer commands', () => {
  const [job] = mpCartonLabels({ orderNumber: '1', name: 'A^XZ~B', lines: [], postcode: 'X', cartons: [{ title: 't' }] });
  assert.equal(job.split('^XZ').length, 2);
});

test('only real days are accepted', () => {
  assert.equal(mpDay(''), null);
  assert.equal(mpDay('2026-12-07'), '2026-12-07');
  assert.equal(mpDay('2026-02-31'), undefined);
  assert.equal(mpDay('07/12/2026'), undefined);
});
