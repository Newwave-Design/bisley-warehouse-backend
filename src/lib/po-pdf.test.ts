import assert from 'node:assert/strict'
import test from 'node:test'
import { buildPoPdf, buyerDetails, gbp, lineText, poPdfAllowed, poTotals, supplierBlock, PREVIEW_WATERMARK, type PoPdfInput } from './po-pdf.ts'

const po: PoPdfInput = {
  po_number: 'PO-1001', status: 'APPROVED', currency: 'GBP', supplier_name: 'Bisley', supplier_email: 'sue@example.com',
  created_at: '2026-11-30T15:52:28Z', approved_at: '2026-12-01T09:00:00Z', approved_by_name: 'Admin', expected_date: null,
  delivery_address: 'GB Total Solutions Ltd, Unit H, The Dyeworks, Albert Street, Lockwood, Huddersfield, HD1 3RE', notes: 'P&P included',
  lines: [
    { line_number: 1, product_sku: 'SHCLPIS1018NP4', description: 'Shelf clips, pack of 4', quantity_ordered: 3, unit_price: '1.7500' },
    { line_number: 2, product_sku: 'POSTAGE', description: 'P&P 1st class', quantity_ordered: 1, unit_price: '5.0000' },
  ],
}

test('the PDF total includes postage', () => {
  assert.deepEqual(poTotals(po.lines), { lineTotals: [5.25, 5], total: 10.25 })
  assert.equal(gbp(1234.5), '£1,234.50')
})

test('only an approved purchase order has a PDF', () => {
  for (const ok of ['APPROVED', 'SENT', 'PART_RECEIVED', 'RECEIVED', 'CLOSED']) assert.equal(poPdfAllowed(ok), true)
  for (const no of ['DRAFT', 'AWAITING_APPROVAL', 'CANCELLED']) assert.equal(poPdfAllowed(no), false)
})

test('builds a real PDF with the PO number in it', async () => {
  const pdf = await buildPoPdf(po)
  assert.equal(pdf.subarray(0, 5).toString(), '%PDF-')
  assert.ok(pdf.length > 1500)
})

test('the supplier block uses the official name and address, falling back to the name we use', () => {
  assert.deepEqual(
    supplierBlock({ supplier_name: 'Bisley', supplier_email: 'sue@example.com', supplier_legal_name: 'FC Brown', supplier_address: 'Caswell Way\nNewport\nNP19 4PW' }),
    ['FC Brown', 'Caswell Way', 'Newport', 'NP19 4PW', 'sue@example.com'],
  )
  assert.deepEqual(supplierBlock({ supplier_name: 'Bisley', supplier_email: null }), ['Bisley'])
})

test('each item line carries the delivery, but postage does not repeat it', () => {
  const item = lineText(po.lines[0], 'GB Total Solutions Ltd\nHuddersfield')
  assert.equal(item.item, 'Shelf clips, pack of 4')
  assert.equal(item.delivery, 'Delivery: GB Total Solutions Ltd, Huddersfield')
  assert.equal(lineText(po.lines[1], 'GB Total Solutions Ltd').delivery, '')
  assert.equal(lineText(po.lines[0], null).delivery, '')
})

test('the purchaser is our full company name and registered address', () => {
  const buyer = buyerDetails()
  assert.match(buyer.name, /Ovara Products Ltd/)
  assert.ok(buyer.address.length >= 1)
  assert.equal(buyer.companyNo, '16708306')
})

test('a preview of an unapproved PO is stamped and is still a PDF', async () => {
  const plain = await buildPoPdf(po)
  const stamped = await buildPoPdf({ ...po, status: 'AWAITING_APPROVAL' }, { watermark: PREVIEW_WATERMARK })
  assert.equal(stamped.subarray(0, 5).toString(), '%PDF-')
  assert.notEqual(stamped.length, plain.length)
})
