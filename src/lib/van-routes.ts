/**
 * Van routes: our own deliveries on a hired Luton, planned a day at a time. See VAN-ROUTES.md.
 *
 * A route is one van on one date. A stop is one order (pick list) on a route, or a loose load with its own address.
 * Every change is recorded with a copy of the routes as they were, so it can be undone.
 * Calls and emails telling the customer the date are kept apart from the plan, so undoing a move never loses them.
 */
import { getPool, query } from '../db/index.js';
import { ensureDeliveryServiceColumns } from './delivery-services.js';
import { cleanPostcode, driveFactor, driveMatrix, ensureDriveTimeTables, estimateDrive, geocodePostcodes, type DriveMatrix, type DriveSource, type Place } from './drive-times.js';
import { recordPickListEvents } from './pick-list-events.js';
import {
  HEAVY_KG, LUTON, addLoads, bestOrder, clockTime, fitInVan, loadOf, parseClock, planRoutes, quoteInsertion, routeTiming, unloadMinutes,
  type Fit, type Load, type LoadItem, type PlanRoute, type PlanStop, type Quote, type Shift, type VanSpec,
} from './van-planner.js';
import { WAREHOUSE_COLLECTION } from './warehouse-address.js';

/** A database connection inside a transaction. */
type PoolClient = { query: (text: string, params?: any[]) => Promise<{ rows: any[] }> };

export class VanRouteError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
/** Orders that have not left yet and could still go on a van. */
const OPEN_STATUSES = ['PENDING', 'IN_PROGRESS', 'PICKED', 'PACKING', 'PACKED'];
/** Mamhilad Park Estate, used only when the postcode lookup cannot be reached. */
const DEPOT_FALLBACK: Place = { lat: 51.7286, lng: -3.0027 };

let ready: Promise<void> | null = null;

export function ensureVanRoutes(): Promise<void> {
  if (!ready) {
    ready = (async () => {
      await ensureDeliveryServiceColumns();
      await ensureDriveTimeTables();
      await query(`CREATE TABLE IF NOT EXISTS van_routes (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        route_date DATE NOT NULL,
        name TEXT NOT NULL,
        driver_name TEXT,
        driver_phone TEXT,
        status VARCHAR(20) NOT NULL DEFAULT 'PLANNED',
        start_time VARCHAR(5) NOT NULL DEFAULT '08:00',
        shift_minutes INTEGER NOT NULL DEFAULT 480,
        break_minutes INTEGER NOT NULL DEFAULT 30,
        load_length_mm INTEGER NOT NULL DEFAULT ${LUTON.lengthMm},
        load_width_mm INTEGER NOT NULL DEFAULT ${LUTON.widthMm},
        load_height_mm INTEGER NOT NULL DEFAULT ${LUTON.heightMm},
        payload_kg INTEGER NOT NULL DEFAULT ${LUTON.payloadKg},
        notes TEXT,
        created_by TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`);
      await query(`CREATE INDEX IF NOT EXISTS van_routes_date_idx ON van_routes (route_date)`);
      await query(`CREATE TABLE IF NOT EXISTS van_route_stops (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        route_id UUID NOT NULL REFERENCES van_routes(id) ON DELETE CASCADE,
        position INTEGER NOT NULL DEFAULT 0,
        pick_list_id UUID,
        custom JSONB,
        unload_minutes INTEGER,
        notes TEXT,
        added_by TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`);
      await query(`CREATE UNIQUE INDEX IF NOT EXISTS van_route_stops_order_idx ON van_route_stops (pick_list_id) WHERE pick_list_id IS NOT NULL`);
      await query(`CREATE INDEX IF NOT EXISTS van_route_stops_route_idx ON van_route_stops (route_id, position)`);
      await query(`CREATE TABLE IF NOT EXISTS van_stop_contacts (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        stop_id UUID NOT NULL,
        pick_list_id UUID,
        method VARCHAR(10) NOT NULL,
        outcome VARCHAR(20) NOT NULL,
        told_date DATE,
        note TEXT,
        by_name TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`);
      await query(`CREATE INDEX IF NOT EXISTS van_stop_contacts_stop_idx ON van_stop_contacts (stop_id, created_at)`);
      await query(`CREATE TABLE IF NOT EXISTS van_plan_changes (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        seq BIGSERIAL,
        actor TEXT,
        summary TEXT NOT NULL,
        route_ids UUID[] NOT NULL DEFAULT '{}',
        before JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        undone_at TIMESTAMPTZ,
        undone_by TEXT
      )`);
    })().catch((error) => {
      ready = null;
      throw error;
    });
  }
  return ready;
}

// ---------------------------------------------------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------------------------------------------------

export interface StopItem {
  sku: string;
  title: string;
  qty: number;
  weightKg: number | null;
  heavy: boolean;
  sizeKnown: boolean;
}

export interface ContactEntry {
  id: string;
  method: 'call' | 'email';
  outcome: 'told' | 'confirmed' | 'no_answer' | 'cannot_do';
  toldDate: string | null;
  note: string;
  by: string;
  at: string;
}

export interface StopContact {
  /** not_told: nobody has given the customer a date. told / confirmed: they have this route's date. retell: they were given a different date. */
  status: 'not_told' | 'told' | 'confirmed' | 'retell';
  toldDate: string | null;
  log: ContactEntry[];
}

/** What is known about a delivery whether or not it is on a van yet. */
interface Drop {
  pickListId: string | null;
  pickListNumber: string;
  orderStatus: string | null;
  customerName: string;
  email: string;
  phone: string;
  addressLines: string[];
  postcode: string;
  roomOfChoice: boolean;
  items: StopItem[];
  load: Load;
  ranges: string[];
  bookedWith: string | null;
}

export interface StopView extends Drop {
  id: string;
  routeId: string;
  position: number;
  kind: 'order' | 'custom';
  located: boolean;
  unloadMinutes: number;
  unloadMinutesSet: boolean;
  notes: string;
  warnings: string[];
  contact: StopContact;
  timing: { driveMinutes: number; km: number; arrive: string; depart: string; breakAfter: boolean } | null;
}

export interface RouteView {
  id: string;
  date: string;
  name: string;
  driverName: string;
  driverPhone: string;
  status: 'PLANNED' | 'LOCKED' | 'DONE';
  startTime: string;
  shiftMinutes: number;
  breakMinutes: number;
  van: VanSpec;
  notes: string;
  stops: StopView[];
  load: Load;
  fit: Fit;
  totals: {
    stops: number;
    workMinutes: number;
    driveMinutes: number;
    unloadMinutes: number;
    breakMinutes: number;
    km: number;
    finish: string;
    overMinutes: number;
    spareMinutes: number;
    notTold: number;
  };
  warnings: string[];
  driveSource: DriveSource;
  driveNote: string | null;
}

export interface Candidate extends Drop {
  pickListId: string;
  located: boolean;
  /** Essentials, Plan Files or a tall Fern unit: the things the van is hired for. */
  suggested: boolean;
  unloadMinutes: number;
  createdAt: string | null;
  /** Minutes from the warehouse, one way. Null when the postcode cannot be found. */
  driveFromWarehouseMinutes: number | null;
}

function text(value: unknown): string {
  return value == null ? '' : String(value).trim();
}

function isoDate(value: unknown): string {
  if (value instanceof Date) {
    return `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, '0')}-${String(value.getDate()).padStart(2, '0')}`;
  }
  return text(value).slice(0, 10);
}

function addressLines(address: Record<string, unknown>): string[] {
  return [address.company, address.address_1, address.address_2, address.city, address.province]
    .map(text)
    .filter(Boolean);
}

function rangesOf(items: { title: string; handle: string; heightMm: number | null }[]): string[] {
  const ranges = new Set<string>();
  for (const item of items) {
    const name = `${item.title} ${item.handle}`.toLowerCase();
    if (name.includes('essentials')) ranges.add('Essentials');
    if (/plan[- ]?(file|chest)/.test(name)) ranges.add('Plan Files');
    if (name.includes('fern') && ((item.heightMm ?? 0) >= 1500 || /locker|maxi/.test(name))) ranges.add('Tall Fern');
  }
  return [...ranges];
}

