import PDFDocument from 'pdfkit';

/** What goes on the printed purchase order. */
export interface PoPdfInput {
  po_number: string;
  status: string;
  currency: string;
  supplier_name: string;
  supplier_email: string | null;
  created_at: string | Date;
  approved_at: string | Date | null;
  approved_by_name: string | null;
  expected_date: string | Date | null;
  delivery_address: string | null;
  notes: string | null;
  lines: { line_number: number; product_sku: string; description: string | null; product_title?: string | null; quantity_ordered: number; unit_price: number | string }[];
}

export const BUYER = {
  name: 'Ovara Products Ltd (trading as Bisley Shop)',
  lines: ['Company number 16708306', 'orders@bisleydirect.co.uk', '01495 830401'],
};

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

export function buildPoPdf(po: PoPdfInput): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: 'A4', margin: 48, info: { Title: `Purchase order ${po.po_number}`, Author: BUYER.name } });
    const chunks: Buffer[] = [];
    doc.on('data', (c: Buffer) => chunks.push(c));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const left = 48;
    const right = doc.page.width - 48;
    const width = right - left;
    const { lineTotals, total } = poTotals(po.lines);

    // Header
    doc.font('Helvetica-Bold').fontSize(22).text('PURCHASE ORDER', left, 48);
    doc.font('Helvetica-Bold').fontSize(16).text(po.po_number, left, 52, { width, align: 'right' });
    doc.moveTo(left, 84).lineTo(right, 84).lineWidth(1.5).stroke('#111111');

    // Buyer and order details
    doc.font('Helvetica-Bold').fontSize(10).text('From', left, 98);
    doc.font('Helvetica').fontSize(10).text([BUYER.name, ...BUYER.lines].join('\n'), left, 112, { width: 250 });

    const detailX = 340;
    let y = 98;
    const detail = (label: string, value: string) => {
      if (!value) return;
      doc.font('Helvetica-Bold').fontSize(10).text(label, detailX, y, { width: 90 });
      doc.font('Helvetica').text(value, detailX + 92, y, { width: right - detailX - 92 });
      y += 16;
    };
    detail('PO number', po.po_number);
    detail('Date', day(po.approved_at || po.created_at));
    detail('Approved by', po.approved_by_name || '');
    detail('Needed by', day(po.expected_date));

    // Supplier and delivery
    y = 190;
    doc.font('Helvetica-Bold').fontSize(10).text('To (supplier)', left, y);
    doc.font('Helvetica').text([po.supplier_name, po.supplier_email || ''].filter(Boolean).join('\n'), left, y + 14, { width: 230 });
    doc.font('Helvetica-Bold').text('Deliver to', detailX, y);
    doc.font('Helvetica').text(po.delivery_address || 'As agreed with the buyer', detailX, y + 14, { width: right - detailX });

    // Lines
    const col = { n: left, sku: left + 24, desc: left + 150, qty: right - 190, price: right - 120, total: right - 60 };
    let top = 285;
    doc.rect(left, top, width, 20).fill('#f0f0f0');
    doc.fillColor('#111111').font('Helvetica-Bold').fontSize(9);
    doc.text('#', col.n + 4, top + 6, { width: 18 });
    doc.text('SKU', col.sku, top + 6, { width: 120 });
    doc.text('Description', col.desc, top + 6, { width: col.qty - col.desc - 6 });
    doc.text('Qty', col.qty, top + 6, { width: 40, align: 'right' });
    doc.text('Unit price', col.price - 20, top + 6, { width: 70, align: 'right' });
    doc.text('Total', col.total - 10, top + 6, { width: 70, align: 'right' });
    top += 26;

    doc.font('Helvetica').fontSize(9.5);
    po.lines.forEach((l, i) => {
      const text = l.description || l.product_title || '';
      const height = Math.max(16, doc.heightOfString(text, { width: col.qty - col.desc - 6 }) + 6);
      if (top + height > doc.page.height - 130) { doc.addPage(); top = 48; }
      doc.text(String(l.line_number), col.n + 4, top, { width: 18 });
      doc.text(l.product_sku, col.sku, top, { width: 120 });
      doc.text(text, col.desc, top, { width: col.qty - col.desc - 6 });
      doc.text(String(l.quantity_ordered), col.qty, top, { width: 40, align: 'right' });
      doc.text(gbp(l.unit_price, po.currency), col.price - 20, top, { width: 70, align: 'right' });
      doc.text(gbp(lineTotals[i], po.currency), col.total - 10, top, { width: 70, align: 'right' });
      top += height;
      doc.moveTo(left, top - 2).lineTo(right, top - 2).lineWidth(0.4).stroke('#cccccc');
    });

    // Total
    top += 8;
    doc.font('Helvetica-Bold').fontSize(11).text('Total', col.price - 60, top, { width: 110, align: 'right' });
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
