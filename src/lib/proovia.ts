/**
 * Proovia Partners API (https://partners.proovia.uk/docs/): two-person furniture delivery.
 * PROOVIA_API_KEY and PROOVIA_PRODUCT_ID are required. PROOVIA_BASE_URL defaults to the live service;
 * set it to https://sandbox.partners.proovia.uk to test. PROOVIA_EMAIL is the account contact for collections.
 * Limit: 50 requests a minute.
 */

const LIVE_URL = 'https://partners.proovia.uk';
const TIMEOUT_MS = 30_000;
/** Collection days offered per quote. Each one costs a delivery-slot request. */
const COLLECTION_DAYS = 3;
const DELIVERY_DAYS = 5;
/** The levels we book: ground floor, or one floor up. */
const LEVELS = [['ground', 'ground floor'], ['first_floor', 'first floor']] as const;

export class ProoviaError extends Error {
  constructor(message: string, readonly status = 502) {
    super(message);
  }
}

export interface ProoviaBox { title: string; weightKg: number; lengthCm: number; widthCm: number; heightCm: number }

export interface ProoviaParty {
  name: string;
  company?: string;
  email: string;
  phone: string;
  line1: string;
  line2?: string;
  city: string;
  county?: string;
  postcode: string;
}

export function prooviaConfigured(): boolean {
  return Boolean(process.env.PROOVIA_API_KEY);
}

function baseUrl(): string {
  return (process.env.PROOVIA_BASE_URL || LIVE_URL).replace(/\/+$/, '');
}

async function call<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
  const key = process.env.PROOVIA_API_KEY;
  if (!key) throw new ProoviaError('Proovia is not connected. Add the API key.', 500);
  const response = await fetch(`${baseUrl()}/api/v1${path}`, {
    method: init.method || 'GET',
    signal: AbortSignal.timeout(TIMEOUT_MS),
    headers: {
      'x-api-key': key,
      Accept: 'application/json',
      ...(init.body ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(init.body ? { body: JSON.stringify(init.body) } : {}),
  });
  const raw = await response.text();
  let payload: any = null;
  try { payload = JSON.parse(raw); } catch { payload = null; }
  if (!response.ok) {
    if (response.status === 429) throw new ProoviaError('Proovia is busy. Wait a minute, then try again.', 429);
    const detail = [payload?.message].flat().filter(Boolean).join('. ');
    throw new ProoviaError(detail ? `Proovia: ${detail}` : `Proovia returned ${response.status}`);
  }
  if (payload == null) throw new ProoviaError('Proovia did not return a readable answer');
  return payload as T;
}

/** The catalogue item every carton is booked as. Without it, the error names the choices. */
async function productId(): Promise<number> {
  const id = Number(process.env.PROOVIA_PRODUCT_ID);
  if (Number.isInteger(id) && id > 0) return id;
  const found = await call<{ data?: { id: number; name: string }[] }>('/items?page=1&limit=50');
  const choices = (found.data || []).map((item) => `${item.id} ${item.name}`).join(', ');
  throw new ProoviaError(`Set PROOVIA_PRODUCT_ID to the Proovia item cartons are booked as. ${choices}`.slice(0, 900), 500);
}

/** "NP4 0HZ" is area "NP4". */
export function postcodeArea(postcode: string): string {
  const compact = postcode.toUpperCase().replace(/\s+/g, '');
  return compact.length > 4 ? compact.slice(0, -3) : compact;
}

/** The desk stores collection days as DD/MM/YYYY; Proovia uses YYYY-MM-DD. */
export function deskDate(iso: string): string {
  const match = iso.match(/^(\d{4})-(\d{2})-(\d{2})/);
  return match ? `${match[3]}/${match[2]}/${match[1]}` : iso;
}

export function isoDate(value: string): string {
  const match = value.trim().match(/^(\d{2})\/(\d{2})\/(\d{4})/);
  return match ? `${match[3]}-${match[2]}-${match[1]}` : value.trim().slice(0, 10);
}

/** A service is a level of service and the delivery day: "ground|2026-12-07". */
export function parseServiceCode(code: string): { level: string; deliveryDate: string } {
  const [level, deliveryDate] = code.split('|');
  if (!LEVELS.some(([value]) => value === level) || !/^\d{4}-\d{2}-\d{2}$/.test(deliveryDate || '')) {
    throw new ProoviaError('Choose a Proovia delivery day', 400);
  }
  return { level, deliveryDate };
}

export async function quoteProovia(input: { collectionPostcode: string; deliveryPostcode: string; pieces: ProoviaBox[] }) {
  const from = postcodeArea(input.collectionPostcode);
  const to = postcodeArea(input.deliveryPostcode);
  const covered = await call<{ is_covered: boolean }>(`/postcode/check?postcode=${encodeURIComponent(input.deliveryPostcode)}`);
  if (!covered.is_covered) throw new ProoviaError('Proovia does not deliver to this postcode', 409);

  const id = await productId();
  const price = await call<{ price: number }>('/calculate-price', {
    method: 'POST',
    body: {
      collection_postcode: from,
      delivery_postcode: to,
      items: input.pieces.map((box) => ({ id, qty: 1, width: box.widthCm, height: box.heightCm, length: box.lengthCm, weight: box.weightKg })),
    },
  });
  const cost = Number(price.price);
  // Proovia's price check takes no floor, so the figure is shown on ground floor only.
  const priced = Number.isFinite(cost) ? ` · £${cost.toFixed(2)}` : '';

  const area = `area_from=${encodeURIComponent(from)}&area_to=${encodeURIComponent(to)}`;
  const collections = await call<{ date: string }[]>(`/calendar/collection-slots?${area}`);
  const collectionDates = [];
  for (const slot of collections.slice(0, COLLECTION_DAYS)) {
    const day = slot.date.slice(0, 10);
    const deliveries = await call<{ date: string }[]>(`/calendar/delivery-slots?${area}&collection_date=${day}`);
    const services = deliveries.slice(0, DELIVERY_DAYS).flatMap((delivery) => LEVELS.map(([level, floor]) => ({
      code: `${level}|${delivery.date.slice(0, 10)}`,
      name: `Proovia ${floor}${level === 'ground' ? priced : ''}`,
      ruleMatch: false,
      ruleName: '',
      collectionDate: deskDate(day),
      estimatedDeliveryDate: deskDate(delivery.date),
    })));
    if (services.length) collectionDates.push({ date: deskDate(day), services });
  }
  if (!collectionDates.length) throw new ProoviaError('Proovia has no collection days for this postcode', 409);
  return {
    booked: false,
    pieces: input.pieces.length,
    collectionPostcode: input.collectionPostcode,
    deliveryPostcode: input.deliveryPostcode,
    collectionDate: collectionDates[0].date,
    collectionDates,
    services: collectionDates[0].services,
  };
}

function party(value: ProoviaParty) {
  return {
    customer: { name: value.name, email: value.email, phones: [value.phone] },
    address: {
      line1: value.line1,
      line2: value.line2 || '',
      post_town: value.city,
      district: value.county || '',
      country_code: 'GB',
      postcode: value.postcode,
      organisation_name: value.company || '',
    },
  };
}

interface ProoviaOrder {
  tracking_number: string;
  tracking_url?: string;
  package_label_url?: string;
}

export async function createProoviaOrder(input: {
  reference: string;
  serviceCode: string;
  collectionDate: string;
  collection: ProoviaParty;
  delivery: ProoviaParty;
  pieces: ProoviaBox[];
}) {
  const service = parseServiceCode(input.serviceCode);
  const collectionDate = isoDate(input.collectionDate);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(collectionDate)) throw new ProoviaError('Choose a Proovia collection day', 400);
  const id = await productId();
  const from = party(input.collection);
  const to = party(input.delivery);
  const order = await call<ProoviaOrder>('/orders', {
    method: 'POST',
    body: {
      reference_label: input.reference,
      number_of_pieces: input.pieces.length,
      items: input.pieces.map((box) => ({
        product_id: id,
        name: box.title || 'Box',
        quantity: 1,
        width: box.widthCm,
        height: box.heightCm,
        length: box.lengthCm,
        weight: box.weightKg,
        weight_unit: 'kg',
      })),
      customer: from.customer,
      collection: { date: collectionDate, ...from },
      delivery: { date: service.deliveryDate, level_of_service: service.level, ...to },
    },
  });
  if (!order.tracking_number) throw new ProoviaError('Proovia did not return a tracking number. Check Proovia before booking again.');
  return { trackingNumber: order.tracking_number, collectionDate: deskDate(collectionDate), deliveryDate: service.deliveryDate };
}

