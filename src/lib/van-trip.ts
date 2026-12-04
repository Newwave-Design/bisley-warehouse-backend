/**
 * Planning a run from the map: what is on the way to a destination, the route for the orders picked off that list,
 * and the CSV of it. Nothing here changes a van or an order.
 */
import { query } from '../db/index.js';
import { cleanPostcode, driveMatrix, geocodePostcodes, roadShape, straightLineKm, type LinePoint, type Place } from './drive-times.js';
import { getOrderValues, rootMedusaOrderId } from './order-values.js';
import { DEFAULT_SHIFT, LUTON, addLoads, bestOrder, clockTime, fitInVan, formatDuration, routeTiming, unloadMinutes } from './van-planner.js';
import { VanRouteError, depotPlace, loadCandidates, type Candidate } from './van-routes.js';
import { getDeliveryDues } from './delivery-due.js';
import { vanPrice } from './van-price.js';

export const KM_PER_MILE = 1.609344;
export const MAX_TRIP_STOPS = 60;
export const MAX_DAY_HOURS = 12;

/** The length of the day to plan to, in minutes of driving and unloading: 8 hours unless asked, never over 12. */
export function dayMinutes(hours: unknown): number {
  const value = Number(hours);
  return Number.isFinite(value) && value >= 1 ? Math.round(Math.min(MAX_DAY_HOURS, value) * 60) : DEFAULT_SHIFT.shiftMinutes;
}

const miles = (km: number) => Math.round((km / KM_PER_MILE) * 10) / 10;

/** Shortest distance in km from a place to any part of a line. Flat-earth over each short stretch, good to well under a mile here. */
export function kmToLine(place: Place, line: LinePoint[]): number {
  if (!line.length) return Infinity;
  const perLat = 111.2;
  const perLng = 111.2 * Math.cos((place.lat * Math.PI) / 180);
  const xy = ([lat, lng]: LinePoint) => [(lng - place.lng) * perLng, (lat - place.lat) * perLat] as const;
  let best = Math.hypot(...xy(line[0]));
  for (let i = 1; i < line.length; i += 1) {
    const [ax, ay] = xy(line[i - 1]);
    const [bx, by] = xy(line[i]);
    const dx = bx - ax;
    const dy = by - ay;
    const length = dx * dx + dy * dy;
    const along = length ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / length)) : 0;
    best = Math.min(best, Math.hypot(ax + along * dx, ay + along * dy));
  }
  return best;
}

async function lookup(path: string): Promise<any> {
  const response = await fetch(`https://api.postcodes.io/${path}`, { signal: AbortSignal.timeout(15000) });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`postcodes.io answered ${response.status}`);
  return ((await response.json()) as { result?: unknown }).result ?? null;
}

/** A destination is a postcode (NP4 0HZ), the first half of one (PR1) or the name of a town. */
export async function findDestination(value: unknown): Promise<Place & { label: string }> {
  const asked = String(value ?? '').trim().replace(/\s+/g, ' ').slice(0, 60);
  if (!asked) throw new VanRouteError(400, 'Type a destination: a postcode or a town.');
  const postcode = cleanPostcode(asked);
  if (postcode) {
    const hit = (await geocodePostcodes([postcode])).get(postcode);
    if (hit) return { ...hit, label: postcode };
    throw new VanRouteError(404, `The postcode ${postcode} was not found.`);
  }
  try {
    if (/^[A-Za-z]{1,2}\d[A-Za-z\d]?$/.test(asked)) {
      const found = await lookup(`outcodes/${encodeURIComponent(asked)}`);
      if (found?.latitude != null) return { lat: found.latitude, lng: found.longitude, label: asked.toUpperCase() };
    }
    const places = (await lookup(`places?q=${encodeURIComponent(asked)}&limit=20`)) as any[] | null;
    // Several places can share a name: take a city or town before a village or hamlet.
    const rank = (place: any) => ['City', 'Town', 'Suburban Area', 'Village'].indexOf(place.local_type) + 1 || 9;
    const exact = (place: any) => (String(place.name_1).toLowerCase() === asked.toLowerCase() ? 0 : 1);
    const best = (places || []).filter((place) => place.latitude != null).sort((a, b) => exact(a) - exact(b) || rank(a) - rank(b))[0];
    if (best) return { lat: best.latitude, lng: best.longitude, label: [best.name_1, best.county_unitary || best.region].filter(Boolean).join(', ') };
  } catch (error) {
    console.warn('Destination lookup failed:', error instanceof Error ? error.message : error);
    throw new VanRouteError(502, 'The destination could not be looked up. Try again, or use a full postcode.');
  }
  throw new VanRouteError(404, `Nothing was found for "${asked}". Try a postcode.`);
}

