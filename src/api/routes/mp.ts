/**
 * MP (our dedicated driver). Booking an order with courier MP (POST /api/apc/book) queues it. This route lists the
 * queue and what has been collected, moves collection days, prints our carton labels and marks orders collected.
 */
import express, { Response } from 'express';
import { authMiddleware, AuthRequest } from '../../middleware/auth.js';
import { query } from '../../db/index.js';
import { actorName, shipBookedPickList } from '../../lib/pick-list-events.js';
import { fulfillPickListInMedusa } from '../../lib/medusa-fulfillment.js';
import { takeStockForBookedCollection } from '../../lib/collection-stock.js';
import { mpCartonLabels, mpDay } from '../../lib/mp.js';
import { vanCollections } from '../../lib/mp-van.js';
import { releaseDatedDeliveries } from '../../lib/van-routes.js';
import { prepareMpTracking } from '../../lib/mp-tracking.js';

const router = express.Router();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LIVE = `courier = 'MP' AND status <> 'cancelled' AND COALESCE(direction, 'outbound') <> 'return'`;

function ids(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.map((id) => String(id || '').trim()).filter((id) => UUID.test(id)))];
}

type Carton = { sku: string; title: string };
type MpConsignment = {
  key: string;
  pickListId: string;
  pickListNumber: string;
  orderNumber: string;
  customerName: string;
  addressLines: string[];
  postcode: string;
  phone: string;
  notes: string;
  collectionDate: string | null;
  deliveryDate: string | null;
  queuedAt: string | null;
  sentAt: string | null;
  bookingIds: string[];
  cartons: Carton[];
  /** Set when the order is on one of our van routes, which is where it is changed and marked as left. */
  van?: { routeId: string; run: string; drop: number };
};

/** Every MP booking that is not cancelled, one consignment per order and collected state. */
async function loadConsignments(filter: { view?: string; pickListIds?: string[] } = {}): Promise<MpConsignment[]> {
  const params: unknown[] = [];
  const where = [`cb.courier = 'MP'`, `cb.status <> 'cancelled'`, `COALESCE(cb.direction, 'outbound') <> 'return'`];
  if (filter.view === 'sent') where.push(`cb.sent_at IS NOT NULL AND cb.sent_at > NOW() - INTERVAL '90 days'`);
  else if (filter.view !== 'all') where.push('cb.sent_at IS NULL');
  if (filter.pickListIds) {
    params.push(filter.pickListIds);
    where.push(`cb.pick_list_id = ANY($${params.length}::uuid[])`);
  }
  const found = await query(
    `SELECT cb.id, cb.pick_list_id, cb.apc_order_number AS batch, cb.pieces, cb.driver_notes, cb.created_at, cb.sent_at, cb.collection_date, to_char(cb.delivery_date, 'YYYY-MM-DD') AS delivery_date,
            pl.pick_list_number, pl.customer_name, pl.shipping_address
       FROM collection_bookings cb JOIN pick_lists pl ON pl.id = cb.pick_list_id
      WHERE ${where.join(' AND ')}
      ORDER BY cb.collection_date NULLS LAST, cb.created_at, cb.id`,
    params,
  );
  const groups = new Map<string, MpConsignment>();
  const seenBatch = new Set<string>();
  for (const row of found.rows as any[]) {
    const key = `${row.pick_list_id}:${row.sent_at ? 'sent' : 'queued'}`;
    let group = groups.get(key);
    if (!group) {
      const address = (row.shipping_address && typeof row.shipping_address === 'object' ? row.shipping_address : {}) as Record<string, string>;
      const person = `${address.first_name || ''} ${address.last_name || ''}`.trim() || row.customer_name || '';
      group = {
        key,
        pickListId: row.pick_list_id,
        pickListNumber: row.pick_list_number || '',
        orderNumber: String(row.pick_list_number || '').match(/^PL-\d{8}-0*(\d+)/i)?.[1] || row.pick_list_number || '',
        customerName: person,
        addressLines: [address.company && address.company !== person ? address.company : '', address.address_1, address.address_2, [address.city, address.province].filter(Boolean).join(', ')].filter(Boolean) as string[],
        postcode: String(address.postal_code || '').toUpperCase(),
        phone: String(address.phone || ''),
        notes: '',
        collectionDate: mpDay(row.collection_date) || null,
        deliveryDate: row.delivery_date || null,
        queuedAt: row.created_at ? new Date(row.created_at).toISOString() : null,
        sentAt: row.sent_at ? new Date(row.sent_at).toISOString() : null,
        bookingIds: [],
        cartons: [],
      };
      groups.set(key, group);
    }
    group.bookingIds.push(row.id);
    if (row.driver_notes && !group.notes) group.notes = row.driver_notes;
    // There is a booking row for each item and every row carries the same cartons, so each batch counts once.
    const batchKey = `${key}:${row.batch || row.id}`;
    if (!seenBatch.has(batchKey)) {
      seenBatch.add(batchKey);
      for (const piece of Array.isArray(row.pieces) ? row.pieces : []) {
        group.cartons.push({ sku: String(piece?.sku || piece?.itemSku || '').trim(), title: String(piece?.title || '').trim() });
      }
    }
  }
  const list = [...groups.values()];
  // The product's name from the order, not the carton name the desk planned.
  if (list.length) {
    const lines = await query(
      `SELECT pick_list_id, product_sku, item_title FROM pick_list_items
        WHERE pick_list_id = ANY($1::uuid[]) AND COALESCE(item_title, '') <> ''`,
      [[...new Set(list.map((group) => group.pickListId))]],
    );
    const titles = new Map((lines.rows as any[]).map((line) => [`${line.pick_list_id}:${line.product_sku}`, line.item_title as string]));
    for (const group of list) {
      group.cartons = group.cartons.map((carton) => ({ ...carton, title: titles.get(`${group.pickListId}:${carton.sku}`) || carton.title }));
    }
  }
  return list;
}

