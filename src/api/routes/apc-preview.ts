/**
 * APC collection quote and booking.
 * A quote only asks which services can collect. Book collection creates the consignment.
 */

import express, { Response } from 'express';
import { authMiddleware, AuthRequest } from '../../middleware/auth.js';
import { getPool, query } from '../../db/index.js';
import { shipCollectionsDueToday } from '../../lib/ship-todays-collections.js';
import { rememberShipmentTracking } from '../../lib/shipment-tracking.js';
import { returnStockForCancelledCollection, takeStockForBookedCollection } from '../../lib/collection-stock.js';
import { actorName, reopenDispatchedPickList, shipBookedPickList, recordPickListEvents } from '../../lib/pick-list-events.js';
import { fulfillPickListInMedusa } from '../../lib/medusa-fulfillment.js';
import { fitZpl } from '../../lib/zpl-fit.js';
import { addDxCollection, addDxConsignment, collectionPhone, deleteDxConsignment, dxConfigured, DxError, fetchDxLabels, quoteDxCollection } from '../../lib/dx-freight.js';
import { outcomeChange } from '../../lib/return-booking-rules.js';
import { openReturnReplacement, releaseReturnReplacement } from '../../lib/return-replacement.js';
import { markReturnRequestsBooked, reopenReturnRequests } from '../../lib/return-requests.js';
import { collectionDateRefused, weekdayCollectionDates, weekdaysAfter } from '../../lib/apc-days.js';
import { apcAlreadyCancelled, apcAvailabilityItems, apcConsignmentSize, apcDutyItem, appropriateApcServices, northernIrelandPostcode } from '../../lib/apc-service.js';
import { createRoyalMailParcel, deleteRoyalMailOrders, fetchRoyalMailLabelPdf, quoteRoyalMailParcels, readRoyalMailTracking, RoyalMailError, royalMailConfigured, type RoyalMailParcelFormat } from '../../lib/royal-mail.js';
import { isPaid } from '../../lib/payment-status.js';
import { isWorkingDay, isWorkingIsoDay } from '../../lib/working-days.js';
import { sgkOrderNo } from '../../lib/sgk.js';
import { sendBookedToSgkApi, sgkLabelsForBooking } from './sgk.js';
import { apiSendsFor } from '../../lib/sgk-api-send.js';
import { mpLabelsForBooking } from './mp.js';
import { mpDay } from '../../lib/mp.js';
import { isWhiteGlove, setNextDay, setRoomOfChoice, WHITE_GLOVE_MESSAGE } from '../../lib/delivery-services.js';
import { ordersOnVans } from '../../lib/van-routes.js';
import { cancelProoviaOrder, createProoviaOrder, deskDate, fetchProoviaLabel, ProoviaError, prooviaConfigured, quoteProovia } from '../../lib/proovia.js';
import { dropProoviaLabel, isManualProoviaRef, manualDates, manualProoviaQuote, manualProoviaRef, PROOVIA_LABEL_LIMIT, prooviaLabelFormat, readProoviaLabel, saveProoviaLabel } from '../../lib/proovia-manual.js';

function randomBatch(): string {
  return Math.random().toString(16).slice(2, 10).padEnd(8, '0');
}

async function dropReplacements(pickListId: string | undefined, waybill: string, orderNumber = '') {
  if (!pickListId || (!waybill && !orderNumber)) return;
  const rows = await query(
    `SELECT sku, outcome FROM collection_bookings
      WHERE pick_list_id = $1 AND status <> 'cancelled'
        AND COALESCE(direction, 'outbound') = 'return'
        AND (($2 <> '' AND waybill = $2) OR ($3 <> '' AND apc_order_number = $3))`,
    [pickListId, waybill, orderNumber]
  );
  for (const row of rows.rows) {
    await reopenReturnRequests(pickListId, row.sku).catch((error) => {
      console.warn('Reopening the return request failed', error instanceof Error ? error.message : 'failed');
    });
    if (row.outcome !== 'replace') continue;
    await releaseReturnReplacement(pickListId, row.sku).catch((error) => {
      console.warn('Removing the replacement pick failed', error instanceof Error ? error.message : 'failed');
    });
  }
}

import { openCustomCourier } from '../../lib/custom-collections.js';
const router = express.Router();
const PROOVIA_RETURN_MESSAGE = 'A return on a Proovia delivery is arranged with Proovia, not booked here.';
const QUOTE_URL = 'https://apc.hypaship.com/api/3.0/ServiceAvailability.json';
const ORDER_URL = 'https://apc.hypaship.com/api/3.0/Orders.json';
const APC_TIMEOUT_MS = 30_000;
/** Orders being booked right now. One server runs the API, so this stops a double click booking twice. */
const bookingsInFlight = new Set<string>();
const WAREHOUSE_PHONE = '01873900095';
const COLLECTION = {
  CompanyName: 'OVARA PRODUCTS LIMITED',
  AddressLine1: 'Unit B7A, Brecon House',
  AddressLine2: 'Mamhilad Park Estate',
  PostalCode: 'NP4 0HZ',
  City: 'Pontypool',
  County: 'Torfaen',
  CountryCode: 'GB',
  Contact: {
    PersonName: 'Ovara Products',
    PhoneNumber: WAREHOUSE_PHONE,
  },
};

interface PieceInput {
  weightKg?: number | string;
  lengthCm?: number | string;
  widthCm?: number | string;
  heightCm?: number | string;
  reference?: string;
}

function asList<T>(value: T | T[] | null | undefined): T[] {
  if (value == null) return [];
  return Array.isArray(value) ? value : [value];
}

function londonParts(now = new Date()) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/London',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);
  const read = (type: string) => parts.find((part) => part.type === type)?.value || '';
  return {
    year: Number(read('year')),
    month: Number(read('month')),
    day: Number(read('day')),
    weekday: read('weekday'),
    hour: Number(read('hour')),
    minute: Number(read('minute')),
  };
}

function apcDate(year: number, month: number, day: number): string {
  return `${String(day).padStart(2, '0')}/${String(month).padStart(2, '0')}/${year}`;
}

function shiftLondonDate(days: number, now = new Date()) {
  const parts = londonParts(now);
  return londonParts(new Date(Date.UTC(parts.year, parts.month - 1, parts.day + days, 12)));
}

function weekend(weekday: string): boolean {
  return weekday === 'Sat' || weekday === 'Sun';
}

function nextCollectionDate(now = new Date()): string {
  for (let days = 1; days < 8; days += 1) {
    const shifted = shiftLondonDate(days, now);
    if (!weekend(shifted.weekday)) return apcDate(shifted.year, shifted.month, shifted.day);
  }
  const fallback = shiftLondonDate(1, now);
  return apcDate(fallback.year, fallback.month, fallback.day);
}

function londonStamp(now = new Date()): string {
  const parts = londonParts(now);
  const hour = String(parts.hour).padStart(2, '0');
  const minute = String(parts.minute).padStart(2, '0');
  return `${parts.year}${String(parts.month).padStart(2, '0')}${String(parts.day).padStart(2, '0')}${hour}${minute}`;
}

function bookingStamp(value: string): string {
  const match = value.match(/^(\d{2})\/(\d{2})\/(\d{4})(?:\s+(\d{2}):(\d{2}))?/);
  if (!match) return '';
  return `${match[3]}${match[2]}${match[1]}${match[4] || '23'}${match[5] || '59'}`;
}

function dateSortKey(value: string): number {
  const match = value.match(/^(\d{2})\/(\d{2})\/(\d{4})/);
  return match ? Number(`${match[3]}${match[2]}${match[1]}`) : 0;
}

function authHeader(): string | null {
  const user = process.env.APC_USER;
  const password = process.env.APC_PASSWORD;
  if (!user || !password) return null;
  return `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`;
}

function text(value: unknown, fallback = ''): string {
  if (value == null || value === '') return fallback;
  return String(value);
}

async function deliveredCourier(pickListId: string): Promise<'APC' | 'DX' | 'SGK' | 'PROOVIA' | 'MP'> {
  const booked = await query(
    `SELECT courier FROM collection_bookings
      WHERE pick_list_id = $1 AND status <> 'cancelled'
        AND COALESCE(direction, 'outbound') <> 'return'
      ORDER BY created_at DESC
      LIMIT 1`,
    [pickListId]
  );
  const fromBooking = text(booked.rows[0]?.courier).toUpperCase();
  if (fromBooking === 'DX' || fromBooking === 'APC' || fromBooking === 'SGK' || fromBooking === 'PROOVIA' || fromBooking === 'MP') return fromBooking;
  const list = await query(
    `SELECT shipping_method_name, selected_courier_code FROM pick_lists WHERE id = $1`,
    [pickListId]
  );
  const blob = `${text(list.rows[0]?.shipping_method_name)} ${text(list.rows[0]?.selected_courier_code)}`.toUpperCase();
  return blob.includes('DX') ? 'DX' : 'APC';
}

/**
 * GET /api/apc/sent-boxes?pickListId=...
 * The consignments an order was sent on, with every box in each: its tracking number, contents, weight and size.
 * The boxes are recorded for the whole consignment, so each item row repeats them; they are returned once per consignment,
 * with the items that were on it. Read only.
 */
router.get('/sent-boxes', authMiddleware, async (req: AuthRequest, res: Response) => {
  const pickListId = text(req.query.pickListId).trim();
  if (!/^[0-9a-f-]{36}$/i.test(pickListId)) return res.status(400).json({ error: 'Choose an order' });
  try {
    const rows = await query(
      `SELECT sku, courier, service_name, waybill, collection_date, pieces, created_at
         FROM collection_bookings
        WHERE pick_list_id = $1 AND status <> 'cancelled' AND COALESCE(direction, 'outbound') <> 'return'
        ORDER BY created_at, sku`,
      [pickListId]
    );
    const byWaybill = new Map<string, { waybill: string; courier: string; service: string | null; collection_date: string | null; skus: string[]; pieces: { reference: string; title: string; tracking: string; weightKg: number; lengthCm: number; widthCm: number; heightCm: number }[] }>();
    for (const row of rows.rows as any[]) {
      const key = text(row.waybill).trim() || `row-${text(row.sku)}`;
      let entry = byWaybill.get(key);
      if (!entry) {
        entry = {
          waybill: text(row.waybill).trim(),
          courier: text(row.courier).trim(),
          service: row.service_name || null,
          collection_date: row.collection_date || null,
          skus: [],
          pieces: asList<any>(row.pieces).map((piece) => ({
            reference: text(piece?.reference).trim(),
            title: text(piece?.title || piece?.reference).trim() || 'Box',
            tracking: text(piece?.trackingNumber).trim(),
            weightKg: Number(piece?.weightKg) || 0,
            lengthCm: Number(piece?.lengthCm) || 0,
            widthCm: Number(piece?.widthCm) || 0,
            heightCm: Number(piece?.heightCm) || 0,
          })),
        };
        byWaybill.set(key, entry);
      }
      const sku = text(row.sku).trim();
      if (sku && !entry.skus.includes(sku)) entry.skus.push(sku);
    }
    return res.json({ consignments: [...byWaybill.values()] });
  } catch (error) {
    console.error('Sent boxes failed', error instanceof Error ? error.message : 'query failed');
    return res.status(500).json({ error: 'Could not load the boxes that were sent' });
  }
});

/**
 * GET /api/apc/collection-days?count=30
 * The days a courier will collect, from today: weekdays that are not bank holidays. Read only.
 */
router.get('/collection-days', authMiddleware, (req: AuthRequest, res: Response) => {
  const count = Math.min(Math.max(Math.floor(Number(req.query.count)) || 30, 1), 60);
  const days: { date: string; label: string }[] = [];
  for (let offset = 0; offset < 180 && days.length < count; offset += 1) {
    const day = shiftLondonDate(offset);
    const date = `${day.year}-${String(day.month).padStart(2, '0')}-${String(day.day).padStart(2, '0')}`;
    if (!isWorkingIsoDay(date)) continue;
    const label = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', weekday: 'short', day: 'numeric', month: 'short' }).format(new Date(`${date}T12:00:00Z`));
    days.push({ date, label });
  }
  res.json({ days });
});

/** Whether Proovia is booked by hand (no API key), so the screens ask only for the two dates. */
router.get('/proovia/mode', authMiddleware, (_req: AuthRequest, res: Response) => res.json({ manual: !prooviaConfigured() }));