function summary(order: Candidate) {
  return {
    pickListId: order.pickListId,
    pickListNumber: order.pickListNumber,
    customerName: order.customerName,
    postcode: order.postcode,
    items: order.items.map((item) => `${item.qty} x ${item.title}`),
    pieces: order.load.pieces,
    weightKg: Math.round(order.load.weightKg),
    ready: order.ready,
    waitingOn: order.waitingOn,
    createdAt: order.createdAt,
  };
}

/**
 * Reading every open order, what holds it and when it is due takes several seconds (the due dates rebuild the stock
 * holds), too long to repeat on each click. What a search read is kept for two minutes and used to redraw the route.
 * The CSV and the email always read it again.
 */
const KEEP_MS = 120_000;
type Open = { list: Candidate[]; dues: Awaited<ReturnType<typeof getDeliveryDues>> };
let kept: { at: number; open: Promise<Open> } | null = null;

async function readOpen(): Promise<Open> {
  const list = await loadCandidates({ all: true });
  return { list, dues: await getDeliveryDues(list.map((order) => order.pickListId)) };
}

function openOrders(fresh: boolean): Promise<Open> {
  if (fresh || !kept || Date.now() - kept.at > KEEP_MS) {
    const mine = { at: Date.now(), open: readOpen() };
    kept = mine;
    mine.open.catch(() => { if (kept === mine) kept = null; });
  }
  return kept.open;
}

async function pickedOrders(ids: string[], fresh: boolean): Promise<Open> {
  const take = ({ list, dues }: Open): Open => ({ list: list.filter((order) => ids.includes(order.pickListId)), dues });
  const found = take(await openOrders(fresh));
  return found.list.length === ids.length || fresh ? found : take(await openOrders(true));
}

export const MAX_DESTINATIONS = 6;

/** What was typed: `destinations` (a list) or one `destination`. Blanks and repeats are dropped. */
export function destinationsAsked(input: { destination?: unknown; destinations?: unknown }): string[] {
  const raw = Array.isArray(input.destinations) ? input.destinations : [input.destination];
  const seen = new Set<string>();
  const asked = raw.map((value) => String(value ?? '').trim()).filter((value) => value && !seen.has(value.toLowerCase()) && seen.add(value.toLowerCase()));
  if (!asked.length) throw new VanRouteError(400, 'Type a destination: a postcode or a town.');
  if (asked.length > MAX_DESTINATIONS) throw new VanRouteError(400, `Search at most ${MAX_DESTINATIONS} destinations at once.`);
  return asked;
}

/** The destinations nearest the warehouse first, so the road goes out and never doubles back. */
export function outwardOrder<T extends Place>(depot: Place, places: T[]): T[] {
  return [...places].sort((a, b) => straightLineKm(depot, a) - straightLineKm(depot, b));
}

/**
 * The road from the warehouse out through the destinations, and how far every order not on a van sits from that road and
 * from the nearest destination. The screen decides how wide to look, so widening it does not ask again. `destination`
 * is the furthest one, where the run ends.
 */
export async function alongRoute(input: { destination?: unknown; destinations?: unknown }) {
  const asked = destinationsAsked(input);
  const [found, depot, { list: open, dues }] = await Promise.all([Promise.all(asked.map((value) => findDestination(value))), depotPlace(), openOrders(true)]);
  const destinations = outwardOrder(depot, found);
  const destination = destinations[destinations.length - 1];
  // Only orders whose items are in stock are offered for a run.
  const candidates = open.filter((order) => order.inStock);
  const shape = await roadShape([depot, ...destinations]);
  const places = await geocodePostcodes(candidates.map((order) => order.postcode));
  const orders = candidates.flatMap((order) => {
    const place = places.get(order.postcode);
    if (!place) return [];
    return [{
      ...summary(order),
      due: dues[order.pickListId]?.light ?? null,
      dueBy: dues[order.pickListId]?.latest ?? null,
      lat: place.lat,
      lng: place.lng,
      milesFromRoute: miles(kmToLine(place, shape.line)),
      milesFromDestination: miles(Math.min(...destinations.map((end) => straightLineKm(place, end)))),
    }];
  });
  return {
    depot,
    destination,
    destinations,
    line: shape.line,
    roads: shape.roads,
    note: shape.note,
    orders,
    notFound: candidates.filter((order) => !places.has(order.postcode)).map((order) => ({ pickListNumber: order.pickListNumber, postcode: order.postcode })),
  };
}

