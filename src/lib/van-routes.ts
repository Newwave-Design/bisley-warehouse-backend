/**
 * Van routes: our own deliveries on a hired Luton, planned a day at a time. See VAN-ROUTES.md.
 *
 * A route is one van on one date. A stop is one order (pick list) on a route, or a loose load with its own address.
 * Every change is recorded with a copy of the routes as they were, so it can be undone.
 * Calls and emails telling the customer the date are kept apart from the plan, so undoing a move never loses them.
 */
import { createHash } from 'node:crypto';
import { shareReads, stepTimer } from './share-reads.js';
import { sendCustomerUpdate } from './van-updates.js';
import { getPool, query } from '../db/index.js';
import { ensureDeliveryServiceColumns } from './delivery-services.js';
import { cleanPostcode, driveFactor, driveMatrix, ensureDriveTimeTables, estimateDrive, geocodePostcodes, roadShape, type DriveMatrix, type DriveSource, type Place } from './drive-times.js';
import { getDeliveryDues } from './delivery-due.js';
import { computeBoxHolds } from './box-holds.js';
import { takeStockForShippedLists } from './collection-stock.js';
import { deliverySlot, prepareMpTracking } from './mp-tracking.js';
import { fulfillPickListInMedusa } from './medusa-fulfillment.js';
import { loadHoldups, type Holdup } from './order-holdup.js';
import { recordPickListEvents } from './pick-list-events.js';
import {
  HEAVY_KG, LUTON, addLoads, bestOrder, clockTime, fitInVan, loadOf, parseClock, planRoutes, quoteInsertion, routeTiming, unloadMinutes,
  type Fit, type Load, type LoadItem, type PlanRoute, type PlanStop, type Quote, type Shift, type VanSpec,
} from './van-planner.js';
import { zoneOf } from './van-zones.js';
import { departureBlock, ukToday } from './van-departure.js';
import { vanLabelZpl, vanLabels, labelDay, type VanLabel } from './van-label.js';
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
      // What the labels last printed for a stop said, so a later change of day or van can ask for a reprint. Kept apart from the plan, like the contacts.
      await query(`CREATE TABLE IF NOT EXISTS van_stop_labels (
        stop_id UUID PRIMARY KEY,
        printed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        route_date DATE NOT NULL,
        route_name TEXT NOT NULL,
        pieces INTEGER NOT NULL DEFAULT 0,
        printed_by TEXT
      )`);
      // A van load goes out as it is, with no carton, unless the stop says otherwise.
      await query(`ALTER TABLE van_route_stops ADD COLUMN IF NOT EXISTS unpackaged BOOLEAN NOT NULL DEFAULT true`);
      await query(`ALTER TABLE van_route_stops ADD COLUMN IF NOT EXISTS outcome VARCHAR(12)`);
      await query(`ALTER TABLE van_route_stops ADD COLUMN IF NOT EXISTS outcome_note TEXT`);
      await query(`ALTER TABLE van_route_stops ADD COLUMN IF NOT EXISTS outcome_at TIMESTAMPTZ`);
      await query(`ALTER TABLE van_routes ADD COLUMN IF NOT EXISTS departed_at TIMESTAMPTZ`);
      // A run can wait for its pickup date: it is pending until MP or the desk gives one.
      await query(`ALTER TABLE van_routes ALTER COLUMN route_date DROP NOT NULL`);
      await query(`ALTER TABLE van_routes ADD COLUMN IF NOT EXISTS schedule_token_hash TEXT`);
      await query(`ALTER TABLE van_routes ADD COLUMN IF NOT EXISTS schedule_sent_at TIMESTAMPTZ`);
      await query(`ALTER TABLE van_routes ADD COLUMN IF NOT EXISTS schedule_sent_to TEXT`);
      await query(`ALTER TABLE van_routes ADD COLUMN IF NOT EXISTS schedule_answered_at TIMESTAMPTZ`);
      // The day the drops are made, when it is after the day the van's goods are collected.
      await query(`ALTER TABLE van_routes ADD COLUMN IF NOT EXISTS delivery_date DATE`);
      await query(`ALTER TABLE pick_lists ADD COLUMN IF NOT EXISTS shop_shipped_at TIMESTAMP`);
      // What MP was last sent: the load, when the run sheet went, and the driver's own link.
      await query(`ALTER TABLE van_routes ADD COLUMN IF NOT EXISTS schedule_load_key TEXT`);
      await query(`ALTER TABLE van_routes ADD COLUMN IF NOT EXISTS run_sheet_sent_at TIMESTAMPTZ`);
      await query(`ALTER TABLE van_routes ADD COLUMN IF NOT EXISTS driver_token_hash TEXT`);
      await query(`ALTER TABLE van_routes ADD COLUMN IF NOT EXISTS schedule_chased_at TIMESTAMPTZ`);
      // Who took the goods in, and the driver's photo. Kept apart from the stop so the photo is only read when asked for.
      await query(`CREATE TABLE IF NOT EXISTS van_stop_proof (
        stop_id UUID PRIMARY KEY,
        received_by TEXT,
        photo BYTEA,
        photo_type TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`);
      // One row per email sent to a customer about their delivery, so none is sent twice.
      await query(`CREATE TABLE IF NOT EXISTS van_customer_updates (
        pick_list_id UUID NOT NULL,
        kind VARCHAR(20) NOT NULL,
        key TEXT NOT NULL,
        sent_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (pick_list_id, kind, key)
      )`);
      // What the van plan has written onto the order, so it can be taken back off. See syncOrders.
      await query(`ALTER TABLE pick_lists ADD COLUMN IF NOT EXISTS ships_unpackaged BOOLEAN NOT NULL DEFAULT false`);
      await query(`ALTER TABLE pick_lists ADD COLUMN IF NOT EXISTS van_delivery_set BOOLEAN NOT NULL DEFAULT false`);
      await query(`ALTER TABLE pick_lists ADD COLUMN IF NOT EXISTS van_prior_delivery_on DATE`);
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
  /** `link` is the customer's own answer on their tracking page. */
  method: 'call' | 'email' | 'link';
  outcome: 'told' | 'confirmed' | 'no_answer' | 'cannot_do';
  toldDate: string | null;
  note: string;
  by: string;
  at: string;
}

export interface StopContact {
  /** not_told: nobody has given the customer a date. told / confirmed: they have this route's date. retell: they were given a different date. cannot: they said this date does not suit, so the drop needs moving. */
  status: 'not_told' | 'told' | 'confirmed' | 'retell' | 'cannot';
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
  /** Where the order is in the warehouse, in words. */
  stage: string;
  /** Picked (or further on), so it can be loaded. */
  picked: boolean;
  /** A delivery day the customer or the desk chose before the van plan. Null when there is none. */
  namedDelivery: string | null;
  /** The day MP will deliver, when it is after the van's own day (the day MP collects). */
  mpDelivery: string | null;
  /** Tagged hallway or room of choice, which is otherwise SGK only. */
  whiteGlove: boolean;
}

export interface StopView extends Drop {
  id: string;
  routeId: string;
  position: number;
  kind: 'order' | 'custom';
  located: boolean;
  unloadMinutes: number;
  unloadMinutesSet: boolean;
  /** Goes on the van without a carton, so no box is held or used for it. */
  unpackaged: boolean;
  /** Set once the van is out: delivered, or failed (brought back). */
  outcome: 'delivered' | 'failed' | null;
  outcomeNote: string;
  /** What the driver recorded at the door. */
  proof: { receivedBy: string; photo: boolean } | null;
  /** The labels last printed for this stop. `stale` when the day, the van or the number of pieces has changed since: reprint. Null when none were printed. */
  label: { printedAt: string; day: string; van: string; stale: boolean } | null;
  notes: string;
  warnings: string[];
  contact: StopContact;
  timing: { driveMinutes: number; km: number; arrive: string; depart: string; breakAfter: boolean } | null;
}

export interface RouteView {
  id: string;
  /** The van day: when the goods are collected. Empty while the run is pending. */
  date: string;
  /** The latest email asking MP for the dates. `expired`: not answered and the link has run out. */
  datesAsked: { to: string; at: string; answeredAt: string | null; expired: boolean } | null;
  /** When MP was last sent the full run sheet. */
  runSheetAt: string | null;
  /** Drops have been added or taken off since MP was last sent the load. */
  mpLoadChanged: boolean;
  createdAt: string | null;
  /** When the drops are made, if after the van day. */
  deliveryDate: string | null;
  name: string;
  driverName: string;
  driverPhone: string;
  /**
   * PLANNED is planning: it can be changed, and once it has a collection date its orders can be picked. LOCKED is the
   * booking confirmed: it is fixed, customers can be emailed and the van can be marked as left. OUT has left the warehouse
   * and its orders are shipped. DONE is finished.
   */
  status: 'PLANNED' | 'LOCKED' | 'OUT' | 'DONE';
  departedAt: string | null;
  /** Why it cannot be marked as left yet; empty when it can, or when it already has. */
  departBlock: string;
  /** Day-run zones of its stops. More than one means the run crosses zones. */
  zones: string[];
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
    /** Order stops not picked yet. */
    notPicked: number;
    /** Stops with no labels printed, or labels that no longer match the plan. */
    labelsToPrint: number;
  };
  warnings: string[];
  driveSource: DriveSource;
  driveNote: string | null;
}

