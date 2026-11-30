import PDFDocument from 'pdfkit';

/** What goes on the printed purchase order. */
export interface PoPdfInput {
  po_number: string;
  status: string;
  currency: string;
  supplier_name: string;
  supplier_email: string | null;
  /** The supplier's official name and address. Falls back to the name we use for them. */
  supplier_legal_name?: string | null;
  supplier_address?: string | null;
  created_at: string | Date;
  approved_at: string | Date | null;
  approved_by_name: string | null;
  expected_date: string | Date | null;
  /** Where the goods go. Printed under each item line, not in a block of its own. */
  delivery_address: string | null;
  notes: string | null;
  lines: { line_number: number; product_sku: string; description: string | null; product_title?: string | null; quantity_ordered: number; unit_price: number | string }[];
}

/** Who is buying: our full company name and registered address. Set PO_BUYER_NAME / PO_BUYER_ADDRESS / PO_BUYER_COMPANY_NO to change them. */
export function buyerDetails() {
  return {
    name: process.env.PO_BUYER_NAME || 'Ovara Products Ltd (trading as Bisley Shop)',
    address: (process.env.PO_BUYER_ADDRESS || 'Unit 1, The Old Police Station, Baker St, Abergavenny, NP7 5BB').split(/\s*[\n|]\s*/),
    companyNo: process.env.PO_BUYER_COMPANY_NO || '16708306',
    contact: ['orders@bisleydirect.co.uk', '01495 830401'],
  };
}

/** A PO only leaves the building once an admin has approved it. */
export function poPdfAllowed(status: string): boolean {
  return ['APPROVED', 'SENT', 'PART_RECEIVED', 'RECEIVED', 'CLOSED'].includes(status);
}

const day = (value: string | Date | null) =>
  value ? new Date(value).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'Europe/London' }) : '';

export function gbp(value: number | string, currency = 'GBP'): string {
  const n = Number(value) || 0;
  const symbol = currency === 'GBP' ? '£' : `${currency} `;
  return `${symbol}${n.toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ',')}`;
}

export function poTotals(lines: PoPdfInput['lines']): { lineTotals: number[]; total: number } {
  const lineTotals = lines.map((l) => Math.round(l.quantity_ordered * Number(l.unit_price) * 100) / 100);
  return { lineTotals, total: Math.round(lineTotals.reduce((a, b) => a + b, 0) * 100) / 100 };
}