/** Orders on coming vans, in the same shape as the booked ones. One carton row per unit ordered. */
async function loadVanConsignments(booked: Set<string>): Promise<MpConsignment[]> {
  const stops = (await vanCollections()).filter((stop) => !booked.has(stop.pickListId));
  if (!stops.length) return [];
  const orderIds = stops.map((stop) => stop.pickListId);
  const [orders, lines] = await Promise.all([
    query('SELECT id, pick_list_number, customer_name, shipping_address FROM pick_lists WHERE id = ANY($1::uuid[])', [orderIds]),
    query(
      `SELECT pick_list_id, product_sku, item_title, quantity_required FROM pick_list_items
        WHERE pick_list_id = ANY($1::uuid[]) AND NOT COALESCE(is_archived, false) ORDER BY line_number`,
      [orderIds],
    ),
  ]);
  const byId = new Map((orders.rows as any[]).map((row) => [row.id, row]));
  return stops.map((stop) => {
    const row = byId.get(stop.pickListId) || {};
    const address = (row.shipping_address && typeof row.shipping_address === 'object' ? row.shipping_address : {}) as Record<string, string>;
    const person = `${address.first_name || ''} ${address.last_name || ''}`.trim() || row.customer_name || '';
    return {
      key: `${stop.pickListId}:van`,
      pickListId: stop.pickListId,
      pickListNumber: row.pick_list_number || '',
      orderNumber: String(row.pick_list_number || '').match(/^PL-\d{8}-0*(\d+)/i)?.[1] || row.pick_list_number || '',
      customerName: person,
      addressLines: [address.company && address.company !== person ? address.company : '', address.address_1, address.address_2, [address.city, address.province].filter(Boolean).join(', ')].filter(Boolean) as string[],
      postcode: String(address.postal_code || '').toUpperCase(),
      phone: String(address.phone || ''),
      notes: '',
      collectionDate: stop.date,
      deliveryDate: null,
      queuedAt: null,
      sentAt: null,
      bookingIds: [],
      cartons: (lines.rows as any[]).filter((line) => line.pick_list_id === stop.pickListId).flatMap((line) =>
        Array.from({ length: Math.max(1, Number(line.quantity_required) || 1) }, () => ({ sku: String(line.product_sku || ''), title: String(line.item_title || line.product_sku || '') }))),
      van: { routeId: stop.routeId, run: stop.run, drop: stop.drop },
    };
  });
}