async function dropsForOrders(pickListIds: string[]): Promise<Map<string, Drop & { createdAt: string | null }>> {
  const drops = new Map<string, Drop & { createdAt: string | null }>();
  if (!pickListIds.length) return drops;
  const orders = await query(
    `SELECT pl.id, pl.pick_list_number, pl.status, pl.customer_name, pl.customer_email, pl.shipping_address, pl.created_at,
            COALESCE(pl.room_of_choice, false) AS room_of_choice,
            (SELECT cb.courier FROM collection_bookings cb
              WHERE cb.pick_list_id = pl.id AND cb.status <> 'cancelled' AND COALESCE(cb.direction, 'outbound') <> 'return' LIMIT 1) AS booked_with
       FROM pick_lists pl WHERE pl.id = ANY($1::uuid[])`,
    [pickListIds],
  );
  const lines = await query(
    `SELECT pli.pick_list_id, pli.product_sku, pli.item_title, pli.quantity_required,
            wp.product_title, wp.variant_title, wp.product_handle, wp.grams, wp.width_mm, wp.depth_mm, wp.height_mm
       FROM pick_list_items pli
       LEFT JOIN LATERAL (
         SELECT p.product_title, p.variant_title, p.product_handle,
                COALESCE(p.variant_weight_grams, p.weight_grams) AS grams,
                COALESCE(p.variant_width_mm, p.width_mm) AS width_mm,
                COALESCE(p.variant_depth_mm, p.depth_mm) AS depth_mm,
                COALESCE(p.variant_height_mm, p.height_mm) AS height_mm
           FROM wms_products p WHERE upper(p.variant_sku) = upper(pli.product_sku) LIMIT 1
       ) wp ON true
      WHERE pli.pick_list_id = ANY($1::uuid[]) AND COALESCE(pli.is_archived, false) = false
      ORDER BY pli.pick_list_id, pli.line_number`,
    [pickListIds],
  );
  const byOrder = new Map<string, any[]>();
  for (const line of lines.rows as any[]) {
    if (!byOrder.has(line.pick_list_id)) byOrder.set(line.pick_list_id, []);
    byOrder.get(line.pick_list_id)!.push(line);
  }
  for (const row of orders.rows as any[]) {
    const address = (row.shipping_address && typeof row.shipping_address === 'object' ? row.shipping_address : {}) as Record<string, unknown>;
    const rows = byOrder.get(row.id) || [];
    const loadItems: LoadItem[] = [];
    const items: StopItem[] = [];
    const forRanges: { title: string; handle: string; heightMm: number | null }[] = [];
    for (const line of rows) {
      const weightKg = Number(line.grams) > 0 ? Number(line.grams) / 1000 : null;
      const size = [line.width_mm, line.depth_mm, line.height_mm].map((value) => (Number(value) > 0 ? Number(value) : null));
      const title = text(line.item_title) || [text(line.product_title), text(line.variant_title)].filter(Boolean).join(' - ') || text(line.product_sku);
      const qty = Number(line.quantity_required) || 0;
      loadItems.push({ title, sku: line.product_sku, qty, weightKg, widthMm: size[0], depthMm: size[1], heightMm: size[2] });
      const sizeKnown = weightKg != null && size.every((value) => value != null);
      items.push({ sku: text(line.product_sku), title, qty, weightKg, heavy: weightKg == null || weightKg >= HEAVY_KG, sizeKnown });
      forRanges.push({ title: `${title} ${text(line.product_title)}`, handle: text(line.product_handle), heightMm: size[2] });
    }
    drops.set(row.id, {
      pickListId: row.id,
      pickListNumber: text(row.pick_list_number),
      orderStatus: text(row.status),
      customerName: text(row.customer_name) || [text(address.first_name), text(address.last_name)].filter(Boolean).join(' '),
      email: text(row.customer_email),
      phone: text(address.phone),
      addressLines: addressLines(address),
      postcode: cleanPostcode(address.postal_code) || text(address.postal_code).toUpperCase(),
      roomOfChoice: Boolean(row.room_of_choice),
      items,
      load: loadOf(loadItems),
      ranges: rangesOf(forRanges),
      bookedWith: row.booked_with ? text(row.booked_with) : null,
      createdAt: row.created_at ? new Date(row.created_at).toISOString() : null,
    });
  }
  return drops;
}

export interface CustomStopInput {
  name?: unknown;
  phone?: unknown;
  email?: unknown;
  address?: unknown;
  postcode?: unknown;
  items?: unknown;
}

/** A loose load checked and tidied for storing. */
export function cleanCustomStop(input: CustomStopInput): Record<string, unknown> {
  const postcode = cleanPostcode(input.postcode);
  if (!postcode) throw new VanRouteError(400, 'A loose load needs a full UK postcode.');
  const name = text(input.name);
  if (!name) throw new VanRouteError(400, 'A loose load needs a name: who or where it is going.');
  const rawItems = Array.isArray(input.items) ? input.items : [];
  const items = rawItems.map((raw: any) => ({
    title: text(raw?.title) || 'Item',
    sku: text(raw?.sku) || null,
    qty: Math.max(1, Math.round(Number(raw?.qty) || 1)),
    weight_kg: Number(raw?.weight_kg) > 0 ? Number(raw.weight_kg) : null,
    width_mm: Number(raw?.width_mm) > 0 ? Math.round(Number(raw.width_mm)) : null,
    depth_mm: Number(raw?.depth_mm) > 0 ? Math.round(Number(raw.depth_mm)) : null,
    height_mm: Number(raw?.height_mm) > 0 ? Math.round(Number(raw.height_mm)) : null,
  }));
  if (!items.length) throw new VanRouteError(400, 'A loose load needs at least one item.');
  const address = Array.isArray(input.address) ? input.address.map(text).filter(Boolean) : text(input.address).split(/\n|,/).map((line) => line.trim()).filter(Boolean);
  return { name, phone: text(input.phone), email: text(input.email), address, postcode, items };
}

function dropForCustom(custom: any): Drop {
  const rawItems: any[] = Array.isArray(custom?.items) ? custom.items : [];
  const loadItems: LoadItem[] = rawItems.map((item) => ({
    title: text(item.title), sku: item.sku, qty: Number(item.qty) || 1,
    weightKg: item.weight_kg ?? null, widthMm: item.width_mm ?? null, depthMm: item.depth_mm ?? null, heightMm: item.height_mm ?? null,
  }));
  return {
    pickListId: null,
    pickListNumber: '',
    orderStatus: null,
    customerName: text(custom?.name),
    email: text(custom?.email),
    phone: text(custom?.phone),
    addressLines: Array.isArray(custom?.address) ? custom.address.map(text) : [],
    postcode: text(custom?.postcode),
    roomOfChoice: false,
    items: loadItems.map((item) => ({
      sku: text(item.sku), title: item.title, qty: item.qty, weightKg: item.weightKg,
      heavy: item.weightKg == null || item.weightKg >= HEAVY_KG,
      sizeKnown: item.weightKg != null && item.widthMm != null && item.depthMm != null && item.heightMm != null,
    })),
    load: loadOf(loadItems),
    ranges: [],
    bookedWith: null,
  };
}

async function depotPlace(): Promise<Place> {
  const postcode = cleanPostcode(process.env.VAN_DEPOT_POSTCODE) || WAREHOUSE_COLLECTION.postcode;
  const found = await geocodePostcodes([postcode]);
  return found.get(cleanPostcode(postcode)) || DEPOT_FALLBACK;
}

function vanOf(row: any): VanSpec {
  return { lengthMm: Number(row.load_length_mm), widthMm: Number(row.load_width_mm), heightMm: Number(row.load_height_mm), payloadKg: Number(row.payload_kg) };
}

function shiftOf(row: any): Shift {
  return { startMinutes: parseClock(row.start_time) ?? 480, shiftMinutes: Number(row.shift_minutes), breakMinutes: Number(row.break_minutes) };
}

async function contactsFor(stopIds: string[]): Promise<Map<string, ContactEntry[]>> {
  const map = new Map<string, ContactEntry[]>();
  if (!stopIds.length) return map;
  const result = await query(
    `SELECT id, stop_id, method, outcome, told_date, note, by_name, created_at FROM van_stop_contacts WHERE stop_id = ANY($1::uuid[]) ORDER BY created_at`,
    [stopIds],
  );
  for (const row of result.rows as any[]) {
    if (!map.has(row.stop_id)) map.set(row.stop_id, []);
    map.get(row.stop_id)!.push({
      id: row.id, method: row.method, outcome: row.outcome, toldDate: row.told_date ? isoDate(row.told_date) : null,
      note: text(row.note), by: text(row.by_name), at: new Date(row.created_at).toISOString(),
    });
  }
  return map;
}