/** The supplier block: official name first, then the address, then the email. */
export function supplierBlock(po: Pick<PoPdfInput, 'supplier_name' | 'supplier_email' | 'supplier_legal_name' | 'supplier_address'>): string[] {
  const address = String(po.supplier_address || '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return [po.supplier_legal_name || po.supplier_name, ...address, ...(po.supplier_email ? [po.supplier_email] : [])];
}

/** What an item line says: the item, then where it is delivered. Postage and other service lines already say how they are sent. */
export function lineText(line: PoPdfInput['lines'][number], deliveryAddress: string | null): { item: string; delivery: string } {
  const item = line.description || line.product_title || '';
  const isService = /^postage$/i.test(line.product_sku);
  return { item, delivery: !isService && deliveryAddress ? `Delivery: ${deliveryAddress.replace(/\s*\n\s*/g, ', ')}` : '' };
}

/** The sheet is stamped across the page when it is a preview of a PO that has not been approved. */
export const PREVIEW_WATERMARK = 'NOT APPROVED - DO NOT SEND';

export function buildPoPdf(po: PoPdfInput, opts: { watermark?: string } = {}): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const buyer = buyerDetails();
    const doc = new PDFDocument({ size: 'A4', margin: 48, info: { Title: `Purchase order ${po.po_number}`, Author: buyer.name } });
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const stamp = () => {
      if (!opts.watermark) return;
      doc.save();
      doc.rotate(-40, { origin: [doc.page.width / 2, doc.page.height / 2] });
      doc.fillColor('#cc0000').fillOpacity(0.16).font('Helvetica-Bold').fontSize(34)
        .text(opts.watermark, (doc.page.width - 700) / 2, doc.page.height / 2 - 18, { width: 700, align: 'center', lineBreak: false });
      doc.restore();
    };
    stamp();
    doc.on('pageAdded', stamp);

    const left = 48;
    const right = doc.page.width - 48;
    const width = right - left;
    const { lineTotals, total } = poTotals(po.lines);

    // Header
    doc.font('Helvetica-Bold').fontSize(22).text('PURCHASE ORDER', left, 48);
    doc.font('Helvetica-Bold').fontSize(16).text(po.po_number, left, 52, { width, align: 'right' });
    doc.moveTo(left, 84).lineTo(right, 84).lineWidth(1.5).stroke('#111111');

    // Supplier (left) and our details (right)
    const rightX = 320;
    doc.font('Helvetica-Bold').fontSize(10).text('Supplier', left, 98);
    doc.font('Helvetica-Bold').fontSize(10.5).text(supplierBlock(po)[0], left, 112, { width: 240 });
    doc.font('Helvetica').fontSize(10).text(supplierBlock(po).slice(1).join('\n'), left, doc.y + 2, { width: 240 });

    doc.font('Helvetica-Bold').fontSize(10).text('Purchaser', rightX, 98);
    doc.font('Helvetica-Bold').fontSize(10.5).text(buyer.name, rightX, 112, { width: right - rightX });
    doc.font('Helvetica').fontSize(10).text(
      [...buyer.address, `Registered in England & Wales, company number ${buyer.companyNo}`, ...buyer.contact].join('\n'),
      rightX, doc.y + 2, { width: right - rightX },
    );

    // PO details
    let y = Math.max(doc.y, 190) + 14;
    const detail = (label: string, value: string, x: number) => {
      if (!value) return;
      doc.font('Helvetica-Bold').fontSize(10).text(label, x, y, { width: 80, lineBreak: false });
      doc.font('Helvetica').text(value, x + 82, y, { width: 150, lineBreak: false });
    };
    detail('PO number', po.po_number, left);
    detail('Date', day(po.approved_at || po.created_at), rightX);
    y += 16;
    detail('Approved by', po.approved_by_name || '', left);
    detail('Needed by', day(po.expected_date), rightX);

    // Lines
    const col = { n: left, sku: left + 24, desc: left + 130, qty: right - 190, price: right - 120, total: right - 60 };
    const descWidth = col.qty - col.desc - 8;
    let top = y + 34;
    doc.rect(left, top, width, 20).fill('#f0f0f0');
    doc.fillColor('#111111').font('Helvetica-Bold').fontSize(9);
    doc.text('#', col.n + 4, top + 6, { width: 18 });
    doc.text('SKU', col.sku, top + 6, { width: 100 });
    doc.text('Item and delivery', col.desc, top + 6, { width: descWidth });
    doc.text('Qty', col.qty, top + 6, { width: 40, align: 'right' });
    doc.text('Unit price', col.price - 20, top + 6, { width: 70, align: 'right' });
    doc.text('Total', col.total - 10, top + 6, { width: 70, align: 'right' });
    top += 26;

    po.lines.forEach((l, i) => {
      const { item, delivery } = lineText(l, po.delivery_address);
      doc.font('Helvetica').fontSize(9.5);
      const itemHeight = doc.heightOfString(item, { width: descWidth });
      doc.fontSize(8.5);
      const deliveryHeight = delivery ? doc.heightOfString(delivery, { width: descWidth }) + 2 : 0;
      const height = Math.max(16, itemHeight + deliveryHeight + 6);
      if (top + height > doc.page.height - 130) { doc.addPage(); top = 48; }
      doc.font('Helvetica').fontSize(9.5).fillColor('#111111');
      doc.text(String(l.line_number), col.n + 4, top, { width: 18 });
      doc.text(l.product_sku, col.sku, top, { width: 100 });
      doc.text(item, col.desc, top, { width: descWidth });
      if (delivery) doc.font('Helvetica').fontSize(8.5).fillColor('#444444').text(delivery, col.desc, top + itemHeight + 2, { width: descWidth });
      doc.font('Helvetica').fontSize(9.5).fillColor('#111111');
      doc.text(String(l.quantity_ordered), col.qty, top, { width: 40, align: 'right' });
      doc.text(gbp(l.unit_price, po.currency), col.price - 20, top, { width: 70, align: 'right' });
      doc.text(gbp(lineTotals[i], po.currency), col.total - 10, top, { width: 70, align: 'right' });
      top += height;
      doc.moveTo(left, top - 2).lineWidth(0.4).lineTo(right, top - 2).stroke('#cccccc');
    });

    // Total
    top += 8;
    doc.fillColor('#111111').font('Helvetica-Bold').fontSize(11).text('Total', col.price - 60, top, { width: 110, align: 'right' });
    doc.text(gbp(total, po.currency), col.total - 10, top, { width: 70, align: 'right' });
    top += 30;

    if (po.notes) {
      if (top > doc.page.height - 150) { doc.addPage(); top = 48; }
      doc.font('Helvetica-Bold').fontSize(10).text('Notes', left, top);
      doc.font('Helvetica').fontSize(9.5).text(po.notes, left, top + 14, { width });
    }

    doc.font('Helvetica').fontSize(8).fillColor('#666666')
      .text(`Please quote ${po.po_number} on your acknowledgement, despatch note and invoice.`, left, doc.page.height - 62, { width, align: 'center', lineBreak: false });
    doc.end();
  });
}
