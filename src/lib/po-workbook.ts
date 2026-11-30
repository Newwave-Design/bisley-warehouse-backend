import { query } from '../db/index.js';

/**
 * A reorder workbook sent to Bisley goes out against an approved purchase order. This checks the PO is one we may
 * send (approved, or already sent) and, once the workbook is recorded, marks an approved PO as sent.
 */
export function poCanBeSent(status: string): boolean {
  return status === 'APPROVED' || status === 'SENT' || status === 'PART_RECEIVED';
}

export async function claimPoForWorkbook(
  poNumber: string, workbookRef: string, actor: string, opts: { dryRun?: boolean } = {},
): Promise<{ ok: true } | { ok: false; status: number; error: string }> {
  const number = poNumber.trim().toUpperCase();
  const found = await query(`SELECT id, status FROM purchase_orders WHERE po_number = $1`, [number]);
  const po = found.rows[0];
  if (!po) return { ok: false, status: 404, error: `There is no purchase order ${number}` };
  if (!poCanBeSent(po.status)) {
    const state = String(po.status).toLowerCase().replace(/_/g, ' ');
    return { ok: false, status: 409, error: `${number} is ${state}. It has to be approved by an admin before the order goes to the supplier` };
  }
  if (opts.dryRun) return { ok: true };
  if (po.status === 'APPROVED') {
    const moved = await query(`UPDATE purchase_orders SET status = 'SENT', sent_at = NOW(), updated_at = NOW() WHERE id = $1 AND status = 'APPROVED' RETURNING id`, [po.id]);
    if (moved.rows[0]) {
      await query(`INSERT INTO purchase_order_events (purchase_order_id, actor, action, summary) VALUES ($1,$2,'sent',$3)`, [po.id, actor, `Sent to the supplier on workbook ${workbookRef}`]);
    }
  }
  return { ok: true };
}