function contactState(log: ContactEntry[], routeDate: string): StopContact {
  const told = [...log].reverse().find((entry) => entry.outcome === 'told' || entry.outcome === 'confirmed');
  if (!told) return { status: 'not_told', toldDate: null, log };
  if (told.toldDate !== routeDate) return { status: 'retell', toldDate: told.toldDate, log };
  return { status: told.outcome === 'confirmed' ? 'confirmed' : 'told', toldDate: told.toldDate, log };
}

/** Routes with their stops, loads, times and warnings. With no ids: every route in the date range. */
export async function loadRoutes(filter: { ids?: string[]; from?: string; to?: string } = {}): Promise<RouteView[]> {
  await ensureVanRoutes();
  const where: string[] = [];
  const params: unknown[] = [];
  if (filter.ids) { params.push(filter.ids); where.push(`id = ANY($${params.length}::uuid[])`); }
  if (filter.from) { params.push(filter.from); where.push(`route_date >= $${params.length}::date`); }
  if (filter.to) { params.push(filter.to); where.push(`route_date <= $${params.length}::date`); }
  const routes = await query(
    `SELECT *, to_char(route_date, 'YYYY-MM-DD') AS date_text FROM van_routes ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY route_date, name, created_at`,
    params,
  );
  if (!routes.rows.length) return [];
  const routeIds = routes.rows.map((row: any) => row.id);
  const stops = await query(`SELECT * FROM van_route_stops WHERE route_id = ANY($1::uuid[]) ORDER BY route_id, position, created_at`, [routeIds]);
  const orderIds = [...new Set((stops.rows as any[]).map((row) => row.pick_list_id).filter(Boolean))] as string[];
  const [drops, contacts, depot] = await Promise.all([dropsForOrders(orderIds), contactsFor((stops.rows as any[]).map((row) => row.id)), depotPlace()]);
  const dropOf = (row: any): Drop => (row.pick_list_id ? drops.get(row.pick_list_id) : null) || (row.custom ? dropForCustom(row.custom) : {
    pickListId: row.pick_list_id, pickListNumber: '', orderStatus: 'MISSING', customerName: 'Order no longer exists', email: '', phone: '',
    addressLines: [], postcode: '', roomOfChoice: false, items: [], load: loadOf([]), ranges: [], bookedWith: null,
  });
  const allDrops = new Map<string, Drop>((stops.rows as any[]).map((row) => [row.id, dropOf(row)]));
  const places = await geocodePostcodes([...allDrops.values()].map((drop) => drop.postcode));

  const views: RouteView[] = [];
  for (const row of routes.rows as any[]) {
    const date = row.date_text as string;
    const van = vanOf(row);
    const shift = shiftOf(row);
    const mine = (stops.rows as any[]).filter((stop) => stop.route_id === row.id);
    const located = mine.filter((stop) => places.has(allDrops.get(stop.id)!.postcode));
    // Point 0 is the warehouse, then each stop that has a place on the map, in route order.
    const matrix: DriveMatrix = await driveMatrix([depot, ...located.map((stop) => places.get(allDrops.get(stop.id)!.postcode)!)]);
    const pointOf = new Map(located.map((stop, i) => [stop.id, i + 1]));
    const serviceOf = new Map<number, number>();
    const stopViews: StopView[] = mine.map((stop, i) => {
      const drop = allDrops.get(stop.id)!;
      const minutes = stop.unload_minutes != null ? Number(stop.unload_minutes) : unloadMinutes(drop.load, drop.roomOfChoice);
      const point = pointOf.get(stop.id);
      if (point) serviceOf.set(point, minutes);
      const contact = contactState(contacts.get(stop.id) || [], date);
      const warnings: string[] = [];
      if (!point) warnings.push(drop.postcode ? `Postcode ${drop.postcode} could not be found, so this stop has no drive time` : 'No postcode, so this stop has no drive time');
      if (drop.orderStatus === 'DISPATCHED') warnings.push('This order is already marked shipped');
      if (drop.orderStatus === 'CANCELLED') warnings.push('This order has been cancelled');
      if (drop.orderStatus === 'AWAITING_STOCK') warnings.push('This order is waiting for stock');
      if (drop.orderStatus === 'MISSING') warnings.push('This order no longer exists');
      if (drop.bookedWith) warnings.push(`This order is also booked with ${drop.bookedWith}`);
      if (drop.load.unknownPieces) warnings.push(`${drop.load.unknownPieces} item${drop.load.unknownPieces === 1 ? ' has' : 's have'} no weight or size on file, so a heavy item was assumed`);
      if (contact.status === 'retell') warnings.push(`Customer was told ${contact.toldDate}, and this van now runs on ${date}`);
      return {
        ...drop,
        id: stop.id,
        routeId: row.id,
        position: i,
        kind: stop.pick_list_id ? 'order' : 'custom',
        located: Boolean(point),
        unloadMinutes: minutes,
        unloadMinutesSet: stop.unload_minutes != null,
        notes: text(stop.notes),
        warnings,
        contact,
        timing: null,
      };
    });
    const order = located.map((stop) => pointOf.get(stop.id)!);
    const drive = (a: number, b: number) => matrix.minutes[a][b];
    const timing = routeTiming(order, (point) => serviceOf.get(point) ?? 0, drive, shift);
    let km = 0;
    let at = 0;
    timing.stops.forEach((entry, i) => {
      const view = stopViews.find((stop) => stop.id === located[i].id)!;
      const legKm = matrix.km[at][entry.point];
      km += legKm;
      at = entry.point;
      view.timing = { driveMinutes: Math.round(entry.driveMinutes), km: Math.round(legKm), arrive: clockTime(entry.arrive), depart: clockTime(entry.depart), breakAfter: entry.breakAfter };
    });
    if (order.length) km += matrix.km[at][0];
    const load = addLoads(stopViews.map((stop) => stop.load));
    const fit = fitInVan(van, load);
    const warnings = [...fit.reasons];
    if (timing.overMinutes > 0) warnings.push(`The day is ${Math.round(timing.overMinutes)} minutes over its ${Math.round(shift.shiftMinutes / 60 * 10) / 10} hours of driving and unloading`);
    const notTold = stopViews.filter((stop) => stop.contact.status === 'not_told' || stop.contact.status === 'retell').length;
    views.push({
      id: row.id,
      date,
      name: text(row.name),
      driverName: text(row.driver_name),
      driverPhone: text(row.driver_phone),
      status: row.status,
      startTime: text(row.start_time),
      shiftMinutes: shift.shiftMinutes,
      breakMinutes: shift.breakMinutes,
      van,
      notes: text(row.notes),
      stops: stopViews,
      load,
      fit,
      totals: {
        stops: stopViews.length,
        workMinutes: Math.round(timing.workMinutes),
        driveMinutes: Math.round(timing.driveMinutes),
        unloadMinutes: Math.round(timing.unloadMinutes),
        breakMinutes: timing.breakMinutes,
        km: Math.round(km),
        finish: clockTime(timing.finish),
        overMinutes: Math.round(timing.overMinutes),
        spareMinutes: Math.round(timing.spareMinutes),
        notTold,
      },
      warnings,
      driveSource: matrix.source,
      driveNote: matrix.note,
    });
  }
  return views;
}

export async function loadRoute(id: string): Promise<RouteView> {
  if (!UUID.test(id)) throw new VanRouteError(404, 'No such route.');
  const [route] = await loadRoutes({ ids: [id] });
  if (!route) throw new VanRouteError(404, 'No such route.');
  return route;
}

/** Orders that have not left, are not booked with a carrier and are not on a van. */
export async function loadCandidates(filter: { all?: boolean; pickListIds?: string[] } = {}): Promise<Candidate[]> {
  await ensureVanRoutes();
  const params: unknown[] = [OPEN_STATUSES];
  let only = '';
  if (filter.pickListIds) { params.push(filter.pickListIds); only = `AND pl.id = ANY($${params.length}::uuid[])`; }
  const found = await query(
    `SELECT pl.id FROM pick_lists pl
      WHERE pl.status = ANY($1::text[])
        AND COALESCE(pl.is_return, false) = false
        ${only}
        AND NOT EXISTS (SELECT 1 FROM collection_bookings cb WHERE cb.pick_list_id = pl.id AND cb.status <> 'cancelled' AND COALESCE(cb.direction, 'outbound') <> 'return')
        AND NOT EXISTS (SELECT 1 FROM van_route_stops s WHERE s.pick_list_id = pl.id)
      ORDER BY pl.created_at`,
    params,
  );
  const drops = await dropsForOrders((found.rows as any[]).map((row) => row.id));
  let list = [...drops.values()].filter((drop) => drop.items.length > 0);
  if (!filter.all && !filter.pickListIds) list = list.filter((drop) => drop.ranges.length > 0);
  const [places, depot] = await Promise.all([geocodePostcodes(list.map((drop) => drop.postcode)), depotPlace()]);
  const located = list.filter((drop) => places.has(drop.postcode));
  // Estimates only here: this list can be long, and a road time is fetched once an order is tried on a van.
  const minutes = new Map<string, number>();
  if (located.length) {
    for (const drop of located) minutes.set(drop.pickListId!, Math.round((estimateDrive(depot, places.get(drop.postcode)!).seconds / 60) * driveFactor()));
  }
  return list.map((drop) => ({
    ...drop,
    pickListId: drop.pickListId!,
    located: places.has(drop.postcode),
    suggested: drop.ranges.length > 0,
    unloadMinutes: unloadMinutes(drop.load, drop.roomOfChoice),
    driveFromWarehouseMinutes: minutes.get(drop.pickListId!) ?? null,
  }));
}

