/**
 * Custom collections: Proovia and MP Services pick up from the warehouse. Staff book with the courier themselves
 * and record it here, for a shop order or for a one-off job with no order. Nothing is sent to the courier.
 *
 * Kept apart from collection_bookings on purpose: those rows drive carrier APIs, automatic shipping and stock.
 * A custom collection changes the order only when someone marks it collected.
 */
import { query } from '../db/index.js';
import { recordPickListEvents, shipBookedPickList } from './pick-list-events.js';
import { fulfillPickListInMedusa } from './medusa-fulfillment.js';
import { takeStockForShippedLists } from './collection-stock.js';
import { isPaid } from './payment-status.js';
import { cleanFileName } from './sgk-label-files.js';

export const COURIERS = { PROOVIA: 'Proovia', MPSERVICES: 'MP Services' } as const;
export type CustomCourier = keyof typeof COURIERS;

export class CustomCollectionError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

export type CustomLabel = { id: string; filename: string; size: number; pages: number | null; ready: boolean; uploadedBy: string | null; uploadedAt: string };

export type CustomCollection = {
  id: string;
  reference: string;
  courier: CustomCourier;
  courierName: string;
  status: 'booked' | 'collected' | 'cancelled';
  pickListId: string | null;
  pickListNumber: string | null;
  orderStatus: string | null;
  customerName: string;
  email: string;
  phone: string;
  address: string;
  postcode: string;
  items: string;
  collectionDate: string | null;
  deliveryDate: string | null;
  trackingNumber: string;
  trackingUrl: string;
  notes: string;
  collectedAt: string | null;
  collectedBy: string | null;
  createdAt: string;
  createdBy: string | null;
  labels: CustomLabel[];
};

let ready: Promise<void> | null = null;

export function ensureCustomCollections(): Promise<void> {
  if (!ready) {
    ready = query(`CREATE SEQUENCE IF NOT EXISTS custom_collection_numbers`)
      .then(() => query(
        `CREATE TABLE IF NOT EXISTS custom_collections (
           id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
           reference VARCHAR(20) NOT NULL UNIQUE DEFAULT ('CC-' || lpad(nextval('custom_collection_numbers')::text, 4, '0')),
           courier VARCHAR(20) NOT NULL,
           status VARCHAR(20) NOT NULL DEFAULT 'booked',
           pick_list_id UUID,
           customer_name TEXT NOT NULL DEFAULT '',
           email TEXT NOT NULL DEFAULT '',
           phone TEXT NOT NULL DEFAULT '',
           address TEXT NOT NULL DEFAULT '',
           postcode TEXT NOT NULL DEFAULT '',
           items TEXT NOT NULL DEFAULT '',
           collection_date DATE,
           delivery_date DATE,
           tracking_number TEXT NOT NULL DEFAULT '',
           tracking_url TEXT NOT NULL DEFAULT '',
           notes TEXT NOT NULL DEFAULT '',
           collected_at TIMESTAMPTZ,
           collected_by TEXT,
           created_by TEXT,
           created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
           updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
         )`,
      ))
      .then(() => query(
        `CREATE UNIQUE INDEX IF NOT EXISTS idx_custom_collections_order
           ON custom_collections (pick_list_id) WHERE status <> 'cancelled' AND pick_list_id IS NOT NULL`,
      ))
      .then(() => query(
        `CREATE TABLE IF NOT EXISTS custom_collection_labels (
           id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
           collection_id UUID NOT NULL REFERENCES custom_collections(id) ON DELETE CASCADE,
           filename TEXT NOT NULL,
           pdf BYTEA NOT NULL,
           size_bytes INTEGER NOT NULL,
           zpl JSONB,
           pages INTEGER,
           uploaded_by TEXT,
           uploaded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
         )`,
      ))
      .then(() => undefined)
      .catch((error) => {
        ready = null;
        throw error;
      });
  }
  return ready;
}

const text = (value: unknown, max = 200) => String(value ?? '').trim().slice(0, max);

