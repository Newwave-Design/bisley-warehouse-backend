/**
 * The customer's tracking page for an order MP takes. The link is made when the goods leave, goes to the shop like any
 * courier's tracking link, and shows the delivery day and a time slot of one hour either side of the planned arrival.
 */
import { randomBytes } from 'node:crypto';
import { query } from '../db/index.js';
import { clockTime, parseClock } from './van-planner.js';

const KEPT_DAYS = 42;

export interface DeliverySlot {
  /** YYYY-MM-DD */
  date: string;
  from: string;
  to: string;
}

/** One hour either side of the planned arrival: 10:40 is 09:40 to 11:40. */
export function deliverySlot(date: string, arrive: string | null | undefined): DeliverySlot {
  const minutes = parseClock(arrive);
  if (minutes == null) return { date, from: '', to: '' };
  return { date, from: clockTime(Math.max(0, minutes - 60)), to: clockTime(Math.min(23 * 60 + 59, minutes + 60)) };
}

function baseUrl(): string {
  const set = String(process.env.MP_TRACKING_BASE_URL || '').trim().replace(/\/+$/, '');
  if (set) return set;
  const domain = String(process.env.RAILWAY_PUBLIC_DOMAIN || '').trim();
  return domain ? `https://${domain}` : '';
}

/**
 * Puts the tracking number and link on each order, ready to go to the shop with its shipped update. An order keeps the
 * same link if it goes out again. `slots` comes from the van run; without one the day is the booking's delivery date.
 */
export async function prepareMpTracking(pickListIds: string[], slots = new Map<string, DeliverySlot>()): Promise<void> {
  const base = baseUrl();
  if (!base) {
    console.warn('[tracking] No MP tracking link: set MP_TRACKING_BASE_URL on the warehouse service');
    return;
  }
  for (const pickListId of pickListIds) {
    const found = await query(
      `SELECT pl.pick_list_number,
              EXISTS (SELECT 1 FROM collection_bookings cb WHERE cb.pick_list_id = pl.id AND cb.courier = 'MP' AND cb.status <> 'cancelled') AS booked,
              (SELECT to_char(cb.delivery_date, 'YYYY-MM-DD') FROM collection_bookings cb
                WHERE cb.pick_list_id = pl.id AND cb.courier = 'MP' AND cb.status <> 'cancelled' AND cb.delivery_date IS NOT NULL LIMIT 1) AS delivery_date
         FROM pick_lists pl WHERE pl.id = $1`,
      [pickListId],
    );
    const order = found.rows[0] as { pick_list_number: string | null; booked: boolean; delivery_date: string | null } | undefined;
    if (!order) continue;
    const slot = slots.get(pickListId) || { date: order.delivery_date || '', from: '', to: '' };
    const saved = await query(
      `INSERT INTO mp_tracking (token, pick_list_id, delivery_date, slot_from, slot_to)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (pick_list_id) DO UPDATE SET delivery_date = EXCLUDED.delivery_date, slot_from = EXCLUDED.slot_from,
         slot_to = EXCLUDED.slot_to, updated_at = NOW()
       RETURNING token`,
      [randomBytes(18).toString('base64url'), pickListId, slot.date || null, slot.from || null, slot.to || null],
    );
    const number = String(order.pick_list_number || '');
    const reference = `MP-${number.match(/^PL-\d{8}-0*(\d+)/i)?.[1] || number}`.slice(0, 50);
    // MP only where there is an MP booking: the shop update waits on that booking being marked sent.
    await query(
      'UPDATE pick_lists SET tracking_number = $2, tracking_url = $3, carrier = $4, updated_at = NOW() WHERE id = $1',
      [pickListId, reference, `${base}/track/${saved.rows[0].token}`, order.booked ? 'MP' : 'VAN'],
    );
  }
}

export interface TrackingView {
  orderNumber: string;
  items: { title: string; qty: number }[];
  town: string;
  /** The first half of the postcode only. */
  district: string;
  /** The order's place on a van run, when it has one. */
  stop: { outcome: string | null; left: boolean; date: string } | null;
  date: string;
  from: string;
  to: string;
}

export function trackingStatus(view: TrackingView): { heading: string; detail: string; date: string; slot: string } {
  const slot = view.from && view.to ? `between ${view.from} and ${view.to}` : '';
  const stop = view.stop;
  if (stop?.outcome === 'delivered') return { heading: 'Delivered', detail: 'Your order has been delivered.', date: stop.date, slot: '' };
  if (stop?.outcome === 'failed') return { heading: 'We could not deliver', detail: 'We will be in touch to arrange another day.', date: '', slot: '' };
  if (stop && !stop.left) return { heading: 'Delivery being rearranged', detail: 'A time slot will show here once the van has left.', date: stop.date, slot: '' };
  if (stop) return { heading: 'Out for delivery', detail: 'The time slot is an estimate and can change with traffic.', date: stop.date, slot };
  return { heading: 'On its way', detail: view.date ? 'Our driver has your order.' : 'Our driver has your order. We will be in touch about the day.', date: view.date, slot: '' };
}