export interface Candidate extends Drop {
  /** Day-run zone, or null when it is not a day run. */
  zone: string | null;
  pickListId: string;
  located: boolean;
  /** Essentials, Plan Files or a tall Fern unit, or an order with stock in that is only waiting for a box. */
  suggested: boolean;
  /** Paid, not on hold, and its stock is in: it can be picked for a van. Packaging is not needed for the van. */
  ready: boolean;
  /** What it is waiting for, in words. Empty when ready. */
  waitingOn: string[];
  /** Stock is in but there is no box, tray or sleeve for it: it could go on the van as it is. */
  noBox: boolean;
  /** Every item is in for this order. */
  inStock: boolean;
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

const PICKED_STATUSES = ['PICKED', 'PACKING', 'PACKED', 'LABEL_PRINTED', 'DISPATCHED'];

function stageWords(status: string, planned: boolean): string {
  switch (status) {
    case 'PENDING': return planned ? 'On the pick list' : 'Not on a pick list yet';
    case 'IN_PROGRESS': return 'Being picked';
    case 'PICKED': return 'Picked';
    case 'PACKING': case 'PACKED': case 'LABEL_PRINTED': return 'Packed';
    case 'DISPATCHED': return 'Shipped';
    case 'CANCELLED': return 'Cancelled';
    case 'AWAITING_STOCK': return 'Waiting for stock';
    default: return status;
  }
}

async function dropsForOrders(pickListIds: string[]): Promise<Map<string, Drop & { createdAt: string | null }>> {
  const drops = new Map<string, Drop & { createdAt: string | null }>();
  if (!pickListIds.length) return drops;
  const orders = await query(
    `SELECT pl.id, pl.pick_list_number, pl.status, pl.customer_name, pl.customer_email, pl.shipping_address, pl.created_at,
            COALESCE(pl.room_of_choice, false) AS room_of_choice, COALESCE(pl.white_glove, false) AS white_glove, pl.planned_at,
            to_char(CASE WHEN COALESCE(pl.van_delivery_set, false) THEN pl.van_prior_delivery_on ELSE pl.named_delivery_on END, 'YYYY-MM-DD') AS customer_named,
            (SELECT to_char(cb.delivery_date, 'YYYY-MM-DD') FROM collection_bookings cb
              WHERE cb.pick_list_id = pl.id AND cb.courier = 'MP' AND cb.status <> 'cancelled' AND cb.delivery_date IS NOT NULL LIMIT 1) AS mp_delivery,
            COALESCE((SELECT cb.courier FROM collection_bookings cb
              WHERE cb.pick_list_id = pl.id AND cb.status <> 'cancelled' AND COALESCE(cb.direction, 'outbound') <> 'return' AND cb.courier <> 'MP' LIMIT 1),
              (SELECT CASE cc.courier WHEN 'PROOVIA' THEN 'Proovia' ELSE 'MP Services' END FROM custom_collections cc
              WHERE cc.pick_list_id = pl.id AND cc.status <> 'cancelled' LIMIT 1)) AS booked_with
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
        AND pli.quantity_required > 0 AND pli.product_sku NOT ILIKE '%SAMPLE%'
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
      stage: stageWords(text(row.status), Boolean(row.planned_at)),
      picked: PICKED_STATUSES.includes(text(row.status)),
      namedDelivery: row.customer_named || null,
      mpDelivery: row.mp_delivery || null,
      whiteGlove: Boolean(row.white_glove) || Boolean(row.room_of_choice),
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
    stage: 'Loose load',
    picked: true,
    namedDelivery: null,
    mpDelivery: null,
    whiteGlove: false,
  };
}

export async function depotPlace(): Promise<Place> {
  const postcode = cleanPostcode(process.env.VAN_DEPOT_POSTCODE) || WAREHOUSE_COLLECTION.postcode;
  const found = await geocodePostcodes([postcode]);
  return found.get(cleanPostcode(postcode)) || DEPOT_FALLBACK;
}

/** Minutes after midnight in London for this moment. */
function londonMinutes(when: Date): number {
  const parts = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).formatToParts(when);
  const read = (type: string) => Number(parts.find((part) => part.type === type)?.value || 0);
  return read('hour') * 60 + read('minute');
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

const MP_DELIVERY = `COALESCE((SELECT to_char(cb.delivery_date, 'YYYY-MM-DD') FROM collection_bookings cb
  WHERE cb.pick_list_id = s.pick_list_id AND cb.courier = 'MP' AND cb.status <> 'cancelled' AND cb.delivery_date IS NOT NULL LIMIT 1),
  to_char(r.delivery_date, 'YYYY-MM-DD')) AS mp_delivery`;

/** How long MP's link to choose dates works. */
export const MP_LINK_DAYS = 14;

/** Stands for the drops on a run, so a change since MP was told can be seen. */
export function loadKey(stops: { id: string; pickListId: string | null }[]): string {
  return createHash('sha1').update(stops.map((stop) => stop.pickListId || stop.id).sort().join(',')).digest('hex').slice(0, 16);
}

const AWAITING_DELIVERY = `(van_routes.status IN ('OUT', 'DONE') AND van_routes.delivery_date IS NULL AND van_routes.departed_at > NOW() - INTERVAL '60 days'
  AND EXISTS (SELECT 1 FROM van_route_stops s JOIN pick_lists pl ON pl.id = s.pick_list_id
    WHERE s.route_id = van_routes.id AND pl.shop_shipped_at IS NULL AND pl.medusa_order_id LIKE 'order_%' AND s.outcome IS DISTINCT FROM 'delivered'))`;

/** The day the customer gets the goods: the van's day, unless MP is delivering later. */
export function deliveryDay(stop: { mpDelivery?: string | null }, routeDate: string): string {
  return stop.mpDelivery && stop.mpDelivery > routeDate ? stop.mpDelivery : routeDate;
}

export function contactState(log: ContactEntry[], routeDate: string): StopContact {
  const told = [...log].reverse().find((entry) => entry.outcome === 'told' || entry.outcome === 'confirmed' || entry.outcome === 'cannot_do');
  if (!told) return { status: 'not_told', toldDate: null, log };
  // They said no to this day. Once the drop is on another day, they need telling that one.
  if (told.outcome === 'cannot_do') return { status: !told.toldDate || told.toldDate === routeDate ? 'cannot' : 'not_told', toldDate: told.toldDate, log };
  if (told.toldDate !== routeDate) return { status: 'retell', toldDate: told.toldDate, log };
  return { status: told.outcome === 'confirmed' ? 'confirmed' : 'told', toldDate: told.toldDate, log };
}

/** Routes with their stops, loads, times and warnings. With no ids: every route in the date range. */
/** `pending` also returns runs with no date yet, whatever the range. Planning and telling customers leave them out. */
export async function loadRoutes(filter: { ids?: string[]; from?: string; to?: string; pending?: boolean } = {}): Promise<RouteView[]> {
  await ensureVanRoutes();
  const where: string[] = [];
  const params: unknown[] = [];
  if (filter.ids) { params.push(filter.ids); where.push(`id = ANY($${params.length}::uuid[])`); }
  const range: string[] = [];
  if (filter.from) { params.push(filter.from); range.push(`route_date >= $${params.length}::date`); }
  if (filter.to) { params.push(filter.to); range.push(`route_date <= $${params.length}::date`); }
  if (range.length) where.push(filter.pending ? `((${range.join(' AND ')}) OR route_date IS NULL)` : range.join(' AND '));
  else if (!filter.pending && !filter.ids) where.push('route_date IS NOT NULL');
  // A run that has left stays on the screen while the shop is still waiting for its delivery date.
  if (filter.pending && range.length) where[where.length - 1] = `(${where[where.length - 1]} OR ${AWAITING_DELIVERY})`;
  const routes = await query(
    `SELECT *, to_char(route_date, 'YYYY-MM-DD') AS date_text, to_char(delivery_date, 'YYYY-MM-DD') AS delivery_text FROM van_routes ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY route_date, name, created_at`,
    params,
  );
  if (!routes.rows.length) return [];
  const routeIds = routes.rows.map((row: any) => row.id);
  const stops = await query(`SELECT * FROM van_route_stops WHERE route_id = ANY($1::uuid[]) ORDER BY route_id, position, created_at`, [routeIds]);
  const orderIds = [...new Set((stops.rows as any[]).map((row) => row.pick_list_id).filter(Boolean))] as string[];
  const [drops, contacts, depot] = await Promise.all([dropsForOrders(orderIds), contactsFor((stops.rows as any[]).map((row) => row.id)), depotPlace()]);
  const printed = new Map<string, any>();
  const labelRows = await query(`SELECT stop_id, printed_at, to_char(route_date, 'YYYY-MM-DD') AS date, route_name, pieces FROM van_stop_labels WHERE stop_id = ANY($1::uuid[])`, [(stops.rows as any[]).map((row) => row.id)]);
  for (const labelRow of labelRows.rows as any[]) printed.set(labelRow.stop_id, labelRow);
  const proofs = new Map<string, { receivedBy: string; photo: boolean }>();
  const proofRows = await query(`SELECT stop_id, received_by, photo IS NOT NULL AS has_photo FROM van_stop_proof WHERE stop_id = ANY($1::uuid[])`, [(stops.rows as any[]).map((row) => row.id)]);
  for (const proofRow of proofRows.rows as any[]) proofs.set(proofRow.stop_id, { receivedBy: text(proofRow.received_by), photo: !!proofRow.has_photo });
  const dropOf = (row: any): Drop => (row.pick_list_id ? drops.get(row.pick_list_id) : null) || (row.custom ? dropForCustom(row.custom) : {
    pickListId: row.pick_list_id, pickListNumber: '', orderStatus: 'MISSING', customerName: 'Order no longer exists', email: '', phone: '',
    addressLines: [], postcode: '', roomOfChoice: false, items: [], load: loadOf([]), ranges: [], bookedWith: null,
    stage: 'Missing', picked: false, namedDelivery: null, mpDelivery: null, whiteGlove: false,
  });
  const allDrops = new Map<string, Drop>((stops.rows as any[]).map((row) => [row.id, dropOf(row)]));
  const places = await geocodePostcodes([...allDrops.values()].map((drop) => drop.postcode));

  const views: RouteView[] = [];
  for (const row of routes.rows as any[]) {
    const date = (row.date_text || '') as string;
    const runDelivery = date && row.delivery_text && row.delivery_text > date ? (row.delivery_text as string) : null;
    const van = vanOf(row);
    const shift = shiftOf(row);
    // Once the van is out, the times run from when it really left. A later delivery keeps its planned times: leaving is the collection, not the drive.
    const left = (row.status === 'OUT' || row.status === 'DONE') && row.departed_at && !runDelivery ? londonMinutes(new Date(row.departed_at)) : null;
    if (left != null) shift.startMinutes = left;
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
      // An order's own MP delivery date comes before the run's.
      const mpDelivery = drop.mpDelivery || runDelivery;
      const contact = contactState(contacts.get(stop.id) || [], deliveryDay({ mpDelivery }, date));
      const warnings: string[] = [];
      if (!point) warnings.push(drop.postcode ? `Postcode ${drop.postcode} could not be found, so this stop has no drive time` : 'No postcode, so this stop has no drive time');
      const out = row.status === 'OUT' || row.status === 'DONE';
      if (drop.orderStatus === 'DISPATCHED' && !out) warnings.push('Already marked shipped: carried over from an earlier van, or shipped another way');
      if (drop.namedDelivery && drop.namedDelivery !== date) warnings.push(`A delivery day of ${drop.namedDelivery} was set on this order before it went on the van`);
      if (drop.orderStatus === 'CANCELLED') warnings.push('This order has been cancelled');
      if (drop.orderStatus === 'AWAITING_STOCK') warnings.push('This order is waiting for stock');
      if (drop.orderStatus === 'MISSING') warnings.push('This order no longer exists');
      if (drop.bookedWith) warnings.push(`This order is also booked with ${drop.bookedWith}`);
      const was = printed.get(stop.id);
      const label = was ? {
        printedAt: new Date(was.printed_at).toISOString(), day: labelDay(was.date), van: text(was.route_name),
        stale: was.date !== date || text(was.route_name) !== text(row.name) || Number(was.pieces) !== drop.load.pieces,
      } : null;
      if (label?.stale && !stop.outcome) warnings.push(`Its labels say ${label.day}, ${label.van}${Number(was.pieces) !== drop.load.pieces ? `, ${was.pieces} pieces` : ''}. Print them again`);
      if (stop.outcome === 'failed') warnings.push(`Not delivered${stop.outcome_note ? `: ${text(stop.outcome_note)}` : ''}. The order is still marked shipped`);
      if (drop.load.unknownPieces) warnings.push(`${drop.load.unknownPieces} item${drop.load.unknownPieces === 1 ? ' has' : 's have'} no weight or size on file, so a heavy item was assumed`);
      if (contact.status === 'cannot') warnings.push('The customer cannot do this day. Move the drop to another run, or agree a day and record it');
      if (contact.status === 'retell') warnings.push(`Customer was told ${longDate(contact.toldDate || '')}, and delivery is now ${longDate(deliveryDay({ mpDelivery }, date))}`);
      return {
        ...drop,
        mpDelivery,
        id: stop.id,
        routeId: row.id,
        position: i,
        kind: stop.pick_list_id ? 'order' : 'custom',
        located: Boolean(point),
        unloadMinutes: minutes,
        unloadMinutesSet: stop.unload_minutes != null,
        unpackaged: stop.unpackaged !== false,
        outcome: stop.outcome === 'delivered' || stop.outcome === 'failed' ? stop.outcome : null,
        outcomeNote: text(stop.outcome_note),
        proof: proofs.get(stop.id) || null,
        label,
        notes: text(stop.notes),
        warnings,
        contact,
        timing: null,
      };
    });
    const order = located.map((stop) => pointOf.get(stop.id)!);
    // The same sum as the planning page: the run ends at its last drop, so the drive back is not counted.
    const drive = (a: number, b: number) => (b === 0 && a !== 0 ? 0 : matrix.minutes[a][b]);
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
    const load = addLoads(stopViews.map((stop) => stop.load));
    const fit = fitInVan(van, load);
    const warnings = [...fit.reasons];
    if (timing.overMinutes > 0) warnings.push(`The day is ${Math.round(timing.overMinutes)} minutes over its ${Math.round(shift.shiftMinutes / 60 * 10) / 10} hours of driving and unloading`);
    const notTold = stopViews.filter((stop) => stop.contact.status === 'not_told' || stop.contact.status === 'retell' || stop.contact.status === 'cannot').length;
    views.push({
      id: row.id,
      date,
      // The agreed delivery date, which can be the van's own day. Null while none has been saved.
      deliveryDate: date && row.delivery_text && row.delivery_text >= date ? (row.delivery_text as string) : null,
      datesAsked: row.schedule_sent_at ? {
        to: text(row.schedule_sent_to), at: new Date(row.schedule_sent_at).toISOString(),
        answeredAt: row.schedule_answered_at ? new Date(row.schedule_answered_at).toISOString() : null,
        expired: !row.schedule_answered_at && Date.now() - new Date(row.schedule_sent_at).getTime() > MP_LINK_DAYS * 864e5,
      } : null,
      runSheetAt: row.run_sheet_sent_at ? new Date(row.run_sheet_sent_at).toISOString() : null,
      mpLoadChanged: Boolean(row.schedule_load_key) && row.schedule_load_key !== loadKey(stopViews),
      createdAt: row.created_at ? new Date(row.created_at).toISOString() : null,
      name: text(row.name),
      driverName: text(row.driver_name),
      driverPhone: text(row.driver_phone),
      status: row.status,
      departedAt: row.departed_at ? new Date(row.departed_at).toISOString() : null,
      departBlock: row.status === 'OUT' || row.status === 'DONE' ? '' : date && row.status === 'PLANNED' ? 'Confirm the booking first.' : departureBlock(date, ukToday(), stopViews),
      // The planned time until the van has gone, then the time it really left, so it agrees with the arrival times.
      startTime: left != null ? clockTime(left) : text(row.start_time),
      shiftMinutes: shift.shiftMinutes,
      breakMinutes: shift.breakMinutes,
      van,
      notes: text(row.notes),
      stops: stopViews,
      zones: [...new Set(stopViews.map((stop) => zoneOf(stop.postcode)).filter((zone): zone is string => Boolean(zone)))],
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
        notPicked: stopViews.filter((stop) => stop.kind === 'order' && !stop.picked).length,
        labelsToPrint: row.status === 'DONE' ? 0 : stopViews.filter((stop) => !stop.outcome && (!stop.label || stop.label.stale)).length,
      },
      warnings,
      driveSource: matrix.source,
      driveNote: matrix.note,
    });
  }
  return views;
}

/** What the map draws: the warehouse, each van's drops and line, and the orders still waiting for a van. */
export async function loadMap(filter: { from?: string; to?: string; all?: boolean } = {}) {
  const [routes, open, depot] = await Promise.all([loadRoutes({ from: filter.from, to: filter.to, pending: true }), loadCandidates({ all: filter.all }), depotPlace()]);
  // The map only offers orders whose items are in.
  const candidates = open.filter((candidate) => candidate.inStock);
  const places = await geocodePostcodes([...routes.flatMap((route) => route.stops.map((stop) => stop.postcode)), ...candidates.map((candidate) => candidate.postcode)]);
  const notes = new Set<string>();
  const vans = [];
  for (const route of routes) {
    const stops = route.stops.flatMap((stop, index) => {
      const place = places.get(stop.postcode);
      return place ? [{ id: stop.id, drop: index + 1, ...place, customerName: stop.customerName, pickListNumber: stop.pickListNumber, postcode: stop.postcode, arrive: stop.timing?.arrive || '' }] : [];
    });
    // The run is drawn out to its last drop: it does not loop back to the warehouse.
    const shape = await roadShape(stops.length ? [depot, ...stops] : []);
    if (shape.note) notes.add(shape.note);
    vans.push({ id: route.id, name: route.name, date: route.date, status: route.status, stops, line: shape.line, roads: shape.roads });
  }
  const dues = await getDeliveryDues(candidates.map((candidate) => candidate.pickListId));
  const waiting = candidates.flatMap((candidate) => {
    const place = places.get(candidate.postcode);
    return place ? [{ pickListId: candidate.pickListId, ...place, customerName: candidate.customerName, pickListNumber: candidate.pickListNumber, postcode: candidate.postcode, ready: candidate.ready, due: dues[candidate.pickListId]?.light ?? null }] : [];
  });
  return { depot, routes: vans, waiting, notes: [...notes] };
}

export async function loadRoute(id: string): Promise<RouteView> {
  if (!UUID.test(id)) throw new VanRouteError(404, 'No such route.');
  const [route] = await loadRoutes({ ids: [id] });
  if (!route) throw new VanRouteError(404, 'No such route.');
  return route;
}

/** Orders that have not left, are not booked with a carrier and are not on a van. */
export async function loadCandidates(filter: { all?: boolean; pickListIds?: string[] } = {}): Promise<Candidate[]> {
  if (filter.pickListIds) return readCandidates(filter);
  // The whole list is slow to read, so people asking at the same time share it. Each gets their own copy.
  return (await sharedCandidates(filter.all ? 'all' : 'suggested')).map((candidate) => ({ ...candidate }));
}

const sharedCandidates = shareReads((key) => readCandidates({ all: key === 'all' }));

async function readCandidates(filter: { all?: boolean; pickListIds?: string[] }): Promise<Candidate[]> {
  await ensureVanRoutes();
  const timer = stepTimer('van candidates');
  try {
    return await candidatesFor(filter, timer);
  } finally {
    timer.end();
  }
}

async function candidatesFor(filter: { all?: boolean; pickListIds?: string[] }, timer: ReturnType<typeof stepTimer>): Promise<Candidate[]> {
  const params: unknown[] = [OPEN_STATUSES];
  let only = '';
  if (filter.pickListIds) { params.push(filter.pickListIds); only = `AND pl.id = ANY($${params.length}::uuid[])`; }
  const found = await query(
    `SELECT pl.id FROM pick_lists pl
      WHERE pl.status = ANY($1::text[])
        AND COALESCE(pl.is_return, false) = false
        AND NOT COALESCE(pl.is_archived, false) AND NOT COALESCE(pl.is_sandbox, false)
        ${only}
        AND NOT EXISTS (SELECT 1 FROM collection_bookings cb WHERE cb.pick_list_id = pl.id AND cb.status <> 'cancelled' AND COALESCE(cb.direction, 'outbound') <> 'return')
        AND NOT EXISTS (SELECT 1 FROM custom_collections cc WHERE cc.pick_list_id = pl.id AND cc.status <> 'cancelled')
        AND NOT EXISTS (SELECT 1 FROM van_route_stops s WHERE s.pick_list_id = pl.id)
      ORDER BY pl.created_at`,
    params,
  );
  const ids = (found.rows as any[]).map((row) => row.id as string);
  timer.step(`${ids.length} orders found`);
  const [drops, holdups] = await Promise.all([
    dropsForOrders(ids).then((read) => { timer.step('order details'); return read; }),
    loadHoldups(ids).then((read) => { timer.step('hold-ups'); return read; }).catch((error) => {
      console.warn('Van candidates: hold-ups not read:', error instanceof Error ? error.message : error);
      return {} as Record<string, Holdup>;
    }),
  ]);
  const state = new Map(ids.map((id) => [id, readiness(holdups[id])] as const));
  // Samples and empty orders never go on a van.
  let list = [...drops.values()].filter((drop) => drop.items.length > 0);
  if (!filter.all && !filter.pickListIds) list = list.filter((drop) => drop.ranges.length > 0 || state.get(drop.pickListId!)?.noBox);
  const [places, depot] = await Promise.all([geocodePostcodes(list.map((drop) => drop.postcode)), depotPlace()]);
  timer.step('postcodes');
  // Estimates only here: this list can be long, and a road time is fetched once an order is tried on a van.
  const minutes = new Map<string, number>();
  for (const drop of list) {
    const place = places.get(drop.postcode);
    if (place) minutes.set(drop.pickListId!, Math.round((estimateDrive(depot, place).seconds / 60) * driveFactor()));
  }
  // Oldest orders first.
  list.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
  return list.map((drop) => {
    const ready = state.get(drop.pickListId!) || readiness(undefined);
    return {
      ...drop,
      pickListId: drop.pickListId!,
      located: places.has(drop.postcode),
      zone: zoneOf(drop.postcode),
      suggested: drop.ranges.length > 0 || ready.noBox,
      ...ready,
      unloadMinutes: unloadMinutes(drop.load, drop.roomOfChoice),
      driveFromWarehouseMinutes: minutes.get(drop.pickListId!) ?? null,
    };
  });
}

/** Whether the warehouse could pick this order for a van. A missing box does not stop a van load. */
export function readiness(holdup: Holdup | undefined): { ready: boolean; waitingOn: string[]; noBox: boolean; inStock: boolean } {
  if (!holdup) return { ready: false, waitingOn: ['Not in the pick queue'], noBox: false, inStock: false };
  const waitingOn: string[] = [];
  let blocked = false;
  let noBox = false;
  for (const item of holdup.waiting_on) {
    if (item.kind === 'payment') { waitingOn.push('Not paid yet'); blocked = true; }
    else if (item.kind === 'on_hold') { waitingOn.push('On hold in the warehouse'); blocked = true; }
    else if (item.kind === 'stock') { waitingOn.push(`Waiting for stock: ${item.sku} (${item.assigned} of ${item.need} in)`); blocked = true; }
    else if (item.kind === 'packaging') noBox = true;
  }
  // In stock: every item is in for this order, whether it is the whole order or a part split off it.
  return { ready: !blocked, waitingOn, noBox: noBox && !blocked, inStock: !holdup.waiting_on.some((item) => item.kind === 'stock') };
}

/**
 * Writes the van plan onto the orders, and takes it back off orders no longer on a van. Run after every change and undo.
 *  - The order's delivery day becomes the van's date, so Plan picks, the scanner and the desks hold it and then call it
 *    for picking on the working day before, exactly as they do for a day the customer named. The day it had before is kept
 *    and put back when it comes off the van.
 *  - ships_unpackaged tells the box holds and box usage that this order needs no carton.
 */
export async function syncOrders(): Promise<void> {
  const on = await query(
    `UPDATE pick_lists pl
        SET van_prior_delivery_on = CASE WHEN pl.van_delivery_set THEN pl.van_prior_delivery_on ELSE pl.named_delivery_on END,
            van_delivery_set = true, named_delivery_on = COALESCE(r.route_date, CASE WHEN pl.van_delivery_set THEN pl.van_prior_delivery_on ELSE pl.named_delivery_on END), ships_unpackaged = s.unpackaged, updated_at = NOW()
       FROM van_route_stops s JOIN van_routes r ON r.id = s.route_id
      WHERE s.pick_list_id = pl.id
        AND (NOT pl.van_delivery_set OR pl.named_delivery_on IS DISTINCT FROM COALESCE(r.route_date, CASE WHEN pl.van_delivery_set THEN pl.van_prior_delivery_on ELSE pl.named_delivery_on END) OR pl.ships_unpackaged IS DISTINCT FROM s.unpackaged)
      RETURNING pl.id`,
  );
  const off = await query(
    `UPDATE pick_lists pl
        SET named_delivery_on = pl.van_prior_delivery_on, van_prior_delivery_on = NULL, van_delivery_set = false, ships_unpackaged = false, updated_at = NOW()
      WHERE pl.van_delivery_set AND NOT EXISTS (SELECT 1 FROM van_route_stops s WHERE s.pick_list_id = pl.id)
      RETURNING pl.id`,
  );
  // An order confirmed for MP follows its run when the run moves day or the order moves van.
  await query(
    `UPDATE collection_bookings cb SET collection_date = to_char(r.route_date, 'YYYY-MM-DD'), updated_at = NOW()
       FROM van_route_stops s JOIN van_routes r ON r.id = s.route_id
      WHERE s.pick_list_id = cb.pick_list_id AND r.status NOT IN ('OUT', 'DONE')
        AND cb.courier = 'MP' AND cb.status <> 'cancelled' AND cb.sent_at IS NULL
        AND cb.collection_date IS DISTINCT FROM to_char(r.route_date, 'YYYY-MM-DD')`,
  );
  // A delivery day the run has passed is no longer agreed.
  await query(
    `UPDATE collection_bookings cb SET delivery_date = NULL, updated_at = NOW()
       FROM van_route_stops s JOIN van_routes r ON r.id = s.route_id
      WHERE s.pick_list_id = cb.pick_list_id AND r.status NOT IN ('OUT', 'DONE')
        AND cb.courier = 'MP' AND cb.status <> 'cancelled' AND cb.sent_at IS NULL AND cb.delivery_date < r.route_date`,
  );
  // Boxes held for an order that no longer needs one go to the next order, and the other way round.
  if (on.rows.length || off.rows.length) void computeBoxHolds().catch((error) => console.warn('Box holds not recomputed after a van change:', error?.message || error));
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
    await syncOrders().catch((error) => console.warn('Van plan not written onto the orders:', error?.message || error));
    return { changeId: saved.rows[0].id, summary: text };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    if ((error as any)?.code === '23505') throw new VanRouteError(409, 'One of those orders is already on a van.');
    throw error;
  } finally {
    client.release();
  }
}

async function routeRow(client: PoolClient, id: string, opts: { forEdit?: boolean; whileOut?: boolean } = {}): Promise<any> {
  if (!UUID.test(id)) throw new VanRouteError(404, 'No such route.');
  const result = await client.query(`SELECT *, to_char(route_date, 'YYYY-MM-DD') AS date_text FROM van_routes WHERE id = $1`, [id]);
  const row = result.rows[0];
  if (!row) throw new VanRouteError(404, 'No such route.');
  // The order of a run can still change once the van is out: that is when it most often does.
  if (opts.forEdit && row.status !== 'PLANNED' && !(opts.whileOut && row.status === 'OUT')) {
    throw new VanRouteError(409, row.status === 'LOCKED'
      ? `${row.name} on ${row.date_text} is confirmed. Reopen it before changing its stops.`
      : `${row.name} on ${row.date_text} has ${row.status === 'DONE' ? 'finished' : 'left the warehouse'}, so it cannot be changed.`);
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

function longDate(date: string | null): string {
  if (!date) return 'no date yet';
  const [y, m, d] = date.split('-').map(Number);
  return new Intl.DateTimeFormat('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' }).format(new Date(Date.UTC(y, m - 1, d)));
}

export interface RouteInput {
  date?: unknown;
  /** YYYY-MM-DD, or empty for the van day. */
  delivery_date?: unknown;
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
  if (input.date !== undefined && !text(input.date)) {
    // Back to pending: neither date holds.
    fields.route_date = null;
    fields.delivery_date = null;
  } else if (input.date !== undefined) {
    const date = text(input.date);
    if (!DATE.test(date) || Number.isNaN(Date.parse(date))) throw new VanRouteError(400, 'The date must be YYYY-MM-DD.');
    fields.route_date = date;
  }
  if (input.delivery_date !== undefined) {
    const date = text(input.delivery_date);
    if (date && (!DATE.test(date) || new Date(`${date}T12:00:00Z`).toJSON()?.slice(0, 10) !== date)) throw new VanRouteError(400, 'The delivery date must be YYYY-MM-DD.');
    fields.delivery_date = date || null;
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

/** "Pending 4" after Pending 1 and Pending 3: one more than the highest number in use that day, so a name is never given twice. */
async function nextRunName(client: PoolClient, word: 'Luton' | 'Pending', date: string | null): Promise<string> {
  const used = await client.query(
    `SELECT COALESCE(MAX(substring(name from '^' || $2 || ' ([0-9]+))::int), 0) AS n FROM van_routes WHERE route_date IS NOT DISTINCT FROM $1::date`,
    [date, word],
  );
  return `${word} ${Number(used.rows[0].n) + 1}`;
}

export async function createRoute(input: RouteInput, actor: string): Promise<ChangeResult & { routeId: string }> {
  const fields = routeFields(input);
  if (fields.delivery_date && !fields.route_date) throw new VanRouteError(400, 'Give the collection date as well as the delivery date.');
  if (fields.delivery_date && String(fields.delivery_date) < String(fields.route_date)) throw new VanRouteError(400, 'The delivery date is before the van date.');
  let routeId = '';
  const result = await change(actor, 'Added a van', [], async (client) => {
    if (!fields.name) {
      fields.name = await nextRunName(client, fields.route_date ? 'Luton' : 'Pending', (fields.route_date as string) || null);
    }
    fields.created_by = actor;
    const columns = Object.keys(fields);
    const saved = await client.query(
      `INSERT INTO van_routes (${columns.join(', ')}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`,
      columns.map((column) => fields[column]),
    );
    routeId = saved.rows[0].id;
    return { created: [routeId], summary: `Added ${fields.name} for ${longDate((fields.route_date as string) || null)}` };
  });
  return { ...result, routeId };
}

export async function updateRoute(id: string, input: RouteInput, actor: string): Promise<ChangeResult> {
  const fields = routeFields(input);
  const columns = Object.keys(fields);
  if (!columns.length) throw new VanRouteError(400, 'Nothing to change.');
  return change(actor, 'Changed a van', [id], async (client) => {
    const row = await routeRow(client, id);
    const movesDay = 'route_date' in fields && fields.route_date !== row.date_text;
    const day = String(('route_date' in fields ? fields.route_date : row.date_text) || '');
    if (fields.delivery_date && !day) throw new VanRouteError(400, 'Give the collection date as well as the delivery date.');
    if (fields.delivery_date && String(fields.delivery_date) < day) throw new VanRouteError(400, 'The delivery date is before the van date.');
    const altersPlan = movesDay || ['start_time', 'shift_minutes', 'break_minutes', 'load_length_mm', 'load_width_mm', 'load_height_mm', 'payload_kg'].some((column) => column in fields);
    if (altersPlan && row.status !== 'PLANNED') throw new VanRouteError(409, row.status === 'LOCKED' ? `${row.name} is confirmed. Reopen it before changing its day, hours or van size.` : `${row.name} has left the warehouse, so its day, hours and van size cannot be changed.`);
    // A run that gets its first date stops being called pending.
    if (fields.route_date && !row.date_text && /^Pending \d+$/.test(String(fields.name || row.name))) {
      if (!columns.includes('name')) columns.push('name');
      fields.name = await nextRunName(client, 'Luton', fields.route_date as string);
    }
    await client.query(
      `UPDATE van_routes SET ${columns.map((column, i) => `${column} = $${i + 2}`).join(', ')} WHERE id = $1`,
      [id, ...columns.map((column) => fields[column])],
    );
    // A delivery date the van day has passed is no longer agreed.
    await client.query('UPDATE van_routes SET delivery_date = NULL WHERE id = $1 AND delivery_date < route_date', [id]);
    return { summary: movesDay ? `Moved ${row.name} from ${longDate(row.date_text)} to ${longDate((fields.route_date as string) || null)}` : `Changed ${fields.name || row.name} on ${longDate(row.date_text)}` };
  });
}

export async function setRouteStatus(id: string, status: 'PLANNED' | 'LOCKED', actor: string): Promise<ChangeResult> {
  return change(actor, 'Changed a van', [id], async (client) => {
    const row = await routeRow(client, id);
    if (row.status === 'OUT' || row.status === 'DONE') throw new VanRouteError(409, `${row.name} has left the warehouse, so it cannot be ${status === 'LOCKED' ? 'confirmed' : 'reopened'}.`);
    // Confirming is the booking: it needs a collection day and something to take.
    if (status === 'LOCKED' && !row.date_text) throw new VanRouteError(409, `${row.name} has no collection date yet, so it cannot be confirmed.`);
    if (status === 'LOCKED' && !(await client.query(`SELECT 1 FROM van_route_stops WHERE route_id = $1 LIMIT 1`, [id])).rows.length) throw new VanRouteError(409, `${row.name} has no drops, so there is nothing to confirm.`);
    await client.query(`UPDATE van_routes SET status = $2 WHERE id = $1`, [id, status]);
    return { summary: `${status === 'LOCKED' ? 'Confirmed' : 'Reopened'} ${row.name} on ${longDate(row.date_text)}` };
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
  // Drops already made (or failed) keep their place at the front; the rest go nearest the warehouse first.
  const done = route.stops.filter((stop) => stop.outcome);
  const located = route.stops.filter((stop) => stop.located && !stop.outcome);
  const rest = route.stops.filter((stop) => !stop.located && !stop.outcome);
  if (located.length < 2) return [...done, ...located, ...rest].map((stop) => stop.id);
  const problem = await problemFor([route], []);
  // Nearest the warehouse first, furthest last.
  const order = bestOrder(located.map((stop) => problem.pointOf.get(stop.id)!), problem.drive);
  return [...done.map((stop) => stop.id), ...order.map((point) => problem.stopOf.get(point)!), ...rest.map((stop) => stop.id)];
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
                (SELECT r.name || COALESCE(' on ' || to_char(r.route_date, 'YYYY-MM-DD'), ' (no date yet)') FROM van_route_stops s JOIN van_routes r ON r.id = s.route_id WHERE s.pick_list_id = pl.id LIMIT 1) AS on_van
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
  // With no position given, the whole run is put in order, nearest the warehouse first and furthest last. Part of the same change for undo.
  if (input.position == null) await resequence(routeId, { keep: false });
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

/**
 * Moves a stop to another place in its run, or onto another van.
 * On the day: the order of a van that is out can still be changed, and a drop that was not delivered (failed, or never
 * reached) can be carried over to a van that has not left. A delivered drop stays where it is.
 */
export async function moveStop(stopId: string, input: { routeId?: string; position?: number | null }, actor: string): Promise<ChangeResult> {
  if (!UUID.test(stopId)) throw new VanRouteError(404, 'No such stop.');
  const stop = await query(`SELECT route_id, pick_list_id, outcome FROM van_route_stops WHERE id = $1`, [stopId]);
  if (!stop.rows[0]) throw new VanRouteError(404, 'No such stop.');
  const from = stop.rows[0].route_id as string;
  const to = input.routeId || from;
  let note = '';
  const result = await change(actor, 'Moved a stop', [from, to], async (client) => {
    if (to === from) {
      const source = await routeRow(client, from, { forEdit: true, whileOut: true });
      const current = await client.query(`SELECT id FROM van_route_stops WHERE route_id = $1 AND id <> $2 ORDER BY position, created_at`, [to, stopId]);
      const others = (current.rows as any[]).map((row) => row.id);
      const at = input.position != null && Number.isInteger(input.position) ? Math.max(0, Math.min(others.length, input.position)) : others.length;
      await setOrder(client, to, [...others.slice(0, at), stopId, ...others.slice(at)]);
      return { summary: `Moved a stop to place ${at + 1} on ${source.name}, ${longDate(source.date_text)}` };
    }
    const source = await routeRow(client, from);
    const gone = source.status === 'OUT' || source.status === 'DONE';
    if (source.status === 'LOCKED') throw new VanRouteError(409, `${source.name} on ${source.date_text} is confirmed. Reopen it before moving its stops.`);
    if (gone && stop.rows[0].outcome === 'delivered') throw new VanRouteError(409, 'That drop has been delivered, so it stays on its van.');
    const target = await routeRow(client, to, { forEdit: true });
    const current = await client.query(`SELECT id FROM van_route_stops WHERE route_id = $1 ORDER BY position, created_at`, [to]);
    const others = (current.rows as any[]).map((row) => row.id);
    const at = input.position != null && Number.isInteger(input.position) ? Math.max(0, Math.min(others.length, input.position)) : others.length;
    await client.query(`UPDATE van_route_stops SET route_id = $2, outcome = NULL, outcome_note = NULL, outcome_at = NULL WHERE id = $1`, [stopId, to]);
    await setOrder(client, to, [...others.slice(0, at), stopId, ...others.slice(at)]);
    await renumber(client, from);
    if (gone) {
      // The van it left may now have every remaining drop accounted for.
      await client.query(
        `UPDATE van_routes r SET status = CASE WHEN EXISTS (SELECT 1 FROM van_route_stops s WHERE s.route_id = r.id AND s.outcome IS NULL) THEN 'OUT' ELSE 'DONE' END WHERE r.id = $1`,
        [from],
      );
    }
    note = `${gone ? 'Carried over' : 'Moved'} to the van: ${target.name}, ${longDate(target.date_text)}`;
    return { summary: `${gone ? 'Carried a stop over' : 'Moved a stop'} from ${source.name} on ${longDate(source.date_text)} to ${target.name} on ${longDate(target.date_text)}` };
  });
  if (to !== from && input.position == null) await resequence(to, { keep: false });
  if (note && stop.rows[0].pick_list_id) await noteOnOrders([stop.rows[0].pick_list_id], actor, note);
  return result;
}

export async function updateStop(stopId: string, input: { unload_minutes?: unknown; notes?: unknown; unpackaged?: unknown }, actor: string): Promise<ChangeResult> {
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
    if (input.unpackaged !== undefined) await client.query(`UPDATE van_route_stops SET unpackaged = $2 WHERE id = $1`, [stopId, Boolean(input.unpackaged)]);
  });
}

/** Sets the order of stops: the ids given, or nearest the warehouse first when none are given. */
export async function reorderRoute(routeId: string, stopIds: string[] | null, actor: string): Promise<ChangeResult> {
  const ids = stopIds ?? await bestSequence(routeId);
  return change(actor, 'Reordered a van', [routeId], async (client) => {
    const row = await routeRow(client, routeId, { forEdit: true, whileOut: true });
    const current = await client.query(`SELECT id FROM van_route_stops WHERE route_id = $1 ORDER BY position, created_at`, [routeId]);
    const have = (current.rows as any[]).map((stop) => stop.id);
    const wanted = ids.filter((id) => have.includes(id));
    await setOrder(client, routeId, [...wanted, ...have.filter((id) => !wanted.includes(id))]);
    return { summary: stopIds ? `Reordered ${row.name} on ${longDate(row.date_text)}` : `Put ${row.name} on ${longDate(row.date_text)} in order, nearest first` };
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
    const gone = await client.query(`SELECT name FROM van_routes WHERE id = ANY($1::uuid[]) AND status IN ('OUT', 'DONE')`, [ids]);
    if (gone.rows.length) throw new VanRouteError(409, `${gone.rows[0].name} has left the warehouse, so changes to it can no longer be undone.`);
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
    await syncOrders().catch((error) => console.warn('Van plan not written onto the orders:', error?.message || error));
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
  const add = (key: string, postcode: string, load: Load, minutes: number, createdAt?: string | null): boolean => {
    const place = places.get(postcode);
    if (!place) return false;
    list.push(place);
    const point = list.length - 1;
    pointOf.set(key, point);
    stopOf.set(point, key);
    stops.set(point, { point, load, serviceMinutes: minutes, zone: zoneOf(postcode), age: createdAt ? Date.parse(createdAt) : undefined });
    return true;
  };
  const planRoutesList: PlanRoute[] = routes.map((route) => {
    const order: number[] = [];
    for (const stop of route.stops) if (add(stop.id, stop.postcode, stop.load, stop.unloadMinutes, (stop as { createdAt?: string | null }).createdAt)) order.push(pointOf.get(stop.id)!);
    return {
      id: route.id,
      van: route.van,
      shift: { startMinutes: parseClock(route.startTime) ?? 480, shiftMinutes: route.shiftMinutes, breakMinutes: route.breakMinutes },
      order,
    };
  });
  const unlocated: string[] = [];
  for (const extra of extras) {
    if (!add(extra.key, extra.drop.postcode, extra.drop.load, unloadMinutes(extra.drop.load, extra.drop.roomOfChoice), (extra.drop as { createdAt?: string | null }).createdAt)) unlocated.push(extra.key);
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
  return { routes: planRoutesList, stops, drive: (a, b) => (b === 0 && a !== 0 ? 0 : matrix.minutes[a][b]), pointOf, stopOf, matrix, unlocated };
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
    for (const extra of adding) {
      if (extra.drop.namedDelivery && extra.drop.namedDelivery !== route.date) reasons.push(`${extra.drop.pickListNumber} has a delivery day of ${extra.drop.namedDelivery} set on it`);
    }
    if (route.status !== 'PLANNED') reasons.push('This van is confirmed');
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
  /** Also place orders the warehouse cannot pick yet (not paid, on hold, waiting for stock). Default: ready orders only. */
  includeWaiting?: boolean;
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
  const everyCandidate = await loadCandidates(input.pickListIds ? { pickListIds: input.pickListIds } : {});
  const candidates = everyCandidate.filter((candidate) => input.includeWaiting || candidate.ready);
  const notReady = everyCandidate.filter((candidate) => !input.includeWaiting && !candidate.ready);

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
  // An order with a delivery day of its own only goes on a van that runs that day.
  const named = new Map<number, string>();
  for (const extra of extras) {
    const point = rough.pointOf.get(extra.key);
    if (point != null && extra.drop.namedDelivery) named.set(point, extra.drop.namedDelivery);
  }
  const dateOf = new Map(kept.map((route) => [route.id, route.date]));
  const allowed = (point: number, routeId: string) => {
    const day = named.get(point);
    return day && day !== dateOf.get(routeId) ? `Delivery day ${day} is set on the order and no van with room runs that day` : null;
  };
  const first = planRoutes(byDate, waiting, rough.stops, rough.drive, allowed);
  const unplaced = new Map<string, string>(rough.unlocated.map((key) => [key, 'Postcode could not be found']));
  for (const candidate of notReady) {
    unplaced.set(candidate.pickListId, candidate.waitingOn[0] || 'Not ready to pick');
    info.set(candidate.pickListId, { pickListId: candidate.pickListId, stopId: null, pickListNumber: candidate.pickListNumber, customerName: candidate.customerName, postcode: candidate.postcode });
  }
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
      // Drop the newest of the new orders, so the oldest keep their place.
      const removable = order.filter((point) => !fixed.has(point));
      if (!removable.length) break;
      const worst = removable.reduce((newest, point) => ((real.stops.get(point)?.age ?? Infinity) > (real.stops.get(newest)?.age ?? Infinity) ? point : newest));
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
  if (method !== 'call' && method !== 'email' && method !== 'link') throw new VanRouteError(400, 'method must be call or email.');
  if (!['told', 'confirmed', 'no_answer', 'cannot_do'].includes(outcome)) throw new VanRouteError(400, 'outcome must be told, confirmed, no_answer or cannot_do.');
  const { stop, route } = await stopWithRoute(stopId);
  if (!route.date) throw new VanRouteError(409, 'This run has no date to tell the customer yet.');
  const gaveDate = outcome === 'told' || outcome === 'confirmed';
  await query(
    `INSERT INTO van_stop_contacts (stop_id, pick_list_id, method, outcome, told_date, note, by_name) VALUES ($1, $2, $3, $4, $5::date, $6, $7)`,
    [stopId, stop.pickListId, method, outcome, gaveDate || outcome === 'cannot_do' ? deliveryDay(stop, route.date) : null, text(input.note) || null, actor],
  );
  if (stop.pickListId && gaveDate) {
    await noteOnOrders([stop.pickListId], actor, `Customer ${outcome === 'confirmed' ? 'confirmed' : 'told'} van delivery on ${longDate(deliveryDay(stop, route.date))} (${method})`);
  }
  return (await stopWithRoute(stopId)).stop;
}

/** Every stop on a coming van whose customer has no date, or has the wrong one. Soonest first. */
export async function stopsToTell(from?: string): Promise<{ route: Pick<RouteView, 'id' | 'date' | 'name' | 'status'>; stop: StopView }[]> {
  const routes = await loadRoutes({ from: from || isoDate(new Date()) });
  // A van that has left is past telling anyone.
  return routes.filter((route) => route.status === 'PLANNED' || route.status === 'LOCKED').flatMap((route) => route.stops
    .filter((stop) => stop.contact.status === 'not_told' || stop.contact.status === 'retell' || stop.contact.status === 'cannot')
    .map((stop) => ({ route: { id: route.id, date: route.date, name: route.name, status: route.status }, stop })));
}

// ---------------------------------------------------------------------------------------------------------------------
// The day itself: the van leaves, drops are made
// ---------------------------------------------------------------------------------------------------------------------

/**
 * The van has left. Every order on it ships the way a collected SGK order does: it moves to Shipped, the picked stock
 * leaves the warehouse, and the shop order is fulfilled. This cannot be undone.
 * Refused for a later day's van, or with an order that is cancelled, gone or waiting for stock.
 * Also refused while an order is not picked, unless `force` is set (that order still ships, with whatever was picked).
 */
export async function departRoute(id: string, input: { force?: boolean }, actor: string, userId: string): Promise<{ shipped: string[]; skipped: string[] }> {
  const route = await loadRoute(id);
  if (route.status === 'OUT' || route.status === 'DONE') throw new VanRouteError(409, `${route.name} has already left.`);
  if (!route.stops.length) throw new VanRouteError(409, `${route.name} has no stops.`);
  if (route.departBlock) throw new VanRouteError(409, route.departBlock);
  const orders = route.stops.filter((stop) => stop.kind === 'order' && stop.pickListId);
  const open = orders.filter((stop) => OPEN_STATUSES.includes(String(stop.orderStatus)));
  const unpicked = open.filter((stop) => !stop.picked);
  if (unpicked.length && !input.force) {
    throw new VanRouteError(409, `${unpicked.length === 1 ? 'One order is' : `${unpicked.length} orders are`} not picked yet: ${unpicked.map((stop) => stop.pickListNumber).join(', ')}. Pick ${unpicked.length === 1 ? 'it' : 'them'}, take ${unpicked.length === 1 ? 'it' : 'them'} off the van, or send force to ship anyway.`);
  }
  const done = await query(`UPDATE van_routes SET status = 'OUT', departed_at = NOW(), updated_at = NOW() WHERE id = $1 AND status IN ('PLANNED', 'LOCKED') RETURNING id`, [id]);
  if (!done.rows.length) throw new VanRouteError(409, `${route.name} has already left.`);
  const shipped = open.map((stop) => stop.pickListId!);
  // Orders confirmed for MP have now gone, so they leave the MP queue.
  await query(
    `UPDATE collection_bookings SET sent_at = NOW(), updated_at = NOW()
      WHERE pick_list_id = ANY($1::uuid[]) AND courier = 'MP' AND status <> 'cancelled' AND sent_at IS NULL`,
    [shipped],
  );
  await recordPickListEvents({ ids: shipped, actor, action: 'status', summary: `Shipped on our van: ${route.name}, ${longDate(route.date)}`, status: 'DISPATCHED' });
  // The tracking link goes on before the shop is told, so its shipped email carries it. Read again now the van has
  // left: arrival times then run from the time it really went.
  try {
    const gone = route.deliveryDate && route.deliveryDate > route.date ? route : await loadRoute(id);
    // No agreed delivery date, no slot: the shop is told once one is saved.
    const slots = new Map(gone.stops.filter((stop) => stop.pickListId).map((stop) => {
      const day = stop.mpDelivery || gone.deliveryDate;
      return [stop.pickListId!, day ? deliverySlot(day, stop.timing?.arrive) : { date: '', from: '', to: '' }];
    }));
    await prepareMpTracking(shipped, slots);
  } catch (error) {
    console.warn('Making the van tracking links failed', error instanceof Error ? error.message : 'failed');
  }
  for (const pickListId of shipped) {
    await fulfillPickListInMedusa(pickListId).catch((error) => console.warn('Fulfilling the van order failed', error instanceof Error ? error.message : 'failed'));
  }
  await takeStockForShippedLists(shipped, userId).catch((error) => console.warn('Removing van stock failed', error instanceof Error ? error.message : 'failed'));
  return { shipped, skipped: orders.filter((stop) => !open.includes(stop)).map((stop) => stop.pickListNumber) };
}

/** Records a drop as delivered or failed once the van is out. The van is finished when every stop has an outcome. */
export async function recordOutcome(stopId: string, input: { outcome?: unknown; note?: unknown }, actor: string): Promise<{ stop: StopView; route: RouteView }> {
  const outcome = text(input.outcome).toLowerCase();
  if (outcome !== 'delivered' && outcome !== 'failed' && outcome !== 'clear') throw new VanRouteError(400, 'outcome must be delivered, failed or clear.');
  const { stop, route } = await stopWithRoute(stopId);
  if (route.status !== 'OUT' && route.status !== 'DONE') throw new VanRouteError(409, `${route.name} has not left yet. Mark the van as left first.`);
  const value = outcome === 'clear' ? null : outcome;
  await query(`UPDATE van_route_stops SET outcome = $2::text, outcome_note = $3::text, outcome_at = CASE WHEN $2::text IS NULL THEN NULL ELSE NOW() END WHERE id = $1`, [stopId, value, value ? text(input.note) || null : null]);
  const left = await query(`SELECT COUNT(*)::int AS n FROM van_route_stops WHERE route_id = $1 AND outcome IS NULL`, [route.id]);
  await query(`UPDATE van_routes SET status = $2::text, updated_at = NOW() WHERE id = $1`, [route.id, left.rows[0].n === 0 ? 'DONE' : 'OUT']);
  if (stop.pickListId && value) {
    await noteOnOrders([stop.pickListId], actor, value === 'delivered' ? `Delivered by our van (${route.name})` : `Van delivery failed${text(input.note) ? `: ${text(input.note)}` : ''}`);
  }
  // Delivered with no date ever saved: the shop can be told now.
  if (stop.pickListId && value === 'delivered') await releaseDatedDeliveries([stop.pickListId]);
  if (!value) await query(`DELETE FROM van_stop_proof WHERE stop_id = $1`, [stopId]);
  const after = await stopWithRoute(stopId);
  // The customer hears it is delivered, and the next one that the driver is coming, whoever marked the drop.
  if (value) {
    if (value === 'delivered' && stop.pickListId) await sendCustomerUpdate(stop.pickListId, 'delivered', route.id);
    const next = after.route.stops.find((entry) => !entry.outcome);
    if (next?.pickListId && (after.route.deliveryDate || after.route.date) === ukToday()) {
      const driver = after.route.driverName && after.route.driverPhone ? { name: after.route.driverName, phone: after.route.driverPhone } : undefined;
      await sendCustomerUpdate(next.pickListId, 'next', route.id, { driver });
    }
  }
  return after;
}

/** What the driver recorded at the door: who took it in, and a photo (a data: URL of a JPEG or PNG, at most about 1.5 MB). */
export async function saveProof(stopId: string, receivedBy: string, photoDataUrl: string): Promise<void> {
  const name = receivedBy.replace(/\s+/g, ' ').trim().slice(0, 120);
  const match = photoDataUrl.match(/^data:(image\/(?:jpeg|png));base64,([A-Za-z0-9+/=]+)$/);
  const photo = match ? Buffer.from(match[2], 'base64') : null;
  if (photo && photo.length > 1_500_000) throw new VanRouteError(413, 'That photo is too large.');
  if (!name && !photo) return;
  await query(
    `INSERT INTO van_stop_proof (stop_id, received_by, photo, photo_type) VALUES ($1, $2, $3, $4)
     ON CONFLICT (stop_id) DO UPDATE SET received_by = COALESCE(NULLIF(EXCLUDED.received_by, ''), van_stop_proof.received_by),
       photo = COALESCE(EXCLUDED.photo, van_stop_proof.photo), photo_type = COALESCE(EXCLUDED.photo_type, van_stop_proof.photo_type)`,
    [stopId, name, photo, photo ? match![1] : null],
  );
}

export async function loadProofPhoto(stopId: string): Promise<{ type: string; base64: string }> {
  if (!/^[0-9a-f-]{36}$/i.test(stopId)) throw new VanRouteError(404, 'There is no photo for that drop.');
  const found = await query(`SELECT photo, photo_type FROM van_stop_proof WHERE stop_id = $1 AND photo IS NOT NULL`, [stopId]);
  const row = found.rows[0] as { photo: Buffer; photo_type: string } | undefined;
  if (!row) throw new VanRouteError(404, 'There is no photo for that drop.');
  return { type: row.photo_type || 'image/jpeg', base64: row.photo.toString('base64') };
}

/**
 * A delivery date has been saved, or a drop made. Orders that have gone and were waiting for a date get their tracking
 * link and shipped update sent to the shop. Orders the shop already knows about get an email when the day has changed.
 * Orders not yet gone, or still without a date, are left alone.
 */
export async function releaseDatedDeliveries(pickListIds: string[]): Promise<void> {
  if (!pickListIds.length) return;
  try {
    const found = await query(
      `SELECT pl.id, pl.shop_shipped_at IS NOT NULL AS told, s.route_id, s.outcome, to_char(t.delivery_date, 'YYYY-MM-DD') AS told_day,
              COALESCE((SELECT to_char(cb.delivery_date, 'YYYY-MM-DD') FROM collection_bookings cb
                 WHERE cb.pick_list_id = pl.id AND cb.courier = 'MP' AND cb.status <> 'cancelled' AND cb.delivery_date IS NOT NULL LIMIT 1),
               to_char(r.delivery_date, 'YYYY-MM-DD'), CASE WHEN s.outcome = 'delivered' THEN to_char(r.route_date, 'YYYY-MM-DD') END) AS day
         FROM pick_lists pl
         LEFT JOIN van_route_stops s ON s.pick_list_id = pl.id
         LEFT JOIN van_routes r ON r.id = s.route_id
         LEFT JOIN mp_tracking t ON t.pick_list_id = pl.id
        WHERE pl.id = ANY($1::uuid[])
          AND (r.status IN ('OUT', 'DONE') OR EXISTS (SELECT 1 FROM collection_bookings cb
                 WHERE cb.pick_list_id = pl.id AND cb.courier = 'MP' AND cb.status <> 'cancelled' AND cb.sent_at IS NOT NULL))`,
      [pickListIds],
    );
    for (const row of found.rows as { id: string; told: boolean; route_id: string | null; outcome: string | null; told_day: string | null; day: string | null }[]) {
      if (!row.day || (row.told && (row.told_day === row.day || row.outcome))) continue;
      const arrive = row.route_id ? (await loadRoute(row.route_id)).stops.find((entry) => entry.pickListId === row.id)?.timing?.arrive : undefined;
      const slot = deliverySlot(row.day, arrive);
      await prepareMpTracking([row.id], new Map([[row.id, slot]]));
      if (row.told) await sendCustomerUpdate(row.id, 'date', row.day, { day: row.day, from: slot.from, to: slot.to });
      else await fulfillPickListInMedusa(row.id);
    }
  } catch (error) {
    console.warn('Sending the delivery date to the shop failed', error instanceof Error ? error.message : 'failed');
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Labels
// ---------------------------------------------------------------------------------------------------------------------

export interface StopLabels {
  stopId: string;
  labels: VanLabel[];
  /** One ZPL job per label, for the medium printer. */
  jobs: string[];
}

function labelsOf(stop: StopView, route: RouteView): StopLabels {
  const labels = vanLabels({
    orderNumber: stop.pickListNumber,
    name: stop.customerName,
    lines: stop.addressLines,
    postcode: stop.postcode,
    phone: stop.phone,
    date: route.date,
    van: route.name,
    unpackaged: stop.unpackaged,
    roomOfChoice: stop.roomOfChoice,
    items: stop.items.map((item) => ({ title: item.title, sku: item.sku, qty: item.qty, weightKg: item.weightKg, heavy: item.heavy })),
  });
  return { stopId: stop.id, labels, jobs: labels.map(vanLabelZpl) };
}

/** Labels for one stop: one per piece. */
export async function labelsForStop(stopId: string): Promise<StopLabels> {
  const { stop, route } = await stopWithRoute(stopId);
  return labelsOf(stop, route);
}

/**
 * Labels for a whole van, in loading order: the last drop's pieces come off the printer first, because they go in first.
 * `onlyNeeded` leaves out stops whose labels are printed and still right, and drops already made.
 */
export async function labelsForRoute(routeId: string, onlyNeeded = false): Promise<StopLabels[]> {
  const route = await loadRoute(routeId);
  return [...route.stops].reverse()
    .filter((stop) => !onlyNeeded || (!stop.outcome && (!stop.label || stop.label.stale)))
    .map((stop) => labelsOf(stop, route));
}

/** Records that these stops' labels have been printed, with the day and van they carry. */
export async function markLabelsPrinted(stopIds: string[], actor: string): Promise<number> {
  const ids = [...new Set(stopIds.filter((id) => UUID.test(id)))];
  if (!ids.length) return 0;
  const found = await query(`SELECT DISTINCT route_id FROM van_route_stops WHERE id = ANY($1::uuid[])`, [ids]);
  const routes = await loadRoutes({ ids: (found.rows as any[]).map((row) => row.route_id) });
  let count = 0;
  // A label carries the day, so a pending run has none to print.
  for (const route of routes.filter((entry) => entry.date)) {
    for (const stop of route.stops.filter((entry) => ids.includes(entry.id))) {
      await query(
        `INSERT INTO van_stop_labels (stop_id, route_date, route_name, pieces, printed_by) VALUES ($1, $2::date, $3, $4, $5)
         ON CONFLICT (stop_id) DO UPDATE SET printed_at = NOW(), route_date = EXCLUDED.route_date, route_name = EXCLUDED.route_name, pieces = EXCLUDED.pieces, printed_by = EXCLUDED.printed_by`,
        [stop.id, route.date, route.name, stop.load.pieces, actor],
      );
      count += 1;
    }
  }
  return count;
}

// ---------------------------------------------------------------------------------------------------------------------
// For the other screens
// ---------------------------------------------------------------------------------------------------------------------

export interface OrderOnVan {
  pickListId: string;
  stopId: string;
  routeId: string;
  date: string;
  name: string;
  status: RouteView['status'];
  /** Place in the run, 1 is the first drop. */
  drop: number;
  told: StopContact['status'];
  outcome: 'delivered' | 'failed' | null;
}

/** Which van each of these orders is on. With no ids: every order on a van that has not finished. Cheap: no drive times. */
export async function ordersOnVans(pickListIds?: string[]): Promise<Record<string, OrderOnVan>> {
  await ensureVanRoutes();
  const ids = pickListIds?.filter((id) => UUID.test(id));
  if (pickListIds && !ids?.length) return {};
  const result = await query(
    `SELECT s.id AS stop_id, s.pick_list_id, s.position, s.outcome, r.id AS route_id, r.name, r.status, COALESCE(to_char(r.route_date, 'YYYY-MM-DD'), '') AS date, ${MP_DELIVERY}
       FROM van_route_stops s JOIN van_routes r ON r.id = s.route_id
      WHERE s.pick_list_id IS NOT NULL AND ${ids ? 's.pick_list_id = ANY($1::uuid[])' : `r.status <> 'DONE'`}`,
    ids ? [ids] : [],
  );
  const contacts = await contactsFor((result.rows as any[]).map((row) => row.stop_id));
  const out: Record<string, OrderOnVan> = {};
  for (const row of result.rows as any[]) {
    out[row.pick_list_id] = {
      pickListId: row.pick_list_id, stopId: row.stop_id, routeId: row.route_id, date: row.date, name: text(row.name), status: row.status,
      drop: Number(row.position) + 1, told: contactState(contacts.get(row.stop_id) || [], deliveryDay({ mpDelivery: row.mp_delivery }, row.date)).status,
      outcome: row.outcome === 'delivered' || row.outcome === 'failed' ? row.outcome : null,
    };
  }
  return out;
}

/** For the menu badge: stops on a coming van, loose loads too, whose customer still needs telling the date. */
export async function toTellCount(): Promise<number> {
  await ensureVanRoutes();
  const result = await query(
    `SELECT s.id, to_char(r.route_date, 'YYYY-MM-DD') AS date, ${MP_DELIVERY}
       FROM van_route_stops s JOIN van_routes r ON r.id = s.route_id
      WHERE r.status IN ('PLANNED', 'LOCKED') AND r.route_date IS NOT NULL`,
  );
  const contacts = await contactsFor((result.rows as any[]).map((row) => row.id));
  return (result.rows as any[]).filter((row) => {
    const { status } = contactState(contacts.get(row.id) || [], deliveryDay({ mpDelivery: row.mp_delivery }, row.date));
    return status === 'not_told' || status === 'retell' || status === 'cannot';
  }).length;
}

export { longDate };
)::int), 0) AS n FROM van_routes WHERE route_date IS NOT DISTINCT FROM $1::date`,
    [date, word],
  );
  return `${word} ${Number(used.rows[0].n) + 1}`;
}

export async function createRoute(input: RouteInput, actor: string): Promise<ChangeResult & { routeId: string }> {
  const fields = routeFields(input);
  if (fields.delivery_date && !fields.route_date) throw new VanRouteError(400, 'Give the collection date as well as the delivery date.');
  if (fields.delivery_date && String(fields.delivery_date) < String(fields.route_date)) throw new VanRouteError(400, 'The delivery date is before the van date.');
  let routeId = '';
  const result = await change(actor, 'Added a van', [], async (client) => {
    if (!fields.name) {
      fields.name = await nextRunName(client, fields.route_date ? 'Luton' : 'Pending', (fields.route_date as string) || null);
    }
    fields.created_by = actor;
    const columns = Object.keys(fields);
    const saved = await client.query(
      `INSERT INTO van_routes (${columns.join(', ')}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`,
      columns.map((column) => fields[column]),
    );
    routeId = saved.rows[0].id;
    return { created: [routeId], summary: `Added ${fields.name} for ${longDate((fields.route_date as string) || null)}` };
  });
  return { ...result, routeId };
}

export async function updateRoute(id: string, input: RouteInput, actor: string): Promise<ChangeResult> {
  const fields = routeFields(input);
  const columns = Object.keys(fields);
  if (!columns.length) throw new VanRouteError(400, 'Nothing to change.');
  return change(actor, 'Changed a van', [id], async (client) => {
    const row = await routeRow(client, id);
    const movesDay = 'route_date' in fields && fields.route_date !== row.date_text;
    const day = String(('route_date' in fields ? fields.route_date : row.date_text) || '');
    if (fields.delivery_date && !day) throw new VanRouteError(400, 'Give the collection date as well as the delivery date.');
    if (fields.delivery_date && String(fields.delivery_date) < day) throw new VanRouteError(400, 'The delivery date is before the van date.');
    const altersPlan = movesDay || ['start_time', 'shift_minutes', 'break_minutes', 'load_length_mm', 'load_width_mm', 'load_height_mm', 'payload_kg'].some((column) => column in fields);
    if (altersPlan && row.status !== 'PLANNED') throw new VanRouteError(409, row.status === 'LOCKED' ? `${row.name} is confirmed. Reopen it before changing its day, hours or van size.` : `${row.name} has left the warehouse, so its day, hours and van size cannot be changed.`);
    // A run that gets its first date stops being called pending.
    if (fields.route_date && !row.date_text && /^Pending \d+$/.test(String(fields.name || row.name))) {
      if (!columns.includes('name')) columns.push('name');
      fields.name = await nextRunName(client, 'Luton', fields.route_date as string);
    }
    await client.query(
      `UPDATE van_routes SET ${columns.map((column, i) => `${column} = $${i + 2}`).join(', ')} WHERE id = $1`,
      [id, ...columns.map((column) => fields[column])],
    );
    // A delivery date the van day has passed is no longer agreed.
    await client.query('UPDATE van_routes SET delivery_date = NULL WHERE id = $1 AND delivery_date < route_date', [id]);
    return { summary: movesDay ? `Moved ${row.name} from ${longDate(row.date_text)} to ${longDate((fields.route_date as string) || null)}` : `Changed ${fields.name || row.name} on ${longDate(row.date_text)}` };
  });
}

export async function setRouteStatus(id: string, status: 'PLANNED' | 'LOCKED', actor: string): Promise<ChangeResult> {
  return change(actor, 'Changed a van', [id], async (client) => {
    const row = await routeRow(client, id);
    if (row.status === 'OUT' || row.status === 'DONE') throw new VanRouteError(409, `${row.name} has left the warehouse, so it cannot be ${status === 'LOCKED' ? 'confirmed' : 'reopened'}.`);
    // Confirming is the booking: it needs a collection day and something to take.
    if (status === 'LOCKED' && !row.date_text) throw new VanRouteError(409, `${row.name} has no collection date yet, so it cannot be confirmed.`);
    if (status === 'LOCKED' && !(await client.query(`SELECT 1 FROM van_route_stops WHERE route_id = $1 LIMIT 1`, [id])).rows.length) throw new VanRouteError(409, `${row.name} has no drops, so there is nothing to confirm.`);
    await client.query(`UPDATE van_routes SET status = $2 WHERE id = $1`, [id, status]);
    return { summary: `${status === 'LOCKED' ? 'Confirmed' : 'Reopened'} ${row.name} on ${longDate(row.date_text)}` };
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
  // Drops already made (or failed) keep their place at the front; the rest go nearest the warehouse first.
  const done = route.stops.filter((stop) => stop.outcome);
  const located = route.stops.filter((stop) => stop.located && !stop.outcome);
  const rest = route.stops.filter((stop) => !stop.located && !stop.outcome);
  if (located.length < 2) return [...done, ...located, ...rest].map((stop) => stop.id);
  const problem = await problemFor([route], []);
  // Nearest the warehouse first, furthest last.
  const order = bestOrder(located.map((stop) => problem.pointOf.get(stop.id)!), problem.drive);
  return [...done.map((stop) => stop.id), ...order.map((point) => problem.stopOf.get(point)!), ...rest.map((stop) => stop.id)];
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
                (SELECT r.name || COALESCE(' on ' || to_char(r.route_date, 'YYYY-MM-DD'), ' (no date yet)') FROM van_route_stops s JOIN van_routes r ON r.id = s.route_id WHERE s.pick_list_id = pl.id LIMIT 1) AS on_van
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
  // With no position given, the whole run is put in order, nearest the warehouse first and furthest last. Part of the same change for undo.
  if (input.position == null) await resequence(routeId, { keep: false });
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

/**
 * Moves a stop to another place in its run, or onto another van.
 * On the day: the order of a van that is out can still be changed, and a drop that was not delivered (failed, or never
 * reached) can be carried over to a van that has not left. A delivered drop stays where it is.
 */
export async function moveStop(stopId: string, input: { routeId?: string; position?: number | null }, actor: string): Promise<ChangeResult> {
  if (!UUID.test(stopId)) throw new VanRouteError(404, 'No such stop.');
  const stop = await query(`SELECT route_id, pick_list_id, outcome FROM van_route_stops WHERE id = $1`, [stopId]);
  if (!stop.rows[0]) throw new VanRouteError(404, 'No such stop.');
  const from = stop.rows[0].route_id as string;
  const to = input.routeId || from;
  let note = '';
  const result = await change(actor, 'Moved a stop', [from, to], async (client) => {
    if (to === from) {
      const source = await routeRow(client, from, { forEdit: true, whileOut: true });
      const current = await client.query(`SELECT id FROM van_route_stops WHERE route_id = $1 AND id <> $2 ORDER BY position, created_at`, [to, stopId]);
      const others = (current.rows as any[]).map((row) => row.id);
      const at = input.position != null && Number.isInteger(input.position) ? Math.max(0, Math.min(others.length, input.position)) : others.length;
      await setOrder(client, to, [...others.slice(0, at), stopId, ...others.slice(at)]);
      return { summary: `Moved a stop to place ${at + 1} on ${source.name}, ${longDate(source.date_text)}` };
    }
    const source = await routeRow(client, from);
    const gone = source.status === 'OUT' || source.status === 'DONE';
    if (source.status === 'LOCKED') throw new VanRouteError(409, `${source.name} on ${source.date_text} is confirmed. Reopen it before moving its stops.`);
    if (gone && stop.rows[0].outcome === 'delivered') throw new VanRouteError(409, 'That drop has been delivered, so it stays on its van.');
    const target = await routeRow(client, to, { forEdit: true });
    const current = await client.query(`SELECT id FROM van_route_stops WHERE route_id = $1 ORDER BY position, created_at`, [to]);
    const others = (current.rows as any[]).map((row) => row.id);
    const at = input.position != null && Number.isInteger(input.position) ? Math.max(0, Math.min(others.length, input.position)) : others.length;
    await client.query(`UPDATE van_route_stops SET route_id = $2, outcome = NULL, outcome_note = NULL, outcome_at = NULL WHERE id = $1`, [stopId, to]);
    await setOrder(client, to, [...others.slice(0, at), stopId, ...others.slice(at)]);
    await renumber(client, from);
    if (gone) {
      // The van it left may now have every remaining drop accounted for.
      await client.query(
        `UPDATE van_routes r SET status = CASE WHEN EXISTS (SELECT 1 FROM van_route_stops s WHERE s.route_id = r.id AND s.outcome IS NULL) THEN 'OUT' ELSE 'DONE' END WHERE r.id = $1`,
        [from],
      );
    }
    note = `${gone ? 'Carried over' : 'Moved'} to the van: ${target.name}, ${longDate(target.date_text)}`;
    return { summary: `${gone ? 'Carried a stop over' : 'Moved a stop'} from ${source.name} on ${longDate(source.date_text)} to ${target.name} on ${longDate(target.date_text)}` };
  });
  if (to !== from && input.position == null) await resequence(to, { keep: false });
  if (note && stop.rows[0].pick_list_id) await noteOnOrders([stop.rows[0].pick_list_id], actor, note);
  return result;
}

export async function updateStop(stopId: string, input: { unload_minutes?: unknown; notes?: unknown; unpackaged?: unknown }, actor: string): Promise<ChangeResult> {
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
    if (input.unpackaged !== undefined) await client.query(`UPDATE van_route_stops SET unpackaged = $2 WHERE id = $1`, [stopId, Boolean(input.unpackaged)]);
  });
}

/** Sets the order of stops: the ids given, or nearest the warehouse first when none are given. */
export async function reorderRoute(routeId: string, stopIds: string[] | null, actor: string): Promise<ChangeResult> {
  const ids = stopIds ?? await bestSequence(routeId);
  return change(actor, 'Reordered a van', [routeId], async (client) => {
    const row = await routeRow(client, routeId, { forEdit: true, whileOut: true });
    const current = await client.query(`SELECT id FROM van_route_stops WHERE route_id = $1 ORDER BY position, created_at`, [routeId]);
    const have = (current.rows as any[]).map((stop) => stop.id);
    const wanted = ids.filter((id) => have.includes(id));
    await setOrder(client, routeId, [...wanted, ...have.filter((id) => !wanted.includes(id))]);
    return { summary: stopIds ? `Reordered ${row.name} on ${longDate(row.date_text)}` : `Put ${row.name} on ${longDate(row.date_text)} in order, nearest first` };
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
    const gone = await client.query(`SELECT name FROM van_routes WHERE id = ANY($1::uuid[]) AND status IN ('OUT', 'DONE')`, [ids]);
    if (gone.rows.length) throw new VanRouteError(409, `${gone.rows[0].name} has left the warehouse, so changes to it can no longer be undone.`);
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
    await syncOrders().catch((error) => console.warn('Van plan not written onto the orders:', error?.message || error));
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
  const add = (key: string, postcode: string, load: Load, minutes: number, createdAt?: string | null): boolean => {
    const place = places.get(postcode);
    if (!place) return false;
    list.push(place);
    const point = list.length - 1;
    pointOf.set(key, point);
    stopOf.set(point, key);
    stops.set(point, { point, load, serviceMinutes: minutes, zone: zoneOf(postcode), age: createdAt ? Date.parse(createdAt) : undefined });
    return true;
  };
  const planRoutesList: PlanRoute[] = routes.map((route) => {
    const order: number[] = [];
    for (const stop of route.stops) if (add(stop.id, stop.postcode, stop.load, stop.unloadMinutes, (stop as { createdAt?: string | null }).createdAt)) order.push(pointOf.get(stop.id)!);
    return {
      id: route.id,
      van: route.van,
      shift: { startMinutes: parseClock(route.startTime) ?? 480, shiftMinutes: route.shiftMinutes, breakMinutes: route.breakMinutes },
      order,
    };
  });
  const unlocated: string[] = [];
  for (const extra of extras) {
    if (!add(extra.key, extra.drop.postcode, extra.drop.load, unloadMinutes(extra.drop.load, extra.drop.roomOfChoice), (extra.drop as { createdAt?: string | null }).createdAt)) unlocated.push(extra.key);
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
  return { routes: planRoutesList, stops, drive: (a, b) => (b === 0 && a !== 0 ? 0 : matrix.minutes[a][b]), pointOf, stopOf, matrix, unlocated };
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
    for (const extra of adding) {
      if (extra.drop.namedDelivery && extra.drop.namedDelivery !== route.date) reasons.push(`${extra.drop.pickListNumber} has a delivery day of ${extra.drop.namedDelivery} set on it`);
    }
    if (route.status !== 'PLANNED') reasons.push('This van is confirmed');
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
  /** Also place orders the warehouse cannot pick yet (not paid, on hold, waiting for stock). Default: ready orders only. */
  includeWaiting?: boolean;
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
  const everyCandidate = await loadCandidates(input.pickListIds ? { pickListIds: input.pickListIds } : {});
  const candidates = everyCandidate.filter((candidate) => input.includeWaiting || candidate.ready);
  const notReady = everyCandidate.filter((candidate) => !input.includeWaiting && !candidate.ready);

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
  // An order with a delivery day of its own only goes on a van that runs that day.
  const named = new Map<number, string>();
  for (const extra of extras) {
    const point = rough.pointOf.get(extra.key);
    if (point != null && extra.drop.namedDelivery) named.set(point, extra.drop.namedDelivery);
  }
  const dateOf = new Map(kept.map((route) => [route.id, route.date]));
  const allowed = (point: number, routeId: string) => {
    const day = named.get(point);
    return day && day !== dateOf.get(routeId) ? `Delivery day ${day} is set on the order and no van with room runs that day` : null;
  };
  const first = planRoutes(byDate, waiting, rough.stops, rough.drive, allowed);
  const unplaced = new Map<string, string>(rough.unlocated.map((key) => [key, 'Postcode could not be found']));
  for (const candidate of notReady) {
    unplaced.set(candidate.pickListId, candidate.waitingOn[0] || 'Not ready to pick');
    info.set(candidate.pickListId, { pickListId: candidate.pickListId, stopId: null, pickListNumber: candidate.pickListNumber, customerName: candidate.customerName, postcode: candidate.postcode });
  }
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
      // Drop the newest of the new orders, so the oldest keep their place.
      const removable = order.filter((point) => !fixed.has(point));
      if (!removable.length) break;
      const worst = removable.reduce((newest, point) => ((real.stops.get(point)?.age ?? Infinity) > (real.stops.get(newest)?.age ?? Infinity) ? point : newest));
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
  if (method !== 'call' && method !== 'email' && method !== 'link') throw new VanRouteError(400, 'method must be call or email.');
  if (!['told', 'confirmed', 'no_answer', 'cannot_do'].includes(outcome)) throw new VanRouteError(400, 'outcome must be told, confirmed, no_answer or cannot_do.');
  const { stop, route } = await stopWithRoute(stopId);
  if (!route.date) throw new VanRouteError(409, 'This run has no date to tell the customer yet.');
  const gaveDate = outcome === 'told' || outcome === 'confirmed';
  await query(
    `INSERT INTO van_stop_contacts (stop_id, pick_list_id, method, outcome, told_date, note, by_name) VALUES ($1, $2, $3, $4, $5::date, $6, $7)`,
    [stopId, stop.pickListId, method, outcome, gaveDate || outcome === 'cannot_do' ? deliveryDay(stop, route.date) : null, text(input.note) || null, actor],
  );
  if (stop.pickListId && gaveDate) {
    await noteOnOrders([stop.pickListId], actor, `Customer ${outcome === 'confirmed' ? 'confirmed' : 'told'} van delivery on ${longDate(deliveryDay(stop, route.date))} (${method})`);
  }
  return (await stopWithRoute(stopId)).stop;
}

/** Every stop on a coming van whose customer has no date, or has the wrong one. Soonest first. */
export async function stopsToTell(from?: string): Promise<{ route: Pick<RouteView, 'id' | 'date' | 'name' | 'status'>; stop: StopView }[]> {
  const routes = await loadRoutes({ from: from || isoDate(new Date()) });
  // A van that has left is past telling anyone.
  return routes.filter((route) => route.status === 'PLANNED' || route.status === 'LOCKED').flatMap((route) => route.stops
    .filter((stop) => stop.contact.status === 'not_told' || stop.contact.status === 'retell' || stop.contact.status === 'cannot')
    .map((stop) => ({ route: { id: route.id, date: route.date, name: route.name, status: route.status }, stop })));
}

// ---------------------------------------------------------------------------------------------------------------------
// The day itself: the van leaves, drops are made
// ---------------------------------------------------------------------------------------------------------------------

/**
 * The van has left. Every order on it ships the way a collected SGK order does: it moves to Shipped, the picked stock
 * leaves the warehouse, and the shop order is fulfilled. This cannot be undone.
 * Refused for a later day's van, or with an order that is cancelled, gone or waiting for stock.
 * Also refused while an order is not picked, unless `force` is set (that order still ships, with whatever was picked).
 */
export async function departRoute(id: string, input: { force?: boolean }, actor: string, userId: string): Promise<{ shipped: string[]; skipped: string[] }> {
  const route = await loadRoute(id);
  if (route.status === 'OUT' || route.status === 'DONE') throw new VanRouteError(409, `${route.name} has already left.`);
  if (!route.stops.length) throw new VanRouteError(409, `${route.name} has no stops.`);
  if (route.departBlock) throw new VanRouteError(409, route.departBlock);
  const orders = route.stops.filter((stop) => stop.kind === 'order' && stop.pickListId);
  const open = orders.filter((stop) => OPEN_STATUSES.includes(String(stop.orderStatus)));
  const unpicked = open.filter((stop) => !stop.picked);
  if (unpicked.length && !input.force) {
    throw new VanRouteError(409, `${unpicked.length === 1 ? 'One order is' : `${unpicked.length} orders are`} not picked yet: ${unpicked.map((stop) => stop.pickListNumber).join(', ')}. Pick ${unpicked.length === 1 ? 'it' : 'them'}, take ${unpicked.length === 1 ? 'it' : 'them'} off the van, or send force to ship anyway.`);
  }
  const done = await query(`UPDATE van_routes SET status = 'OUT', departed_at = NOW(), updated_at = NOW() WHERE id = $1 AND status IN ('PLANNED', 'LOCKED') RETURNING id`, [id]);
  if (!done.rows.length) throw new VanRouteError(409, `${route.name} has already left.`);
  const shipped = open.map((stop) => stop.pickListId!);
  // Orders confirmed for MP have now gone, so they leave the MP queue.
  await query(
    `UPDATE collection_bookings SET sent_at = NOW(), updated_at = NOW()
      WHERE pick_list_id = ANY($1::uuid[]) AND courier = 'MP' AND status <> 'cancelled' AND sent_at IS NULL`,
    [shipped],
  );
  await recordPickListEvents({ ids: shipped, actor, action: 'status', summary: `Shipped on our van: ${route.name}, ${longDate(route.date)}`, status: 'DISPATCHED' });
  // The tracking link goes on before the shop is told, so its shipped email carries it. Read again now the van has
  // left: arrival times then run from the time it really went.
  try {
    const gone = route.deliveryDate && route.deliveryDate > route.date ? route : await loadRoute(id);
    // No agreed delivery date, no slot: the shop is told once one is saved.
    const slots = new Map(gone.stops.filter((stop) => stop.pickListId).map((stop) => {
      const day = stop.mpDelivery || gone.deliveryDate;
      return [stop.pickListId!, day ? deliverySlot(day, stop.timing?.arrive) : { date: '', from: '', to: '' }];
    }));
    await prepareMpTracking(shipped, slots);
  } catch (error) {
    console.warn('Making the van tracking links failed', error instanceof Error ? error.message : 'failed');
  }
  for (const pickListId of shipped) {
    await fulfillPickListInMedusa(pickListId).catch((error) => console.warn('Fulfilling the van order failed', error instanceof Error ? error.message : 'failed'));
  }
  await takeStockForShippedLists(shipped, userId).catch((error) => console.warn('Removing van stock failed', error instanceof Error ? error.message : 'failed'));
  return { shipped, skipped: orders.filter((stop) => !open.includes(stop)).map((stop) => stop.pickListNumber) };
}

/** Records a drop as delivered or failed once the van is out. The van is finished when every stop has an outcome. */
export async function recordOutcome(stopId: string, input: { outcome?: unknown; note?: unknown }, actor: string): Promise<{ stop: StopView; route: RouteView }> {
  const outcome = text(input.outcome).toLowerCase();
  if (outcome !== 'delivered' && outcome !== 'failed' && outcome !== 'clear') throw new VanRouteError(400, 'outcome must be delivered, failed or clear.');
  const { stop, route } = await stopWithRoute(stopId);
  if (route.status !== 'OUT' && route.status !== 'DONE') throw new VanRouteError(409, `${route.name} has not left yet. Mark the van as left first.`);
  const value = outcome === 'clear' ? null : outcome;
  await query(`UPDATE van_route_stops SET outcome = $2::text, outcome_note = $3::text, outcome_at = CASE WHEN $2::text IS NULL THEN NULL ELSE NOW() END WHERE id = $1`, [stopId, value, value ? text(input.note) || null : null]);
  const left = await query(`SELECT COUNT(*)::int AS n FROM van_route_stops WHERE route_id = $1 AND outcome IS NULL`, [route.id]);
  await query(`UPDATE van_routes SET status = $2::text, updated_at = NOW() WHERE id = $1`, [route.id, left.rows[0].n === 0 ? 'DONE' : 'OUT']);
  if (stop.pickListId && value) {
    await noteOnOrders([stop.pickListId], actor, value === 'delivered' ? `Delivered by our van (${route.name})` : `Van delivery failed${text(input.note) ? `: ${text(input.note)}` : ''}`);
  }
  // Delivered with no date ever saved: the shop can be told now.
  if (stop.pickListId && value === 'delivered') await releaseDatedDeliveries([stop.pickListId]);
  if (!value) await query(`DELETE FROM van_stop_proof WHERE stop_id = $1`, [stopId]);
  const after = await stopWithRoute(stopId);
  // The customer hears it is delivered, and the next one that the driver is coming, whoever marked the drop.
  if (value) {
    if (value === 'delivered' && stop.pickListId) await sendCustomerUpdate(stop.pickListId, 'delivered', route.id);
    const next = after.route.stops.find((entry) => !entry.outcome);
    if (next?.pickListId && (after.route.deliveryDate || after.route.date) === ukToday()) {
      const driver = after.route.driverName && after.route.driverPhone ? { name: after.route.driverName, phone: after.route.driverPhone } : undefined;
      await sendCustomerUpdate(next.pickListId, 'next', route.id, { driver });
    }
  }
  return after;
}

/** What the driver recorded at the door: who took it in, and a photo (a data: URL of a JPEG or PNG, at most about 1.5 MB). */
export async function saveProof(stopId: string, receivedBy: string, photoDataUrl: string): Promise<void> {
  const name = receivedBy.replace(/\s+/g, ' ').trim().slice(0, 120);
  const match = photoDataUrl.match(/^data:(image\/(?:jpeg|png));base64,([A-Za-z0-9+/=]+)$/);
  const photo = match ? Buffer.from(match[2], 'base64') : null;
  if (photo && photo.length > 1_500_000) throw new VanRouteError(413, 'That photo is too large.');
  if (!name && !photo) return;
  await query(
    `INSERT INTO van_stop_proof (stop_id, received_by, photo, photo_type) VALUES ($1, $2, $3, $4)
     ON CONFLICT (stop_id) DO UPDATE SET received_by = COALESCE(NULLIF(EXCLUDED.received_by, ''), van_stop_proof.received_by),
       photo = COALESCE(EXCLUDED.photo, van_stop_proof.photo), photo_type = COALESCE(EXCLUDED.photo_type, van_stop_proof.photo_type)`,
    [stopId, name, photo, photo ? match![1] : null],
  );
}

export async function loadProofPhoto(stopId: string): Promise<{ type: string; base64: string }> {
  if (!/^[0-9a-f-]{36}$/i.test(stopId)) throw new VanRouteError(404, 'There is no photo for that drop.');
  const found = await query(`SELECT photo, photo_type FROM van_stop_proof WHERE stop_id = $1 AND photo IS NOT NULL`, [stopId]);
  const row = found.rows[0] as { photo: Buffer; photo_type: string } | undefined;
  if (!row) throw new VanRouteError(404, 'There is no photo for that drop.');
  return { type: row.photo_type || 'image/jpeg', base64: row.photo.toString('base64') };
}

/**
 * A delivery date has been saved, or a drop made. Orders that have gone and were waiting for a date get their tracking
 * link and shipped update sent to the shop. Orders the shop already knows about get an email when the day has changed.
 * Orders not yet gone, or still without a date, are left alone.
 */
export async function releaseDatedDeliveries(pickListIds: string[]): Promise<void> {
  if (!pickListIds.length) return;
  try {
    const found = await query(
      `SELECT pl.id, pl.shop_shipped_at IS NOT NULL AS told, s.route_id, s.outcome, to_char(t.delivery_date, 'YYYY-MM-DD') AS told_day,
              COALESCE((SELECT to_char(cb.delivery_date, 'YYYY-MM-DD') FROM collection_bookings cb
                 WHERE cb.pick_list_id = pl.id AND cb.courier = 'MP' AND cb.status <> 'cancelled' AND cb.delivery_date IS NOT NULL LIMIT 1),
               to_char(r.delivery_date, 'YYYY-MM-DD'), CASE WHEN s.outcome = 'delivered' THEN to_char(r.route_date, 'YYYY-MM-DD') END) AS day
         FROM pick_lists pl
         LEFT JOIN van_route_stops s ON s.pick_list_id = pl.id
         LEFT JOIN van_routes r ON r.id = s.route_id
         LEFT JOIN mp_tracking t ON t.pick_list_id = pl.id
        WHERE pl.id = ANY($1::uuid[])
          AND (r.status IN ('OUT', 'DONE') OR EXISTS (SELECT 1 FROM collection_bookings cb
                 WHERE cb.pick_list_id = pl.id AND cb.courier = 'MP' AND cb.status <> 'cancelled' AND cb.sent_at IS NOT NULL))`,
      [pickListIds],
    );
    for (const row of found.rows as { id: string; told: boolean; route_id: string | null; outcome: string | null; told_day: string | null; day: string | null }[]) {
      if (!row.day || (row.told && (row.told_day === row.day || row.outcome))) continue;
      const arrive = row.route_id ? (await loadRoute(row.route_id)).stops.find((entry) => entry.pickListId === row.id)?.timing?.arrive : undefined;
      const slot = deliverySlot(row.day, arrive);
      await prepareMpTracking([row.id], new Map([[row.id, slot]]));
      if (row.told) await sendCustomerUpdate(row.id, 'date', row.day, { day: row.day, from: slot.from, to: slot.to });
      else await fulfillPickListInMedusa(row.id);
    }
  } catch (error) {
    console.warn('Sending the delivery date to the shop failed', error instanceof Error ? error.message : 'failed');
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Labels
// ---------------------------------------------------------------------------------------------------------------------

export interface StopLabels {
  stopId: string;
  labels: VanLabel[];
  /** One ZPL job per label, for the medium printer. */
  jobs: string[];
}

function labelsOf(stop: StopView, route: RouteView): StopLabels {
  const labels = vanLabels({
    orderNumber: stop.pickListNumber,
    name: stop.customerName,
    lines: stop.addressLines,
    postcode: stop.postcode,
    phone: stop.phone,
    date: route.date,
    van: route.name,
    unpackaged: stop.unpackaged,
    roomOfChoice: stop.roomOfChoice,
    items: stop.items.map((item) => ({ title: item.title, sku: item.sku, qty: item.qty, weightKg: item.weightKg, heavy: item.heavy })),
  });
  return { stopId: stop.id, labels, jobs: labels.map(vanLabelZpl) };
}

/** Labels for one stop: one per piece. */
export async function labelsForStop(stopId: string): Promise<StopLabels> {
  const { stop, route } = await stopWithRoute(stopId);
  return labelsOf(stop, route);
}

/**
 * Labels for a whole van, in loading order: the last drop's pieces come off the printer first, because they go in first.
 * `onlyNeeded` leaves out stops whose labels are printed and still right, and drops already made.
 */
export async function labelsForRoute(routeId: string, onlyNeeded = false): Promise<StopLabels[]> {
  const route = await loadRoute(routeId);
  return [...route.stops].reverse()
    .filter((stop) => !onlyNeeded || (!stop.outcome && (!stop.label || stop.label.stale)))
    .map((stop) => labelsOf(stop, route));
}

/** Records that these stops' labels have been printed, with the day and van they carry. */
export async function markLabelsPrinted(stopIds: string[], actor: string): Promise<number> {
  const ids = [...new Set(stopIds.filter((id) => UUID.test(id)))];
  if (!ids.length) return 0;
  const found = await query(`SELECT DISTINCT route_id FROM van_route_stops WHERE id = ANY($1::uuid[])`, [ids]);
  const routes = await loadRoutes({ ids: (found.rows as any[]).map((row) => row.route_id) });
  let count = 0;
  // A label carries the day, so a pending run has none to print.
  for (const route of routes.filter((entry) => entry.date)) {
    for (const stop of route.stops.filter((entry) => ids.includes(entry.id))) {
      await query(
        `INSERT INTO van_stop_labels (stop_id, route_date, route_name, pieces, printed_by) VALUES ($1, $2::date, $3, $4, $5)
         ON CONFLICT (stop_id) DO UPDATE SET printed_at = NOW(), route_date = EXCLUDED.route_date, route_name = EXCLUDED.route_name, pieces = EXCLUDED.pieces, printed_by = EXCLUDED.printed_by`,
        [stop.id, route.date, route.name, stop.load.pieces, actor],
      );
      count += 1;
    }
  }
  return count;
}

// ---------------------------------------------------------------------------------------------------------------------
// For the other screens
// ---------------------------------------------------------------------------------------------------------------------

export interface OrderOnVan {
  pickListId: string;
  stopId: string;
  routeId: string;
  date: string;
  name: string;
  status: RouteView['status'];
  /** Place in the run, 1 is the first drop. */
  drop: number;
  told: StopContact['status'];
  outcome: 'delivered' | 'failed' | null;
}

/** Which van each of these orders is on. With no ids: every order on a van that has not finished. Cheap: no drive times. */
export async function ordersOnVans(pickListIds?: string[]): Promise<Record<string, OrderOnVan>> {
  await ensureVanRoutes();
  const ids = pickListIds?.filter((id) => UUID.test(id));
  if (pickListIds && !ids?.length) return {};
  const result = await query(
    `SELECT s.id AS stop_id, s.pick_list_id, s.position, s.outcome, r.id AS route_id, r.name, r.status, COALESCE(to_char(r.route_date, 'YYYY-MM-DD'), '') AS date, ${MP_DELIVERY}
       FROM van_route_stops s JOIN van_routes r ON r.id = s.route_id
      WHERE s.pick_list_id IS NOT NULL AND ${ids ? 's.pick_list_id = ANY($1::uuid[])' : `r.status <> 'DONE'`}`,
    ids ? [ids] : [],
  );
  const contacts = await contactsFor((result.rows as any[]).map((row) => row.stop_id));
  const out: Record<string, OrderOnVan> = {};
  for (const row of result.rows as any[]) {
    out[row.pick_list_id] = {
      pickListId: row.pick_list_id, stopId: row.stop_id, routeId: row.route_id, date: row.date, name: text(row.name), status: row.status,
      drop: Number(row.position) + 1, told: contactState(contacts.get(row.stop_id) || [], deliveryDay({ mpDelivery: row.mp_delivery }, row.date)).status,
      outcome: row.outcome === 'delivered' || row.outcome === 'failed' ? row.outcome : null,
    };
  }
  return out;
}

/** For the menu badge: stops on a coming van, loose loads too, whose customer still needs telling the date. */
export async function toTellCount(): Promise<number> {
  await ensureVanRoutes();
  const result = await query(
    `SELECT s.id, to_char(r.route_date, 'YYYY-MM-DD') AS date, ${MP_DELIVERY}
       FROM van_route_stops s JOIN van_routes r ON r.id = s.route_id
      WHERE r.status IN ('PLANNED', 'LOCKED') AND r.route_date IS NOT NULL`,
  );
  const contacts = await contactsFor((result.rows as any[]).map((row) => row.id));
  return (result.rows as any[]).filter((row) => {
    const { status } = contactState(contacts.get(row.id) || [], deliveryDay({ mpDelivery: row.mp_delivery }, row.date));
    return status === 'not_told' || status === 'retell' || status === 'cannot';
  }).length;
}

export { longDate };