router.post('/quote', authMiddleware, async (req: AuthRequest, res: Response) => {
  const pieces = asList<PieceInput>(req.body?.pieces).slice(0, 20);
  const collectionPostcode = text(req.body?.collectionPostcode).trim();
  const deliveryPostcode = text(req.body?.deliveryPostcode).trim();
  if (!pieces.length) return res.status(400).json({ error: 'Add at least one box' });
  if (!collectionPostcode || !deliveryPostcode) {
    return res.status(400).json({ error: 'Collection and delivery postcodes are required' });
  }
  const returning = text(req.body?.direction).trim().toLowerCase() === 'return';
  const agreedDate = returning ? agreedCollectionDate(req.body?.collectionDate) : '';
  const pickListId = text(req.body?.pickListId).trim();
  const askedCourier = text(req.body?.courier).trim().toUpperCase();
  let courier: 'APC' | 'DX' | 'RM' | 'SGK' | 'PROOVIA' | 'MP' = askedCourier === 'DX' ? 'DX' : askedCourier === 'RM' ? 'RM' : askedCourier === 'SGK' ? 'SGK' : askedCourier === 'PROOVIA' ? 'PROOVIA' : askedCourier === 'MP' ? 'MP' : 'APC';
  if (returning && /^[0-9a-f-]{36}$/i.test(pickListId)) courier = await deliveredCourier(pickListId);
  if (!returning && courier !== 'SGK' && /^[0-9a-f-]{36}$/i.test(pickListId) && (await isWhiteGlove(pickListId))) {
    return res.status(409).json({ error: WHITE_GLOVE_MESSAGE });
  }
  if (process.env.WAREHOUSE_ENV === 'staging' && courier !== 'DX') {
    return res.status(409).json({ error: 'Staging can book DX on the UAT service only.' });
  }
  if (returning && !agreedDate) {
    return res.status(400).json({ error: 'Enter the collection date agreed with the customer. It has to be a collection day: a weekday that is not a bank holiday and has not passed.' });
  }
  if (courier === 'SGK') return res.status(400).json({ error: 'SGK has no quote. Queue the order for SGK collection.' });
  if (courier === 'MP') return res.status(400).json({ error: 'MP has no quote. Add the order to the MP queue.' });
  if (courier === 'PROOVIA') {
    if (returning) return res.status(409).json({ error: PROOVIA_RETURN_MESSAGE });
    if (!prooviaConfigured()) return res.json({ ...manualProoviaQuote(), pieces: pieces.length, collectionPostcode, deliveryPostcode, courier });
    try {
      const quoted = await quoteProovia({
        collectionPostcode,
        deliveryPostcode,
        pieces: pieces.map((piece) => ({
          title: text(piece.reference),
          weightKg: Number(piece.weightKg),
          lengthCm: Number(piece.lengthCm),
          widthCm: Number(piece.widthCm),
          heightCm: Number(piece.heightCm),
        })),
      });
      return res.json({ ...quoted, courier });
    } catch (error) {
      console.error('Proovia quote failed', error instanceof Error ? error.message : 'request failed');
      if (error instanceof ProoviaError) return res.status(error.status).json({ error: error.message });
      return res.status(502).json({ error: 'Could not reach Proovia' });
    }
  }
  if (courier === 'RM') {
    if (returning) return res.status(400).json({ error: 'A return is collected by the courier that delivered it.' });
    if (!royalMailConfigured()) return res.status(500).json({ error: 'Royal Mail is not connected. Add the Click & Drop API key.' });
    try {
      const quoted = await quoteRoyalMailParcels({
        postcode: deliveryPostcode,
        pieces: pieces.map((piece) => ({
          weightKg: Number(piece.weightKg),
          lengthCm: Number(piece.lengthCm),
          widthCm: Number(piece.widthCm),
          heightCm: Number(piece.heightCm),
        })),
      });
      return res.json({ ...quoted, courier, booked: false, pieces: pieces.length, collectionPostcode, deliveryPostcode });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Royal Mail did not return a service list';
      return res.status(error instanceof RoyalMailError ? 409 : 502).json({ error: message });
    }
  }
  if (courier === 'DX') {
    if (!dxConfigured()) return res.status(500).json({ error: 'DX login is not configured' });
    try {
      const quoted = quoteDxCollection({
        pieces: pieces.map((piece) => ({
          weightKg: Number(piece.weightKg),
          lengthCm: Number(piece.lengthCm),
          widthCm: Number(piece.widthCm),
          heightCm: Number(piece.heightCm),
        })),
        collectionPostcode,
        deliveryPostcode,
        collectionDate: returning ? agreedDate : text(req.body?.collectionDate).trim(),
      });
      return res.json({ ...quoted, courier });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Could not build DX collection dates';
      return res.status(400).json({ error: message });
    }
  }

  const remoteUser = authHeader();
  if (!remoteUser) {
    return res.status(500).json({ error: 'APC login is not configured on this computer' });
  }

  const requestedDate = agreedDate || text(req.body?.collectionDate).trim();
  const items = pieces.map((piece) => ({
    Type: 'ALL',
    Weight: text(piece.weightKg, '1'),
    Length: text(piece.lengthCm, '1'),
    Width: text(piece.widthCm, '1'),
    Height: text(piece.heightCm, '1'),
    Reference: text(piece.reference),
  }));
  const boxes = items.map((item) => ({
    weightKg: Number(item.Weight),
    lengthCm: Number(item.Length),
    widthCm: Number(item.Width),
    heightCm: Number(item.Height),
  }));
  const candidates = requestedDate ? [requestedDate] : weekdayCollectionDates(8);
  const quoteItems = apcAvailabilityItems(boxes, items);

  try {
    const byDate = new Map<string, QuotedService[]>();
    let message: unknown = null;
    let unreachable = 0;
    for (const collectionDate of candidates) {
      const entry = await quoteCollectionDate(remoteUser, collectionDate, collectionPostcode, deliveryPostcode, quoteItems);
      if (!entry.ok) {
        unreachable += 1;
        if (requestedDate) break;
        continue;
      }
      if (entry.message) message = entry.message;
      for (const service of entry.services) {
        if (!requestedDate && !openForBooking(service.latestBooking)) continue;
        const date = service.collectionDate || entry.collectionDate;
        const list = byDate.get(date) || [];
        if (!list.some((existing) => existing.code === service.code)) list.push(service);
        byDate.set(date, list);
      }
      const openDays = [...byDate.values()].filter((services) => appropriateApcServices(services, boxes).length).length;
      if (!requestedDate && openDays >= 2) break;
    }
    if (unreachable === candidates.length) return res.status(502).json({ error: 'APC did not return a service list' });
    const offered = [...byDate.entries()]
      .sort((left, right) => dateSortKey(left[0]) - dateSortKey(right[0]))
      .map(([date, services]) => ({ date, services }));
    const collectionDates = offered
      .map((entry) => ({ date: entry.date, services: appropriateApcServices(entry.services, boxes) }))
      .filter((entry) => entry.services.length);
    const services = collectionDates[0]?.services || [];
    if (!collectionDates.length) {
      const apcListedSomething = offered.some((entry) => entry.services.length);
      return res.status(409).json({
        error: apcListedSomething
          ? 'No APC service fits this box. Check the weight and size.'
          : 'APC cannot collect on that date. Call the customer and agree another date.',
      });
    }
    if (returning) {
      const exact = collectionDates.filter((entry) => entry.date === agreedDate && entry.services.length);
      if (!exact.length) {
        return res.status(409).json({ error: 'APC cannot collect on that date. Call the customer and agree another date.' });
      }
      return res.json({
        booked: false,
        courier,
        pieces: items.length,
        collectionPostcode,
        deliveryPostcode,
        collectionDate: agreedDate,
        collectionDates: exact,
        message,
        services: exact[0].services,
      });
    }

    return res.json({
      booked: false,
      pieces: items.length,
      collectionPostcode,
      deliveryPostcode,
      collectionDate: collectionDates[0]?.date || candidates[0] || nextCollectionDate(),
      collectionDates,
      message,
      services,
    });
  } catch (error) {
    console.error('APC quote failed', error instanceof Error ? error.message : 'request failed');
    return res.status(502).json({ error: 'Could not reach APC' });
  }
});

interface QuotedService {
  code: string;
  name: string;
  carrier: string;
  ruleMatch: boolean;
  ruleName: string;
  itemType: string;
  tracked: boolean;
  signed: boolean;
  collectionDate: string;
  estimatedDeliveryDate: string;
  latestBooking: string;
  totalCost: string | null;
  currency: string;
}

function openForBooking(latestBooking: string, now = new Date()): boolean {
  const latest = bookingStamp(latestBooking);
  if (!latest) return true;
  return latest >= londonStamp(now);
}

async function quoteCollectionDate(
  remoteUser: string,
  collectionDate: string,
  collectionPostcode: string,
  deliveryPostcode: string,
  items: { Type: string; Weight: string; Length: string; Width: string; Height: string; Reference: string }[],
): Promise<{ ok: boolean; collectionDate: string; message: unknown; services: QuotedService[] }> {
  const response = await fetch(QUOTE_URL, {
    signal: AbortSignal.timeout(APC_TIMEOUT_MS),
    method: 'POST',
    headers: {
      'remote-user': remoteUser,
      'Content-Type': 'application/json',
      Accept: 'application/json',
    },
    body: JSON.stringify({
      Orders: {
        Order: {
          CollectionDate: collectionDate,
          ReadyAt: '09:00',
          ClosedAt: '17:00',
          Collection: { PostalCode: collectionPostcode, CountryCode: 'GB' },
          Delivery: { PostalCode: deliveryPostcode, CountryCode: 'GB' },
          GoodsInfo: { GoodsValue: '50', Fragile: 'false' },
          ShipmentDetails: {
            NumberOfPieces: String(items.length),
            Items: { Item: items.length === 1 ? items[0] : items },
          },
        },
      },
    }),
  });
  const raw = await response.text();
  let payload: any = null;
  try { payload = JSON.parse(raw); } catch { payload = null; }
  if (!response.ok || !payload) return { ok: false, collectionDate, message: null, services: [] };

  const availability = payload.ServiceAvailability || payload;
  const services = asList<any>(availability.Services?.Service).map((service) => {
    const total = service.TotalCost ?? service.Rate ?? null;
    return {
      code: text(service.ProductCode),
      name: text(service.ServiceName),
      carrier: text(service.Carrier),
      ruleMatch: String(service['@RuleMatch'] || service.RuleMatch || '').toLowerCase() === 'true',
      ruleName: text(service['@RuleMatchName'] || service.RuleMatchName),
      itemType: text(service.ItemType),
      tracked: String(service.Tracked).toLowerCase() === 'true',
      signed: String(service.Signed).toLowerCase() === 'true',
      collectionDate: text(service.CollectionDate),
      estimatedDeliveryDate: text(service.EstimatedDeliveryDate),
      latestBooking: text(service.LatestBookingDateTime),
      totalCost: total == null || total === '' ? null : text(total),
      currency: text(service.Currency),
    };
  }).filter((service) => service.code);
  return { ok: true, collectionDate, message: availability.Messages || null, services };
}

function collectionDateOf(value: unknown): string {
  const raw = text(value).trim();
  if (/^\d{2}\/\d{2}\/\d{4}$/.test(raw)) return raw;
  return nextCollectionDate();
}

/** A return can only be collected on the weekday the customer agreed. */
function agreedCollectionDate(value: unknown, now = new Date()): string {
  const raw = text(value).trim();
  const dmy = raw.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  const iso = raw.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  const day = Number(dmy?.[1] || iso?.[3]);
  const month = Number(dmy?.[2] || iso?.[2]);
  const year = Number(dmy?.[3] || iso?.[1]);
  if (!day || !month || !year) return '';
  const parts = londonParts(new Date(Date.UTC(year, month - 1, day, 12)));
  if (parts.year !== year || parts.month !== month || parts.day !== day) return '';
  if (weekend(parts.weekday) || !isWorkingDay(parts)) return '';
  const today = londonParts(now);
  const key = year * 10000 + month * 100 + day;
  const todayKey = today.year * 10000 + today.month * 100 + today.day;
  if (key < todayKey) return '';
  return apcDate(year, month, day);
}

function fieldErrors(entry: any): string[] {
  const fields = asList<any>(entry?.ErrorFields?.ErrorField || entry?.ErrorFields);
  return fields.map((field) => {
    const name = text(field?.FieldName).trim();
    const message = text(field?.ErrorMessage || field?.Description).trim();
    if (!message) return '';
    return name ? `${name}: ${message}` : message;
  }).filter(Boolean);
}

function apcMessages(node: any): { ok: boolean; detail: string } {
  const raw = node?.Messages?.Message || node?.Messages;
  const list = asList<any>(raw).filter((entry) => entry && (entry.Code || entry.Description || typeof entry === 'string'));
  const codes = list.map((entry) => text(entry?.Code).toUpperCase());
  const detail = list.flatMap((entry) => {
    const description = text(entry?.Description || (typeof entry === 'string' ? entry : '')).trim();
    return [description, ...fieldErrors(entry)].filter(Boolean);
  }).join('. ');
  const ok = !codes.length || codes.every((code) => ['', '0', '00', 'SUCCESS', 'OK'].includes(code));
  return { ok, detail };
}

function findWaybill(order: any): string {
  const direct = text(order?.WayBill || order?.Waybill || order?.CarrierWaybill).trim();
  if (direct) return direct;
  for (const depot of asList<any>(order?.Depots?.Depot)) {
    const value = text(depot?.Waybill || depot?.WayBill).trim();
    if (value) return value;
  }
  return '';
}

function clipApc(value: string, max: number): string {
  const clean = value.replace(/\s+/g, ' ').trim();
  if (clean.length <= max) return clean;
  const cut = clean.slice(0, max + 1);
  const space = cut.lastIndexOf(' ');
  const clipped = (space > Math.floor(max / 2) ? cut.slice(0, space) : clean.slice(0, max)).trim();
  return clipped || clean.slice(0, max);
}