function labelsFor(group: MpConsignment): string[] {
  return mpCartonLabels({
    orderNumber: group.orderNumber,
    name: group.customerName,
    lines: group.addressLines,
    postcode: group.postcode,
    collectionDate: group.collectionDate,
    notes: group.notes,
    cartons: group.cartons,
  });
}

/** For the booking dialog and the handheld: one print job per carton of the order this booking belongs to. */
export async function mpLabelsForBooking(bookingId: string): Promise<{ trackingNumber: string; format: string; content: string }[]> {
  const found = await query(`SELECT pick_list_id FROM collection_bookings WHERE id = $1 AND ${LIVE}`, [bookingId]);
  const pickListId = found.rows[0]?.pick_list_id as string | undefined;
  if (!pickListId) return [];
  const group = (await loadConsignments({ view: 'all', pickListIds: [pickListId] })).find((entry) => entry.bookingIds.includes(bookingId));
  if (!group) return [];
  return labelsFor(group).map((job, index) => ({ trackingNumber: `MP-${group.orderNumber}-${index + 1}`, format: 'ZPL', content: Buffer.from(job, 'latin1').toString('base64') }));
}

function fail(res: Response, what: string, error: unknown) {
  console.error(`MP ${what} failed`, error instanceof Error ? error.message : 'failed');
  if (!res.headersSent) res.status(500).json({ error: `Could not ${what}` });
}

/**
 * GET /api/mp/pick: what the handheld's Pick MP list shows. Every order MP is coming for that has not gone yet,
 * from the van routes and from orders booked with MP.
 */
router.get('/pick', authMiddleware, async (_req: AuthRequest, res: Response) => {
  try {
    const booked = await loadConsignments({ view: 'queued' });
    const onBooking = new Set(booked.map((group) => group.pickListId));
    const vans = await vanCollections();
    const onVan = new Map(vans.map((stop) => [stop.pickListId, stop]));
    // A confirmed order stays in its run, so the run is seen whole.
    const orders = [
      ...booked.map((group) => {
        const stop = onVan.get(group.pickListId);
        return { pickListId: group.pickListId, date: stop?.date || group.collectionDate || '', run: stop?.run || '', drop: stop?.drop || 0, confirmed: true };
      }),
      // A run with no collection day yet is not ready to pick.
      ...vans.filter((stop) => stop.date && !onBooking.has(stop.pickListId)).map(({ pickListId, date, run, drop }) => ({ pickListId, date, run, drop, confirmed: false })),
    ];
    // On a run with no collection day: not to be picked or booked anywhere yet.
    const held = vans.filter((stop) => !stop.date && !onBooking.has(stop.pickListId)).map((stop) => stop.pickListId);
    return res.json({ orders, held });
  } catch (error) {
    return fail(res, 'load the MP pick list', error);
  }
});

/** GET /api/mp/queue?view=queued|sent */
router.get('/queue', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const sent = req.query.view === 'sent';
    const consignments = await loadConsignments({ view: sent ? 'sent' : 'queued' });
    if (!sent) {
      const onVan = new Map((await vanCollections()).map((stop) => [stop.pickListId, stop]));
      for (const group of consignments) {
        const stop = onVan.get(group.pickListId);
        if (stop) group.van = { routeId: stop.routeId, run: stop.run, drop: stop.drop };
      }
      consignments.push(...await loadVanConsignments(new Set(consignments.map((group) => group.pickListId))));
    }
    return res.json({ consignments });
  } catch (error) {
    return fail(res, 'load the MP queue', error);
  }
});

