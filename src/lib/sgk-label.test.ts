import assert from 'node:assert/strict'
import test from 'node:test'
import { packagingText, packToUse, sgkCartonLabels } from './sgk-label.js'

test('one label per carton, numbered 1/N to N/N, with order number, customer and address', () => {
  const labels = sgkCartonLabels({
    orderNo: '000161OV', shopNumber: '161', name: 'Sam Jones', lines: ['1 High Street', 'Bath'], postcode: 'BA1 1AA', driverNotes: 'Leave in safe space',
    cartons: [{ title: 'MultiDesk', sku: 'MDTM' }, { title: 'Legs', sku: 'MDHLEG' }, { title: 'Drawer', sku: 'H296NL' }],
  })
  assert.equal(labels.length, 3)
  labels.forEach((label, index) => {
    assert.ok(label.startsWith('^XA') && label.trim().endsWith('^XZ'))
    assert.ok(label.includes(`^FD${index + 1}/3^FS`))
    for (const text of ['000161OV', 'Sam Jones', '1 High Street', 'BA1 1AA', '#161', 'Leave in safe space']) assert.ok(label.includes(text), text)
  })
})

test('ZPL control characters in a name cannot break the label', () => {
  const [label] = sgkCartonLabels({ orderNo: '000001OV', shopNumber: '1', name: 'A^B~C', lines: [], postcode: '', cartons: [{ title: 'x' }] })
  assert.ok(!label.includes('A^B'))
})

test('each carton label says the box or sleeve it is packed in', () => {
  assert.equal(packagingText({ method: 'box', items: [{ code: 'BOX-8', item_type: 'box' }, { code: 'VBD-360', item_type: 'edge_guard' }] }), 'Box BOX-8')
  assert.equal(packagingText({ method: 'sleeve_tray', items: [{ code: 'SL-29', item_type: 'sleeve' }, { code: 'TR-29', item_type: 'tray' }, { code: 'TR-29', item_type: 'tray' }] }), 'Sleeve SL-29 + Tray TR-29')
  assert.equal(packagingText({ method: 'own_box', items: [] }), 'Own box')
  assert.equal(packagingText(null), '')
  const [boxed, none] = sgkCartonLabels({
    orderNo: '000161OV', shopNumber: '161', name: 'Sam', lines: [], postcode: 'BA1 1AA',
    cartons: [{ title: 'Drawer', sku: 'H296NL-bc6', pack: 'Box BOX-8' }, { title: 'Legs', sku: 'MDHLEG' }],
  })
  assert.ok(boxed.includes('^FDPACK: Box BOX-8^FS'))
  assert.ok(!none.includes('PACK:'))
})

test('the label names the packaging on the shelf: the box, or the sleeve and tray when the box is out', () => {
  const box = { rank: 1, method: 'box', items: [{ code: 'BOX-22', item_type: 'box', stock_on_hand: -23 }] }
  const sleeve = { rank: 2, method: 'sleeve_tray', items: [{ code: 'VBD-1,140', item_type: 'edge_guard', stock_on_hand: 0 }, { code: 'SLV-5', item_type: 'sleeve', stock_on_hand: 28 }, { code: 'TRA-5', item_type: 'tray', stock_on_hand: 50 }] }
  assert.equal(packagingText(packToUse([sleeve, box])), 'Sleeve SLV-5 + Tray TRA-5')
  assert.equal(packagingText(packToUse([{ ...box, items: [{ code: 'BOX-22', item_type: 'box', stock_on_hand: 4 }] }, sleeve])), 'Box BOX-22')
  // nothing on the shelf: the first choice
  assert.equal(packagingText(packToUse([box, { ...sleeve, items: [{ code: 'SLV-5', item_type: 'sleeve', stock_on_hand: 0 }] }])), 'Box BOX-22')
  assert.equal(packToUse([]), null)
})

test('the label is 102 × 76 mm, tagged for the medium printer, and nothing is drawn past the bottom', () => {
  const [label] = sgkCartonLabels({
    orderNo: '000161OV', shopNumber: '161', name: 'Sam Jones', lines: ['1 High Street', 'Bath', 'Somerset', 'extra'], postcode: 'BA1 1AA', driverNotes: 'Leave in safe space',
    cartons: [{ title: 'Drawer', sku: 'H296NL-bc6', pack: 'Sleeve SL-29 + Tray TR-29' }],
  })
  assert.ok(label.includes('^PW812') && label.includes('^LL608'))
  assert.ok(/\^FXRoute MED/.test(label))
  const bottoms = [...label.matchAll(/\^FO\d+,(\d+)\^A0N,(\d+),/g)].map((m) => Number(m[1]) + Number(m[2]))
  assert.ok(Math.max(...bottoms) <= 608, `text runs to ${Math.max(...bottoms)}`)
})