/** Where the run is heading, when one was searched for. Only a point in or around the UK is taken. */
export function endPoint(value: unknown): Place | null {
  const lat = Number((value as Place | null)?.lat);
  const lng = Number((value as Place | null)?.lng);
  return value && lat > 49 && lat < 61.5 && lng > -9 && lng < 2.5 ? { lat, lng } : null;
}

function pickedIds(value: unknown): string[] {
  const ids = [...new Set((Array.isArray(value) ? value : []).map((id) => String(id)))].filter((id) => /^[0-9a-f-]{36}$/i.test(id));
  if (!ids.length) throw new VanRouteError(400, 'Pick at least one delivery.');
  if (ids.length > MAX_TRIP_STOPS) throw new VanRouteError(400, `A route takes at most ${MAX_TRIP_STOPS} deliveries.`);
  return ids;
}

/** The run from the warehouse through the picked orders, nearest first, on to the destination when there is one. The drive home is not counted. */
export async function planTrip(input: { pick_list_ids?: unknown; day_hours?: unknown; end?: unknown }, fresh = false) {
  const ids = pickedIds(input.pick_list_ids);
  const started = Date.now();
  // How long each step took, so a slow redraw can be traced.
  const timings: Record<string, number> = {};
  const mark = (step: string) => { timings[step] = Date.now() - started; };
  const [{ list: candidates, dues }, depot] = await Promise.all([pickedOrders(ids, fresh), depotPlace()]);
  mark('orders');
  const places = await geocodePostcodes(candidates.map((order) => order.postcode));
  const located = candidates.filter((order) => places.has(order.postcode));
  if (!located.length) throw new VanRouteError(409, 'None of those orders can go on a route now. Search again.');
  const points: Place[] = [depot, ...located.map((order) => places.get(order.postcode)!)];
  const end = endPoint(input.end);
  const endAt = end ? points.push(end) - 1 : 0;
  const matrix = await driveMatrix(points);
  mark('driveTimes');
  const direct = (a: number, b: number) => matrix.minutes[a][b];
  // For the planner, point 0 on the way "back" is the end of the run: the destination, or the last drop. Never the drive home.
  const drive = (a: number, b: number) => (b !== 0 || a === 0 ? direct(a, b) : endAt ? direct(a, endAt) : 0);
  const sequence = bestOrder(located.map((_, index) => index + 1), drive);
  const shift = { ...DEFAULT_SHIFT, shiftMinutes: dayMinutes(input.day_hours) };
  const timing = routeTiming(sequence, (point) => unloadMinutes(located[point - 1].load, located[point - 1].roomOfChoice), drive, shift);
  let at = 0;
  let totalKm = 0;
  const stops = timing.stops.map((leg, index) => {
    const order = located[leg.point - 1];
    const km = matrix.km[at][leg.point];
    totalKm += km;
    at = leg.point;
    return {
      ...summary(order),
      due: dues[order.pickListId]?.light ?? null,
      drop: index + 1,
      ...points[leg.point],
      phone: order.phone,
      email: order.email,
      address: order.addressLines.join(', '),
      arrive: clockTime(leg.arrive),
      driveMinutes: Math.round(leg.driveMinutes),
      miles: miles(km),
      unloadMinutes: Math.round(leg.depart - leg.arrive),
    };
  });
  const toEndKm = endAt ? matrix.km[at][endAt] : 0;
  totalKm += toEndKm;
  // There and back: from the end of the run (the destination, or the last drop) home to the warehouse.
  const homeFrom = endAt || at;
  const runPrice = vanPrice(Math.max(0, ...sequence.map((point) => matrix.km[0][point]).filter(Number.isFinite)), stops.length);
  const roundKm = totalKm + (homeFrom ? matrix.km[homeFrom][0] : 0);
  const shape = await roadShape([depot, ...stops, ...(end ? [end] : [])]);
  mark('roadLine');
  const load = addLoads(located.map((order) => order.load));
  const warnings: string[] = [];
  const left = ids.length - located.length;
  if (left) warnings.push(`${left} picked ${left === 1 ? 'order is' : 'orders are'} not in the route: no longer free, or the postcode was not found.`);
  if (timing.overMinutes) warnings.push(`${formatDuration(timing.overMinutes)} over a ${formatDuration(shift.shiftMinutes)} day.`);
  warnings.push(...fitInVan(LUTON, load).reasons);
  const notReady = stops.filter((stop) => !stop.ready).length;
  if (notReady) warnings.push(`${notReady} ${notReady === 1 ? 'order is' : 'orders are'} not ready to pick.`);
  return {
    depot,
    stops,
    line: shape.line,
    roads: shape.roads,
    totals: {
      miles: miles(totalKm),
      toEndMiles: endAt ? miles(toEndKm) : null,
      roundMiles: miles(roundKm),
      vanPrice: runPrice,
      driveMinutes: Math.round(timing.driveMinutes),
      unloadMinutes: Math.round(timing.unloadMinutes),
      breakMinutes: timing.breakMinutes,
      totalMinutes: Math.round(timing.workMinutes + timing.breakMinutes),
      dayMinutes: shift.shiftMinutes,
      startTime: clockTime(shift.startMinutes),
      finishTime: clockTime(timing.finish),
      pieces: load.pieces,
      weightKg: Math.round(load.weightKg),
    },
    timings,
    estimated: matrix.source === 'estimate',
    warnings,
  };
}

