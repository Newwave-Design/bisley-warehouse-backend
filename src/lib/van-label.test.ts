import assert from 'node:assert/strict'
import test from 'node:test'
import { labelDay, vanLabelZpl, vanLabels, type VanLabelSource } from './van-label.js'

const source: VanLabelSource = {
  orderNumber: 'PL-20261201-0161',
  name: 'Sam ^Jones',
  lines: ['1 High Street', 'Cardiff'],
  postcode: 'CF10 1EP',
  phone: '07700 900001',
  date: '2026-12-15',
  van: 'Luton 1',
  unpackaged: true,
  roomOfChoice: false,
  items: [
    { title: 'Insert tray', sku: 'TR-1', qty: 1, weightKg: 2, heavy: false },
    { title: 'Essentials cupboard', sku: 'YECB', qty: 2, weightKg: 52, heavy: true },
  ],
}

test('the day reads as the warehouse says it', () => {
  assert.equal(labelDay('2026-12-15'), 'TUE 15 DEC')
})

test('one label per piece, heavy pieces first, numbered across the drop', () => {
  const labels = vanLabels(source)
  assert.deepEqual(labels.map((label) => `${label.piece}/${label.pieces} ${label.sku}`), ['1/3 YECB', '2/3 YECB', '3/3 TR-1'])
  assert.equal(labels[0].shopNumber, '161')
})

test('the label is marked as ours, carries the day and van, and warns on a heavy piece', () => {
  const [heavy, , light] = vanLabels(source).map(vanLabelZpl)
  assert.match(heavy, /\^FDOUR VAN\^FS/)
  assert.match(heavy, /NOT FOR A COURIER/)
  assert.match(heavy, /\^FDTUE 15 DEC\^FS/)
  assert.match(heavy, /\^FDLuton 1\^FS/)
  assert.match(heavy, /\^FD1\/3\^FS/)
  assert.match(heavy, /HEAVY: FLOOR ONLY, DO NOT STACK/)
  assert.match(heavy, /52 KG \/ NO CARTON/)
  assert.doesNotMatch(light, /HEAVY/)
  assert.match(heavy, /\^FXRoute MED/)
  // Characters that would break the label are taken out of customer text.
  assert.match(heavy, /\^FDSam Jones\^FS/)
  assert.match(heavy, /\^BQN,2,5\^FDQA,PL-20261201-0161\^FS/)
})

test('a loose load has no order number or code', () => {
  const [label] = vanLabels({ ...source, orderNumber: '' }).map(vanLabelZpl)
  assert.match(label, /LOOSE LOAD/)
  assert.doesNotMatch(label, /\^BQN/)
})

test('the label says which drop it is, so the van is loaded in order', () => {
  const [label] = vanLabels({ ...source, drop: 3, drops: 8 }).map(vanLabelZpl)
  assert.ok(label.includes('DROP 3 OF 8 - Luton 1'))
  const [plain] = vanLabels(source).map(vanLabelZpl)
  assert.ok(!plain.includes('DROP') && plain.includes('Luton 1'))
})