// ---------------------------------------------------------------------------------------------------------------------
// Changing, with undo
// ---------------------------------------------------------------------------------------------------------------------

async function snapshot(client: PoolClient, routeIds: string[]): Promise<Record<string, unknown>> {
  const before: Record<string, unknown> = Object.fromEntries(routeIds.map((id) => [id, null]));
  if (!routeIds.length) return before;
  const result = await client.query(
    `SELECT r.id, to_jsonb(r) AS route,
            COALESCE((SELECT jsonb_agg(to_jsonb(s) ORDER BY s.position) FROM van_route_stops s WHERE s.route_id = r.id), '[]'::jsonb) AS stops
       FROM van_routes r WHERE r.id = ANY($1::uuid[])`,
    [routeIds],
  );
  for (const row of result.rows as any[]) before[row.id] = { route: row.route, stops: row.stops };
  return before;
}

export interface ChangeResult {
  changeId: string;
  summary: string;
}

/**
 * Runs a change to the plan in one transaction and records how the routes looked before it.
 * `work` may return ids of routes it created; undoing the change removes them.
 */
async function change(actor: string, summary: string, routeIds: string[], work: (client: PoolClient) => Promise<{ created?: string[]; summary?: string } | void>): Promise<ChangeResult> {
  await ensureVanRoutes();
  const ids = [...new Set(routeIds)];
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    // One plan change at a time, so two callers cannot build on the same picture.
    await client.query(`SELECT pg_advisory_xact_lock(820417)`);
    const before = await snapshot(client, ids);
    const result = (await work(client)) || {};
    for (const id of result.created || []) before[id] = null;
    const all = Object.keys(before);
    const text = result.summary || summary;
    const saved = await client.query(
      `INSERT INTO van_plan_changes (actor, summary, route_ids, before) VALUES ($1, $2, $3::uuid[], $4::jsonb) RETURNING id`,
      [actor, text, all, JSON.stringify(before)],
    );
    await client.query(`UPDATE van_routes SET updated_at = NOW() WHERE id = ANY($1::uuid[])`, [all]);
    await client.query('COMMIT');
    return { changeId: saved.rows[0].id, summary: text };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    if ((error as any)?.code === '23505') throw new VanRouteError(409, 'One of those orders is already on a van.');
    throw error;
  } finally {
    client.release();
  }
}

async function routeRow(client: PoolClient, id: string, opts: { forEdit?: boolean } = {}): Promise<any> {
  if (!UUID.test(id)) throw new VanRouteError(404, 'No such route.');
  const result = await client.query(`SELECT *, to_char(route_date, 'YYYY-MM-DD') AS date_text FROM van_routes WHERE id = $1`, [id]);
  const row = result.rows[0];
  if (!row) throw new VanRouteError(404, 'No such route.');
  if (opts.forEdit && row.status !== 'PLANNED') {
    throw new VanRouteError(409, `${row.name} on ${row.date_text} is ${row.status === 'DONE' ? 'finished' : 'locked'}. Unlock it before changing its stops.`);
  }
  return row;
}

async function renumber(client: PoolClient, routeId: string): Promise<void> {
  await client.query(
    `UPDATE van_route_stops s SET position = ranked.n
       FROM (SELECT id, ROW_NUMBER() OVER (ORDER BY position, created_at) - 1 AS n FROM van_route_stops WHERE route_id = $1) ranked
      WHERE s.id = ranked.id`,
    [routeId],
  );
}

async function setOrder(client: PoolClient, routeId: string, stopIds: string[]): Promise<void> {
  await client.query(
    `UPDATE van_route_stops s SET position = o.n - 1
       FROM unnest($2::uuid[]) WITH ORDINALITY AS o(id, n) WHERE s.id = o.id AND s.route_id = $1`,
    [routeId, stopIds],
  );
  await renumber(client, routeId);
}

function longDate(date: string): string {
  const [y, m, d] = date.split('-').map(Number);
  return new Intl.DateTimeFormat('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' }).format(new Date(Date.UTC(y, m - 1, d)));
}

export interface RouteInput {
  date?: unknown;
  name?: unknown;
  driver_name?: unknown;
  driver_phone?: unknown;
  start_time?: unknown;
  shift_minutes?: unknown;
  break_minutes?: unknown;
  load_length_mm?: unknown;
  load_width_mm?: unknown;
  load_height_mm?: unknown;
  payload_kg?: unknown;
  notes?: unknown;
}

function routeFields(input: RouteInput): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  if (input.date !== undefined) {
    const date = text(input.date);
    if (!DATE.test(date) || Number.isNaN(Date.parse(date))) throw new VanRouteError(400, 'The date must be YYYY-MM-DD.');
    fields.route_date = date;
  }
  if (input.name !== undefined) {
    if (!text(input.name)) throw new VanRouteError(400, 'The van needs a name.');
    fields.name = text(input.name).slice(0, 80);
  }
  if (input.driver_name !== undefined) fields.driver_name = text(input.driver_name) || null;
  if (input.driver_phone !== undefined) fields.driver_phone = text(input.driver_phone) || null;
  if (input.notes !== undefined) fields.notes = text(input.notes) || null;
  if (input.start_time !== undefined) {
    const minutes = parseClock(input.start_time);
    if (minutes == null) throw new VanRouteError(400, 'The start time must be HH:MM.');
    fields.start_time = clockTime(minutes);
  }
  const whole = (key: keyof RouteInput, column: string, min: number, max: number, what: string) => {
    if (input[key] === undefined) return;
    const value = Math.round(Number(input[key]));
    if (!Number.isFinite(value) || value < min || value > max) throw new VanRouteError(400, `${what} must be between ${min} and ${max}.`);
    fields[column] = value;
  };
  whole('shift_minutes', 'shift_minutes', 60, 900, 'The working day in minutes');
  whole('break_minutes', 'break_minutes', 0, 120, 'The break in minutes');
  whole('load_length_mm', 'load_length_mm', 1000, 8000, 'The load length in mm');
  whole('load_width_mm', 'load_width_mm', 1000, 3000, 'The load width in mm');
  whole('load_height_mm', 'load_height_mm', 1000, 3500, 'The load height in mm');
  whole('payload_kg', 'payload_kg', 100, 5000, 'The payload in kg');
  return fields;
}

export async function createRoute(input: RouteInput, actor: string): Promise<ChangeResult & { routeId: string }> {
  const fields = routeFields(input);
  if (!fields.route_date) throw new VanRouteError(400, 'A route needs a date (YYYY-MM-DD).');
  let routeId = '';
  const result = await change(actor, 'Added a van', [], async (client) => {
    if (!fields.name) {
      const count = await client.query(`SELECT COUNT(*)::int AS n FROM van_routes WHERE route_date = $1::date`, [fields.route_date]);
      fields.name = `Luton ${count.rows[0].n + 1}`;
    }
    fields.created_by = actor;
    const columns = Object.keys(fields);
    const saved = await client.query(
      `INSERT INTO van_routes (${columns.join(', ')}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`,
      columns.map((column) => fields[column]),
    );
    routeId = saved.rows[0].id;
    return { created: [routeId], summary: `Added ${fields.name} for ${longDate(String(fields.route_date))}` };
  });
  return { ...result, routeId };
}

