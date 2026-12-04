/**
 * MP chooses a run's collection and delivery dates. They are emailed a secure link; the page it opens shows the drops
 * and takes the two dates. The link works for 14 days while the run is not locked and has not left, and the dates can be
 * changed with it until then. A newer email replaces it. Only a hash of it is kept. Once the dates are in, MP is sent the
 * run sheet: every drop in full, and the driver's link for the day.
 */
import { createHash, randomBytes } from 'node:crypto';
import { query } from '../db/index.js';
import { getDeliveryDues } from './delivery-due.js';
import { geocodePostcodes } from './drive-times.js';
import { baseUrl } from './mp-tracking.js';
import { createNotification } from './notifications.js';
import { ukToday } from './van-departure.js';
import { driverLink } from './van-driver.js';
import { COLUMN_CSS, columns, itemsBlock, legWords, mapBlock, routeMap, totalWords, type PageMap } from './van-page-map.js';
import { escapeHtml as escape, longDay, mpAddress, mpCopies, mpReplyTo, sendVanEmail } from './van-post.js';
import { MP_LINK_DAYS, VanRouteError, addStops, loadCandidates, loadKey, loadRoute, updateRoute, type RouteView, type StopItem } from './van-routes.js';
import { KM_PER_MILE, kmToLine, orderWorth } from './van-trip.js';
import { isWorkingIsoDay } from './working-days.js';

const hashOf = (token: string) => createHash('sha256').update(token).digest('hex');
const count = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** One line per drop: where and how much. Names and street addresses wait for the run sheet. */
function dropLines(route: Pick<RouteView, 'stops'>): string[] {
  return route.stops.map((stop, index) => `${index + 1}. ${stop.postcode || 'No postcode'}, ${count(stop.load.pieces, 'piece')}, about ${Math.round(stop.load.weightKg)} kg`);
}

export function requestEmail(route: Pick<RouteView, 'name' | 'date' | 'deliveryDate' | 'stops'>, link: string): { subject: string; text: string } {
  const current = route.date ? `Dates at the moment: collection ${longDay(route.date)}, delivery ${route.deliveryDate ? longDay(route.deliveryDate) : 'not set'}.` : 'No dates are set yet.';
  return {
    subject: `Bisley run ${route.name}: choose collection and delivery dates`,
    text: [
      'Hello,',
      '',
      `Please choose the collection and delivery dates for our run "${route.name}" (${count(route.stops.length, 'drop')}).`,
      current,
      '',
      ...dropLines(route),
      '',
      `Choose the dates here. The link works for ${MP_LINK_DAYS} days, and you can change the dates with it until we confirm the run:`,
      link,
      '',
      'Thank you,',
      'Bisley Direct',
    ].join('\n'),
  };
}

/** Everything MP needs for the run: dates, every drop in full, and the link the driver uses on the day. */
export function runSheetEmail(route: Pick<RouteView, 'name' | 'date' | 'deliveryDate' | 'stops' | 'load'>, link: string, changed = false): { subject: string; text: string } {
  const drops = route.stops.flatMap((stop, index) => [
    `${index + 1}. ${stop.customerName}${stop.phone ? `, ${stop.phone}` : ''}`,
    `   ${[...stop.addressLines, stop.postcode].filter(Boolean).join(', ')}`,
    `   ${stop.pickListNumber ? `Order ${stop.pickListNumber}: ` : ''}${stop.items.map((item) => `${item.qty} x ${item.title}`).join(', ')}`,
    `   ${count(stop.load.pieces, 'piece')}, about ${Math.round(stop.load.weightKg)} kg${stop.roomOfChoice ? '. Room of choice' : ''}${stop.notes ? `. ${stop.notes}` : ''}`,
    '',
  ]);
  return {
    subject: `Bisley run ${route.name}: ${changed ? 'updated run sheet' : 'run sheet'}, collection ${longDay(route.date)}`,
    text: [
      'Hello,',
      '',
      changed ? `The drops on our run "${route.name}" have changed. This is the run as it now stands.` : `Here is the run sheet for our run "${route.name}".`,
      '',
      `Collection: ${longDay(route.date)}`,
      `Delivery: ${route.deliveryDate ? longDay(route.deliveryDate) : 'to be agreed'}`,
      `${count(route.stops.length, 'drop')}, ${count(route.load.pieces, 'piece')}, about ${Math.round(route.load.weightKg)} kg`,
      '',
      ...drops,
      ...(link ? ['On the day, mark each drop delivered or not delivered here. The customer is told as you go:', link, ''] : []),
      'Thank you,',
      'Bisley Direct',
    ].join('\n'),
  };
}