/** APC rejects Address Line 1 and 2 at 64 characters. Keep both lines, breaking on a comma where that still fits. */
function apcStreet(line1: string, line2: string): [string, string] {
  const source = [line1, line2].map((part) => part.replace(/\s+/g, ' ').trim()).filter(Boolean).join(', ');
  const max = 63;
  if (source.length <= max) return [source, ''];
  const comma = source.lastIndexOf(',');
  if (comma > 0) {
    const head = source.slice(0, comma).trim();
    const tail = source.slice(comma + 1).trim();
    if (head && tail && head.length <= max && tail.length <= max) return [head, tail];
  }
  const words = source.split(' ').filter(Boolean);
  const lines: string[] = [];
  let current = '';
  for (const word of words) {
    const piece = word.length > max ? word.slice(0, max) : word;
    if (!current) current = piece;
    else if (`${current} ${piece}`.length <= max) current = `${current} ${piece}`;
    else {
      lines.push(current);
      if (lines.length >= 2) return [lines[0], lines[1] || ''];
      current = piece;
    }
  }
  if (current && lines.length < 2) lines.push(current);
  return [lines[0] || source.slice(0, max), lines[1] || ''];
}

type CustomAddress = { person: string; company: string; email: string; phone: string; line1: string; line2: string; city: string; county: string; postcode: string; country: string };

type ContactInput = { phone: string; email: string };

/** A phone and email typed in for one end of the collection. Empty when neither was given. */
function contactInput(value: unknown, label: string): ContactInput | null {
  if (!value || typeof value !== 'object') return null;
  const row = value as Record<string, unknown>;
  const phone = text(row.phone).trim().slice(0, 30);
  const email = text(row.email).trim().slice(0, 120);
  if (!phone && !email) return null;
  if (phone && !/^[0-9+()\s-]{10,20}$/.test(phone)) throw new Error(`${label}: that does not look like a phone number`);
  if (phone && phone.replace(/\D/g, '').length < 10) throw new Error(`${label}: the phone number is too short`);
  if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new Error(`${label}: that does not look like an email address`);
  return { phone, email };
}

/** An address typed in on the desk, for collecting from, or delivering to, somewhere other than the order's address and the warehouse. */
function customAddress(value: unknown, label: string): CustomAddress | null {
  if (!value || typeof value !== 'object') return null;
  const row = value as Record<string, unknown>;
  const address: CustomAddress = {
    person: text(row.name ?? row.person).replace(/\s+/g, ' ').trim().slice(0, 60),
    company: text(row.company).replace(/\s+/g, ' ').trim().slice(0, 80),
    email: text(row.email).trim().slice(0, 120),
    phone: text(row.phone).trim().slice(0, 30),
    line1: text(row.line1).replace(/\s+/g, ' ').trim().slice(0, 100),
    line2: text(row.line2).replace(/\s+/g, ' ').trim().slice(0, 100),
    city: text(row.city).replace(/\s+/g, ' ').trim().slice(0, 60),
    county: text(row.county).replace(/\s+/g, ' ').trim().slice(0, 60),
    postcode: text(row.postcode).replace(/\s+/g, ' ').trim().toUpperCase().slice(0, 10),
    country: (text(row.country, 'GB').trim().toUpperCase() || 'GB'),
  };
  if (!address.line1 || !address.city || !address.postcode || !(address.person || address.company)) {
    throw new Error(`${label} needs a name, street, town and postcode`);
  }
  if (!['GB', 'UK'].includes(address.country)) throw new Error(`${label} has to be a UK address`);
  if (!/^[A-Z]{1,2}\d[A-Z\d]? ?\d[A-Z]{2}$/.test(address.postcode)) throw new Error(`${label}: that does not look like a UK postcode`);
  address.company = address.company || address.person;
  return address;
}

function deliveryFrom(row: { customer_name?: string; customer_email?: string; shipping_address?: any }) {
  const address = row.shipping_address || {};
  const person = text(`${address.first_name || ''} ${address.last_name || ''}`).trim() || text(row.customer_name).trim();
  const company = text(address.company).trim();
  return {
    company: company || person,
    person,
    email: text(row.customer_email || address.email).trim(),
    phone: text(address.phone).trim(),
    line1: text(address.address_1).trim(),
    line2: text(address.address_2).trim(),
    city: text(address.city).trim(),
    county: text(address.province).trim(),
    postcode: text(address.postal_code).trim().toUpperCase(),
    country: text(address.country_code, 'GB').trim().toUpperCase() || 'GB',
  };
}

/** APC will not create a collection unless PhoneNumber is set. A mobile also goes in MobileNumber. */
function apcContactNumbers(value: string): { PhoneNumber: string; MobileNumber?: string } {
  let digits = value.replace(/[^\d+]/g, '');
  if (digits.startsWith('+44')) digits = `0${digits.slice(3)}`;
  else if (digits.startsWith('0044')) digits = `0${digits.slice(4)}`;
  else if (/^44\d{10}$/.test(digits)) digits = `0${digits.slice(2)}`;
  digits = digits.replace(/\D/g, '').slice(0, 15);
  if (digits.length < 10) return { PhoneNumber: WAREHOUSE_PHONE };
  if (digits.startsWith('07')) return { PhoneNumber: digits, MobileNumber: digits };
  return { PhoneNumber: digits };
}

async function nextBookableApcDate(input: {
  remoteUser: string;
  after: string;
  collectionPostcode: string;
  deliveryPostcode: string;
  items: { Type: string; Weight: string; Length: string; Width: string; Height: string; Reference: string }[];
  boxes: { weightKg: number; lengthCm: number; widthCm: number; heightCm: number }[];
  serviceCode: string;
}): Promise<{ date: string; code: string; name: string } | null> {
  for (const date of weekdaysAfter(input.after, 6)) {
    const entry = await quoteCollectionDate(input.remoteUser, date, input.collectionPostcode, input.deliveryPostcode, input.items);
    if (!entry.ok) continue;
    const open = entry.services.filter((service) => openForBooking(service.latestBooking));
    const fitting = appropriateApcServices(open, input.boxes);
    const chosen = fitting.find((service) => service.code.toUpperCase() === input.serviceCode.toUpperCase())
      || fitting.find((service) => service.ruleMatch)
      || fitting[0];
    if (!chosen) continue;
    return { date: chosen.collectionDate || date, code: chosen.code, name: chosen.ruleName || chosen.name };
  }
  return null;
}

async function placeApcOrder(input: {
  remoteUser: string;
  collectionDate: string;
  serviceCode: string;
  reference: string;
  returning: boolean;
  customerParty: Record<string, unknown>;
  /** Where a return is delivered. The warehouse when left out. */
  destination?: Record<string, unknown>;
  items: { Type: string; Weight: string; Length: string; Width: string; Height: string; Reference: string }[];
}): Promise<{ ok: boolean; accepted: boolean; status: number; detail: string; order: any; waybill: string }> {
  const home = input.destination || COLLECTION;
  const deliveringTo = input.returning ? String(home.PostalCode || '') : String(input.customerParty.PostalCode || '')
  const duty = northernIrelandPostcode(deliveringTo)
  const shipped = duty
    ? input.items.map((item) => ({ ...item, DutyItems: { DutyItem: apcDutyItem(item.Reference) } }))
    : input.items
  const unsure = 'APC did not give a clear reply. Check Hypaship for this order before booking it again.'
  let response: globalThis.Response
  let raw: string
  try {
    response = await fetch(ORDER_URL, {
      signal: AbortSignal.timeout(APC_TIMEOUT_MS),
      method: 'POST',
      headers: {
        'remote-user': input.remoteUser,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({
        Orders: {
          Order: {
            CollectionDate: input.collectionDate,
            ReadyAt: '09:00',
            ClosedAt: '17:00',
            ProductCode: input.serviceCode,
            Reference: input.reference,
            Collection: input.returning ? input.customerParty : COLLECTION,
            Delivery: input.returning ? home : input.customerParty,
            GoodsInfo: { GoodsValue: String(duty ? 50 * input.items.length : 50), Fragile: 'false' },
            ShipmentDetails: {
              NumberOfPieces: String(shipped.length),
              Items: { Item: shipped.length === 1 ? shipped[0] : shipped },
            },
          },
        },
      }),
    });
    raw = await response.text();
  } catch {
    // No reply: APC may still have booked it.
    return { ok: false, accepted: false, status: 504, detail: unsure, order: null, waybill: '' };
  }
  let payload: any = null;
  try { payload = JSON.parse(raw); } catch { payload = null; }
  const order = asList<any>(payload?.Orders?.Order || payload?.Order)[0] || payload;
  const message = order ? apcMessages(order) : { ok: false, detail: '' };
  const waybill = order ? findWaybill(order) : '';
  return {
    ok: response.ok && Boolean(payload) && message.ok && Boolean(waybill),
    accepted: response.ok && Boolean(payload) && message.ok,
    status: response.status,
    detail: payload ? message.detail : unsure,
    order: payload ? order : null,
    waybill,
  };
}

function chunkRows<T>(rows: T[], size: number): T[][] {
  const groups: T[][] = [];
  for (let index = 0; index < rows.length; index += size) groups.push(rows.slice(index, index + size));
  return groups;
}

async function cancelApcWaybill(remoteUser: string, waybill: string) {
  if (!waybill) return;
  await fetch(`https://apc.hypaship.com/api/3.0/Orders/${encodeURIComponent(waybill)}.json?searchtype=CarrierWaybill`, {
    signal: AbortSignal.timeout(APC_TIMEOUT_MS),
    method: 'PUT',
    headers: { 'remote-user': remoteUser, 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ Orders: { Order: { Status: 'CANCELLED' } } }),
  }).catch(() => undefined);
}

/** Every APC waybill booked with this one. A non-conveyable order over 4 boxes is several consignments. */
async function apcConsignmentWaybills(booking: {
  pick_list_id?: string
  waybill?: string
  direction?: string
  collection_date?: string
  created_at?: string
}): Promise<string[]> {
  const waybill = text(booking.waybill).trim();
  if (!booking.pick_list_id || !booking.created_at) return waybill ? [waybill] : [];
  const siblings = await query(
    `SELECT DISTINCT waybill FROM collection_bookings
      WHERE pick_list_id = $1
        AND courier = 'APC'
        AND status <> 'cancelled'
        AND COALESCE(direction, 'outbound') = $2
        AND COALESCE(collection_date, '') = $3
        AND created_at BETWEEN $4::timestamptz - interval '2 minutes' AND $4::timestamptz + interval '2 minutes'`,
    [booking.pick_list_id, booking.direction || 'outbound', booking.collection_date || '', booking.created_at]
  );
  return [...new Set([waybill, ...siblings.rows.map((row) => text(row.waybill).trim())].filter(Boolean))];
}