export async function updateRoute(id: string, input: RouteInput, actor: string): Promise<ChangeResult> {
  const fields = routeFields(input);
  const columns = Object.keys(fields);
  if (!columns.length) throw new VanRouteError(400, 'Nothing to change.');
  return change(actor, 'Changed a van', [id], async (client) => {
    const row = await routeRow(client, id);
    const movesDay = fields.route_date && fields.route_date !== row.date_text;
    const altersPlan = movesDay || ['start_time', 'shift_minutes', 'break_minutes', 'load_length_mm', 'load_width_mm', 'load_height_mm', 'payload_kg'].some((column) => column in fields);
    if (altersPlan && row.status !== 'PLANNED') throw new VanRouteError(409, `${row.name} is ${row.status === 'DONE' ? 'finished' : 'locked'}. Unlock it before changing its day, hours or van size.`);
    await client.query(
      `UPDATE van_routes SET ${columns.map((column, i) => `${column} = $${i + 2}`).join(', ')} WHERE id = $1`,
      [id, ...columns.map((column) => fields[column])],
    );
    return { summary: movesDay ? `Moved ${row.name} from ${longDate(row.date_text)} to ${longDate(String(fields.route_date))}` : `Changed ${fields.name || row.name} on ${longDate(row.date_text)}` };
  });
}

export async function setRouteStatus(id: string, status: 'PLANNED' | 'LOCKED' | 'DONE', actor: string): Promise<ChangeResult> {
  return change(actor, 'Changed a van', [id], async (client) => {
    const row = await routeRow(client, id);
    await client.query(`UPDATE van_routes SET status = $2 WHERE id = $1`, [id, status]);
    const word = status === 'LOCKED' ? 'Locked' : status === 'DONE' ? 'Finished' : 'Unlocked';
    return { summary: `${word} ${row.name} on ${longDate(row.date_text)}` };
  });
}

export async function deleteRoute(id: string, actor: string): Promise<ChangeResult> {
  let orders: string[] = [];
  let summary = '';
  const result = await change(actor, 'Removed a van', [id], async (client) => {
    const row = await routeRow(client, id, { forEdit: true });
    const stops = await client.query(`SELECT pick_list_id FROM van_route_stops WHERE route_id = $1 AND pick_list_id IS NOT NULL`, [id]);
    orders = (stops.rows as any[]).map((stop) => stop.pick_list_id);
    await client.query(`DELETE FROM van_routes WHERE id = $1`, [id]);
    summary = `Removed ${row.name} on ${longDate(row.date_text)}${orders.length ? ` and took its ${orders.length} order${orders.length === 1 ? '' : 's'} off the van` : ''}`;
    return { summary };
  });
  await noteOnOrders(orders, actor, 'Taken off the van plan');
  return result;
}

async function noteOnOrders(pickListIds: string[], actor: string, summary: string): Promise<void> {
  if (!pickListIds.length) return;
  await recordPickListEvents({ ids: pickListIds, actor, action: 'van', summary }).catch((error) => console.warn('Van route event not recorded:', error?.message || error));
}

/** Where each of these stops is best placed on its route, using road times. Stops with no place on the map go last. */
async function bestSequence(routeId: string): Promise<string[]> {
  const route = await loadRoute(routeId);
  return sequenceOf(route);
}

async function sequenceOf(route: RouteView): Promise<string[]> {
  const located = route.stops.filter((stop) => stop.located);
  const rest = route.stops.filter((stop) => !stop.located);
  if (located.length < 2) return [...located, ...rest].map((stop) => stop.id);
  const problem = await problemFor([route], []);
  const order = bestOrder(located.map((stop) => problem.pointOf.get(stop.id)!), problem.drive);
  return [...order.map((point) => problem.stopOf.get(point)!), ...rest.map((stop) => stop.id)];
}