export async function sendDateRequest(routeId: string, actor: string, reminder = false): Promise<{ to: string }> {
  const route = await loadRoute(routeId);
  if (route.status !== 'PLANNED') throw new VanRouteError(409, `${route.name} is confirmed or has left, so its dates cannot be changed by link.`);
  if (!route.stops.length) throw new VanRouteError(409, 'Put the orders on the run first, so MP can see what it is.');
  const base = baseUrl();
  if (!base) throw new VanRouteError(503, 'No web address is set for the link. Add MP_TRACKING_BASE_URL to the warehouse service.');
  const token = randomBytes(24).toString('base64url');
  const email = requestEmail(route, `${base}/schedule/${token}`);
  const to = await sendVanEmail(mpAddress(), reminder ? `Reminder: ${email.subject}` : email.subject, email.text, mpCopies(), mpReplyTo());
  // Saved only once sent, so a failed send leaves an earlier link working.
  await query(
    `UPDATE van_routes SET schedule_token_hash = $2, schedule_sent_at = NOW(), schedule_sent_to = $3, schedule_answered_at = NULL, schedule_load_key = $4 WHERE id = $1`,
    [routeId, hashOf(token), to, loadKey(route.stops)],
  );
  if (reminder) await query(`UPDATE van_routes SET schedule_chased_at = NOW() WHERE id = $1`, [routeId]);
  await createNotification('van_dates', `${reminder ? 'Reminded MP about dates' : 'Asked MP for dates'}: ${route.name}`, `Emailed ${to} (${actor})`, { link: '/van-routes' });
  return { to };
}

/** One reminder, on a working day, to MP for each run they were asked about two days ago and have not answered. */
export async function chaseMpDates(): Promise<number> {
  if (!isWorkingIsoDay(ukToday())) return 0;
  const waiting = await query(
    `SELECT id FROM van_routes WHERE status = 'PLANNED' AND schedule_sent_at IS NOT NULL AND schedule_answered_at IS NULL AND schedule_chased_at IS NULL
        AND schedule_sent_at < NOW() - INTERVAL '2 days' AND schedule_sent_at > NOW() - INTERVAL '${MP_LINK_DAYS} days'
        AND EXISTS (SELECT 1 FROM van_route_stops s WHERE s.route_id = van_routes.id)`,
  );
  let sent = 0;
  for (const row of waiting.rows as { id: string }[]) {
    try {
      await sendDateRequest(row.id, 'automatic reminder', true);
      sent += 1;
    } catch (error) {
      console.warn('MP reminder not sent', error instanceof Error ? error.message : 'failed');
    }
  }
  return sent;
}

/** Emails MP the run in full. `actor` is empty when it follows MP choosing the dates. */
export async function sendRunSheet(routeId: string, actor = ''): Promise<{ to: string }> {
  const route = await loadRoute(routeId);
  if (!route.date) throw new VanRouteError(409, 'Set the collection date first. A run sheet without one is no use to MP.');
  if (!route.stops.length) throw new VanRouteError(409, `${route.name} has no drops to send.`);
  const email = runSheetEmail(route, await driverLink(routeId), route.mpLoadChanged);
  const to = await sendVanEmail(mpAddress(), email.subject, email.text, mpCopies(), mpReplyTo());
  await query(`UPDATE van_routes SET run_sheet_sent_at = NOW(), schedule_load_key = $2 WHERE id = $1`, [routeId, loadKey(route.stops)]);
  if (actor) await createNotification('van_dates', `Run sheet sent to MP: ${route.name}`, `Emailed ${to} (${actor})`, { link: '/van-routes' });
  return { to };
}

function page(body: string): string {
  return `<!doctype html><html lang="en-GB"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow"><title>Bisley run dates</title>
<style>body{margin:0;background:#f1f2f4;color:#111;font:16px/1.5 Arial,sans-serif}main{max-width:480px;margin:24px auto;background:#fff;border-radius:12px;padding:24px}
h1{font-size:22px;margin:4px 0 8px}.brand{font-weight:700;letter-spacing:2px}label{display:block;margin:14px 0;font-weight:700}input{display:block;margin-top:4px;font-size:16px;padding:8px;width:100%;box-sizing:border-box}
button{font-size:16px;font-weight:700;background:#111;color:#fff;border:0;border-radius:8px;padding:12px;width:100%}ul{padding-left:0;list-style:none}.error{color:#b91c1c;font-weight:700}.small{color:#666;font-size:14px}
.tick{display:flex;align-items:center;gap:10px;margin:8px 0 4px;padding:10px 12px;min-height:44px;box-sizing:border-box;border:1px solid #9ca3af;border-radius:8px;font-weight:700;font-size:16px;cursor:pointer;user-select:none;-webkit-tap-highlight-color:transparent}.tick input{display:inline;width:22px;height:22px;margin:0;padding:0;flex:none}.tick:has(input:checked){border-color:#111;background:#f3f4f6}${COLUMN_CSS}</style>
</head><body><main><p class="brand">BISLEY</p>${body}</main></body></html>`;
}