/** A real calendar day as YYYY-MM-DD, null when left empty. 31 February is refused. */
export function cleanDay(value: unknown, what: string): string | null {
  const given = text(value, 20);
  if (!given) return null;
  const parsed = new Date(`${given}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(given) || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== given) {
    throw new CustomCollectionError(400, `The ${what} is not a real date`);
  }
  return given;
}

export function cleanCourier(value: unknown): CustomCourier {
  const given = text(value, 40).toUpperCase().replace(/[^A-Z]/g, '');
  if (given === 'PROOVIA' || given === 'MPSERVICES') return given;
  throw new CustomCollectionError(400, 'Choose Proovia or MP Services');
}

export function cleanTrackingUrl(value: unknown): string {
  const given = text(value, 500);
  if (given && !/^https?:\/\/\S+$/i.test(given)) throw new CustomCollectionError(400, 'The tracking link must start with http:// or https://');
  return given;
}

type OrderRow = {
  id: string; pick_list_number: string; status: string; customer_name: string | null; customer_email: string | null;
  shipping_address: Record<string, unknown> | null; payment_status: string | null; purchase_order_number: string | null;
  is_archived: boolean; is_sandbox: boolean; is_return: boolean;
};

const ORDER_COLUMNS = `pl.id, pl.pick_list_number, pl.status, pl.customer_name, pl.customer_email, pl.shipping_address,
  pl.payment_status, pl.purchase_order_number, COALESCE(pl.is_archived, false) AS is_archived,
  COALESCE(pl.is_sandbox, false) AS is_sandbox, COALESCE(pl.is_return, false) AS is_return`;

function orderContact(order: OrderRow) {
  const address = order.shipping_address && typeof order.shipping_address === 'object' ? order.shipping_address : {};
  const part = (key: string) => text(address[key]);
  return {
    customerName: text(order.customer_name) || [part('first_name'), part('last_name')].filter(Boolean).join(' '),
    email: text(order.customer_email),
    phone: part('phone'),
    address: [part('company'), part('address_1'), part('address_2'), part('city'), part('province')].filter(Boolean).join(', '),
    postcode: part('postal_code').toUpperCase(),
  };
}

async function orderItems(pickListId: string): Promise<string> {
  const lines = await query(
    `SELECT product_sku, item_title, quantity_required FROM pick_list_items
      WHERE pick_list_id = $1 AND COALESCE(is_archived, false) = false AND quantity_required > 0
      ORDER BY line_number`,
    [pickListId],
  );
  return lines.rows.map((row: any) => `${row.quantity_required} x ${text(row.item_title) || text(row.product_sku)}`).join('\n');
}

/** Why this order cannot have a custom collection, or null when it can. */
async function orderRefusal(order: OrderRow): Promise<string | null> {
  if (order.is_archived || order.is_sandbox || order.is_return) return 'This order cannot be collected';
  if (order.status === 'DISPATCHED' || order.status === 'CANCELLED') return 'This order has already shipped or been cancelled';
  if (!isPaid(order)) return 'This order has not been paid yet, so a collection cannot be booked';
  const booked = await query(
    `SELECT courier FROM collection_bookings WHERE pick_list_id = $1 AND status <> 'cancelled' AND COALESCE(direction, 'outbound') <> 'return' LIMIT 1`,
    [order.id],
  );
  if (booked.rows[0]) return `This order already has a ${booked.rows[0].courier} collection. Cancel that first.`;
  const van = await query(`SELECT 1 FROM van_route_stops WHERE pick_list_id = $1 LIMIT 1`, [order.id]).catch(() => ({ rows: [] }));
  if (van.rows.length) return 'This order is on a van route. Take it off the van first.';
  const custom = await query(`SELECT reference, courier FROM custom_collections WHERE pick_list_id = $1 AND status <> 'cancelled' LIMIT 1`, [order.id]);
  if (custom.rows[0]) return `This order already has a collection (${custom.rows[0].reference}, ${COURIERS[custom.rows[0].courier as CustomCourier]})`;
  return null;
}

/** The courier holding an open custom collection for the order, so other booking paths can refuse it. */
export async function openCustomCourier(pickListId: string): Promise<string | null> {
  await ensureCustomCollections();
  const found = await query(`SELECT courier FROM custom_collections WHERE pick_list_id = $1 AND status <> 'cancelled' LIMIT 1`, [pickListId]);
  return found.rows[0] ? COURIERS[found.rows[0].courier as CustomCourier] : null;
}

/** Shop orders matching a number or a name that could be collected. */
export async function searchOrders(search: unknown): Promise<{ pickListId: string; pickListNumber: string; status: string; customerName: string; postcode: string; items: string }[]> {
  await ensureCustomCollections();
  const wanted = text(search, 80);
  if (wanted.length < 2) return [];
  const found = await query(
    `SELECT ${ORDER_COLUMNS} FROM pick_lists pl
      WHERE pl.status NOT IN ('DISPATCHED', 'CANCELLED')
        AND NOT COALESCE(pl.is_archived, false) AND NOT COALESCE(pl.is_sandbox, false) AND NOT COALESCE(pl.is_return, false)
        AND (pl.pick_list_number ILIKE $1 OR pl.customer_name ILIKE $1 OR pl.customer_email ILIKE $1
             OR pl.shipping_address->>'postal_code' ILIKE $1 OR pl.purchase_order_number ILIKE $1)
      ORDER BY pl.created_at DESC LIMIT 15`,
    [`%${wanted.replace(/[\\%_]/g, '\\$&')}%`],
  );
  const out = [];
  for (const order of found.rows as OrderRow[]) {
    const contact = orderContact(order);
    out.push({ pickListId: order.id, pickListNumber: order.pick_list_number, status: order.status, customerName: contact.customerName, postcode: contact.postcode, items: await orderItems(order.id) });
  }
  return out;
}

export async function listCustomCollections(filter: { id?: string; status?: string } = {}): Promise<CustomCollection[]> {
  await ensureCustomCollections();
  const params: unknown[] = [];
  let where = 'TRUE';
  if (filter.id) { params.push(filter.id); where = `c.id = $${params.length}`; }
  else if (filter.status) { params.push(filter.status); where = `c.status = $${params.length}`; }
  const found = await query(
    `SELECT c.*, to_char(c.collection_date, 'YYYY-MM-DD') AS collection_day, to_char(c.delivery_date, 'YYYY-MM-DD') AS delivery_day,
            pl.pick_list_number, pl.status AS order_status
       FROM custom_collections c LEFT JOIN pick_lists pl ON pl.id = c.pick_list_id
      WHERE ${where}
      ORDER BY c.collection_date NULLS FIRST, c.created_at
      LIMIT 500`,
    params,
  );
  const ids = found.rows.map((row: any) => row.id);
  const labels = ids.length
    ? await query(
      `SELECT id, collection_id, filename, size_bytes, pages, zpl IS NOT NULL AS ready, uploaded_by, uploaded_at
         FROM custom_collection_labels WHERE collection_id = ANY($1::uuid[]) ORDER BY uploaded_at`,
      [ids],
    )
    : { rows: [] };
  return found.rows.map((row: any) => ({
    id: row.id,
    reference: row.reference,
    courier: row.courier,
    courierName: COURIERS[row.courier as CustomCourier] || row.courier,
    status: row.status,
    pickListId: row.pick_list_id,
    pickListNumber: row.pick_list_number || null,
    orderStatus: row.order_status || null,
    customerName: row.customer_name,
    email: row.email,
    phone: row.phone,
    address: row.address,
    postcode: row.postcode,
    items: row.items,
    collectionDate: row.collection_day,
    deliveryDate: row.delivery_day,
    trackingNumber: row.tracking_number,
    trackingUrl: row.tracking_url,
    notes: row.notes,
    collectedAt: row.collected_at ? new Date(row.collected_at).toISOString() : null,
    collectedBy: row.collected_by,
    createdAt: new Date(row.created_at).toISOString(),
    createdBy: row.created_by,
    labels: (labels.rows as any[]).filter((label) => label.collection_id === row.id).map((label) => ({
      id: label.id,
      filename: label.filename,
      size: Number(label.size_bytes),
      pages: label.pages == null ? null : Number(label.pages),
      ready: Boolean(label.ready),
      uploadedBy: label.uploaded_by,
      uploadedAt: new Date(label.uploaded_at).toISOString(),
    })),
  }));
}

export async function getCustomCollection(id: string): Promise<CustomCollection> {
  const [found] = await listCustomCollections({ id });
  if (!found) throw new CustomCollectionError(404, 'No such collection');
  return found;
}

export async function createCustomCollection(body: Record<string, unknown>, actor: string): Promise<CustomCollection> {
  await ensureCustomCollections();
  const courier = cleanCourier(body.courier);
  const collectionDate = cleanDay(body.collectionDate, 'collection date');
  const deliveryDate = cleanDay(body.deliveryDate, 'delivery date');
  const pickListId = text(body.pickListId, 40) || null;
  let contact = {
    customerName: text(body.customerName),
    email: text(body.email),
    phone: text(body.phone, 40),
    address: text(body.address, 500),
    postcode: text(body.postcode, 12).toUpperCase(),
  };
  let items = text(body.items, 2000);
  if (pickListId) {
    const found = /^[0-9a-f-]{36}$/i.test(pickListId)
      ? await query(`SELECT ${ORDER_COLUMNS} FROM pick_lists pl WHERE pl.id = $1`, [pickListId])
      : { rows: [] };
    const order = found.rows[0] as OrderRow | undefined;
    if (!order) throw new CustomCollectionError(404, 'No such order');
    const refusal = await orderRefusal(order);
    if (refusal) throw new CustomCollectionError(409, refusal);
    contact = orderContact(order);
    items = await orderItems(order.id);
  } else if (!contact.customerName || !contact.address || !contact.postcode || !items) {
    throw new CustomCollectionError(400, 'A one-off job needs a name, address, postcode and items');
  }
  const saved = await query(
    `INSERT INTO custom_collections (courier, pick_list_id, customer_name, email, phone, address, postcode, items, collection_date, notes, created_by, delivery_date)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
     ON CONFLICT DO NOTHING RETURNING id`,
    [courier, pickListId, contact.customerName, contact.email, contact.phone, contact.address, contact.postcode, items, collectionDate, text(body.notes, 2000), actor, deliveryDate],
  );
  if (!saved.rows[0]) throw new CustomCollectionError(409, 'This order already has a collection');
  if (pickListId) {
    await recordPickListEvents({ ids: [pickListId], actor, action: 'collection', summary: `${COURIERS[courier]} collection recorded${collectionDate ? ` for ${collectionDate}` : ''}` });
  }
  return getCustomCollection(saved.rows[0].id);
}

/** Changes only the fields that are sent. Used by the warehouse screen and the customer desk. */
export async function updateCustomCollection(id: string, body: Record<string, unknown>, actor: string): Promise<CustomCollection> {
  const current = await getCustomCollection(id);
  if (current.status === 'cancelled') throw new CustomCollectionError(409, 'This collection has been cancelled');
  const sets: string[] = [];
  const params: unknown[] = [id];
  const changed: string[] = [];
  const set = (column: string, value: unknown, was: unknown, label: string) => {
    if ((value ?? '') === (was ?? '')) return;
    params.push(value);
    sets.push(`${column} = $${params.length}`);
    changed.push(`${label} ${value || 'cleared'}`);
  };
  if ('courier' in body) {
    const courier = cleanCourier(body.courier);
    if (courier !== current.courier && current.status === 'collected') throw new CustomCollectionError(409, 'Already collected, so the courier cannot change');
    set('courier', courier, current.courier, 'courier');
  }
  if ('collectionDate' in body) set('collection_date', cleanDay(body.collectionDate, 'collection date'), current.collectionDate, 'collection date');
  if ('deliveryDate' in body) set('delivery_date', cleanDay(body.deliveryDate, 'delivery date'), current.deliveryDate, 'delivery date');
  if ('trackingNumber' in body) set('tracking_number', text(body.trackingNumber, 80), current.trackingNumber, 'tracking number');
  if ('trackingUrl' in body) set('tracking_url', cleanTrackingUrl(body.trackingUrl), current.trackingUrl, 'tracking link');
  if ('notes' in body) set('notes', text(body.notes, 2000), current.notes, 'notes');
  if (!current.pickListId) {
    for (const [key, column, was, max] of [
      ['customerName', 'customer_name', current.customerName, 200], ['email', 'email', current.email, 200],
      ['phone', 'phone', current.phone, 40], ['address', 'address', current.address, 500],
      ['postcode', 'postcode', current.postcode, 12], ['items', 'items', current.items, 2000],
    ] as const) {
      if (key in body) set(column, text(body[key], max), was, key);
    }
  }
  if (!sets.length) return current;
  await query(`UPDATE custom_collections SET ${sets.join(', ')}, updated_at = NOW() WHERE id = $1`, params);
  const after = await getCustomCollection(id);
  if (after.pickListId) {
    await recordPickListEvents({ ids: [after.pickListId], actor, action: 'collection', summary: `${after.courierName} collection: ${changed.join(', ')}`.slice(0, 300) });
    if (after.status === 'collected') await sendTrackingToOrder(after);
  }
  return after;
}

/** Copies the courier and tracking onto the order and tells the shop. A shop failure never undoes the record. */
async function sendTrackingToOrder(collection: CustomCollection): Promise<void> {
  if (!collection.pickListId) return;
  await query(
    `UPDATE pick_lists SET carrier = $2, tracking_number = COALESCE(NULLIF($3, ''), tracking_number),
            tracking_url = COALESCE(NULLIF($4, ''), tracking_url), updated_at = NOW() WHERE id = $1`,
    [collection.pickListId, collection.courierName, collection.trackingNumber, collection.trackingUrl],
  );
  const result = await fulfillPickListInMedusa(collection.pickListId).catch((error) => ({ ok: false, error: error instanceof Error ? error.message : 'failed' }));
  if (!result.ok) console.warn(`[custom-collections] ${collection.reference}: shop not updated: ${result.error}`);
}

/** The courier has taken the goods: the order ships and stock leaves. */
export async function markCollected(id: string, actor: string, userId?: string): Promise<CustomCollection> {
  const current = await getCustomCollection(id);
  if (current.status !== 'booked') throw new CustomCollectionError(409, current.status === 'collected' ? 'Already marked collected' : 'This collection has been cancelled');
  if (current.pickListId) {
    const found = await query(`SELECT ${ORDER_COLUMNS} FROM pick_lists pl WHERE pl.id = $1`, [current.pickListId]);
    const order = found.rows[0] as OrderRow | undefined;
    if (!order || order.status === 'CANCELLED') throw new CustomCollectionError(409, 'The order has been cancelled');
    if (['PENDING', 'IN_PROGRESS', 'AWAITING_STOCK'].includes(order.status)) throw new CustomCollectionError(409, 'The order has not been picked yet');
    if (!isPaid(order)) throw new CustomCollectionError(409, 'The order has not been paid');
  }
  const claimed = await query(
    `UPDATE custom_collections SET status = 'collected', collected_at = NOW(), collected_by = $2, updated_at = NOW()
      WHERE id = $1 AND status = 'booked' RETURNING id`,
    [id, actor],
  );
  if (!claimed.rows.length) throw new CustomCollectionError(409, 'Already marked collected');
  const after = await getCustomCollection(id);
  if (after.pickListId) {
    await takeStockForShippedLists([after.pickListId], userId);
    await shipBookedPickList(after.pickListId, actor);
    await sendTrackingToOrder(after);
  }
  return getCustomCollection(id);
}

export async function cancelCustomCollection(id: string, actor: string): Promise<CustomCollection> {
  const current = await getCustomCollection(id);
  const cancelled = await query(`UPDATE custom_collections SET status = 'cancelled', updated_at = NOW() WHERE id = $1 AND status = 'booked' RETURNING id`, [id]);
  if (!cancelled.rows.length) throw new CustomCollectionError(409, 'Only a collection still waiting can be cancelled');
  if (current.pickListId) {
    await recordPickListEvents({ ids: [current.pickListId], actor, action: 'collection', summary: `${current.courierName} collection cancelled` });
  }
  return getCustomCollection(id);
}

export async function addLabel(id: string, input: { filename: unknown; pdf: Buffer; by: string }): Promise<string> {
  const current = await getCustomCollection(id);
  if (current.status === 'cancelled') throw new CustomCollectionError(409, 'This collection has been cancelled');
  const saved = await query(
    `INSERT INTO custom_collection_labels (collection_id, filename, pdf, size_bytes, uploaded_by) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
    [id, cleanFileName(input.filename || `${current.reference}-label.pdf`), input.pdf, input.pdf.length, input.by],
  );
  return saved.rows[0].id;
}