router.post('/book', authMiddleware, async (req: AuthRequest, res: Response) => {
  const returning = text(req.body?.direction).trim().toLowerCase() === 'return';
  const outcome = text(req.body?.outcome).trim().toLowerCase();
  const agreedDate = returning ? agreedCollectionDate(req.body?.collectionDate) : '';
  const pickListId = text(req.body?.pickListId).trim();
  const askedCourier = text(req.body?.courier).trim().toUpperCase();
  let courier: 'APC' | 'DX' | 'RM' | 'SGK' | 'PROOVIA' | 'MP' = askedCourier === 'DX' ? 'DX' : askedCourier === 'RM' ? 'RM' : askedCourier === 'SGK' ? 'SGK' : askedCourier === 'PROOVIA' ? 'PROOVIA' : askedCourier === 'MP' ? 'MP' : 'APC';
  if (returning && /^[0-9a-f-]{36}$/i.test(pickListId)) courier = await deliveredCourier(pickListId);
  if (!returning && courier !== 'SGK' && courier !== 'MP' && /^[0-9a-f-]{36}$/i.test(pickListId) && (await isWhiteGlove(pickListId))) {
    return res.status(409).json({ error: WHITE_GLOVE_MESSAGE });
  }
  // An order planned onto one of our own vans is not also sent with a carrier. Booking it with MP confirms it on that run.
  let vanDay = '';
  if (!returning && /^[0-9a-f-]{36}$/i.test(pickListId)) {
    const van = (await ordersOnVans([pickListId]).catch(() => ({} as Awaited<ReturnType<typeof ordersOnVans>>)))[pickListId];
    if (van && courier === 'MP' && !van.date) return res.status(409).json({ error: `${van.name} has no collection date yet. Book it once the date is set on Van routes.` });
    if (van && courier === 'MP' && van.status !== 'OUT' && van.status !== 'DONE') vanDay = van.date;
    else if (van) return res.status(409).json({ error: `This order is on our own van (${van.name}, ${van.date || 'no date yet'}). Take it off the van in Van routes before booking a carrier.` });
    // White glove goes with SGK, unless it is planned on our own van.
    if (courier === 'MP' && !vanDay && (await isWhiteGlove(pickListId))) return res.status(409).json({ error: WHITE_GLOVE_MESSAGE });
  }
  if (process.env.WAREHOUSE_ENV === 'staging' && courier !== 'DX') {
    return res.status(409).json({ error: 'Staging can book DX on the UAT service only.' });
  }
  if (courier === 'PROOVIA' && returning) return res.status(409).json({ error: PROOVIA_RETURN_MESSAGE });
  if (courier === 'SGK' && returning) {
    return res.status(409).json({ error: 'A return on an SGK delivery is arranged with SGK. Email operations@sgkdistribution.co.uk.' });
  }
  if (courier === 'MP' && returning) return res.status(409).json({ error: 'A return cannot be booked with MP here.' });
  if (courier === 'MP' && mpDay(req.body?.collectionDate) === undefined) return res.status(400).json({ error: 'The collection day is not a real date' });
  if (returning && outcome && outcome !== 'refund' && outcome !== 'replace' && outcome !== 'collect') {
    return res.status(400).json({ error: 'Choose whether this return is a refund, a replacement, or a collection only.' });
  }
  if (returning && !agreedDate) {
    return res.status(400).json({ error: 'Enter the collection date agreed with the customer. It has to be a collection day: a weekday that is not a bank holiday and has not passed.' });
  }
  let customFrom: CustomAddress | null = null;
  let customTo: CustomAddress | null = null;
  let collectContact: ContactInput | null = null;
  let deliverContact: ContactInput | null = null;
  try {
    customFrom = returning ? customAddress(req.body?.collectionAddress, 'The collection address') : null;
    customTo = returning ? customAddress(req.body?.deliveryAddress, 'The delivery address') : null;
    collectContact = returning ? contactInput(req.body?.collectionContact, 'The collection contact') : null;
    deliverContact = returning ? contactInput(req.body?.deliveryContact, 'The delivery contact') : null;
  } catch (error) {
    return res.status(400).json({ error: error instanceof Error ? error.message : 'That address is not usable' });
  }
  const remoteUser = courier === 'APC' ? authHeader() : null;
  if (courier === 'APC' && !remoteUser) return res.status(500).json({ error: 'APC login is not configured' });
  if (courier === 'DX' && !dxConfigured()) return res.status(500).json({ error: 'DX login is not configured' });
  if (courier === 'RM' && !royalMailConfigured()) return res.status(500).json({ error: 'Royal Mail is not connected. Add the Click & Drop API key.' });

  if (!/^[0-9a-f-]{36}$/i.test(pickListId)) return res.status(400).json({ error: 'Choose an order to book' });
  const serviceCode = courier === 'SGK' || courier === 'MP' ? courier : text(req.body?.serviceCode).trim();
  const serviceName = courier === 'SGK' ? 'SGK home delivery' : courier === 'MP' ? 'MP driver' : text(req.body?.serviceName).trim().slice(0, 120);
  if (!serviceCode) return res.status(400).json({ error: 'Choose a service' });

  // Booked on Proovia's own site: only the two dates are recorded, so no box sizes are needed.
  const byHand = courier === 'PROOVIA' && !prooviaConfigured();
  const pieces = asList<any>(req.body?.pieces).slice(0, 20).map((piece) => ({
    sku: text(piece?.sku).trim(),
    itemSku: text(piece?.itemSku).trim().slice(0, 120),
    title: text(piece?.title).trim().slice(0, 160),
    weightKg: text(piece?.weightKg).trim(),
    lengthCm: text(piece?.lengthCm).trim(),
    widthCm: text(piece?.widthCm).trim(),
    heightCm: text(piece?.heightCm).trim(),
    // SGK is sent a list of items, not box sizes, so a box without a size still goes.
  })).filter((piece) => byHand ? true : courier === 'SGK' || courier === 'MP' ? (piece.itemSku || piece.title) : (piece.weightKg && piece.lengthCm && piece.widthCm && piece.heightCm));
  if (!pieces.length && !byHand) return res.status(400).json({ error: 'Add at least one box' });

  // One booking per order at a time, so a double click cannot buy two collections.
  if (bookingsInFlight.has(pickListId)) {
    return res.status(409).json({ error: 'This order is already being booked. Wait a moment, then refresh.' });
  }
  bookingsInFlight.add(pickListId);

  try {
    const found = await query(
      `SELECT id, pick_list_number, customer_name, customer_email, shipping_address, medusa_order_id,
              is_sandbox, payment_status, purchase_order_number
         FROM pick_lists WHERE id = $1`,
      [pickListId]
    );
    const list = found.rows[0] as { pick_list_number?: string; customer_name?: string; customer_email?: string; shipping_address?: any; medusa_order_id?: string; is_sandbox?: boolean; payment_status?: string | null; purchase_order_number?: string | null } | undefined;
    if (!list) return res.status(404).json({ error: 'Unknown order' });
    // Booking an outbound collection ships the order, so it follows the same payment rule as dispatch.
    if (!returning && !isPaid(list)) {
      return res.status(409).json({ error: 'This order has not been paid yet, so a collection cannot be booked' });
    }
    // SGK gets the order as it is booked, so its delivery service is chosen here.
    if (courier === 'SGK' && !returning) {
      if (typeof req.body?.roomOfChoice === 'boolean') await setRoomOfChoice(pickListId, req.body.roomOfChoice);
      if (typeof req.body?.nextDay === 'boolean') await setNextDay(pickListId, req.body.nextDay);
    }

    if (!returning && /^[0-9a-f-]{36}$/i.test(pickListId)) {
      const custom = await openCustomCourier(pickListId);
      if (custom) return res.status(409).json({ error: `This order is booked with ${custom}. Cancel that collection first.` });
    }

    const requestedSkus = [...new Set(asList<any>(req.body?.skus).map((sku) => text(sku).trim()).filter(Boolean))];
    const skus = requestedSkus.length ? requestedSkus : [...new Set(pieces.map((piece) => piece.sku).filter(Boolean))];
    if (skus.length) {
      const already = await query(
        `SELECT sku FROM collection_bookings
          WHERE pick_list_id = $1 AND sku = ANY($2::text[]) AND status <> 'cancelled'
            AND COALESCE(direction, 'outbound') = $3`,
        [pickListId, skus, returning ? 'return' : 'outbound']
      );
      if (already.rows.length) {
        return res.status(409).json({ error: returning ? 'This item already has a return collection' : 'One of these items already has a collection' });
      }
    }
    const replacementActions = new Map<string, { createOrder: boolean; releaseOrder: boolean }>();
    if (returning && (outcome === 'refund' || outcome === 'replace' || outcome === 'collect')) {
      const choice = outcome === 'replace' ? 'replace' : outcome === 'collect' ? 'collect' : 'refund';
      for (const sku of skus) {
        const current = await query(
          `SELECT status, outcome FROM return_requests
            WHERE pick_list_id = $1 AND sku = $2 AND status <> 'cancelled'
            ORDER BY created_at DESC LIMIT 1`,
          [pickListId, sku]
        );
        const change = outcomeChange(current.rows[0] || null, choice);
        if (!change.ok) return res.status(409).json({ error: change.error });
        replacementActions.set(sku, change);
      }
    }

    const delivery = deliveryFrom(list);
    delivery.phone = collectionPhone(text(list.shipping_address?.phone), text(req.body?.phone));
    // Collecting from an address other than the order's: the typed address replaces it.
    if (customFrom) Object.assign(delivery, { ...customFrom, phone: customFrom.phone ? collectionPhone('', customFrom.phone) : delivery.phone });
    // A new phone or email for whoever is there to hand it over, over the address on file.
    if (collectContact?.phone) delivery.phone = collectionPhone('', collectContact.phone);
    if (collectContact?.email) delivery.email = collectContact.email;
    if (!['GB', 'UK'].includes(delivery.country)) {
      return res.status(400).json({ error: returning ? 'A return can only be collected from a UK address' : `${courier} collections are only booked to a UK address` });
    }
    if (!delivery.line1 || !delivery.city || !delivery.postcode || !delivery.company) {
      return res.status(400).json({ error: 'This order needs a name, street, city and postcode before it can be booked' });
    }

    const items = pieces.map((piece) => ({
      Type: 'ALL',
      Weight: piece.weightKg,
      Length: piece.lengthCm,
      Width: piece.widthCm,
      Height: piece.heightCm,
      Reference: (piece.sku || piece.title || 'Box').slice(0, 30),
    }));
    const reference = text(list.pick_list_number).trim().slice(0, 20);
    let waybill = '';
    let orderNumber = '';
    let bookedService = serviceCode;
    let bookedName = serviceName;
    let collectionDate = (returning ? agreedDate : text(req.body?.collectionDate).trim()).slice(0, 40) || null;
    let deliveryDay = '';
    let savedPieces: { reference: string; trackingNumber: string; title: string; weightKg: string; lengthCm: string; widthCm: string; heightCm: string }[] = [];
    let apcConsignments: { waybill: string; orderNumber: string; pieces: typeof savedPieces }[] = [];

    if (courier === 'SGK' || courier === 'MP') {
      // Nothing is sent from here. The order joins the SGK or MP queue and ships when it is marked sent or collected.
      if (courier === 'MP') {
        try {
          // On a van, the run's day is the collection day. A delivery day, even the same one, means it is agreed.
          deliveryDay = manualDates(vanDay || req.body?.collectionDate, req.body?.deliveryDate).delivery;
        } catch (error) {
          return res.status(400).json({ error: error instanceof Error ? error.message : 'Check the dates' });
        }
      }
      waybill = courier === 'MP' ? `MP-${text(list.pick_list_number)}`.slice(0, 30) : sgkOrderNo(text(list.pick_list_number));
      if (!waybill) return res.status(400).json({ error: 'This order has no number SGK can use' });
      orderNumber = randomBatch();
      collectionDate = vanDay || text(req.body?.collectionDate).trim().slice(0, 40) || null;
      savedPieces = pieces.map((piece) => ({
        reference: (piece.itemSku || piece.sku || piece.title || 'Box').slice(0, 30),
        sku: piece.itemSku || piece.sku,
        trackingNumber: '',
        title: piece.title,
        weightKg: piece.weightKg,
        lengthCm: piece.lengthCm,
        widthCm: piece.widthCm,
        heightCm: piece.heightCm,
      } as any));
    } else if (courier === 'RM') {
      if (returning) return res.status(400).json({ error: 'A return is collected by the courier that delivered it.' });
      const [mailCode, mailFormat] = serviceCode.split('|');
      const packageFormat = (text(req.body?.packageFormat).trim() || mailFormat) as RoyalMailParcelFormat;
      try {
        const booked = await createRoyalMailParcel({
          orderReference: text(list.pick_list_number).trim(),
          serviceCode: mailCode,
          packageFormat,
          recipient: {
            address: {
              fullName: delivery.person.slice(0, 210),
              ...(delivery.company && delivery.company !== delivery.person ? { companyName: delivery.company.slice(0, 100) } : {}),
              addressLine1: delivery.line1.slice(0, 100),
              ...(delivery.line2 ? { addressLine2: delivery.line2.slice(0, 100) } : {}),
              city: (delivery.city || delivery.county).slice(0, 100),
              ...(delivery.county ? { county: delivery.county.slice(0, 100) } : {}),
              postcode: delivery.postcode.slice(0, 20),
              countryCode: (delivery.country || 'GB').slice(0, 3),
            },
            ...(delivery.phone ? { phoneNumber: delivery.phone.slice(0, 25) } : {}),
            ...(delivery.email ? { emailAddress: delivery.email.slice(0, 254) } : {}),
          },
          pieces: pieces.map((piece) => ({
            title: piece.title,
            weightKg: Number(piece.weightKg),
            lengthCm: Number(piece.lengthCm),
            widthCm: Number(piece.widthCm),
            heightCm: Number(piece.heightCm),
          })),
        });
        waybill = booked.trackingNumber;
        orderNumber = String(booked.orderIdentifier);
        bookedService = mailCode;
        collectionDate = text(req.body?.collectionDate).trim().slice(0, 40) || collectionDate;
        savedPieces = pieces.map((piece, index) => ({
          reference: (piece.sku || piece.title || 'Box').slice(0, 30),
          trackingNumber: index === 0 ? booked.trackingNumber : '',
          title: piece.title,
          weightKg: piece.weightKg,
          lengthCm: piece.lengthCm,
          widthCm: piece.widthCm,
          heightCm: piece.heightCm,
        }));
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Royal Mail did not accept the parcel. Nothing was saved.';
        console.error('Royal Mail rejected the parcel', message);
        return res.status(502).json({ error: message });
      }
    } else if (byHand) {
      // Booked on Proovia's own site. Recorded here so the label can be attached and printed.
      // Any day from today: Proovia is booked on their own site, so no list of days applies here.
      let dates;
      try {
        dates = manualDates(req.body?.collectionDate, req.body?.deliveryDate);
      } catch (error) {
        return res.status(400).json({ error: error instanceof Error ? error.message : 'Check the dates' });
      }
      if (!dates.collection) return res.status(400).json({ error: 'Choose the Proovia collection date' });
      if (dates.collection < new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/London' })) {
        return res.status(400).json({ error: 'The collection date has passed' });
      }
      deliveryDay = dates.delivery;
      bookedName = 'Proovia';
      waybill = manualProoviaRef();
      orderNumber = waybill;
      collectionDate = deskDate(dates.collection);
      savedPieces = pieces.map((piece, index) => ({
        reference: (piece.sku || piece.title || 'Box').slice(0, 30),
        trackingNumber: index === 0 ? waybill : '',
        title: piece.title,
        weightKg: piece.weightKg,
        lengthCm: piece.lengthCm,
        widthCm: piece.widthCm,
        heightCm: piece.heightCm,
      }));
    } else if (courier === 'PROOVIA') {
      try {
        const booked = await createProoviaOrder({
          reference,
          serviceCode,
          collectionDate: text(req.body?.collectionDate).trim(),
          collection: {
            name: COLLECTION.Contact.PersonName,
            company: COLLECTION.CompanyName,
            email: text(process.env.PROOVIA_EMAIL).trim(),
            phone: WAREHOUSE_PHONE,
            line1: COLLECTION.AddressLine1,
            line2: COLLECTION.AddressLine2,
            city: COLLECTION.City,
            county: COLLECTION.County,
            postcode: COLLECTION.PostalCode,
          },
          delivery: {
            name: delivery.person,
            company: text(list.shipping_address?.company).trim(),
            email: delivery.email || text(process.env.PROOVIA_EMAIL).trim(),
            phone: delivery.phone,
            line1: delivery.line1,
            line2: delivery.line2,
            city: delivery.city,
            county: delivery.county,
            postcode: delivery.postcode,
          },
          pieces: pieces.map((piece) => ({
            title: piece.title,
            weightKg: Number(piece.weightKg),
            lengthCm: Number(piece.lengthCm),
            widthCm: Number(piece.widthCm),
            heightCm: Number(piece.heightCm),
          })),
        });
        waybill = booked.trackingNumber;
        orderNumber = booked.trackingNumber;
        collectionDate = booked.collectionDate;
        savedPieces = pieces.map((piece, index) => ({
          reference: (piece.sku || piece.title || 'Box').slice(0, 30),
          trackingNumber: index === 0 ? booked.trackingNumber : '',
          title: piece.title,
          weightKg: piece.weightKg,
          lengthCm: piece.lengthCm,
          widthCm: piece.widthCm,
          heightCm: piece.heightCm,
        }));
      } catch (error) {
        const message = error instanceof ProoviaError ? error.message : 'Proovia did not answer. Check the Proovia account before booking this order again.';
        console.error('Proovia booking failed', error instanceof Error ? error.message : 'request failed');
        return res.status(error instanceof ProoviaError ? error.status : 502).json({ error: message });
      }
    } else if (courier === 'DX') {
      try {
        const booked = returning
          ? await addDxCollection({
              reference,
              serviceCode,
              collectionDate: agreedDate,
              collection: {
                name: delivery.person,
                company: text(list.shipping_address?.company).trim(),
                email: delivery.email,
                phone: delivery.phone,
                line1: delivery.line1,
                line2: delivery.line2,
                city: delivery.city,
                county: delivery.county,
                postcode: delivery.postcode,
              },
              ...(deliverContact ? { deliveryContact: deliverContact } : {}),
              ...(customTo ? { delivery: { name: customTo.person || customTo.company, company: customTo.company, email: customTo.email, phone: customTo.phone, line1: customTo.line1, line2: customTo.line2, city: customTo.city, county: customTo.county, postcode: customTo.postcode } } : {}),
              pieces: pieces.map((piece) => ({
                title: piece.title,
                weightKg: Number(piece.weightKg),
                lengthCm: Number(piece.lengthCm),
                widthCm: Number(piece.widthCm),
                heightCm: Number(piece.heightCm),
              })),
            })
          : await addDxConsignment({
              reference,
              serviceCode,
              collectionDate: text(req.body?.collectionDate).trim(),
              delivery: {
                name: delivery.person,
                company: text(list.shipping_address?.company).trim(),
                email: delivery.email,
                phone: delivery.phone,
                line1: delivery.line1,
                line2: delivery.line2,
                city: delivery.city,
                county: delivery.county,
                postcode: delivery.postcode,
              },
              pieces: pieces.map((piece) => ({
                title: piece.title,
                weightKg: Number(piece.weightKg),
                lengthCm: Number(piece.lengthCm),
                widthCm: Number(piece.widthCm),
                heightCm: Number(piece.heightCm),
              })),
            });
        waybill = booked.consignmentNumber;
        orderNumber = booked.routingStream;
        bookedService = booked.serviceCode;
        bookedName = booked.serviceDescription || serviceName;
        collectionDate = booked.collectionDate;
        savedPieces = pieces.map((piece, index) => ({
          reference: (piece.sku || piece.title || 'Box').slice(0, 30),
          trackingNumber: booked.trackingNumbers[index] || '',
          title: piece.title,
          weightKg: piece.weightKg,
          lengthCm: piece.lengthCm,
          widthCm: piece.widthCm,
          heightCm: piece.heightCm,
        }));
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Could not reach DX. Nothing was saved.';
        const status = error instanceof DxError ? error.status : 502;
        console.error('DX rejected the collection', message);
        return res.status(status).json({ error: message });
      }
    } else {
    const contact: Record<string, string> = {};
    if (delivery.person) contact.PersonName = clipApc(delivery.person, 63);
    Object.assign(contact, apcContactNumbers(delivery.phone));
    if (delivery.email) contact.Email = delivery.email;
    const [addressLine1, addressLine2] = apcStreet(delivery.line1, delivery.line2);
    const customerParty = {
      CompanyName: clipApc(delivery.company, 34),
      AddressLine1: addressLine1,
      AddressLine2: addressLine2,
      PostalCode: delivery.postcode,
      City: clipApc(delivery.city, 31),
      County: clipApc(delivery.county, 31),
      CountryCode: 'GB',
      ...(Object.keys(contact).length ? { Contact: contact } : {}),
    };

    const [toLine1, toLine2] = customTo ? apcStreet(customTo.line1, customTo.line2) : ['', ''];
    const toPhone = deliverContact?.phone || customTo?.phone || '';
    const toEmail = deliverContact?.email || customTo?.email || '';
    const destination: Record<string, unknown> | undefined = customTo
      ? {
          CompanyName: clipApc(customTo.company, 34),
          AddressLine1: toLine1,
          AddressLine2: toLine2,
          PostalCode: customTo.postcode,
          City: clipApc(customTo.city, 31),
          County: clipApc(customTo.county, 31),
          CountryCode: 'GB',
          Contact: {
            PersonName: clipApc(customTo.person || customTo.company, 63),
            ...apcContactNumbers(toPhone || WAREHOUSE_PHONE),
            ...(toEmail ? { Email: toEmail } : {}),
          },
        }
      : deliverContact
        ? { ...COLLECTION, Contact: { ...COLLECTION.Contact, ...apcContactNumbers(toPhone || WAREHOUSE_PHONE), ...(toEmail ? { Email: toEmail } : {}) } }
        : undefined;

    let attemptDate = returning ? agreedDate : collectionDateOf(req.body?.collectionDate);
    const tried = new Set<string>();
    const boxes = items.map((item) => ({
      weightKg: Number(item.Weight),
      lengthCm: Number(item.Length),
      widthCm: Number(item.Width),
      heightCm: Number(item.Height),
    }));
    const pieceLimit = apcConsignmentSize(bookedService);
    const itemGroups = pieceLimit && items.length > pieceLimit ? chunkRows(items, pieceLimit) : [items];
    const pieceGroups = pieceLimit && pieces.length > pieceLimit ? chunkRows(pieces, pieceLimit) : [pieces];
    const placedOrders: { waybill: string; orderNumber: string; pieces: typeof savedPieces }[] = [];
    let failed = '';
    for (let group = 0; group < itemGroups.length; group += 1) {
      const groupItems = itemGroups[group];
      const groupPieces = pieceGroups[group] || [];
      const groupReference = itemGroups.length > 1 ? `${reference}-${group + 1}`.slice(0, 20) : reference;
      let placed = await placeApcOrder({
        remoteUser: remoteUser || '',
        collectionDate: attemptDate,
        serviceCode: bookedService,
        reference: groupReference,
        returning,
        customerParty,
        destination,
        items: groupItems,
      });
      tried.add(attemptDate);
      // Only the first consignment may move to a later day. The rest must go with it, or the booking is undone below.
      while (group === 0 && !placed.ok && !returning && collectionDateRefused(placed.detail) && tried.size < 6) {
        const next = await nextBookableApcDate({
          remoteUser: remoteUser || '',
          after: attemptDate,
          collectionPostcode: COLLECTION.PostalCode,
          deliveryPostcode: delivery.postcode,
          items: groupItems,
          boxes: boxes.slice(group * (pieceLimit || boxes.length), group * (pieceLimit || boxes.length) + groupItems.length),
          serviceCode: bookedService,
        });
        if (!next || tried.has(next.date)) break;
        attemptDate = next.date;
        bookedService = next.code;
        bookedName = next.name || bookedName;
        tried.add(attemptDate);
        placed = await placeApcOrder({
          remoteUser: remoteUser || '',
          collectionDate: attemptDate,
          serviceCode: bookedService,
          reference: groupReference,
          returning,
          customerParty,
          destination,
          items: groupItems,
        });
      }
      const order = placed.order;
      if (!placed.accepted || !placed.waybill) {
        failed = placed.detail || 'APC did not accept the collection. Nothing was saved.';
        break;
      }
      if (returning) {
        const bookedDay = text(order?.CollectionDate).trim();
        if (bookedDay && bookedDay !== agreedDate) {
          await cancelApcWaybill(remoteUser || '', placed.waybill);
          failed = `APC booked ${bookedDay} instead of the agreed date ${agreedDate}. That collection was cancelled. Call the customer and agree another date.`;
          break;
        }
        collectionDate = agreedDate;
      }
      const tracked = asList<any>(order?.ShipmentDetails?.Items?.Item);
      const groupSaved = groupPieces.map((piece, index) => ({
        reference: groupItems[index].Reference,
        trackingNumber: text(tracked[index]?.TrackingNumber || tracked.find((item) => text(item?.Reference) === groupItems[index].Reference)?.TrackingNumber),
        title: piece.title,
        weightKg: piece.weightKg,
        lengthCm: piece.lengthCm,
        widthCm: piece.widthCm,
        heightCm: piece.heightCm,
      }));
      placedOrders.push({
        waybill: placed.waybill,
        orderNumber: text(order?.OrderNumber).trim(),
        pieces: groupSaved,
      });
      collectionDate = returning
        ? agreedDate
        : (text(order?.CollectionDate).trim() || attemptDate).slice(0, 40) || null;
    }
    if (placedOrders.length !== itemGroups.length) {
      for (const placed of placedOrders) await cancelApcWaybill(remoteUser || '', placed.waybill);
      console.error('APC rejected the collection', failed);
      return res.status(failed.includes('agreed date') ? 409 : 502).json({ error: failed || 'APC did not accept the collection. Nothing was saved.' });
    }
    apcConsignments = placedOrders;
    waybill = placedOrders[0]?.waybill || '';
    orderNumber = placedOrders[0]?.orderNumber || '';
    savedPieces = placedOrders.flatMap((placed) => placed.pieces);
    }
    const sentAs = asList<any>(req.body?.originalTracking).map((value) => text(value).trim()).filter(Boolean).slice(0, 12);
    const toLine = customTo ? [customTo.company, customTo.line1, customTo.city, customTo.postcode].filter(Boolean).join(', ') : '';
    const summary = [[delivery.company, delivery.line1, delivery.city, delivery.postcode].filter(Boolean).join(', '), toLine ? `to ${toLine}` : ''].filter(Boolean).join(' → ') + (returning && sentAs.length ? ` · sent as ${sentAs.join(', ')}` : '');
    const collectionPostcode = returning ? delivery.postcode : COLLECTION.PostalCode;
    const deliveryPostcode = returning ? (customTo ? customTo.postcode : COLLECTION.PostalCode) : delivery.postcode;
    const rowSkus = skus.length ? skus : [`extra-${Date.now().toString(36)}`];
    const bookingRows = apcConsignments.length > 1
      ? [
          ...rowSkus.map((sku) => ({ sku, waybill: apcConsignments[0].waybill, orderNumber: apcConsignments[0].orderNumber, pieces: savedPieces })),
          ...apcConsignments.slice(1).map((part, index) => ({ sku: `apc-${index + 2}`, waybill: part.waybill, orderNumber: part.orderNumber, pieces: part.pieces })),
        ]
      : rowSkus.map((sku) => ({ sku, waybill, orderNumber, pieces: savedPieces }));

    const client = await getPool().connect().catch(() => null);
    if (!client) {
      console.error('Saving collection failed', 'no database connection');
      return res.status(500).json({ error: `${courier === 'RM' ? 'Royal Mail' : courier} created tracking ${waybill}, but it could not be saved here. Do not book it again.` });
    }
    const saved = [];
    try {
      await client.query('BEGIN');
      for (const row of bookingRows) {
        const inserted = await client.query(
          `INSERT INTO collection_bookings
             (pick_list_id, sku, courier, service_code, service_name, waybill, apc_order_number,
              collection_postcode, delivery_postcode, delivery_summary, pieces, status, collection_date, direction, outcome, driver_notes)
           VALUES ($1, $2, $12, $3, $4, $5, $6, $7, $8, $9, $10::jsonb, 'booked', $11, $13, $14, $15)
           RETURNING id, pick_list_id, sku, courier, service_code, service_name, waybill,
                     collection_postcode, delivery_postcode, delivery_summary, pieces, status, collection_date, direction, outcome, driver_notes, sent_at, apc_order_number, delivery_date`,
          [pickListId, row.sku, bookedService, bookedName || null, row.waybill, row.orderNumber || null, collectionPostcode, deliveryPostcode, summary, JSON.stringify(row.pieces), collectionDate, courier, returning ? 'return' : 'outbound', returning ? outcome : null, courier === 'SGK' ? (text(req.body?.driverNotes).trim().slice(0, 500) || null) : null]
        );
        saved.push(inserted.rows[0]);
      }
      if (deliveryDay) {
        await client.query('UPDATE collection_bookings SET delivery_date = $1 WHERE id = ANY($2::uuid[])', [deliveryDay, saved.map((row) => row.id)]);
        // The rows were read back before the date went on.
        for (const row of saved) row.delivery_date = deliveryDay;
      }
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      if (courier === 'RM') {
        const orderId = Number(orderNumber);
        if (Number.isFinite(orderId) && orderId > 0) {
          await deleteRoyalMailOrders([orderId]).catch((cancelError) => {
            console.error('Royal Mail cleanup failed', cancelError instanceof Error ? cancelError.message : 'cancel failed');
          });
        }
      }
      if (courier === 'PROOVIA' && !isManualProoviaRef(waybill)) {
        await cancelProoviaOrder(waybill).catch((cancelError) => {
          console.error('Proovia cleanup failed', cancelError instanceof Error ? cancelError.message : 'cancel failed');
        });
      }
      console.error('Saving collection failed', error instanceof Error ? error.message : 'query failed');
      return res.status(500).json({ error: `${courier === 'RM' ? 'Royal Mail' : courier} created tracking ${waybill}, but it could not be saved here. Do not book it again.` });
    } finally {
      client.release();
    }

    console.log(`${courier} ${returning ? 'return ' : ''}collection booked ${waybill} for pick list ${pickListId}`);
    const bookedBy = actorName((req as AuthRequest).user);
    let replacement: { id: string; pick_list_number: string } | null = null;
    if (returning && outcome === 'replace') {
      for (const sku of rowSkus) {
        if (!replacementActions.get(sku)?.createOrder) continue;
        replacement = await openReturnReplacement(pickListId, sku).catch((error) => {
          console.warn('Opening the replacement pick failed', error instanceof Error ? error.message : 'failed');
          return replacement;
        });
      }
    }
    if (returning && outcome === 'refund') {
      for (const sku of rowSkus) {
        if (!replacementActions.get(sku)?.releaseOrder) continue;
        await releaseReturnReplacement(pickListId, sku).catch((error) => {
          console.warn('Removing the replacement pick failed', error instanceof Error ? error.message : 'failed');
        });
      }
    }
    if (returning) {
      for (const row of saved) {
        await markReturnRequestsBooked(pickListId, row.sku, row.id, outcome).catch((error) => {
          console.warn('Marking the return request booked failed', error instanceof Error ? error.message : 'failed');
        });
      }
    }
    // SGK collects later: the order ships, and stock leaves, when the queue is marked sent.
    if (!returning && !byHand && courier !== 'SGK' && courier !== 'MP') {
      await shipBookedPickList(pickListId, bookedBy).catch((error) => {
        console.warn('Marking the booked order shipped failed', error instanceof Error ? error.message : 'failed');
      });
    }
    const lead = saved.find((row) => row?.id);
    if (lead?.id && courier !== 'SGK' && courier !== 'MP') {
      if (courier !== 'PROOVIA') warmLabel(lead.id, 'ZPL');
      if (!isManualProoviaRef(waybill)) warmLabel(lead.id, 'PDF');
    }
    const sgk = courier === 'SGK' && !returning ? await sendBookedToSgkApi(pickListId, bookedBy, text(req.user?.id)) : null;
    res.status(201).json({ booked: true, waybill, bookings: saved, replacement, ...(sgk ? { sgk } : {}) });
    if (!returning && !byHand && courier !== 'SGK' && courier !== 'MP') {
      const bookedFor = pickListId;
      const bookedUser = text(req.user?.id);
      void fulfillPickListInMedusa(bookedFor).catch((error) => {
        console.warn('Fulfilling the booked order failed', error instanceof Error ? error.message : 'failed');
      });
      void rememberShipmentTracking(bookedFor).catch((error) => {
        console.warn('Saving shipment tracking failed', error instanceof Error ? error.message : 'failed');
      });
      void takeStockForBookedCollection(bookedFor, bookedUser).catch((error) => {
        console.warn('Removing booked collection stock failed', error instanceof Error ? error.message : 'failed');
      });
      void shipCollectionsDueToday().catch((error) => {
        console.warn('Shipping today\'s collections failed', error instanceof Error ? error.message : 'failed');
      });
    }
    return;
  } catch (error) {
    console.error('Collection booking failed', error instanceof Error ? error.message : 'request failed');
    if (res.headersSent) return;
    return res.status(502).json({ error: `Could not finish the ${courier} booking. Check ${courier} for this order before booking it again.` });
  } finally {
    bookingsInFlight.delete(pickListId);
  }
});