const gone = () => ({ status: 404, html: page('<h1>This link is no longer open</h1><p>It has run out, been replaced by a newer email, or the run has been confirmed or collected. Please contact Bisley to change the dates.</p>') });

async function routeFor(token: string): Promise<string | null> {
  if (!/^[A-Za-z0-9_-]{32}$/.test(token)) return null;
  const found = await query(
    `SELECT id FROM van_routes WHERE schedule_token_hash = $1 AND status = 'PLANNED' AND schedule_sent_at > NOW() - make_interval(days => $2::int)`,
    [hashOf(token), MP_LINK_DAYS],
  );
  return (found.rows[0]?.id as string) || null;
}

const dayAfter = (date: string) => new Date(new Date(`${date}T12:00:00Z`).getTime() + 864e5).toJSON().slice(0, 10);

/** A nearby order MP may add to the run. Postcode and load only, as for the drops. */
export interface Extra {
  pickListId: string;
  pickListNumber: string;
  postcode: string;
  pieces: number;
  weightKg: number;
  /** How far it is from the run's road. */
  milesOff: number;
  items: StopItem[];
  lat: number;
  lng: number;
}

const EXTRA_MILES = 10;
const EXTRA_COUNT = 5;
/** An extra is only offered when the order is worth more than this, ex VAT. The value itself is never shown to MP. */
const EXTRA_MIN_NET = 100;

/**
 * Which nearby orders to offer, best first: only those worth more than the minimum, late ones first (the longest
 * overdue leading), then the closest to the road.
 */
export function rankExtras<T extends { milesOff: number }>(near: T[], facts: (order: T) => { net: number | null; late: boolean; dueBy: string }): T[] {
  return near
    .map((order) => ({ order, ...facts(order) }))
    .filter((entry) => entry.net != null && entry.net > EXTRA_MIN_NET)
    .sort((a, b) => Number(b.late) - Number(a.late) || (a.late && b.late ? a.dueBy.localeCompare(b.dueBy) : 0) || a.order.milesOff - b.order.milesOff)
    .slice(0, EXTRA_COUNT)
    .map((entry) => entry.order);
}

/**
 * The few orders near the run's road that are ready to go and on no van: worth over £100, late ones first. Empty when
 * the road is not known.
 */
export async function nearbyExtras(map: PageMap | null): Promise<Extra[]> {
  if (!map || map.line.length < 2) return [];
  try {
    const open = (await loadCandidates({ all: true })).filter((order) => order.ready && order.inStock && order.postcode);
    const places = await geocodePostcodes(open.map((order) => order.postcode));
    const near = open.flatMap((order) => {
      const place = places.get(order.postcode);
      if (!place) return [];
      const km = kmToLine(place, map.line);
      if (km > EXTRA_MILES * KM_PER_MILE) return [];
      return [{ pickListId: order.pickListId, pickListNumber: order.pickListNumber, postcode: order.postcode, pieces: order.load.pieces, weightKg: order.load.weightKg, milesOff: Math.round(km / KM_PER_MILE), items: order.items, lat: place.lat, lng: place.lng }];
    });
    if (!near.length) return [];
    const ids = near.map((order) => order.pickListId);
    const [{ values }, dues] = await Promise.all([orderWorth({ pick_list_ids: ids }), getDeliveryDues(ids)]);
    return rankExtras(near, (order) => ({ net: values[order.pickListId]?.net ?? null, late: dues[order.pickListId]?.light === 'red', dueBy: dues[order.pickListId]?.latest || '' }));
  } catch (error) {
    console.warn('Nearby orders for MP could not be read:', error instanceof Error ? error.message : error);
    return [];
  }
}

/** The map and the optional extras for the dates page. The extras are on the map as grey pins. */
async function pageParts(route: RouteView): Promise<{ map: PageMap | null; extras: Extra[] }> {
  // Postcodes only on this page: names and addresses wait for the run sheet.
  const map = await routeMap(route, false);
  const extras = await nearbyExtras(map);
  if (map) map.extras = extras.map((extra) => ({ lat: extra.lat, lng: extra.lng, label: extra.postcode }));
  return { map, extras };
}