router.get('/count', authMiddleware, async (_req: AuthRequest, res: Response) => {
  try {
    const result = await query(`SELECT COUNT(DISTINCT pick_list_id)::int AS waiting FROM collection_bookings WHERE ${LIVE} AND sent_at IS NULL`);
    return res.json({ waiting: result.rows[0]?.waiting ?? 0 });
  } catch (error) {
    return fail(res, 'count the MP queue', error);
  }
});

/**
 * PATCH /api/mp/orders: { pickListIds, collectionDate?, deliveryDate?, notes? }. Only orders still waiting for MP, except
 * that the delivery day can also be changed once MP has the goods: that is when they may give it.
 */
router.patch('/orders', authMiddleware, async (req: AuthRequest, res: Response) => {
  const pickListIds = ids(req.body?.pickListIds);
  if (!pickListIds.length) return res.status(400).json({ error: 'Choose at least one order' });
  const sets: string[] = [];
  const params: unknown[] = [pickListIds];
  if ('collectionDate' in (req.body || {})) {
    const day = mpDay(req.body.collectionDate);
    if (day === undefined) return res.status(400).json({ error: 'The collection day is not a real date' });
    params.push(day);
    sets.push(`collection_date = $${params.length}`);
  }
  if ('deliveryDate' in (req.body || {})) {
    const day = mpDay(req.body.deliveryDate);
    if (day === undefined) return res.status(400).json({ error: 'The delivery day is not a real date' });
    params.push(day);
    sets.push(`delivery_date = $${params.length}`);
  }
  if ('notes' in (req.body || {})) {
    params.push(String(req.body.notes ?? '').replace(/\s+/g, ' ').trim().slice(0, 500) || null);
    sets.push(`driver_notes = $${params.length}`);
  }
  if (!sets.length) return res.status(400).json({ error: 'Nothing to change' });
  const waiting = 'deliveryDate' in req.body && sets.length === 1 ? '' : 'AND sent_at IS NULL';
  try {
    if ('collectionDate' in req.body || 'deliveryDate' in req.body) {
      const current = await query(
        `SELECT collection_date, to_char(delivery_date, 'YYYY-MM-DD') AS delivery_date FROM collection_bookings
          WHERE pick_list_id = ANY($1::uuid[]) AND ${LIVE} ${waiting}`,
        [pickListIds],
      );
      const early = (current.rows as { collection_date: string | null; delivery_date: string | null }[]).some((row) => {
        const from = mpDay('collectionDate' in req.body ? req.body.collectionDate : row.collection_date);
        const to = mpDay('deliveryDate' in req.body ? req.body.deliveryDate : row.delivery_date);
        return Boolean(from && to && to < from);
      });
      if (early) return res.status(400).json({ error: 'The delivery date is before the collection date' });
    }
    const updated = await query(
      `UPDATE collection_bookings SET ${sets.join(', ')}, updated_at = NOW()
        WHERE pick_list_id = ANY($1::uuid[]) AND ${LIVE} ${waiting} RETURNING id`,
      params,
    );
    if (!updated.rows.length) return res.status(404).json({ error: 'Those orders are not waiting for MP' });
    // Orders MP already has were waiting for this to be told to the shop.
    if ('deliveryDate' in req.body) await releaseDatedDeliveries(pickListIds);
    return res.json({ saved: true });
  } catch (error) {
    return fail(res, 'save the change', error);
  }
});