const escape = (value: string) => value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

function longDay(date: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return '';
  return new Intl.DateTimeFormat('en-GB', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' }).format(new Date(`${date}T12:00:00Z`));
}

function page(body: string): string {
  return `<!doctype html><html lang="en-GB"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow"><title>Your Bisley delivery</title>
<style>body{margin:0;background:#f1f2f4;color:#111;font:16px/1.5 Arial,sans-serif}main{max-width:480px;margin:24px auto;background:#fff;border-radius:12px;padding:24px}
h1{font-size:22px;margin:4px 0 8px}p{margin:6px 0}.brand{font-weight:700;letter-spacing:2px}.slot{background:#f1f2f4;border-radius:8px;padding:12px;margin:14px 0;font-weight:700}
ul{padding-left:18px}.small{color:#666;font-size:14px}</style></head><body><main><p class="brand">BISLEY</p>${body}</main></body></html>`;
}

export function trackingPage(view: TrackingView | null, contact = ''): string {
  if (!view) return page('<h1>Link not found</h1><p>This tracking link is not valid or has expired.</p>');
  const status = trackingStatus(view);
  const when = [longDay(status.date), status.slot].filter(Boolean).join(', ');
  const area = [view.town, view.district].filter(Boolean).join(', ');
  return page(`<p class="small">Order ${escape(view.orderNumber)}</p><h1>${escape(status.heading)}</h1><p>${escape(status.detail)}</p>
${when ? `<p class="slot">${escape(when)}</p>` : ''}
<ul>${view.items.map((item) => `<li>${item.qty} × ${escape(item.title)}</li>`).join('')}</ul>
${area ? `<p class="small">Delivering to ${escape(area)}</p>` : ''}
<p class="small">If the day does not suit you, ${contact ? `email ${escape(contact)}` : 'reply to your order email'}.</p>`);
}

export async function loadTracking(token: string): Promise<TrackingView | null> {
  if (!/^[A-Za-z0-9_-]{24}$/.test(token)) return null;
  const found = await query(
    `SELECT t.pick_list_id, to_char(t.delivery_date, 'YYYY-MM-DD') AS date, t.slot_from, t.slot_to, pl.pick_list_number, pl.shipping_address
       FROM mp_tracking t JOIN pick_lists pl ON pl.id = t.pick_list_id
      WHERE t.token = $1 AND COALESCE(t.delivery_date, t.updated_at::date) > CURRENT_DATE - $2::int`,
    [token, KEPT_DAYS],
  );
  const row = found.rows[0] as any;
  if (!row) return null;
  const [stops, lines] = await Promise.all([
    query(
      `SELECT s.outcome, r.status, to_char(r.route_date, 'YYYY-MM-DD') AS date
         FROM van_route_stops s JOIN van_routes r ON r.id = s.route_id WHERE s.pick_list_id = $1 LIMIT 1`,
      [row.pick_list_id],
    ).catch(() => ({ rows: [] })),
    query(
      `SELECT item_title, product_sku, quantity_required FROM pick_list_items
        WHERE pick_list_id = $1 AND NOT COALESCE(is_archived, false) AND quantity_required > 0 ORDER BY line_number`,
      [row.pick_list_id],
    ),
  ]);
  const stop = stops.rows[0] as { outcome: string | null; status: string; date: string } | undefined;
  const address = (row.shipping_address && typeof row.shipping_address === 'object' ? row.shipping_address : {}) as Record<string, string>;
  const postcode = String(address.postal_code || '').trim().toUpperCase().replace(/\s+/g, '');
  const number = String(row.pick_list_number || '');
  return {
    orderNumber: number.match(/^PL-\d{8}-0*(\d+)/i)?.[1] || number,
    items: (lines.rows as any[]).map((line) => ({ title: String(line.item_title || line.product_sku || ''), qty: Number(line.quantity_required) || 1 })),
    town: String(address.city || ''),
    district: postcode.length > 4 ? postcode.slice(0, -3) : postcode,
    stop: stop ? { outcome: stop.outcome, left: stop.status === 'OUT' || stop.status === 'DONE', date: stop.date } : null,
    date: row.date || '',
    from: row.slot_from || '',
    to: row.slot_to || '',
  };
}