const tick = (name: string, value: string, words: string, on = false) =>
  `<label class="tick"><input type="checkbox" name="${name}" value="${escape(value)}"${on ? ' checked' : ''}> ${words}</label>`;
const directions = (postcode: string) => (postcode
  ? ` <a class="small" style="color:#1d4ed8" target="_blank" rel="noopener noreferrer" href="https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(postcode)}">Directions</a>` : '');

export function formPage(route: Pick<RouteView, 'name' | 'date' | 'deliveryDate' | 'stops'> & Partial<Pick<RouteView, 'totals'>>, today: string, error = '', map: PageMap | null = null, extras: Extra[] = []): string {
  const from = dayAfter(today);
  const row = 'border-top:1px solid #e5e7eb;padding:6px 0';
  return page(columns(`<h1>${escape(route.name)}</h1><p>Choose when you will collect and when you will deliver.</p>
${error ? `<p class="error">${escape(error)}</p>` : ''}
${totalWords(route) ? `<p class="small">${totalWords(route)}</p>` : ''}`, mapBlock(map), `<form method="post">
<ul>${route.stops.map((stop, index) => `<li style="${row}"><strong>${escape(dropLines({ stops: [stop] })[0].replace(/^1\./, `${index + 1}.`))}</strong>${legWords(stop) ? ` <span class="small">${legWords(stop)}</span>` : ''}${directions(stop.postcode)}${itemsBlock(stop.items)}${stop.id ? tick('remove', stop.id, 'Ask to remove', Boolean(stop.removalAsked)) : ''}</li>`).join('')}</ul>
${extras.length ? `<h2 style="font-size:17px;margin:16px 0 0">Optional extras</h2>
<ul>${extras.map((extra) => `<li style="${row}"><strong>${escape(`${extra.postcode}, ${count(extra.pieces, 'piece')}, about ${Math.round(extra.weightKg)} kg`)}</strong> <span class="small">${extra.milesOff < 1 ? 'on the route' : `${count(extra.milesOff, 'mile')} off the route`}</span>${directions(extra.postcode)}${itemsBlock(extra.items)}${tick('add', extra.pickListId, 'Add to this run')}</li>`).join('')}</ul>` : ''}
<label>Note for Bisley<input name="note" maxlength="300"></label>
<label>Collection date<input type="date" name="collection" required min="${from}" value="${route.date}"></label>
<label>Delivery date<input type="date" name="delivery" required min="${from}" value="${route.deliveryDate || ''}"></label>
<button type="submit">Confirm</button></form>
<p class="small">Collection is on a weekday the warehouse is open, from tomorrow. We do not deliver on Sundays.</p>`, true));
}

export async function showDateRequest(token: string): Promise<{ status: number; html: string }> {
  const id = await routeFor(token);
  if (!id) return gone();
  const route = await loadRoute(id);
  const { map, extras } = await pageParts(route);
  return { status: 200, html: formPage(route, ukToday(), '', map, extras) };
}

/** Why the two dates cannot be taken; empty when they can. */
export function dateProblem(collection: string, delivery: string, today: string): string {
  const real = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value) && new Date(`${value}T12:00:00Z`).toJSON()?.slice(0, 10) === value;
  if (!real(collection) || !real(delivery)) return 'Choose both dates.';
  if (collection <= today) return 'Choose a collection date from tomorrow onwards.';
  if (!isWorkingIsoDay(collection)) return 'The warehouse is closed on that collection date. Choose a weekday that is not a bank holiday.';
  if (delivery < collection) return 'The delivery date is before the collection date.';
  if (new Date(`${delivery}T12:00:00Z`).getUTCDay() === 0) return 'We do not deliver on Sundays. Choose another delivery date.';
  return '';
}

const listOf = (value: unknown) => (Array.isArray(value) ? value : value == null || value === '' ? [] : [value]).map(String);

/**
 * MP's answer: the two dates, and with them any drop they ask to have taken off (the desk decides) and any of the
 * offered nearby orders they add. Only an order that is on offer at that moment can be added.
 */