function collectLabels(payload: any): { trackingNumber: string; format: string; content: string }[] {
  const orders = asList<any>(payload?.Orders?.Order || payload?.Order);
  const labels: { trackingNumber: string; format: string; content: string }[] = [];
  for (const order of orders) {
    const items = asList<any>(order?.ShipmentDetails?.Items?.Item);
    for (const item of items) {
      const content = text(item?.Label?.Content);
      if (!content) continue;
      labels.push({
        trackingNumber: text(item.TrackingNumber),
        format: text(item?.Label?.Format, 'PDF'),
        content,
      });
    }
  }
  return labels;
}

/** GET /api/apc/bookings/waiting: orders booked with APC, DX and Proovia that have not shipped yet, for the menu. */
router.get('/bookings/waiting', authMiddleware, async (_req: AuthRequest, res: Response) => {
  try {
    const found = await query(
      `SELECT cb.courier, COUNT(DISTINCT cb.pick_list_id)::int AS n
         FROM collection_bookings cb JOIN pick_lists pl ON pl.id = cb.pick_list_id
        WHERE cb.courier IN ('APC', 'DX', 'PROOVIA') AND cb.status <> 'cancelled' AND COALESCE(cb.direction, 'outbound') <> 'return'
          AND pl.status NOT IN ('DISPATCHED', 'CANCELLED') AND NOT COALESCE(pl.is_archived, false)
        GROUP BY cb.courier`,
    );
    const count = (courier: string) => Number((found.rows as { courier: string; n: number }[]).find((row) => row.courier === courier)?.n || 0);
    return res.json({ apc: count('APC'), dx: count('DX'), proovia: count('PROOVIA') });
  } catch (error) {
    console.error('Counting courier bookings failed', error instanceof Error ? error.message : 'query failed');
    return res.status(500).json({ error: 'Could not count the bookings' });
  }
});

