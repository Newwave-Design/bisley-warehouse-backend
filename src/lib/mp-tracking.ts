/**
 * The customer's tracking page for an order MP takes. The link is made when the goods leave, goes to the shop like any
 * courier's tracking link, and shows the order, the address, the driver, the delivery day and an estimated window of an
 * hour and a half either side of the planned arrival.
 */
import { randomBytes } from 'node:crypto';
import { query } from '../db/index.js';
import { clockTime, parseClock } from './van-planner.js';
import { createNotification } from './notifications.js';

const KEPT_DAYS = 42;
const SLOT_MINUTES = 90;

/** Who the customer rings when a run names no driver. */
const driverDefault = () => ({
  name: String(process.env.MP_DRIVER_NAME || 'Mike').trim(),
  phone: String(process.env.MP_DRIVER_PHONE || '07872319767').trim(),
});

export interface DeliverySlot {
  /** YYYY-MM-DD */
  date: string;
  from: string;
  to: string;
}

/** An hour and a half either side of the planned arrival: 10:40 is 09:10 to 12:10. */
export function deliverySlot(date: string, arrive: string | null | undefined): DeliverySlot {
  const minutes = parseClock(arrive);
  if (minutes == null) return { date, from: '', to: '' };
  return { date, from: clockTime(Math.max(0, minutes - SLOT_MINUTES)), to: clockTime(Math.min(23 * 60 + 59, minutes + SLOT_MINUTES)) };
}

export function baseUrl(): string {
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
  items: { title: string; qty: number; sku: string }[];
  /** Name and delivery address, one line each. */
  address: string[];
  driver: { name: string; phone: string };
  /** YYYY-MM-DD in London. */
  today: string;
  /** The order's place on a van run, when it has one. */
  stop: { outcome: string | null; left: boolean; date: string } | null;
  date: string;
  from: string;
  to: string;
  /** What the customer has said about this day on the page. Null when nothing, or when the day has changed since. */
  reply: 'confirmed' | 'change' | 'safe' | null;
  /** Where to leave it if no one is in, as the customer chose it. Kept when the day changes. */
  safePlace: string;
  pickListId: string;
  stopId: string | null;
}