export async function labelPdf(labelId: string): Promise<{ filename: string; pdf: Buffer }> {
  await ensureCustomCollections();
  const found = await query(`SELECT filename, pdf FROM custom_collection_labels WHERE id = $1`, [labelId]);
  if (!found.rows[0]) throw new CustomCollectionError(404, 'No such label');
  return found.rows[0];
}

export async function saveLabelJobs(labelId: string, jobs: string[]): Promise<void> {
  await ensureCustomCollections();
  const saved = await query(`UPDATE custom_collection_labels SET zpl = $2::jsonb, pages = $3 WHERE id = $1 RETURNING id`, [labelId, JSON.stringify(jobs), jobs.length]);
  if (!saved.rows.length) throw new CustomCollectionError(404, 'No such label');
}

/** Every prepared print job for a collection, in the order the files were added. */
export async function labelJobs(id: string): Promise<string[]> {
  await ensureCustomCollections();
  const found = await query(`SELECT zpl FROM custom_collection_labels WHERE collection_id = $1 AND zpl IS NOT NULL ORDER BY uploaded_at`, [id]);
  return (found.rows as { zpl: string[] }[]).flatMap((row) => (Array.isArray(row.zpl) ? row.zpl : []));
}

export async function deleteLabel(labelId: string): Promise<void> {
  await ensureCustomCollections();
  const removed = await query(`DELETE FROM custom_collection_labels WHERE id = $1 RETURNING id`, [labelId]);
  if (!removed.rows.length) throw new CustomCollectionError(404, 'No such label');
}

/** Waiting collections due today or earlier, or with no date: the number shown on the menu. */
export async function dueCount(): Promise<number> {
  await ensureCustomCollections();
  const found = await query(
    `SELECT COUNT(*)::int AS n FROM custom_collections
      WHERE status = 'booked' AND (collection_date IS NULL OR collection_date <= (NOW() AT TIME ZONE 'Europe/London')::date)`,
  );
  return found.rows[0]?.n ?? 0;
}