router.get('/bookings', authMiddleware, async (_req: AuthRequest, res: Response) => {
  try {
    const result = await query(
      `SELECT id, pick_list_id, sku, courier, service_code, service_name, waybill,
              collection_postcode, delivery_postcode, delivery_summary, pieces, status, collection_date,
              direction, outcome, created_at, sent_at, driver_notes, apc_order_number,
              to_char(delivery_date, 'YYYY-MM-DD') AS delivery_date, collected_at,
              EXISTS (SELECT 1 FROM proovia_labels l WHERE l.order_ref = collection_bookings.apc_order_number) AS label_attached
       FROM collection_bookings
       WHERE status <> 'cancelled'
         AND COALESCE(direction, 'outbound') ${text(_req.query.direction).trim().toLowerCase() === 'return' ? '=' : '<>'} 'return'
       ORDER BY created_at DESC`
    );
    return res.json({ bookings: result.rows });
  } catch (error) {
    console.error('Collection bookings failed', error instanceof Error ? error.message : 'query failed');
    return res.status(500).json({ error: 'Could not load bookings' });
  }
});

/** The booking made by hand that these routes change, or null after answering why not. */
async function handBooking(req: AuthRequest, res: Response) {
  const id = text(req.params.id);
  const found = /^[0-9a-f-]{36}$/i.test(id)
    ? await query('SELECT pick_list_id, apc_order_number, courier, status, collection_date, to_char(delivery_date, \'YYYY-MM-DD\') AS delivery_date, collected_at FROM collection_bookings WHERE id = $1', [id])
    : { rows: [] };
  const booking = found.rows[0] as { pick_list_id: string; apc_order_number: string; courier: string; status: string; collection_date: string | null; delivery_date: string | null; collected_at: Date | null } | undefined;
  if (!booking || booking.status === 'cancelled') {
    res.status(404).json({ error: 'Unknown booking' });
    return null;
  }
  if (booking.courier !== 'PROOVIA' || !isManualProoviaRef(booking.apc_order_number)) {
    res.status(409).json({ error: 'Only a Proovia collection booked by hand can be changed here' });
    return null;
  }
  return booking;
}

/** { collectionDate?, deliveryDate? } for a collection booked by hand. Only what is sent changes. */
router.patch('/bookings/:id/dates', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const booking = await handBooking(req, res);
    if (!booking) return;
    const body = req.body || {};
    let dates;
    try {
      dates = manualDates('collectionDate' in body ? body.collectionDate : booking.collection_date, 'deliveryDate' in body ? body.deliveryDate : booking.delivery_date);
    } catch (error) {
      return res.status(400).json({ error: error instanceof Error ? error.message : 'Check the dates' });
    }
    if (!dates.collection) return res.status(400).json({ error: 'A collection date is needed' });
    await query(
      `UPDATE collection_bookings SET collection_date = $3, delivery_date = $4, updated_at = NOW()
        WHERE pick_list_id = $1 AND apc_order_number = $2 AND status <> 'cancelled'`,
      [booking.pick_list_id, booking.apc_order_number, deskDate(dates.collection), dates.delivery || null],
    );
    await recordPickListEvents({ ids: [booking.pick_list_id], actor: actorName(req.user), action: 'collection', summary: `Proovia dates: collection ${deskDate(dates.collection)}${dates.delivery ? `, delivery ${deskDate(dates.delivery)}` : ''}` });
    return res.json({ saved: true });
  } catch (error) {
    console.error('Saving Proovia dates failed', error instanceof Error ? error.message : 'query failed');
    return res.status(500).json({ error: 'Could not save the dates' });
  }
});

/** Proovia has taken the goods. Only now does the order ship, stock leave and the shop get told. */
router.post('/bookings/:id/collected', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const booking = await handBooking(req, res);
    if (!booking) return;
    const actor = actorName(req.user);
    const claimed = await query(
      `UPDATE collection_bookings SET collected_at = NOW(), collected_by = $3, updated_at = NOW()
        WHERE pick_list_id = $1 AND apc_order_number = $2 AND status <> 'cancelled' AND collected_at IS NULL RETURNING id`,
      [booking.pick_list_id, booking.apc_order_number, actor],
    );
    if (!claimed.rows.length) return res.status(409).json({ error: 'Already marked collected' });
    await recordPickListEvents({ ids: [booking.pick_list_id], actor, action: 'collection', summary: 'Proovia collected' });
    // The order ships and its stock leaves now, not when it was booked.
    await shipBookedPickList(booking.pick_list_id, actor).catch((error) => {
      console.warn('Marking the collected order shipped failed', error instanceof Error ? error.message : 'failed');
    });
    await takeStockForBookedCollection(booking.pick_list_id, text(req.user?.id)).catch((error) => {
      console.warn('Removing collected stock failed', error instanceof Error ? error.message : 'failed');
    });
    void rememberShipmentTracking(booking.pick_list_id).catch((error) => {
      console.warn('Saving shipment tracking failed', error instanceof Error ? error.message : 'failed');
    });
    const shop = await fulfillPickListInMedusa(booking.pick_list_id).catch((error) => ({ ok: false, error: error instanceof Error ? error.message : 'failed' }));
    if (!shop.ok) console.warn('Telling the shop about a Proovia collection failed', 'error' in shop ? shop.error : '');
    return res.json({ collected: true, shopUpdated: shop.ok });
  } catch (error) {
    console.error('Marking a Proovia collection collected failed', error instanceof Error ? error.message : 'query failed');
    return res.status(500).json({ error: 'Could not mark it collected' });
  }
});

type PrintedLabel = { trackingNumber: string; format: string; content: string };
const labelReady = new Map<string, PrintedLabel[]>();
const labelWait = new Map<string, Promise<PrintedLabel[] | null>>();

/** Fetch the label as soon as the collection is saved, so printing does not wait on the courier again. */
function warmLabel(bookingId: string, format: 'ZPL' | 'PDF') {
  const key = `${bookingId}:${format}`;
  if (labelReady.has(key) || labelWait.has(key)) return;
  const job = loadBookingLabels(bookingId, format)
    .then((labels) => {
      if (labels.length) labelReady.set(key, labels);
      return labels.length ? labels : null;
    })
    .catch((error) => {
      console.warn('Preparing the label failed', error instanceof Error ? error.message : 'failed');
      return null;
    })
    .finally(() => labelWait.delete(key));
  labelWait.set(key, job);
  setTimeout(() => labelReady.delete(key), 10 * 60 * 1000);
}