/** POST /api/mp/labels: { pickListIds }. Every carton label for those orders, in the order given. */
router.post('/labels', authMiddleware, async (req: AuthRequest, res: Response) => {
  const pickListIds = ids(req.body?.pickListIds);
  if (!pickListIds.length) return res.status(400).json({ error: 'Choose at least one order' });
  try {
    const found = await loadConsignments({ view: 'all', pickListIds });
    // Orders on a van route have no booking, and still need their cartons labelled.
    const vans = await loadVanConsignments(new Set(found.map((group) => group.pickListId)));
    found.push(...vans.filter((group) => pickListIds.includes(group.pickListId)));
    const jobs = pickListIds.flatMap((id) => found.filter((group) => group.pickListId === id).flatMap(labelsFor));
    return jobs.length ? res.json({ jobs }) : res.status(404).json({ error: 'No MP labels for those orders' });
  } catch (error) {
    return fail(res, 'make the labels', error);
  }
});

/** POST /api/mp/remove: { pickListIds }. Takes orders MP has not collected out of the queue. Nothing had shipped. */
router.post('/remove', authMiddleware, async (req: AuthRequest, res: Response) => {
  const pickListIds = ids(req.body?.pickListIds);
  if (!pickListIds.length) return res.status(400).json({ error: 'Choose at least one order' });
  try {
    const updated = await query(
      `UPDATE collection_bookings SET status = 'cancelled', updated_at = NOW()
        WHERE pick_list_id = ANY($1::uuid[]) AND ${LIVE} AND sent_at IS NULL RETURNING pick_list_id`,
      [pickListIds],
    );
    return res.json({ removed: new Set((updated.rows as { pick_list_id: string }[]).map((row) => row.pick_list_id)).size });
  } catch (error) {
    return fail(res, 'remove the orders', error);
  }
});

/**
 * POST /api/mp/mark-collected: { pickListIds }. MP has the goods: each order ships, the picked stock leaves and the
 * shop order is fulfilled. The collection day becomes today.
 */
router.post('/mark-collected', authMiddleware, async (req: AuthRequest, res: Response) => {
  const pickListIds = ids(req.body?.pickListIds);
  if (!pickListIds.length) return res.status(400).json({ error: 'Choose at least one order' });
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'Europe/London' });
  try {
    const unpicked = await query(
      `SELECT pick_list_number FROM pick_lists WHERE id = ANY($1::uuid[]) AND status IN ('PENDING', 'IN_PROGRESS', 'AWAITING_STOCK', 'CANCELLED')`,
      [pickListIds],
    );
    if (unpicked.rows[0]) return res.status(409).json({ error: `${unpicked.rows[0].pick_list_number} has not been picked, or is cancelled` });
    const vans = new Set((await vanCollections()).map((stop) => stop.pickListId));
    if (pickListIds.some((id) => vans.has(id))) return res.status(409).json({ error: 'An order is on a van route. Mark the van as left on Van routes instead.' });
    const updated = await query(
      `UPDATE collection_bookings SET sent_at = NOW(), collection_date = $2, updated_at = NOW()
        WHERE pick_list_id = ANY($1::uuid[]) AND ${LIVE} AND sent_at IS NULL RETURNING pick_list_id`,
      [pickListIds, today],
    );
    const done = [...new Set((updated.rows as { pick_list_id: string }[]).map((row) => row.pick_list_id))];
    res.json({ collected: done.length });
    const by = actorName(req.user);
    for (const pickListId of done) {
      await shipBookedPickList(pickListId, by).catch((error) => console.warn('Marking the MP order shipped failed', error instanceof Error ? error.message : 'failed'));
      await prepareMpTracking([pickListId]).catch((error) => console.warn('Making the MP tracking link failed', error instanceof Error ? error.message : 'failed'));
      await fulfillPickListInMedusa(pickListId).catch((error) => console.warn('Fulfilling the MP order failed', error instanceof Error ? error.message : 'failed'));
      await takeStockForBookedCollection(pickListId, String(req.user?.id || '')).catch((error) => console.warn('Removing MP stock failed', error instanceof Error ? error.message : 'failed'));
    }
  } catch (error) {
    return fail(res, 'mark the orders collected', error);
  }
});

export default router;