export type Trip = Awaited<ReturnType<typeof planTrip>>;

export interface OrderCard {
  /** The latest flag on the order that nobody has resolved. Empty when there is none. */
  flag: string;
  items: { sku: string; title: string; qty: number; thumbnail: string | null }[];
}

/** What the map shows when the pointer is over an order: its flag, and each item with its picture. */
/**
 * What each order is worth, ex VAT, for the warehouse desk only. `order` is the shop order, so parts of one order are
 * counted once. It is never put in an email, a CSV, the driver's page or the customer's.
 */
export async function orderWorth(input: { pick_list_ids?: unknown }): Promise<{ values: Record<string, { net: number; order: string }> }> {
  const ids = (Array.isArray(input.pick_list_ids) ? input.pick_list_ids : []).map(String).filter((id) => /^[0-9a-f-]{36}$/i.test(id)).slice(0, 1000);
  const values: Record<string, { net: number; order: string }> = {};
  if (!ids.length) return { values };
  const rows = (await query(`SELECT id, medusa_order_id FROM pick_lists WHERE id = ANY($1::uuid[]) AND medusa_order_id IS NOT NULL`, [ids])).rows as { id: string; medusa_order_id: string }[];
  const worth = await getOrderValues(rows.map((row) => row.medusa_order_id));
  for (const row of rows) {
    const value = worth[row.medusa_order_id];
    if (value) values[row.id] = { net: Math.max(0, value.net - (value.gross ? value.refunded * (value.net / value.gross) : 0)), order: rootMedusaOrderId(row.medusa_order_id) };
  }
  return { values };
}

export async function orderCards(input: { pick_list_ids?: unknown }): Promise<{ cards: Record<string, OrderCard> }> {
  const ids = (Array.isArray(input.pick_list_ids) ? input.pick_list_ids : []).map(String).filter((id) => /^[0-9a-f-]{36}$/i.test(id)).slice(0, 1000);
  const cards: Record<string, OrderCard> = {};
  if (!ids.length) return { cards };
  const [lines, flags] = await Promise.all([
    query(
      `SELECT pli.pick_list_id, pli.product_sku, pli.item_title, pli.quantity_required, wp.thumbnail
         FROM pick_list_items pli
         LEFT JOIN LATERAL (SELECT COALESCE(NULLIF(variant_thumbnail, ''), NULLIF(product_thumbnail, '')) AS thumbnail
                              FROM wms_products WHERE upper(variant_sku) = upper(pli.product_sku) LIMIT 1) wp ON true
        WHERE pli.pick_list_id = ANY($1::uuid[]) AND COALESCE(pli.is_archived, false) = false
          AND pli.quantity_required > 0 AND pli.product_sku NOT ILIKE '%SAMPLE%'
        ORDER BY pli.pick_list_id, pli.line_number`,
      [ids],
    ),
    query(
      `SELECT DISTINCT ON (pick_list_id) pick_list_id, note_text FROM pick_list_notes
        WHERE pick_list_id = ANY($1::uuid[]) AND is_flagged AND resolved_at IS NULL
        ORDER BY pick_list_id, created_at DESC`,
      [ids],
    ),
  ]);
  const card = (id: string) => (cards[id] ||= { flag: '', items: [] });
  for (const row of lines.rows as any[]) {
    card(row.pick_list_id).items.push({ sku: row.product_sku || '', title: row.item_title || '', qty: Number(row.quantity_required) || 0, thumbnail: row.thumbnail || null });
  }
  for (const row of flags.rows as any[]) card(row.pick_list_id).flag = String(row.note_text || 'Flagged').slice(0, 200);
  return { cards };
}