/** Labels that can change after printing (our own carton labels, a replaced Proovia file) are never kept. */
const changeable = new WeakSet<object>();
function always<T extends object>(labels: T): T {
  changeable.add(labels);
  return labels;
}

async function labelsForPrint(bookingId: string, format: 'ZPL' | 'PDF'): Promise<PrintedLabel[]> {
  const key = `${bookingId}:${format}`;
  const ready = labelReady.get(key);
  if (ready?.length) return ready;
  const waiting = labelWait.get(key);
  if (waiting) {
    const labels = await waiting;
    if (labels?.length) return labels;
  }
  const labels = await loadBookingLabels(bookingId, format);
  if (labels.length && !changeable.has(labels)) labelReady.set(key, labels);
  return labels;
}

async function loadBookingLabels(id: string, format: 'ZPL' | 'PDF'): Promise<PrintedLabel[]> {
  const found = await query(
    `SELECT id, pick_list_id, waybill, apc_order_number, pieces, courier, status, direction, collection_date, created_at
       FROM collection_bookings WHERE id = $1`,
    [id]
  );
  const booking = found.rows[0] as { pick_list_id?: string; waybill?: string; apc_order_number?: string; pieces?: { trackingNumber?: string }[]; courier?: string; status?: string; direction?: string; collection_date?: string; created_at?: string } | undefined;
  if (!booking || booking.status === 'cancelled') {
    throw Object.assign(new Error('Unknown booking'), { status: 404 });
  }
  if (booking.courier === 'MP') {
    if (format !== 'ZPL') throw Object.assign(new Error('MP carton labels print on the label printer.'), { status: 409 });
    return always(await mpLabelsForBooking(id));
  }
  if (booking.courier === 'SGK') {
    // SGK's own paperwork is the exported list. These are our carton labels: order number, customer, address, 1/N.
    if (format !== 'ZPL') throw Object.assign(new Error('SGK carton labels print on the label printer.'), { status: 409 });
    return always(await sgkLabelsForBooking(id));
  }
  const waybill = text(booking.waybill).trim();
  if (booking.courier === 'PROOVIA' && isManualProoviaRef(booking.apc_order_number)) {
    const attached = await readProoviaLabel(text(booking.apc_order_number));
    if (!attached) throw Object.assign(new Error('No Proovia label yet. Attach it on the desk: Picking, Proovia.'), { status: 409 });
    return always([{ trackingNumber: waybill, ...attached }]);
  }
  if (booking.courier === 'RM') {
    const orderId = Number(text(booking.apc_order_number));
    if (!Number.isFinite(orderId) || orderId <= 0) {
      throw Object.assign(new Error('This booking has no Royal Mail postage to print.'), { status: 409 });
    }
    const pdf = await fetchRoyalMailLabelPdf([orderId]);
    let tracking = waybill || await readRoyalMailTracking(orderId);
    if (tracking && !waybill) {
      await query(
        `UPDATE collection_bookings
            SET waybill = $1::text,
                pieces = CASE
                  WHEN jsonb_typeof(pieces) = 'array' AND jsonb_array_length(pieces) > 0
                    THEN jsonb_set(pieces, '{0,trackingNumber}', to_jsonb($1::text), true)
                  ELSE pieces
                END,
                updated_at = NOW()
          WHERE id = $2 AND COALESCE(btrim(waybill), '') = ''`,
        [tracking, id]
      );
    }
    return [{ trackingNumber: tracking || String(orderId), format: 'PDF', content: pdf.toString('base64') }];
  }
  if (!waybill) {
    throw Object.assign(new Error('This booking has no tracking number yet.'), { status: 409 });
  }
  if (booking.courier === 'PROOVIA') {
    return [{ trackingNumber: waybill, format: 'PDF', content: await fetchProoviaLabel(waybill) }];
  }
  if (booking.courier === 'DX') {
    if (!dxConfigured()) throw Object.assign(new Error('DX login is not configured'), { status: 500 });
    const tracking = (Array.isArray(booking.pieces) ? booking.pieces : []).map((piece) => text(piece?.trackingNumber)).filter(Boolean);
    const labels = await fetchDxLabels(waybill, text(booking.apc_order_number) || 'F', format, tracking);
    if (format === 'ZPL') {
      for (const label of labels) {
        const zpl = Buffer.from(label.content, 'base64').toString('latin1');
        if (zpl.includes('^XA')) label.content = Buffer.from(fitZpl(zpl), 'latin1').toString('base64');
      }
    }
    return labels;
  }
  if (booking.courier !== 'APC') {
    throw Object.assign(new Error('This courier cannot print a label here.'), { status: 409 });
  }
  const remoteUser = authHeader();
  if (!remoteUser) {
    throw Object.assign(new Error('APC login is not configured on this computer'), { status: 500 });
  }
  const waybills = await apcConsignmentWaybills(booking);
  const labels: PrintedLabel[] = [];
  for (const number of waybills) {
    const url = `https://apc.hypaship.com/api/3.0/Orders/${encodeURIComponent(number)}.json?labelformat=${format}&markprinted=True&searchtype=CarrierWaybill&labels=True`;
    const response = await fetch(url, {
      signal: AbortSignal.timeout(APC_TIMEOUT_MS),
      headers: {
        'remote-user': remoteUser,
        Accept: 'application/json',
      },
    });
    const raw = await response.text();
    let payload: any = null;
    try { payload = JSON.parse(raw); } catch { payload = null; }
    const foundLabels = payload ? collectLabels(payload) : [];
    if (!response.ok || !foundLabels.length) {
      throw Object.assign(new Error('APC did not return the label. Print it again in a few seconds.'), { status: 502 });
    }
    labels.push(...foundLabels);
  }
  const printed = new Set<string>();
  const unique = labels.filter((label) => {
    const key = `${label.trackingNumber}\n${label.content}`;
    if (printed.has(key)) return false;
    printed.add(key);
    return true;
  });
  labels.length = 0;
  labels.push(...unique);
  if (format === 'ZPL') {
    for (const label of labels) {
      const zpl = Buffer.from(label.content, 'base64').toString('latin1');
      if (zpl.includes('^XA')) label.content = Buffer.from(fitZpl(zpl), 'latin1').toString('base64');
    }
  }
  return labels;
}

router.post('/bookings/:id/label', authMiddleware, async (req: AuthRequest, res: Response) => {
  const id = text(req.params.id);
  if (!/^[0-9a-f-]{36}$/i.test(id)) {
    return res.status(400).json({ error: 'Unknown booking' });
  }
  const format = text(req.query.format).toUpperCase() === 'ZPL' ? 'ZPL' : 'PDF';
  try {
    const labels = await labelsForPrint(id, format);
    if (!labels.length) return res.status(502).json({ error: 'The courier did not return the label. Print it again in a few seconds.' });
    return res.json({ labels });
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Could not reach the courier';
    const status = Number((error as { status?: number }).status) || (error instanceof DxError ? error.status : 502);
    console.error('Label reprint failed', message);
    return res.status(status).json({ error: message });
  }
});

/**
 * The label for a Proovia collection booked by hand: { contentBase64, trackingNumber? }. PDF, PNG or JPG.
 * server.ts gives this path a larger body limit.
 */
router.post('/bookings/:id/proovia-label', authMiddleware, async (req: AuthRequest, res: Response) => {
  const id = text(req.params.id);
  if (!/^[0-9a-f-]{36}$/i.test(id)) return res.status(400).json({ error: 'Unknown booking' });
  const bytes = Buffer.from(text(req.body?.contentBase64), 'base64');
  if (!bytes.length) return res.status(400).json({ error: 'Choose the label file' });
  if (bytes.length > PROOVIA_LABEL_LIMIT) return res.status(413).json({ error: 'That file is over 5 MB' });
  const format = prooviaLabelFormat(bytes);
  if (!format) return res.status(400).json({ error: 'The label has to be a PDF, PNG or JPG' });
  const tracking = text(req.body?.trackingNumber).replace(/\s+/g, '').toUpperCase();
  if (tracking && !/^PR[A-Z0-9]{4,30}$/.test(tracking)) return res.status(400).json({ error: 'A Proovia tracking number starts PR' });
  try {
    const found = await query('SELECT pick_list_id, waybill, apc_order_number, courier, status FROM collection_bookings WHERE id = $1', [id]);
    const booking = found.rows[0] as { pick_list_id: string; waybill: string; apc_order_number: string; courier: string; status: string } | undefined;
    if (!booking || booking.status === 'cancelled') return res.status(404).json({ error: 'Unknown booking' });
    if (booking.courier !== 'PROOVIA' || !isManualProoviaRef(booking.apc_order_number)) {
      return res.status(409).json({ error: 'Only a Proovia collection booked by hand takes an attached label' });
    }
    await saveProoviaLabel(booking.apc_order_number, bytes, format, actorName(req.user));
    if (tracking && tracking !== booking.waybill) {
      await query(
        `UPDATE collection_bookings
            SET waybill = $1::text,
                pieces = CASE WHEN jsonb_typeof(pieces) = 'array' AND jsonb_array_length(pieces) > 0
                  THEN jsonb_set(pieces, '{0,trackingNumber}', to_jsonb($1::text), true) ELSE pieces END,
                updated_at = NOW()
          WHERE pick_list_id = $2 AND apc_order_number = $3 AND status <> 'cancelled'`,
        [tracking, booking.pick_list_id, booking.apc_order_number],
      );
      await query(
        'UPDATE pick_lists SET tracking_number = $1, tracking_url = NULL, updated_at = NOW() WHERE id = $2 AND (tracking_number = $3 OR tracking_number IS NULL)',
        [tracking, booking.pick_list_id, booking.waybill],
      );
      await rememberShipmentTracking(booking.pick_list_id).catch((error) => {
        console.warn('Saving the Proovia tracking link failed', error instanceof Error ? error.message : 'failed');
      });
    }
    labelReady.clear();
    return res.json({ attached: true, format });
  } catch (error) {
    console.error('Attaching a Proovia label failed', error instanceof Error ? error.message : 'query failed');
    return res.status(500).json({ error: 'Could not save the label' });
  }
});

