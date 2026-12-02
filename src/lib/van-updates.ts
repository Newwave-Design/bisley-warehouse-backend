/**
 * Short emails to the customer once their order is with our driver: the delivery day has changed, the driver is on the
 * way to them, or it has been delivered. Each is sent once. A failure is logged and never stops the work that caused it.
 */
import { query } from '../db/index.js';
import { longDay, sendVanEmail } from './van-post.js';

export type UpdateKind = 'date' | 'next' | 'delivered';

export interface UpdateDetail {
  day?: string;
  from?: string;
  to?: string;
  driver?: { name: string; phone: string };
}

export function updateEmail(kind: UpdateKind, order: { number: string; firstName: string; link: string }, detail: UpdateDetail = {}): { subject: string; text: string } {
  const hello = `Hello ${order.firstName || 'there'},`;
  const ref = order.number ? ` (order ${order.number})` : '';
  const track = order.link ? ['', 'Track your delivery:', order.link] : [];
  const end = ['', 'Thank you,', 'Bisley Direct'];
  if (kind === 'date') {
    const window = detail.from && detail.to ? `, estimated between ${detail.from} and ${detail.to}` : '';
    return {
      subject: `Your Bisley delivery is now on ${longDay(detail.day)}`,
      text: [hello, '', `The delivery day for your Bisley order${ref} has changed. It is now ${longDay(detail.day)}${window}.`, ...track, '', 'If that day does not suit you, tell us on the tracking page or reply to this email.', ...end].join('\n'),
    };
  }
  if (kind === 'next') {
    const driver = detail.driver?.name && detail.driver.phone ? ['', `Your driver is ${detail.driver.name} - ${detail.driver.phone}`] : [];
    return {
      subject: 'Your Bisley delivery is next',
      text: [hello, '', `Our driver is on the way to you now with your Bisley order${ref}.`, ...driver, ...track, ...end].join('\n'),
    };
  }
  return {
    subject: 'Your Bisley order has been delivered',
    text: [hello, '', `Your Bisley order${ref} has been delivered.`, '', 'If anything is not right, reply to this email and we will sort it out.', ...end].join('\n'),
  };
}

/** `key` is what makes this update a new one: the day for a date change, the run for the others. */
export async function sendCustomerUpdate(pickListId: string, kind: UpdateKind, key: string, detail: UpdateDetail = {}): Promise<boolean> {
  try {
    const found = await query(
      `SELECT pick_list_number, customer_name, customer_email, tracking_url, shipping_address, is_sandbox FROM pick_lists WHERE id = $1`,
      [pickListId],
    );
    const row = found.rows[0] as any;
    const email = String(row?.customer_email || '').trim();
    if (!row || row.is_sandbox || !email) return false;
    // Claimed first, so two triggers cannot both send.
    const claimed = await query(
      `INSERT INTO van_customer_updates (pick_list_id, kind, key) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING pick_list_id`,
      [pickListId, kind, key],
    );
    if (!claimed.rows.length) return false;
    const address = (row.shipping_address && typeof row.shipping_address === 'object' ? row.shipping_address : {}) as Record<string, string>;
    const number = String(row.pick_list_number || '');
    const message = updateEmail(kind, {
      number: number.match(/^PL-\d{8}-0*(\d+)/i)?.[1] || number,
      firstName: String(address.first_name || '').trim() || String(row.customer_name || '').trim().split(' ')[0] || '',
      link: String(row.tracking_url || '').trim(),
    }, detail);
    try {
      await sendVanEmail(email, message.subject, message.text);
      return true;
    } catch (error) {
      await query(`DELETE FROM van_customer_updates WHERE pick_list_id = $1 AND kind = $2 AND key = $3`, [pickListId, kind, key]);
      throw error;
    }
  } catch (error) {
    console.warn(`Customer update (${kind}) not sent`, error instanceof Error ? error.message : 'failed');
    return false;
  }
}