/** Quoted, and a leading = + - @ is made plain text so a spreadsheet does not run it as a formula. */
export function csvCell(value: unknown): string {
  let text = String(value ?? '');
  if (typeof value !== 'number' && /^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\r\n]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}

export function tripCsv(trip: Pick<Trip, 'stops'>): string {
  const head = ['Drop', 'Arrive', 'Order', 'Customer', 'Phone', 'Email', 'Address', 'Postcode', 'Items', 'Pieces', 'Weight kg', 'Ready', 'Miles from last', 'Drive minutes', 'Unload minutes'];
  const rows = trip.stops.map((stop) => [
    stop.drop, stop.arrive, stop.pickListNumber, stop.customerName, stop.phone.replace(/^(0\d{4})(\d{6})$/, '$1 $2'), stop.email, stop.address, stop.postcode,
    stop.items.join('; '), stop.pieces, stop.weightKg, stop.ready ? 'Yes' : stop.waitingOn.join('; ') || 'No', stop.miles, stop.driveMinutes, stop.unloadMinutes,
  ]);
  // The byte order mark makes Excel read it as UTF-8.
  return `﻿${[head, ...rows].map((row) => row.map(csvCell).join(',')).join('\r\n')}\r\n`;
}

let ready: Promise<unknown> | null = null;

function ensureTripSends(): Promise<unknown> {
  if (!ready) {
    ready = query(`CREATE TABLE IF NOT EXISTS van_trip_sends (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      recipient TEXT NOT NULL,
      subject TEXT NOT NULL,
      csv TEXT NOT NULL,
      pick_list_ids UUID[] NOT NULL DEFAULT '{}',
      sent_by TEXT,
      sent_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`).catch((error) => {
      ready = null;
      throw error;
    });
  }
  return ready;
}

/** Emails the route as a CSV to the address typed in, and keeps what was sent and who sent it. */
export async function emailTrip(input: { to?: unknown; destination?: unknown; pick_list_ids?: unknown; day_hours?: unknown; end?: unknown }, sentBy: string): Promise<{ to: string; stops: number }> {
  const to = String(input.to ?? '').trim();
  if (!/^[^@\s,;<>]+@[^@\s,;<>]+\.[^@\s,;<>]+$/.test(to) || to.length > 200) throw new VanRouteError(400, 'Type one email address.');
  const key = String(process.env.RESEND_API_KEY || '').trim();
  if (!key) throw new VanRouteError(503, 'The warehouse has no RESEND_API_KEY, so it cannot send email. Use Download CSV.');
  const from = String(process.env.VAN_EMAIL_FROM || process.env.RESEND_FROM_CONTACT || process.env.SGK_EMAIL_FROM || '').trim();
  if (!from) throw new VanRouteError(503, 'No sender is set. Add VAN_EMAIL_FROM to the warehouse service, or use Download CSV.');
  await ensureTripSends();
  const trip = await planTrip(input, true);
  const destination = String(input.destination ?? '').replace(/[\r\n]+/g, ' ').trim().slice(0, 60);
  const subject = `Delivery route${destination ? ` to ${destination}` : ''}: ${trip.stops.length} ${trip.stops.length === 1 ? 'drop' : 'drops'}`;
  const text = [
    `Delivery route${destination ? ` to ${destination}` : ''}. The list is attached.`,
    '',
    `${trip.stops.length} drops, ${trip.totals.miles} miles, not counting the drive back.`,
    `Total time ${formatDuration(trip.totals.totalMinutes)}: ${formatDuration(trip.totals.driveMinutes)} driving, ${formatDuration(trip.totals.unloadMinutes)} unloading, ${formatDuration(trip.totals.breakMinutes)} break.`,
    `Arrival times assume leaving at ${trip.totals.startTime}.${trip.estimated ? ' Drive times are estimates.' : ''}`,
    ...(trip.warnings.length ? ['', ...trip.warnings] : []),
  ].join('\n');
  const csv = tripCsv(trip);
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from, to: [to], subject, text, attachments: [{ filename: 'delivery-route.csv', content: Buffer.from(csv, 'utf8').toString('base64') }] }),
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) throw new VanRouteError(502, `The email could not be sent (${response.status}): ${(await response.text()).slice(0, 200)}`);
  await query(
    `INSERT INTO van_trip_sends (recipient, subject, csv, pick_list_ids, sent_by) VALUES ($1, $2, $3, $4::uuid[], $5)`,
    [to, subject, csv, trip.stops.map((stop) => stop.pickListId), sentBy],
  ).catch((error) => console.warn('Route email sent but not recorded:', error instanceof Error ? error.message : error));
  return { to, stops: trip.stops.length };
}