router.post('/bookings/:id/cancel', authMiddleware, async (req: AuthRequest, res: Response) => {
  const id = text(req.params.id);
  if (!/^[0-9a-f-]{36}$/i.test(id)) {
    return res.status(400).json({ error: 'Unknown booking' });
  }

  try {
    const found = await query(
      `SELECT id, pick_list_id, waybill, apc_order_number, courier, status, direction, collection_date, created_at
       FROM collection_bookings WHERE id = $1`,
      [id]
    );
    const booking = found.rows[0] as {
      pick_list_id?: string; waybill?: string; apc_order_number?: string; courier?: string; status?: string; direction?: string; collection_date?: string; created_at?: string
    } | undefined;
    if (!booking) return res.status(404).json({ error: 'Unknown booking' });
    if (booking.status === 'cancelled') return res.json({ cancelled: true });
    const waybill = text(booking.waybill).trim();
    if (booking.courier === 'RM') {
      const orderId = Number(text(booking.apc_order_number));
      if (!Number.isFinite(orderId) || orderId <= 0) return res.status(409).json({ error: 'This booking has no Royal Mail postage to cancel.' });
      try {
        await deleteRoyalMailOrders([orderId]);
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Royal Mail did not cancel the postage. It is still booked here.';
        return res.status(502).json({ error: message });
      }
      if (booking.direction === 'return') await dropReplacements(booking.pick_list_id, waybill, String(orderId));
      await query(
        `UPDATE collection_bookings
            SET status = 'cancelled', updated_at = NOW()
          WHERE pick_list_id = $1 AND apc_order_number = $2 AND status <> 'cancelled'`,
        [booking.pick_list_id, String(orderId)]
      );
      if (waybill && booking.direction !== 'return') {
        await query(
          `UPDATE pick_lists
              SET tracking_number = NULL, carrier = NULL, updated_at = NOW()
            WHERE id = $1 AND tracking_number = $2`,
          [booking.pick_list_id, waybill]
        );
      }
      if (booking.pick_list_id && booking.direction !== 'return') {
        await returnStockForCancelledCollection(booking.pick_list_id, waybill, text(req.user?.id)).catch((error) => {
          console.warn('Returning cancelled collection stock failed', error instanceof Error ? error.message : 'failed');
        });
        await reopenDispatchedPickList(booking.pick_list_id, actorName(req.user)).catch((error) => {
          console.warn('Moving the cancelled collection back to picked failed', error instanceof Error ? error.message : 'failed');
        });
      }
      return res.json({ cancelled: true });
    }
    if (booking.courier === 'SGK' || booking.courier === 'MP') {
      const sent = await query(`SELECT 1 FROM collection_bookings WHERE pick_list_id = $1 AND apc_order_number = $2 AND sent_at IS NOT NULL LIMIT 1`, [booking.pick_list_id, text(booking.apc_order_number)]);
      if (sent.rows.length) return res.status(409).json({ error: `${booking.courier} has already collected this order. Contact ${booking.courier} to arrange a return.` });
      if (booking.courier === 'SGK' && booking.pick_list_id) {
        const api = (await apiSendsFor([booking.pick_list_id])).get(booking.pick_list_id);
        if (api?.status === 'sending' || api?.status === 'booked') return res.status(409).json({ error: 'SGK has this order. Cancel it with SGK.' });
      }
      await query(
        `UPDATE collection_bookings SET status = 'cancelled', updated_at = NOW()
          WHERE pick_list_id = $1 AND apc_order_number = $2 AND status <> 'cancelled'`,
        [booking.pick_list_id, text(booking.apc_order_number)]
      );
      return res.json({ cancelled: true });
    }
    if (booking.courier === 'DX' || booking.courier === 'PROOVIA') {
      const proovia = booking.courier === 'PROOVIA';
      if (!proovia && !dxConfigured()) return res.status(500).json({ error: 'DX login is not configured' });
      try {
        // A collection booked by hand is cancelled on Proovia's own site; only our record is removed.
        if (proovia && isManualProoviaRef(booking.apc_order_number)) await dropProoviaLabel(text(booking.apc_order_number));
        else if (proovia) await cancelProoviaOrder(waybill);
        else await deleteDxConsignment(waybill, text(booking.apc_order_number) || 'F');
      } catch (error) {
        const message = error instanceof Error ? error.message : `${proovia ? 'Proovia' : 'DX'} did not cancel the collection. It is still booked here.`;
        return res.status(502).json({ error: message });
      }
      await dropReplacements(booking.pick_list_id, waybill);
      await query(
        `UPDATE collection_bookings
            SET status = 'cancelled', updated_at = NOW()
          WHERE pick_list_id = $1 AND waybill = $2 AND status <> 'cancelled'`,
        [booking.pick_list_id, waybill]
      );
      if (waybill && booking.direction !== 'return') {
        await query(
          `UPDATE pick_lists
              SET tracking_number = NULL, carrier = NULL, updated_at = NOW()
            WHERE id = $1 AND tracking_number = $2`,
          [booking.pick_list_id, waybill]
        );
      }
      if (booking.pick_list_id && waybill && booking.direction !== 'return') {
        await returnStockForCancelledCollection(booking.pick_list_id, waybill, text(req.user?.id)).catch((error) => {
          console.warn('Returning cancelled collection stock failed', error instanceof Error ? error.message : 'failed');
        });
        await reopenDispatchedPickList(booking.pick_list_id, actorName(req.user)).catch((error) => {
          console.warn('Moving the cancelled collection back to picked failed', error instanceof Error ? error.message : 'failed');
        });
      }
      return res.json({ cancelled: true });
    }
    if (booking.courier !== 'APC') return res.status(409).json({ error: 'Only an APC or DX collection can be cancelled here.' });
    const remoteUser = authHeader();
    if (!remoteUser) return res.status(500).json({ error: 'APC login is not configured on this computer' });

    const waybills = await apcConsignmentWaybills(booking);
    if (!waybills.length) return res.status(409).json({ error: 'This booking has no APC order to cancel.' });
    const cancelled: string[] = [];
    let cancelError = '';
    for (const number of waybills) {
      const url = `https://apc.hypaship.com/api/3.0/Orders/${encodeURIComponent(number)}.json?searchtype=CarrierWaybill`;
      const response = await fetch(url, {
        signal: AbortSignal.timeout(APC_TIMEOUT_MS),
        method: 'PUT',
        headers: {
          'remote-user': remoteUser,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({ Orders: { Order: { Status: 'CANCELLED' } } }),
      });
      const raw = await response.text();
      let payload: any = null;
      try { payload = JSON.parse(raw); } catch { payload = null; }
      const order = payload ? (asList<any>(payload?.Orders?.Order || payload?.Order)[0] || payload) : null;
      const message = order ? apcMessages(order) : { ok: false, detail: '' };
      const detail = `${message.detail} ${raw}`.toLowerCase();
      const alreadyGone = apcAlreadyCancelled(detail);
      if ((!response.ok || !message.ok) && !alreadyGone) {
        cancelError = message.detail || `APC did not cancel consignment ${number}. It is still booked here.`;
        continue;
      }
      cancelled.push(number);
    }
    if (cancelled.length) {
      await dropReplacements(booking.pick_list_id, waybill);
      await query(
        `UPDATE collection_bookings
            SET status = 'cancelled', updated_at = NOW()
          WHERE pick_list_id = $1 AND waybill = ANY($2::text[]) AND status <> 'cancelled'`,
        [booking.pick_list_id, cancelled]
      );
    }
    if (cancelError) return res.status(502).json({ error: cancelError });
    if (waybills.length && booking.direction !== 'return') {
      await query(
        `UPDATE pick_lists
            SET tracking_number = NULL, carrier = NULL, updated_at = NOW()
          WHERE id = $1 AND tracking_number = ANY($2::text[])`,
        [booking.pick_list_id, waybills]
      );
    }
    if (booking.pick_list_id && waybill && booking.direction !== 'return') {
      await returnStockForCancelledCollection(booking.pick_list_id, waybill, text(req.user?.id)).catch((error) => {
        console.warn('Returning cancelled collection stock failed', error instanceof Error ? error.message : 'failed');
      });
      await reopenDispatchedPickList(booking.pick_list_id, actorName(req.user)).catch((error) => {
        console.warn('Moving the cancelled collection back to picked failed', error instanceof Error ? error.message : 'failed');
      });
    }
    return res.json({ cancelled: true });
  } catch (error) {
    console.error('APC cancel failed', error instanceof Error ? error.message : 'request failed');
    return res.status(502).json({ error: 'Could not reach APC. The collection is still booked here.' });
  }
});

const FAMILY_RULES: [RegExp, string][] = [
  [/^fern-/, 'Fern'],
  [/multidesk/, 'MultiDesk'],
  [/multidrawer|multi-drawer/, 'MultiDrawer'],
  [/filing-cabinet/, 'Filing Cabinets'],
  [/locker/, 'Lockers'],
  [/note-pedestal|pedestal/, 'Pedestals'],
  [/plan-file|plan-chest/, 'Plan Files'],
  [/home-filer|suspension-filing/, 'Home Filer'],
  [/glide/, 'Glide'],
  [/^bob-/, 'BOB'],
];

function familyFromHandle(handle: string): string {
  const value = handle.toLowerCase();
  for (const [rule, label] of FAMILY_RULES) if (rule.test(value)) return label;
  return '';
}

function codesFromQuery(value: unknown): string[] {
  return [...new Set(String(value || '').split(',').map((code) => code.trim().toUpperCase()).filter(Boolean))];
}

interface TemplatePiece {
  title: string
  productCode: string
  weightKg: string
  lengthCm: string
  widthCm: string
  heightCm: string
  custom: boolean
  boxCode: string
}

function cleanPieces(value: unknown): TemplatePiece[] {
  return asList<any>(value).slice(0, 20).map((piece) => ({
    title: text(piece?.title).trim().slice(0, 160),
    productCode: text(piece?.productCode).trim().toUpperCase().slice(0, 80),
    weightKg: text(piece?.weightKg).trim(),
    lengthCm: text(piece?.lengthCm).trim(),
    widthCm: text(piece?.widthCm).trim(),
    heightCm: text(piece?.heightCm).trim(),
    custom: piece?.custom === true || !text(piece?.productCode).trim(),
    boxCode: text(piece?.boxCode).trim(),
  })).filter((piece) => piece.weightKg && piece.lengthCm && piece.widthCm && piece.heightCm);
}

function pieceKey(pieces: TemplatePiece[]): string {
  return pieces
    .map((piece) => [piece.title, piece.productCode, piece.weightKg, piece.lengthCm, piece.widthCm, piece.heightCm, piece.custom ? '1' : '0'].join('|'))
    .sort()
    .join('\n');
}

function cleanTags(value: unknown): string[] {
  const tags = asList<unknown>(value).map((tag) => text(tag).trim()).filter(Boolean);
  return [...new Set(tags)].slice(0, 12);
}

async function tagsForProducts(codes: string[]) {
  const ranges = await query(`SELECT product_range, product_label, match_rules FROM box_size_requirements ORDER BY sort_order, product_range`);
  const families = new Set<string>(FAMILY_RULES.map((rule) => rule[1]));
  const types = new Set<string>();
  for (const row of ranges.rows as { product_range: string; product_label: string }[]) {
    if (row.product_range) families.add(row.product_range);
    if (row.product_label) types.add(row.product_label);
  }
  const suggested = new Set<string>();
  if (codes.length) {
    const products = await query(
      `SELECT DISTINCT product_handle, product_title
         FROM wms_products
        WHERE upper(variant_sku) = ANY($1::text[])
           OR EXISTS (SELECT 1 FROM unnest($1::text[]) code WHERE upper(variant_sku) LIKE code || '-%')`,
      [codes]
    );
    for (const product of products.rows as { product_handle: string | null; product_title: string | null }[]) {
      const handle = String(product.product_handle || '');
      const title = String(product.product_title || '');
      const family = familyFromHandle(handle);
      if (family) suggested.add(family);
      const variant = { title, handle, width_mm: null as number | null };
      for (const row of ranges.rows as { product_range: string; product_label: string; match_rules: { field?: string; contains?: string; width_mm?: number }[] }[]) {
        const rules = Array.isArray(row.match_rules) ? row.match_rules : [];
        const matched = rules.some((rule) => {
          const haystack = (rule.field === 'handle' ? handle : title).toLowerCase();
          if (!haystack.includes(String(rule.contains || '').toLowerCase())) return false;
          return rule.width_mm == null || variant.width_mm === rule.width_mm;
        });
        if (!matched) continue;
        if (row.product_range) suggested.add(row.product_range);
        if (row.product_label) suggested.add(row.product_label);
      }
    }
  }
  return {
    suggested: [...suggested],
    options: [
      ...[...families].sort().map((label) => ({ group: 'Family', label })),
      ...[...types].sort().map((label) => ({ group: 'Type', label })),
    ],
  };
}

router.get('/templates', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const codes = codesFromQuery(req.query.codes);
    const tags = await tagsForProducts(codes);
    if (!codes.length) return res.json({ templates: [], tagOptions: tags.options, suggestedTags: [] });
    const found = await query(
      `SELECT id, name, product_code, tags, pieces, updated_at
         FROM booking_templates
        WHERE upper(product_code) = ANY($1::text[])
           OR ($2::text[] <> '{}' AND tags ?| $2::text[])
        ORDER BY updated_at DESC`,
      [codes, tags.suggested]
    );
    return res.json({ templates: found.rows, tagOptions: tags.options, suggestedTags: tags.suggested });
  } catch (error) {
    console.error('Booking templates failed', error instanceof Error ? error.message : 'query failed');
    return res.status(500).json({ error: 'Could not load templates' });
  }
});

router.post('/templates', authMiddleware, async (req: AuthRequest, res: Response) => {
  const productCode = text(req.body?.productCode).trim().toUpperCase();
  const pieces = cleanPieces(req.body?.pieces);
  if (!productCode) return res.status(400).json({ error: 'A product code is required' });
  if (!pieces.length) return res.status(400).json({ error: 'Add at least one box' });
  const name = text(req.body?.name).trim().slice(0, 160) || pieces.map((piece) => piece.title || 'Extra box').join(' + ').slice(0, 160);
  const tags = cleanTags(req.body?.tags);
  try {
    const existing = await query(
      `SELECT id, name, product_code, tags, pieces, updated_at
         FROM booking_templates WHERE upper(product_code) = $1`,
      [productCode]
    );
    const same = (existing.rows as { pieces: TemplatePiece[] }[]).find((row) => pieceKey(cleanPieces(row.pieces)) === pieceKey(pieces));
    if (same) return res.json({ template: same, created: false });
    const saved = await query(
      `INSERT INTO booking_templates (name, product_code, tags, pieces)
       VALUES ($1, $2, $3::jsonb, $4::jsonb)
       RETURNING id, name, product_code, tags, pieces, updated_at`,
      [name, productCode, JSON.stringify(tags), JSON.stringify(pieces)]
    );
    return res.status(201).json({ template: saved.rows[0], created: true });
  } catch (error) {
    console.error('Save booking template failed', error instanceof Error ? error.message : 'query failed');
    return res.status(500).json({ error: 'Could not save the template' });
  }
});

router.patch('/templates/:id', authMiddleware, async (req: AuthRequest, res: Response) => {
  const id = text(req.params.id);
  if (!/^[0-9a-f-]{36}$/i.test(id)) return res.status(400).json({ error: 'Unknown template' });
  const name = req.body?.name != null ? text(req.body.name).trim().slice(0, 160) : null;
  const tags = req.body?.tags != null ? cleanTags(req.body.tags) : null;
  if (!name && !tags) return res.status(400).json({ error: 'Nothing to change' });
  try {
    const saved = await query(
      `UPDATE booking_templates
          SET name = COALESCE($2, name),
              tags = COALESCE($3::jsonb, tags),
              updated_at = NOW()
        WHERE id = $1
        RETURNING id, name, product_code, tags, pieces, updated_at`,
      [id, name || null, tags ? JSON.stringify(tags) : null]
    );
    if (!saved.rows[0]) return res.status(404).json({ error: 'Unknown template' });
    return res.json({ template: saved.rows[0] });
  } catch (error) {
    console.error('Update booking template failed', error instanceof Error ? error.message : 'query failed');
    return res.status(500).json({ error: 'Could not update the template' });
  }
});

export default router;