export async function addStops(
  routeId: string,
  input: { pickListIds?: string[]; custom?: Record<string, unknown> | null; position?: number | null; notes?: string },
  actor: string,
): Promise<ChangeResult & { stopIds: string[] }> {
  const pickListIds = [...new Set((input.pickListIds || []).filter((id) => UUID.test(id)))];
  if (!pickListIds.length && !input.custom) throw new VanRouteError(400, 'Give pick_list_ids or a custom load to add.');
  const stopIds: string[] = [];
  let routeName = '';
  let routeDate = '';
  const result = await change(actor, 'Added to a van', [routeId], async (client) => {
    const row = await routeRow(client, routeId, { forEdit: true });
    routeName = row.name;
    routeDate = row.date_text;
    if (pickListIds.length) {
      const found = await client.query(
        `SELECT pl.id, pl.pick_list_number, pl.status,
                (SELECT r.name || ' on ' || to_char(r.route_date, 'YYYY-MM-DD') FROM van_route_stops s JOIN van_routes r ON r.id = s.route_id WHERE s.pick_list_id = pl.id LIMIT 1) AS on_van
           FROM pick_lists pl WHERE pl.id = ANY($1::uuid[])`,
        [pickListIds],
      );
      const rows = found.rows as any[];
      const missing = pickListIds.filter((id) => !rows.some((order) => order.id === id));
      if (missing.length) throw new VanRouteError(404, `No such order: ${missing.join(', ')}`);
      for (const order of rows) {
        if (order.on_van) throw new VanRouteError(409, `${order.pick_list_number} is already on ${order.on_van}. Move it instead.`);
        if (!OPEN_STATUSES.includes(order.status)) throw new VanRouteError(409, `${order.pick_list_number} is ${String(order.status).toLowerCase().replace(/_/g, ' ')}, so it cannot go on a van.`);
      }
    }
    const last = await client.query(`SELECT COALESCE(MAX(position), -1) + 1 AS next FROM van_route_stops WHERE route_id = $1`, [routeId]);
    let next = Number(last.rows[0].next);
    for (const id of pickListIds) {
      const saved = await client.query(
        `INSERT INTO van_route_stops (route_id, position, pick_list_id, notes, added_by) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
        [routeId, next, id, text(input.notes) || null, actor],
      );
      stopIds.push(saved.rows[0].id);
      next += 1;
    }
    if (input.custom) {
      const saved = await client.query(
        `INSERT INTO van_route_stops (route_id, position, custom, notes, added_by) VALUES ($1, $2, $3::jsonb, $4, $5) RETURNING id`,
        [routeId, next, JSON.stringify(input.custom), text(input.notes) || null, actor],
      );
      stopIds.push(saved.rows[0].id);
    }
    if (input.position != null && Number.isInteger(input.position)) {
      const current = await client.query(`SELECT id FROM van_route_stops WHERE route_id = $1 ORDER BY position, created_at`, [routeId]);
      const others = (current.rows as any[]).map((stop) => stop.id).filter((id) => !stopIds.includes(id));
      const at = Math.max(0, Math.min(others.length, input.position));
      await setOrder(client, routeId, [...others.slice(0, at), ...stopIds, ...others.slice(at)]);
    }
    const count = stopIds.length;
    return { summary: `Added ${count} stop${count === 1 ? '' : 's'} to ${row.name} on ${longDate(row.date_text)}` };
  });
  // With no position given, each new stop goes where it adds the least driving. Part of the same change for undo.
  if (input.position == null) await resequence(routeId, { keep: true, newStopIds: stopIds });
  await noteOnOrders(pickListIds, actor, `Planned on the van: ${routeName}, ${longDate(routeDate)}`);
  return { ...result, stopIds };
}

/** Puts stops in order without recording a separate change: it belongs to the change that has just been made. */
async function resequence(routeId: string, opts: { keep: boolean; newStopIds?: string[] }): Promise<void> {
  const route = await loadRoute(routeId);
  let ids: string[];
  if (opts.keep && opts.newStopIds?.length) {
    const problem = await problemFor([route], []);
    const fresh = new Set(opts.newStopIds);
    let order = route.stops.filter((stop) => !fresh.has(stop.id) && stop.located).map((stop) => problem.pointOf.get(stop.id)!);
    const planRoute = problem.routes[0];
    for (const stop of route.stops.filter((entry) => fresh.has(entry.id) && entry.located)) {
      const point = problem.pointOf.get(stop.id)!;
      const quote = quoteInsertion({ ...planRoute, order }, [point], problem.stops, problem.drive);
      order = [...order.slice(0, quote.position), point, ...order.slice(quote.position)];
    }
    ids = [...order.map((point) => problem.stopOf.get(point)!), ...route.stops.filter((stop) => !stop.located).map((stop) => stop.id)];
  } else {
    ids = await sequenceOf(route);
  }
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    await setOrder(client, routeId, ids);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export async function removeStop(stopId: string, actor: string): Promise<ChangeResult> {
  if (!UUID.test(stopId)) throw new VanRouteError(404, 'No such stop.');
  const stop = await query(`SELECT route_id, pick_list_id FROM van_route_stops WHERE id = $1`, [stopId]);
  if (!stop.rows[0]) throw new VanRouteError(404, 'No such stop.');
  const routeId = stop.rows[0].route_id as string;
  const result = await change(actor, 'Took a stop off a van', [routeId], async (client) => {
    const row = await routeRow(client, routeId, { forEdit: true });
    await client.query(`DELETE FROM van_route_stops WHERE id = $1`, [stopId]);
    await renumber(client, routeId);
    return { summary: `Took a stop off ${row.name} on ${longDate(row.date_text)}` };
  });
  if (stop.rows[0].pick_list_id) await noteOnOrders([stop.rows[0].pick_list_id], actor, 'Taken off the van plan');
  return result;
}

export async function moveStop(stopId: string, input: { routeId?: string; position?: number | null }, actor: string): Promise<ChangeResult> {
  if (!UUID.test(stopId)) throw new VanRouteError(404, 'No such stop.');
  const stop = await query(`SELECT route_id, pick_list_id FROM van_route_stops WHERE id = $1`, [stopId]);
  if (!stop.rows[0]) throw new VanRouteError(404, 'No such stop.');
  const from = stop.rows[0].route_id as string;
  const to = input.routeId || from;
  let note = '';
  const result = await change(actor, 'Moved a stop', [from, to], async (client) => {
    const source = await routeRow(client, from, { forEdit: true });
    const target = to === from ? source : await routeRow(client, to, { forEdit: true });
    const current = await client.query(`SELECT id FROM van_route_stops WHERE route_id = $1 AND id <> $2 ORDER BY position, created_at`, [to, stopId]);
    const others = (current.rows as any[]).map((row) => row.id);
    const at = input.position != null && Number.isInteger(input.position) ? Math.max(0, Math.min(others.length, input.position)) : others.length;
    await client.query(`UPDATE van_route_stops SET route_id = $2 WHERE id = $1`, [stopId, to]);
    await setOrder(client, to, [...others.slice(0, at), stopId, ...others.slice(at)]);
    if (to !== from) {
      await renumber(client, from);
      note = `Moved to the van: ${target.name}, ${longDate(target.date_text)}`;
      return { summary: `Moved a stop from ${source.name} on ${longDate(source.date_text)} to ${target.name} on ${longDate(target.date_text)}` };
    }
    return { summary: `Moved a stop to place ${at + 1} on ${source.name}, ${longDate(source.date_text)}` };
  });
  if (to !== from && input.position == null) await resequence(to, { keep: true, newStopIds: [stopId] });
  if (note && stop.rows[0].pick_list_id) await noteOnOrders([stop.rows[0].pick_list_id], actor, note);
  return result;
}

export async function updateStop(stopId: string, input: { unload_minutes?: unknown; notes?: unknown }, actor: string): Promise<ChangeResult> {
  if (!UUID.test(stopId)) throw new VanRouteError(404, 'No such stop.');
  const stop = await query(`SELECT route_id FROM van_route_stops WHERE id = $1`, [stopId]);
  if (!stop.rows[0]) throw new VanRouteError(404, 'No such stop.');
  return change(actor, 'Changed a stop', [stop.rows[0].route_id], async (client) => {
    if (input.unload_minutes !== undefined) {
      const value = input.unload_minutes === null || input.unload_minutes === '' ? null : Math.round(Number(input.unload_minutes));
      if (value != null && (!Number.isFinite(value) || value < 1 || value > 240)) throw new VanRouteError(400, 'Unload minutes must be between 1 and 240, or empty to work it out.');
      await client.query(`UPDATE van_route_stops SET unload_minutes = $2 WHERE id = $1`, [stopId, value]);
    }
    if (input.notes !== undefined) await client.query(`UPDATE van_route_stops SET notes = $2 WHERE id = $1`, [stopId, text(input.notes) || null]);
  });
}

/** Sets the order of stops: the ids given, or the shortest order when none are given. */
export async function reorderRoute(routeId: string, stopIds: string[] | null, actor: string): Promise<ChangeResult> {
  const ids = stopIds ?? await bestSequence(routeId);
  return change(actor, 'Reordered a van', [routeId], async (client) => {
    const row = await routeRow(client, routeId, { forEdit: true });
    const current = await client.query(`SELECT id FROM van_route_stops WHERE route_id = $1 ORDER BY position, created_at`, [routeId]);
    const have = (current.rows as any[]).map((stop) => stop.id);
    const wanted = ids.filter((id) => have.includes(id));
    await setOrder(client, routeId, [...wanted, ...have.filter((id) => !wanted.includes(id))]);
    return { summary: stopIds ? `Reordered ${row.name} on ${longDate(row.date_text)}` : `Put ${row.name} on ${longDate(row.date_text)} in the shortest order` };
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// Undo
// ---------------------------------------------------------------------------------------------------------------------

export interface ChangeView {
  id: string;
  actor: string;
  summary: string;
  at: string;
  routeIds: string[];
  undoneAt: string | null;
  undoneBy: string | null;
  /** False when a later change to the same vans has to be undone first. */
  canUndo: boolean;
}

export async function listChanges(limit = 50): Promise<ChangeView[]> {
  await ensureVanRoutes();
  const result = await query(
    `SELECT c.id, c.actor, c.summary, c.created_at, c.route_ids, c.undone_at, c.undone_by,
            NOT EXISTS (SELECT 1 FROM van_plan_changes later WHERE later.seq > c.seq AND later.undone_at IS NULL AND later.route_ids && c.route_ids) AS free
       FROM van_plan_changes c ORDER BY c.seq DESC LIMIT $1`,
    [Math.max(1, Math.min(200, limit))],
  );
  return (result.rows as any[]).map((row) => ({
    id: row.id,
    actor: text(row.actor),
    summary: row.summary,
    at: new Date(row.created_at).toISOString(),
    routeIds: row.route_ids || [],
    undoneAt: row.undone_at ? new Date(row.undone_at).toISOString() : null,
    undoneBy: row.undone_by ? text(row.undone_by) : null,
    canUndo: !row.undone_at && Boolean(row.free),
  }));
}

/** Puts the vans a change touched back as they were. With no id: the latest change not yet undone. */
export async function undoChange(changeId: string | null, actor: string): Promise<{ undone: string; summary: string }> {
  await ensureVanRoutes();
  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT pg_advisory_xact_lock(820417)`);
    const found = changeId
      ? await client.query(`SELECT * FROM van_plan_changes WHERE id = $1`, [UUID.test(changeId) ? changeId : null])
      : await client.query(`SELECT * FROM van_plan_changes WHERE undone_at IS NULL ORDER BY seq DESC LIMIT 1`);
    const row = found.rows[0];
    if (!row) throw new VanRouteError(404, changeId ? 'No such change.' : 'There is nothing to undo.');
    if (row.undone_at) throw new VanRouteError(409, 'That change has already been undone.');
    const later = await client.query(
      `SELECT summary FROM van_plan_changes WHERE seq > $1 AND undone_at IS NULL AND route_ids && $2::uuid[] ORDER BY seq DESC`,
      [row.seq, row.route_ids],
    );
    if (later.rows.length) {
      throw new VanRouteError(409, `Undo the later change${later.rows.length === 1 ? '' : 's'} to the same van first: ${(later.rows as any[]).map((entry) => entry.summary).join('; ')}`);
    }
    const before = (row.before || {}) as Record<string, { route: Record<string, unknown>; stops: Record<string, unknown>[] } | null>;
    const ids = Object.keys(before);
    await client.query(`DELETE FROM van_routes WHERE id = ANY($1::uuid[])`, [ids]);
    for (const id of ids) {
      const was = before[id];
      if (!was) continue;
      const orderIds = was.stops.map((stop) => stop.pick_list_id).filter(Boolean);
      if (orderIds.length) {
        const clash = await client.query(
          `SELECT pl.pick_list_number, r.name FROM van_route_stops s JOIN van_routes r ON r.id = s.route_id JOIN pick_lists pl ON pl.id = s.pick_list_id WHERE s.pick_list_id = ANY($1::uuid[])`,
          [orderIds],
        );
        if (clash.rows.length) throw new VanRouteError(409, `${clash.rows[0].pick_list_number} has since been put on ${clash.rows[0].name}. Take it off there first.`);
      }
      await client.query(`INSERT INTO van_routes SELECT * FROM jsonb_populate_record(null::van_routes, $1::jsonb)`, [JSON.stringify(was.route)]);
      if (was.stops.length) await client.query(`INSERT INTO van_route_stops SELECT * FROM jsonb_populate_recordset(null::van_route_stops, $1::jsonb)`, [JSON.stringify(was.stops)]);
    }
    await client.query(`UPDATE van_plan_changes SET undone_at = NOW(), undone_by = $2 WHERE id = $1`, [row.id, actor]);
    await client.query('COMMIT');
    return { undone: row.id, summary: row.summary };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Quotes and planning
// ---------------------------------------------------------------------------------------------------------------------

interface Problem {
  routes: PlanRoute[];
  stops: Map<number, PlanStop>;
  drive: (a: number, b: number) => number;
  /** Stop id or pick list id to its point. */
  pointOf: Map<string, number>;
  stopOf: Map<number, string>;
  matrix: DriveMatrix;
  /** Extra drops that have no place on the map. */
  unlocated: string[];
}

/** One set of points and drive times covering these routes and any extra drops (keyed by pick list id, or 'custom'). */
async function problemFor(routes: RouteView[], extras: { key: string; drop: Drop }[], opts: { estimateOnly?: boolean } = {}): Promise<Problem> {
  const depot = await depotPlace();
  const places = await geocodePostcodes([...routes.flatMap((route) => route.stops.map((stop) => stop.postcode)), ...extras.map((extra) => extra.drop.postcode)]);
  const list: Place[] = [depot];
  const pointOf = new Map<string, number>();
  const stopOf = new Map<number, string>();
  const stops = new Map<number, PlanStop>();
  const add = (key: string, postcode: string, load: Load, minutes: number): boolean => {
    const place = places.get(postcode);
    if (!place) return false;
    list.push(place);
    const point = list.length - 1;
    pointOf.set(key, point);
    stopOf.set(point, key);
    stops.set(point, { point, load, serviceMinutes: minutes });
    return true;
  };
  const planRoutesList: PlanRoute[] = routes.map((route) => {
    const order: number[] = [];
    for (const stop of route.stops) if (add(stop.id, stop.postcode, stop.load, stop.unloadMinutes)) order.push(pointOf.get(stop.id)!);
    return {
      id: route.id,
      van: route.van,
      shift: { startMinutes: parseClock(route.startTime) ?? 480, shiftMinutes: route.shiftMinutes, breakMinutes: route.breakMinutes },
      order,
    };
  });
  const unlocated: string[] = [];
  for (const extra of extras) {
    if (!add(extra.key, extra.drop.postcode, extra.drop.load, unloadMinutes(extra.drop.load, extra.drop.roomOfChoice))) unlocated.push(extra.key);
  }
  let matrix: DriveMatrix;
  if (opts.estimateOnly) {
    const factor = driveFactor();
    const minutes = list.map((from, i) => list.map((to, j) => (i === j ? 0 : (estimateDrive(from, to).seconds / 60) * factor)));
    matrix = { minutes, km: list.map((from, i) => list.map((to, j) => (i === j ? 0 : estimateDrive(from, to).metres / 1000))), source: 'estimate', note: null };
  } else {
    matrix = await driveMatrix(list);
  }
  // Stops on a van that have no place on the map still count against the van's space.
  for (const [i, route] of routes.entries()) {
    const lost = route.stops.filter((stop) => !pointOf.has(stop.id));
    if (!lost.length) continue;
    const taken = addLoads(lost.map((stop) => stop.load));
    const van = planRoutesList[i].van;
    planRoutesList[i].van = { ...van, payloadKg: Math.max(1, van.payloadKg - taken.weightKg) };
  }
  return { routes: planRoutesList, stops, drive: (a, b) => matrix.minutes[a][b], pointOf, stopOf, matrix, unlocated };
}

export interface RouteQuote extends Quote {
  routeId: string;
  date: string;
  name: string;
  locked: boolean;
  finish: string;
  driveSource: DriveSource;
}

/** What adding these orders (or a loose load) would do to each van, best first. Changes nothing. */
export async function quote(input: { pickListIds?: string[]; custom?: Record<string, unknown> | null; routeIds?: string[]; from?: string; to?: string }): Promise<{ quotes: RouteQuote[]; notFound: string[] }> {
  const pickListIds = [...new Set((input.pickListIds || []).filter((id) => UUID.test(id)))];
  const drops = await dropsForOrders(pickListIds);
  const extras: { key: string; drop: Drop }[] = pickListIds.filter((id) => drops.has(id)).map((id) => ({ key: id, drop: drops.get(id)! }));
  if (input.custom) extras.push({ key: 'custom', drop: dropForCustom(input.custom) });
  if (!extras.length) throw new VanRouteError(400, 'Give pick_list_ids or a custom load to quote for.');
  const routes = await loadRoutes(input.routeIds?.length ? { ids: input.routeIds } : { from: input.from || isoDate(new Date()), to: input.to });
  const quotes: RouteQuote[] = [];
  let notFound: string[] = [];
  for (const route of routes) {
    // An order already on this van is not added twice.
    const adding = extras.filter((extra) => !route.stops.some((stop) => stop.pickListId && stop.pickListId === extra.key));
    const problem = await problemFor([route], adding);
    notFound = problem.unlocated;
    const points = adding.map((extra) => problem.pointOf.get(extra.key)).filter((point): point is number => point != null);
    const result = quoteInsertion(problem.routes[0], points, problem.stops, problem.drive);
    const reasons = [...result.reasons];
    if (problem.unlocated.length) reasons.push('A postcode could not be found');
    if (route.status !== 'PLANNED') reasons.push('This van is locked');
    const shift = problem.routes[0].shift;
    quotes.push({
      ...result,
      fits: reasons.length === 0,
      reasons,
      routeId: route.id,
      date: route.date,
      name: route.name,
      locked: route.status !== 'PLANNED',
      finish: clockTime(shift.startMinutes + result.workMinutes + (result.workMinutes > 270 ? shift.breakMinutes : 0)),
      driveSource: problem.matrix.source,
    });
  }
  quotes.sort((a, b) => Number(b.fits) - Number(a.fits) || a.addedMinutes - b.addedMinutes);
  return { quotes, notFound };
}

export interface PlanInput {
  routeIds?: string[];
  from?: string;
  to?: string;
  /** Orders to place. Default: every suggested candidate. */
  pickListIds?: string[];
  /** Also lift the stops already on these vans and place them afresh. Stops whose customer has been told a date stay put. */
  replan?: boolean;
  dryRun?: boolean;
}

export interface PlanOutcome {
  dryRun: boolean;
  changeId: string | null;
  placed: { pickListId: string | null; stopId: string | null; pickListNumber: string; customerName: string; postcode: string; routeId: string; date: string; name: string }[];
  unplaced: { pickListId: string | null; pickListNumber: string; customerName: string; postcode: string; reason: string }[];
  routes: { routeId: string; date: string; name: string; stops: number; workMinutes: number; spareMinutes: number }[];
  driveSource: DriveSource;
  driveNote: string | null;
}

/**
 * Fills the unlocked vans. Orders are grouped onto vans using estimated times (cheap for a long list), then each van is
 * checked and put in order with road times; a drop that makes the real day too long is taken back off.
 */
export async function plan(input: PlanInput, actor: string): Promise<PlanOutcome> {
  const all = await loadRoutes(input.routeIds?.length ? { ids: input.routeIds } : { from: input.from || isoDate(new Date()), to: input.to });
  const routes = all.filter((route) => route.status === 'PLANNED');
  if (!routes.length) throw new VanRouteError(409, 'There is no unlocked van in that range to plan onto. Add a van first.');
  const candidates = await loadCandidates(input.pickListIds ? { pickListIds: input.pickListIds } : {});

  // Stops already on the vans stay unless a replan was asked for, and even then a customer who has a date keeps it.
  const pinned = (stop: StopView) => !input.replan || stop.contact.status === 'told' || stop.contact.status === 'confirmed' || !stop.located;
  const lifted = routes.flatMap((route) => route.stops.filter((stop) => !pinned(stop)));
  const kept: RouteView[] = routes.map((route) => ({ ...route, stops: route.stops.filter(pinned) }));
  const info = new Map<string, { pickListId: string | null; stopId: string | null; pickListNumber: string; customerName: string; postcode: string }>();
  const extras: { key: string; drop: Drop }[] = [];
  for (const stop of lifted) {
    extras.push({ key: stop.id, drop: stop });
    info.set(stop.id, { pickListId: stop.pickListId, stopId: stop.id, pickListNumber: stop.pickListNumber, customerName: stop.customerName, postcode: stop.postcode });
  }
  for (const candidate of candidates) {
    extras.push({ key: candidate.pickListId, drop: candidate });
    info.set(candidate.pickListId, { pickListId: candidate.pickListId, stopId: null, pickListNumber: candidate.pickListNumber, customerName: candidate.customerName, postcode: candidate.postcode });
  }

  const rough = await problemFor(kept, extras, { estimateOnly: true });
  const waiting = extras.map((extra) => rough.pointOf.get(extra.key)).filter((point): point is number => point != null);
  // Earliest day first, so the next van out is the fullest.
  const byDate = [...rough.routes].sort((a, b) => kept.find((route) => route.id === a.id)!.date.localeCompare(kept.find((route) => route.id === b.id)!.date));
  const first = planRoutes(byDate, waiting, rough.stops, rough.drive);
  const unplaced = new Map<string, string>(rough.unlocated.map((key) => [key, 'Postcode could not be found']));
  for (const entry of first.unplaced) unplaced.set(rough.stopOf.get(entry.point)!, entry.reason);

  // Now each van with road times: put it in order, and take off whatever makes the real day too long.
  const finalOrder = new Map<string, string[]>();
  let source: DriveSource = 'estimate';
  let note: string | null = null;
  for (const route of kept) {
    const keys = (first.orders.get(route.id) || []).map((point) => rough.stopOf.get(point)!);
    const mine = extras.filter((extra) => keys.includes(extra.key));
    const real = await problemFor([route], mine);
    source = real.matrix.source;
    note = real.matrix.note || note;
    const planRoute = real.routes[0];
    let order = bestOrder(keys.map((key) => real.pointOf.get(key)).filter((point): point is number => point != null), real.drive);
    const fixed = new Set(route.stops.map((stop) => real.pointOf.get(stop.id)));
    for (;;) {
      const check = quoteInsertion({ ...planRoute, order }, [], real.stops, real.drive);
      if (check.fits) break;
      // Drop the new stop whose removal saves the most time.
      const removable = order.filter((point) => !fixed.has(point));
      if (!removable.length) break;
      let worst = removable[0];
      let least = Infinity;
      for (const point of removable) {
        const without = quoteInsertion({ ...planRoute, order: order.filter((entry) => entry !== point) }, [], real.stops, real.drive);
        if (without.workMinutes < least) { least = without.workMinutes; worst = point; }
      }
      order = order.filter((entry) => entry !== worst);
      unplaced.set(real.stopOf.get(worst)!, check.reasons[0] || 'No room on the van');
      order = bestOrder(order, real.drive);
    }
    const unlocatedStops = route.stops.filter((stop) => !real.pointOf.has(stop.id)).map((stop) => stop.id);
    finalOrder.set(route.id, [...order.map((point) => real.stopOf.get(point)!), ...unlocatedStops]);
  }

  const placed: PlanOutcome['placed'] = [];
  for (const route of kept) {
    for (const key of finalOrder.get(route.id) || []) {
      const entry = info.get(key);
      if (entry) placed.push({ ...entry, routeId: route.id, date: route.date, name: route.name });
    }
  }
  const outcome: PlanOutcome = {
    dryRun: Boolean(input.dryRun),
    changeId: null,
    placed,
    unplaced: [...unplaced.entries()].map(([key, reason]) => ({ ...(info.get(key) || { pickListId: null, pickListNumber: '', customerName: '', postcode: '' }), reason })).map(({ pickListId, pickListNumber, customerName, postcode, reason }) => ({ pickListId, pickListNumber, customerName, postcode, reason })),
    routes: [],
    driveSource: source,
    driveNote: note,
  };

  if (!input.dryRun) {
    const liftedIds = new Set(lifted.map((stop) => stop.id));
    const added: string[] = [];
    const result = await change(actor, 'Planned the vans', routes.map((route) => route.id), async (client) => {
      for (const route of kept) await routeRow(client, route.id, { forEdit: true });
      // Lifted stops that found no van come off; their orders return to the candidates.
      const homeless = lifted.filter((stop) => unplaced.has(stop.id)).map((stop) => stop.id);
      if (homeless.length) await client.query(`DELETE FROM van_route_stops WHERE id = ANY($1::uuid[])`, [homeless]);
      for (const route of kept) {
        const ids: string[] = [];
        for (const key of finalOrder.get(route.id) || []) {
          if (liftedIds.has(key) || route.stops.some((stop) => stop.id === key)) {
            await client.query(`UPDATE van_route_stops SET route_id = $2 WHERE id = $1`, [key, route.id]);
            ids.push(key);
          } else {
            const saved = await client.query(
              `INSERT INTO van_route_stops (route_id, position, pick_list_id, added_by) VALUES ($1, 9999, $2, $3) RETURNING id`,
              [route.id, key, actor],
            );
            ids.push(saved.rows[0].id);
            added.push(key);
            const entry = placed.find((item) => item.pickListId === key);
            if (entry) entry.stopId = saved.rows[0].id;
          }
        }
        await setOrder(client, route.id, ids);
      }
      return { summary: `Planned ${placed.length} stop${placed.length === 1 ? '' : 's'} onto ${kept.length} van${kept.length === 1 ? '' : 's'}${unplaced.size ? `, ${unplaced.size} left over` : ''}` };
    });
    outcome.changeId = result.changeId;
    for (const route of kept) {
      const ids = placed.filter((entry) => entry.routeId === route.id && entry.pickListId && added.includes(entry.pickListId)).map((entry) => entry.pickListId!);
      await noteOnOrders(ids, actor, `Planned on the van: ${route.name}, ${longDate(route.date)}`);
    }
    const after = await loadRoutes({ ids: routes.map((route) => route.id) });
    outcome.routes = after.map((route) => ({ routeId: route.id, date: route.date, name: route.name, stops: route.totals.stops, workMinutes: route.totals.workMinutes, spareMinutes: route.totals.spareMinutes }));
  } else {
    outcome.routes = kept.map((route) => ({ routeId: route.id, date: route.date, name: route.name, stops: (finalOrder.get(route.id) || []).length, workMinutes: 0, spareMinutes: 0 }));
  }
  return outcome;
}

// ---------------------------------------------------------------------------------------------------------------------
// Telling the customer
// ---------------------------------------------------------------------------------------------------------------------

export async function stopWithRoute(stopId: string): Promise<{ stop: StopView; route: RouteView }> {
  if (!UUID.test(stopId)) throw new VanRouteError(404, 'No such stop.');
  const found = await query(`SELECT route_id FROM van_route_stops WHERE id = $1`, [stopId]);
  if (!found.rows[0]) throw new VanRouteError(404, 'No such stop.');
  const route = await loadRoute(found.rows[0].route_id);
  return { stop: route.stops.find((stop) => stop.id === stopId)!, route };
}

/** Records a call or an email about the delivery date. `told` and `confirmed` mean the customer has this route's date. */
export async function recordContact(stopId: string, input: { method?: unknown; outcome?: unknown; note?: unknown }, actor: string): Promise<StopView> {
  const method = text(input.method).toLowerCase();
  const outcome = text(input.outcome).toLowerCase() || 'told';
  if (method !== 'call' && method !== 'email') throw new VanRouteError(400, 'method must be call or email.');
  if (!['told', 'confirmed', 'no_answer', 'cannot_do'].includes(outcome)) throw new VanRouteError(400, 'outcome must be told, confirmed, no_answer or cannot_do.');
  const { stop, route } = await stopWithRoute(stopId);
  const gaveDate = outcome === 'told' || outcome === 'confirmed';
  await query(
    `INSERT INTO van_stop_contacts (stop_id, pick_list_id, method, outcome, told_date, note, by_name) VALUES ($1, $2, $3, $4, $5::date, $6, $7)`,
    [stopId, stop.pickListId, method, outcome, gaveDate ? route.date : null, text(input.note) || null, actor],
  );
  if (stop.pickListId && gaveDate) {
    await noteOnOrders([stop.pickListId], actor, `Customer ${outcome === 'confirmed' ? 'confirmed' : 'told'} van delivery on ${longDate(route.date)} (${method})`);
  }
  return (await stopWithRoute(stopId)).stop;
}

/** Every stop on a coming van whose customer has no date, or has the wrong one. Soonest first. */
export async function stopsToTell(from?: string): Promise<{ route: Pick<RouteView, 'id' | 'date' | 'name' | 'status'>; stop: StopView }[]> {
  const routes = await loadRoutes({ from: from || isoDate(new Date()) });
  return routes.flatMap((route) => route.stops
    .filter((stop) => stop.contact.status === 'not_told' || stop.contact.status === 'retell')
    .map((stop) => ({ route: { id: route.id, date: route.date, name: route.name, status: route.status }, stop })));
}

export { longDate };