export async function cancelProoviaOrder(trackingNumber: string): Promise<void> {
  const path = `/orders/${encodeURIComponent(trackingNumber)}`;
  const order = await call<{ status?: string }>(path);
  if (order.status === 'canceled') return;
  await call(`${path}/cancel`, { method: 'POST' });
}

/** The package label as base64 PDF. Proovia has no ZPL. */
export async function fetchProoviaLabel(trackingNumber: string): Promise<string> {
  const order = await call<ProoviaOrder>(`/orders/${encodeURIComponent(trackingNumber)}`);
  const url = order.package_label_url ? new URL(order.package_label_url) : null;
  if (!url || url.protocol !== 'https:' || !/(^|\.)proovia\.(delivery|uk)$/.test(url.hostname)) {
    throw new ProoviaError('Proovia has no label for this order yet. Print it again in a few seconds.');
  }
  const response = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  const bytes = Buffer.from(await response.arrayBuffer());
  if (!response.ok || !bytes.subarray(0, 5).toString('latin1').startsWith('%PDF')) {
    throw new ProoviaError('Proovia did not return a PDF label. Print it from the Proovia account.');
  }
  return bytes.toString('base64');
}

export function prooviaCustomerTracking(trackingNumber: string): { number: string; url: string } | null {
  const number = trackingNumber.replace(/\s+/g, '').toUpperCase();
  if (!/^PR[A-Z0-9]{4,30}$/.test(number)) return null;
  return { number, url: `https://track.proovia.delivery/order/${number}` };
}

/** True once Proovia has collected the order: PU collected, AW at warehouse, OD out for delivery, OK delivered. */
export async function prooviaOnItsWay(trackingNumber: string): Promise<boolean> {
  const tracked = await call<{ checkpoints?: { raw_tag?: string }[] }>(`/track/${encodeURIComponent(trackingNumber)}`);
  return (tracked.checkpoints || []).some((point) => ['PU', 'AW', 'OD', 'OK'].includes(String(point.raw_tag)));
}