export function trackingStatus(view: TrackingView): { heading: string; detail: string; date: string; slot: string } {
  const slot = view.from && view.to ? `estimated between ${view.from} and ${view.to}` : '';
  const stop = view.stop;
  // Collected, with the drive still to come.
  const estimate = slot ? 'The time window is an estimate and can change with traffic.' : 'Our driver will be with you during the day.';
  if (stop && !stop.outcome && view.date > view.today) return { heading: 'Scheduled for delivery', detail: estimate, date: view.date, slot };
  if (stop?.outcome === 'delivered') return { heading: 'Delivered', detail: 'Your order has been delivered.', date: stop.date, slot: '' };
  if (stop?.outcome === 'failed') return { heading: 'We could not deliver', detail: 'We will be in touch to arrange another day.', date: '', slot: '' };
  if (stop && !stop.left) return { heading: 'Delivery being rearranged', detail: 'A time slot will show here once the van has left.', date: stop.date, slot: '' };
  if (stop) return { heading: 'Out for delivery', detail: estimate, date: view.date || stop.date, slot };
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
h1{font-size:22px;margin:4px 0 8px}h2{font-size:15px;margin:18px 0 4px}.driver{font-weight:700}p{margin:6px 0}.brand{font-weight:700;letter-spacing:2px}.slot{background:#f1f2f4;border-radius:8px;padding:12px;margin:14px 0;font-weight:700}
ul{padding-left:18px}.small{color:#666;font-size:14px}.reply{margin:16px 0}.reply.ok{color:#047857;font-weight:700}.reply.no{color:#92400e;font-weight:700}
.reply button{display:block;width:100%;font-size:16px;font-weight:700;border:0;border-radius:8px;padding:12px;margin:8px 0;color:#fff;background:#111}.reply button.alt{background:#fff;color:#111;border:1px solid #999}
.reply summary{display:block;text-align:center;font-size:16px;font-weight:700;border:1px solid #999;border-radius:8px;padding:12px;margin:8px 0;cursor:pointer;list-style:none}.reply summary::-webkit-details-marker{display:none}
.reply label{display:block;margin:8px 0;font-weight:400}.reply input[type=text]{width:100%;box-sizing:border-box;font-size:16px;padding:10px;border:1px solid #999;border-radius:8px}</style></head><body><main><p class="brand">BISLEY</p>${body}</main></body></html>`;
}

export const SAFE_PLACES: Record<string, string> = { neighbour: 'With a neighbour', garage: 'Garage / shed' };

/** The words for a safe place chosen on the page. Empty when the choice is not one of ours, or Other has no text. */
export function safePlaceText(place: string, other: string): string {
  if (SAFE_PLACES[place]) return SAFE_PLACES[place];
  const own = other.replace(/\s+/g, ' ').trim().slice(0, 200);
  return place === 'other' && own ? `Other: ${own}` : '';
}

function safePlaceForm(label: string, open: boolean): string {
  const options = Object.entries(SAFE_PLACES).map(([value, text]) => `<label><input type="radio" name="place" value="${value}" required> ${escape(text)}</label>`).join('');
  return `<details${open ? ' open' : ''}><summary>${escape(label)}</summary><form method="post">
${options}<label><input type="radio" name="place" value="other" required> Other</label>
<input type="text" name="other" maxlength="200" placeholder="Where to leave it" aria-label="Where to leave it">
<button name="reply" value="safe">Save</button></form></details>`;
}

/** Buttons for the customer to say the day is fine, not, or to leave it in a safe place, until the day has passed or the drop is made. */
function replyBlock(view: TrackingView, day: string): string {
  if (!day || day < view.today || view.stop?.outcome) return '';
  if (view.reply === 'confirmed') return '<p class="reply ok">Thank you. You have confirmed someone will be in on this day.</p>';
  if (view.reply === 'change') return '<p class="reply no">You have told us this day does not suit. We will be in touch to arrange another.</p>';
  if (view.reply === 'safe' && view.safePlace) {
    return `<div class="reply"><p class="reply ok">Thank you. If no one is in, we will leave it: ${escape(view.safePlace)}.</p>${safePlaceForm('Change where to leave it', false)}</div>`;
  }
  return `<div class="reply"><p><b>Will someone be in on ${escape(longDay(day))}?</b></p>
<form method="post"><button name="reply" value="confirmed">Yes, that day is fine</button></form>
${safePlaceForm('No one in - leave it safe', false)}
<form method="post"><button class="alt" name="reply" value="change">That day does not suit me</button></form></div>`;
}

export function trackingPage(view: TrackingView | null, contact = ''): string {
  if (!view) return page('<h1>Link not found</h1><p>This tracking link is not valid or has expired.</p>');
  const status = trackingStatus(view);
  const when = [longDay(status.date), status.slot].filter(Boolean).join(', ');
  const phone = view.driver.phone.replace(/[^0-9+]/g, '');
  // The driver's number shows on the delivery day only.
  const driver = view.driver.name && phone && view.date === view.today && !view.stop?.outcome
    ? `<p class="driver">Your driver is ${escape(view.driver.name)} - <a href="tel:${phone}">${escape(view.driver.phone)}</a></p>` : '';
  return page(`<p class="small">Order ${escape(view.orderNumber)}</p><h1>${escape(status.heading)}</h1><p>${escape(status.detail)}</p>
${when ? `<p class="slot">${escape(when)}</p>` : ''}
${driver}
<h2>Your order</h2>
<ul>${view.items.map((item) => `<li>${item.qty} × ${escape(item.title)}${item.sku ? ` <span class="small">${escape(item.sku)}</span>` : ''}</li>`).join('')}</ul>
${view.address.length ? `<h2>Delivery address</h2><p>${view.address.map(escape).join('<br>')}</p>` : ''}
${replyBlock(view, status.date)}
<p class="small">${contact ? `Questions? Email ${escape(contact)}.` : 'Questions? Reply to your order email.'}</p>`);
}

export async function loadTracking(token: string): Promise<TrackingView | null> {
  if (!/^[A-Za-z0-9_-]{24}$/.test(token)) return null;
  const found = await query(
    `SELECT t.pick_list_id, to_char(t.delivery_date, 'YYYY-MM-DD') AS slot_date, to_char(b.delivery_date, 'YYYY-MM-DD') AS booked_date,
            t.slot_from, t.slot_to, t.customer_reply, to_char(t.customer_reply_date, 'YYYY-MM-DD') AS reply_date, t.safe_place,
            pl.pick_list_number, pl.customer_name, pl.shipping_address
       FROM mp_tracking t JOIN pick_lists pl ON pl.id = t.pick_list_id
       LEFT JOIN LATERAL (SELECT cb.delivery_date FROM collection_bookings cb
         WHERE cb.pick_list_id = t.pick_list_id AND cb.courier = 'MP' AND cb.status <> 'cancelled' AND cb.delivery_date IS NOT NULL LIMIT 1) b ON true
      WHERE t.token = $1 AND COALESCE(b.delivery_date, t.delivery_date, t.updated_at::date) > CURRENT_DATE - $2::int`,
    [token, KEPT_DAYS],
  );
  const row = found.rows[0] as any;
  if (!row) return null;
  const [stops, lines] = await Promise.all([
    query(
      `SELECT s.id, s.outcome, r.status, to_char(r.route_date, 'YYYY-MM-DD') AS date, to_char(r.delivery_date, 'YYYY-MM-DD') AS run_delivery,
              r.driver_name, r.driver_phone, r.shared
         FROM van_route_stops s JOIN van_routes r ON r.id = s.route_id WHERE s.pick_list_id = $1 LIMIT 1`,
      [row.pick_list_id],
    ).catch(() => ({ rows: [] })),
    query(
      `SELECT item_title, product_sku, quantity_required FROM pick_list_items
        WHERE pick_list_id = $1 AND NOT COALESCE(is_archived, false) AND quantity_required > 0 ORDER BY line_number`,
      [row.pick_list_id],
    ),
  ]);
  const stop = stops.rows[0] as { id: string; outcome: string | null; status: string; date: string; run_delivery: string | null; driver_name: string | null; driver_phone: string | null; shared: boolean | null } | undefined;
  const address = (row.shipping_address && typeof row.shipping_address === 'object' ? row.shipping_address : {}) as Record<string, string>;
  const number = String(row.pick_list_number || '');
  // The day as it stands now: the order's own date, else the run's. The window holds only for the run's delivery day.
  const runDay = (stop?.run_delivery && stop.run_delivery >= stop.date ? stop.run_delivery : row.slot_date) || '';
  const date = row.booked_date && (!stop || row.booked_date >= stop.date) ? row.booked_date : runDay;
  // A shared run shows the day only, even if a window was saved before it was marked shared.
  const timed = date === runDay && stop?.shared !== true;
  const fallback = driverDefault();
  return {
    orderNumber: number.match(/^PL-\d{8}-0*(\d+)/i)?.[1] || number,
    items: (lines.rows as any[]).map((line) => ({ title: String(line.item_title || line.product_sku || ''), qty: Number(line.quantity_required) || 1, sku: String(line.product_sku || '') })),
    address: [
      [address.first_name, address.last_name].filter(Boolean).join(' ') || String(row.customer_name || ''),
      address.company, address.address_1, address.address_2, address.city, address.postal_code,
    ].map((line) => String(line || '').trim()).filter(Boolean),
    driver: stop?.driver_name && stop.driver_phone ? { name: stop.driver_name, phone: stop.driver_phone } : fallback,
    today: new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/London' }),
    stop: stop ? { outcome: stop.outcome, left: stop.status === 'OUT' || stop.status === 'DONE', date: stop.date } : null,
    date,
    from: (timed && row.slot_from) || '',
    to: (timed && row.slot_to) || '',
    reply: row.reply_date === date && ['confirmed', 'change', 'safe'].includes(row.customer_reply) ? row.customer_reply : null,
    safePlace: String(row.safe_place || ''),
    pickListId: row.pick_list_id,
    stopId: stop?.id || null,
  };
}

/**
 * The customer pressed a button on their page. Kept against the day it was about, put on the van's contact log, and the
 * desk is told. A safe place counts as the day being fine: the drop goes ahead, and is left there if no one is in.
 */
export async function replyToTracking(token: string, reply: string, choice: { place?: string; other?: string } = {}): Promise<TrackingView | null> {
  const view = await loadTracking(token);
  if (!view || (reply !== 'confirmed' && reply !== 'change' && reply !== 'safe')) return view;
  if (!view.date || view.date < view.today || view.stop?.outcome) return view;
  const place = reply === 'safe' ? safePlaceText(String(choice.place || ''), String(choice.other || '')) : '';
  if (reply === 'safe' && !place) return view;
  if (view.reply === reply && (reply !== 'safe' || place === view.safePlace)) return view;
  await query(
    `UPDATE mp_tracking SET customer_reply = $2, customer_reply_date = $3::date, customer_reply_at = NOW(),
       safe_place = CASE WHEN $2 = 'safe' THEN $4 ELSE safe_place END WHERE token = $1`,
    [token, reply, view.date, place || null],
  );
  if (view.stopId) {
    await query(
      `INSERT INTO van_stop_contacts (stop_id, pick_list_id, method, outcome, told_date, note, by_name) VALUES ($1, $2, 'link', $3, $4::date, $5, 'Customer')`,
      [view.stopId, view.pickListId, reply === 'change' ? 'cannot_do' : 'confirmed', view.date, place ? `If no one is in, leave it: ${place}` : 'On the tracking page'],
    ).catch((error) => console.warn('Customer reply not put on the contact log', error instanceof Error ? error.message : 'failed'));
  }
  const day = longDay(view.date);
  if (reply === 'safe') {
    await createNotification('van_delivery', `Safe place for order ${view.orderNumber}`, `${view.address[0] || 'The customer'} said if no one is in on ${day}, leave it: ${place}.`, { link: view.stopId ? '/van-routes' : '/mp' });
    return { ...view, reply, safePlace: place };
  }
  if (reply === 'change') {
    await createNotification('van_delivery', `Customer cannot do ${day}: order ${view.orderNumber}`, `${view.address[0] || 'The customer'} said the day does not suit on the tracking page. Arrange another day.`, { link: view.stopId ? '/van-routes' : '/mp', severity: 'warning' });
  } else {
    await createNotification('van_delivery', `Customer confirmed ${day}: order ${view.orderNumber}`, `${view.address[0] || 'The customer'} confirmed on the tracking page.`, { link: view.stopId ? '/van-routes' : '/mp' });
  }
  return { ...view, reply };
}