export async function answerDateRequest(token: string, collection: string, delivery: string, asks: { remove?: unknown; add?: unknown; note?: unknown } = {}): Promise<{ status: number; html: string }> {
  const id = await routeFor(token);
  if (!id) return gone();
  const problem = dateProblem(collection, delivery, ukToday());
  if (problem) {
    const route = await loadRoute(id);
    const { map, extras } = await pageParts(route);
    return { status: 400, html: formPage(route, ukToday(), problem, map, extras) };
  }
  const before = await loadRoute(id);
  const told = before.stops.filter((stop) => stop.contact.status === 'told' || stop.contact.status === 'confirmed').length;
  const moved = before.date !== collection || before.deliveryDate !== delivery;
  if (moved) await updateRoute(id, { date: collection, delivery_date: delivery }, 'MP (date link)');
  const note = String(asks.note || '').replace(/\s+/g, ' ').trim().slice(0, 300);
  const wanted = new Set(listOf(asks.remove));
  const asked = before.stops.filter((stop) => wanted.has(stop.id) && !stop.removalAsked);
  const withdrawn = before.stops.filter((stop) => !wanted.has(stop.id) && stop.removalAsked);
  if (asked.length) await query('UPDATE van_route_stops SET mp_remove_at = NOW(), mp_remove_note = $2 WHERE id = ANY($1::uuid[])', [asked.map((stop) => stop.id), note || null]);
  if (withdrawn.length) await query('UPDATE van_route_stops SET mp_remove_at = NULL, mp_remove_note = NULL WHERE id = ANY($1::uuid[])', [withdrawn.map((stop) => stop.id)]);
  let added: Extra[] = [];
  let addFailed = false;
  const ticked = listOf(asks.add);
  if (ticked.length) {
    const offered = (await pageParts(before)).extras.filter((extra) => ticked.includes(extra.pickListId));
    addFailed = offered.length < ticked.length;
    if (offered.length) {
      await addStops(id, { pickListIds: offered.map((extra) => extra.pickListId) }, 'MP (date link)').then(() => { added = offered; }).catch((error) => {
        addFailed = true;
        console.warn('MP could not add an order to the run', error instanceof Error ? error.message : 'failed');
      });
    }
  }
  await query('UPDATE van_routes SET schedule_answered_at = NOW() WHERE id = $1', [id]);
  const route = await loadRoute(id);
  if (asked.length) {
    await createNotification('van_dates', `MP asked to take ${count(asked.length, 'drop')} off ${route.name}`,
      `${asked.map((stop) => stop.pickListNumber || stop.customerName).join(', ')}.${note ? ` MP's note: ${note}` : ''} Remove or keep each one on the van page.`, { link: '/van-routes', severity: 'warning' });
  }
  if (added.length || addFailed) {
    await createNotification('van_dates', added.length ? `MP added ${count(added.length, 'order')} to ${route.name}` : `MP tried to add an order to ${route.name}`,
      `${added.map((extra) => extra.pickListNumber).join(', ')}${addFailed ? ' Something they ticked could not be added.' : ''}${note ? ` MP's note: ${note}` : ''}`.trim(), { link: '/van-routes', severity: 'warning' });
  }
  if (note && !asked.length && !added.length && !addFailed) await createNotification('van_dates', `MP left a note on ${route.name}`, note, { link: '/van-routes' });
  const retell = moved && told ? ` ${count(told, 'customer')} had been told the old date and ${told === 1 ? 'needs' : 'need'} telling again.` : '';
  await createNotification(
    'van_dates',
    `MP ${before.datesAsked?.answeredAt ? 'changed the dates' : 'chose dates'}: ${route.name}`,
    `Collection ${longDay(collection)}, delivery ${longDay(delivery)}. ${retell || `Tell the ${count(route.stops.length, 'customer')} their day.`}`.trim(),
    { link: '/van-routes', severity: 'warning' },
  );
  // The run in full, now there are dates to put on it. A failure here leaves the dates saved.
  const sheet = await sendRunSheet(id).then(() => 'We have emailed you the run sheet with every address.').catch((error) => {
    console.warn('Run sheet not sent after MP chose dates', error instanceof Error ? error.message : 'failed');
    return 'We will send you the run sheet with every address.';
  });
  return {
    status: 200,
    html: page(`<h1>Thank you</h1><p>${escape(route.name)} is set.</p><p><b>Collection:</b> ${escape(longDay(collection))}<br><b>Delivery:</b> ${escape(longDay(delivery))}</p>
${asked.length ? `<p>We will look at your request to remove ${count(asked.length, 'drop')}. ${asked.length === 1 ? 'It stays' : 'They stay'} on the run until we confirm.</p>` : ''}${added.length ? `<p>${count(added.length, 'order')} added to the run.</p>` : ''}${addFailed ? '<p>Something you ticked could not be added. We will be in touch.</p>' : ''}
<p>${sheet}</p><p class="small">To change these, open the same link again. It stops working once we confirm the run.</p>`),
  };
}
