/**
 * SGK Distribution queue.
 * Booking an order with courier SGK (POST /api/apc/book) queues it. This route lists the queue as consignments,
 * exports it in SGK's upload layout (CSV or XLSX), keeps the driver notes, and marks consignments sent once SGK has them.
 */

import express, { Response } from 'express';
import * as XLSX from 'xlsx';
import { authMiddleware, AuthRequest } from '../../middleware/auth.js';
import { query } from '../../db/index.js';
import { actorName, recordPickListEvents, shipBookedPickList } from '../../lib/pick-list-events.js';
import { fulfillPickListInMedusa } from '../../lib/medusa-fulfillment.js';
import { takeStockForBookedCollection } from '../../lib/collection-stock.js';
import { shipCollectionsDueToday } from '../../lib/ship-todays-collections.js';
import { packagingText, packToUse, sgkCartonLabels, type CartonPackaging, type PackOption } from '../../lib/sgk-label.js';
import { attachPackaging } from '../../lib/pick-list-packaging.js';
import { SGK_COLUMNS, sgkCsv, sgkDriverNotes, sgkItems, sgkRows, shopOrderNumber, sgkOrderNo, type SgkPiece, type SgkRow } from '../../lib/sgk.js';
import { ensureDeliveryServiceColumns, setNextDay, setRoomOfChoice } from '../../lib/delivery-services.js';
import { MAX_LABEL_PDF_BYTES, cleanFileName, cleanLabelUpload, deleteLabelFile, labelCountsByOrder, unassignedJobsByDay, labelFilePdf, labelFileZpl, labelJobsForDay, labelJobsForOrder, labelPagesByDay, saveLabelZpl, labelFilesByDay, looksLikePdf, saveLabelFile } from '../../lib/sgk-label-files.js';
import { apiSendsFor, apiSentPickListIds, setSgkApiCollection, claimSgkApiSend, fetchSgkLabels, labelCountProblem, postSgkOrder, recordSgkApiSend, recordSgkLabels, sgkApiConfigured, sgkSendRefusal } from '../../lib/sgk-api-send.js';
import { sgkApiOrder, sgkApiProblems } from '../../lib/sgk-api.js';
import { currentCollection, emailAddedToCollection } from '../../lib/sgk-mail.js';
import { SgkMailError, batchFileName, batchesForDay, csvWeight, joinBatchCsvs, emailCsvToSgk, listDays, longDay, mailText, nextBatchNo, nextWorkingDay, resend, saveBatch, savedFile, sendCollectionForBatch, requestCollection, collectionAlreadyRequested } from '../../lib/sgk-mail.js';

const router = express.Router();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function ids(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.map((id) => String(id || '').trim()).filter((id) => UUID.test(id)))];
}

type Consignment = {
  key: string;
  pickListId: string;
  pickListNumber: string;
  orderNumber: string;
  orderNo: string;
  orderDate: string | null;
  customerName: string;
  email: string;
  phone: string;
  address: Record<string, unknown>;
  postcode: string;
  driverNotes: string;
  roomOfChoice: boolean;
  nextDay: boolean;
  bookingIds: string[];
  pieces: SgkPiece[];
  items: { code: string; desc: string; qty: number; weightKg: string; thumbnail?: string | null }[];
  queuedAt: string | null;
  sentAt: string | null;
  collectionDate: string | null;
  /** The SGK API send: booked, refused, unknown or sending. Null when it never went by API. */
  apiStatus: string | null;
  apiProblems: string;
  trackingUrl: string;
  /** SGK's labels for an order sent by API, and the cartons planned. */
  labelCount: number | null;
  boxes: number | null;
};

/** Every SGK booking that is not cancelled, one consignment per order and sent state. */
async function loadConsignments(filter: { view?: string; pickListIds?: string[] } = {}): Promise<Consignment[]> {
  await ensureDeliveryServiceColumns();
  const params: unknown[] = [];
  const where = [`cb.courier = 'SGK'`, `cb.status <> 'cancelled'`, `COALESCE(cb.direction, 'outbound') <> 'return'`];
  if (filter.view === 'sent') where.push('cb.sent_at IS NOT NULL');
  else if (filter.view !== 'all') where.push('cb.sent_at IS NULL');
  if (filter.pickListIds?.length) {
    params.push(filter.pickListIds);
    where.push(`cb.pick_list_id = ANY($${params.length}::uuid[])`);
  }
  const result = await query(
    `SELECT cb.id, cb.pick_list_id, cb.apc_order_number AS batch, cb.pieces, cb.driver_notes, cb.created_at, cb.sent_at, cb.collection_date,
            pl.pick_list_number, pl.customer_name, pl.customer_email, pl.shipping_address, COALESCE(pl.room_of_choice, false) AS room_of_choice, COALESCE(pl.next_day, false) AS next_day,
            COALESCE((SELECT parent.created_at FROM pick_lists parent WHERE parent.id = pl.parent_pick_list_id), pl.created_at) AS order_date
       FROM collection_bookings cb
       JOIN pick_lists pl ON pl.id = cb.pick_list_id
      WHERE ${where.join(' AND ')}
      ORDER BY cb.created_at, cb.id`,
    params,
  );
  const groups = new Map<string, Consignment>();
  const seenBatch = new Set<string>();
  for (const row of result.rows as any[]) {
    const key = `${row.pick_list_id}:${row.sent_at ? 'sent' : 'queued'}`;
    let group = groups.get(key);
    const address = (row.shipping_address && typeof row.shipping_address === 'object' ? row.shipping_address : {}) as Record<string, unknown>;
    if (!group) {
      group = {
        key,
        pickListId: row.pick_list_id,
        pickListNumber: row.pick_list_number || '',
        orderNumber: shopOrderNumber(row.pick_list_number || ''),
        orderNo: sgkOrderNo(row.pick_list_number || ''),
        orderDate: row.order_date ? new Date(row.order_date).toISOString() : null,
        customerName: row.customer_name || '',
        email: row.customer_email || '',
        phone: String(address.phone || ''),
        address,
        postcode: String(address.postal_code || '').toUpperCase(),
        driverNotes: '',
        roomOfChoice: Boolean(row.room_of_choice),
        nextDay: Boolean(row.next_day),
        bookingIds: [],
        pieces: [],
        items: [],
        queuedAt: row.created_at ? new Date(row.created_at).toISOString() : null,
        sentAt: row.sent_at ? new Date(row.sent_at).toISOString() : null,
        collectionDate: row.collection_date || null,
        apiStatus: null,
        apiProblems: '',
        trackingUrl: '',
        labelCount: null,
        boxes: null,
      };
      groups.set(key, group);
    }
    group.bookingIds.push(row.id);
    if (row.driver_notes && !group.driverNotes) group.driverNotes = row.driver_notes;
    // A queued order has a booking row for each item and every row carries the same boxes, so each batch counts once.
    const batchKey = `${key}:${row.batch || row.id}`;
    if (!seenBatch.has(batchKey)) {
      seenBatch.add(batchKey);
      const pieces = Array.isArray(row.pieces) ? row.pieces : [];
      group.pieces.push(...pieces.map((piece: any) => ({ sku: piece?.sku, itemSku: piece?.itemSku, title: piece?.title, reference: piece?.reference, weightKg: piece?.weightKg, lengthCm: piece?.lengthCm, widthCm: piece?.widthCm, heightCm: piece?.heightCm } as SgkPiece)));
    }
  }
  const list = [...groups.values()];
  // The shop title of the line is a better description for SGK than the carton name the desk planned.
  const titles = new Map<string, string>();
  if (list.length) {
    const lines = await query(
      `SELECT pick_list_id, product_sku, item_title FROM pick_list_items
        WHERE pick_list_id = ANY($1::uuid[]) AND COALESCE(item_title, '') <> ''`,
      [[...new Set(list.map((group) => group.pickListId))]],
    );
    for (const line of lines.rows as { pick_list_id: string; product_sku: string; item_title: string }[]) {
      titles.set(`${line.pick_list_id}:${line.product_sku}`, line.item_title);
    }
  }
  // A picture of each product, as the pick lists show.
  const pictures = new Map<string, string>();
  const codes = [...new Set(list.flatMap((group) => group.pieces.map((piece) => String(piece.itemSku || piece.sku || '').trim().toUpperCase()).filter(Boolean)))];
  if (codes.length) {
    const found = await query(
      `SELECT upper(variant_sku) AS sku, variant_thumbnail FROM wms_products WHERE upper(variant_sku) = ANY($1::text[]) AND COALESCE(variant_thumbnail, '') <> ''`,
      [codes],
    ).catch(() => ({ rows: [] as { sku: string; variant_thumbnail: string }[] }));
    for (const row of found.rows as { sku: string; variant_thumbnail: string }[]) pictures.set(row.sku, row.variant_thumbnail);
  }
  for (const group of list) {
    group.items = sgkItems(group.pieces).map((item) => ({ ...item, desc: titles.get(`${group.pickListId}:${item.code}`) || item.desc, thumbnail: pictures.get(item.code.toUpperCase()) || null }));
    group.pieces = sgkPiecesWithTitles(group.pieces, titles, group.pickListId);
  }
  const sends = await apiSendsFor([...new Set(list.map((group) => group.pickListId))]).catch(() => new Map());
  for (const group of list) {
    const send = sends.get(group.pickListId);
    if (send) Object.assign(group, { apiStatus: send.status, apiProblems: send.problems, trackingUrl: send.trackingUrl, labelCount: send.labelCount, boxes: send.boxes });
  }
  return list;
}

/** GET /api/sgk/queue?view=queued|sent|all. currentCollection: the SGK collection still to come (YYYY-MM-DD), or null. */
router.get('/queue', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const view = String(req.query.view || 'queued');
    const consignments = await loadConsignments({ view });
    const collectionOn = await currentCollection().catch(() => null);
    return res.json({ consignments: consignments.map((consignment) => ({ ...consignment, rows: exportRows([consignment]) })), columns: SGK_COLUMNS, currentCollection: collectionOn });
  } catch (error) {
    console.error('SGK queue failed', error instanceof Error ? error.message : 'query failed');
    return res.status(500).json({ error: 'Could not load the SGK queue' });
  }
});

/** GET /api/sgk/count: how many consignments are waiting to go to SGK. */
router.get('/count', authMiddleware, async (_req: AuthRequest, res: Response) => {
  try {
    const result = await query(
      `SELECT COUNT(DISTINCT pick_list_id)::int AS waiting
         FROM collection_bookings
        WHERE courier = 'SGK' AND status <> 'cancelled' AND sent_at IS NULL AND COALESCE(direction, 'outbound') <> 'return'`,
    );
    return res.json({ waiting: result.rows[0]?.waiting ?? 0 });
  } catch (error) {
    console.error('SGK count failed', error instanceof Error ? error.message : 'query failed');
    return res.status(500).json({ error: 'Could not count the SGK queue' });
  }
});

/** PATCH /api/sgk/driver-notes: { pickListId, driverNotes }. Only for orders still in the queue. */
router.patch('/driver-notes', authMiddleware, async (req: AuthRequest, res: Response) => {
  const pickListId = String(req.body?.pickListId || '').trim();
  if (!UUID.test(pickListId)) return res.status(400).json({ error: 'Choose an order' });
  const notes = String(req.body?.driverNotes ?? '').replace(/\s*[\r\n]+\s*/g, ' ').trim().slice(0, 500);
  try {
    const updated = await query(
      `UPDATE collection_bookings SET driver_notes = $2, updated_at = NOW()
        WHERE pick_list_id = $1 AND courier = 'SGK' AND status <> 'cancelled' AND sent_at IS NULL
        RETURNING id`,
      [pickListId, notes || null],
    );
    if (!updated.rows.length) return res.status(404).json({ error: 'That order is not in the SGK queue' });
    return res.json({ saved: true, driverNotes: notes });
  } catch (error) {
    console.error('SGK driver notes failed', error instanceof Error ? error.message : 'query failed');
    return res.status(500).json({ error: 'Could not save the driver notes' });
  }
});

function sgkPiecesWithTitles(pieces: SgkPiece[], titles: Map<string, string>, pickListId: string): SgkPiece[] {
  return pieces.map((piece) => {
    const code = String(piece.itemSku || piece.sku || '').trim();
    const title = titles.get(`${pickListId}:${code}`);
    return title ? { ...piece, title } : piece;
  });
}

/**
 * For each SKU, the packaging to write on its label: every active option for the SKU (or its longest matching product
 * code), with shelf stock, then the first one that is all in stock. Products with only a method (own box) use that.
 */
async function packagingInStock(skus: string[]): Promise<Map<string, string>> {
  const wanted = [...new Set(skus.filter(Boolean).map((sku) => sku.toUpperCase()))];
  const out = new Map<string, string>();
  if (!wanted.length) return out;
  const rows = (await query(
    `SELECT upper(b.sku) AS sku, upper(b.product_code) AS product_code, b.option_rank AS rank, b.method,
            COALESCE(json_agg(json_build_object('code', i.code, 'name', i.name, 'item_type', i.item_type, 'stock_on_hand', i.stock_on_hand))
              FILTER (WHERE i.id IS NOT NULL), '[]') AS items
       FROM packaging_boms b
       LEFT JOIN packaging_bom_lines l ON l.bom_id = b.id
       LEFT JOIN packaging_items i ON i.id = l.packaging_item_id
      WHERE b.is_active
      GROUP BY b.id`,
  )).rows as { sku: string | null; product_code: string | null; rank: number; method: string | null; items: PackOption['items'] }[];
  const methods = (await query(`SELECT upper(product_code) AS code, method FROM packaging_product_specs WHERE is_active`)).rows as { code: string; method: string }[];
  for (const sku of wanted) {
    let options = rows.filter((row) => row.sku === sku);
    if (!options.length) {
      const codes = rows.filter((row) => !row.sku && row.product_code && (sku === row.product_code || sku.startsWith(`${row.product_code}-`)));
      const longest = Math.max(0, ...codes.map((row) => (row.product_code || '').length));
      options = codes.filter((row) => (row.product_code || '').length === longest);
    }
    const chosen = packToUse(options.map((row) => ({ rank: Number(row.rank) || 1, method: row.method, items: row.items })));
    let text = chosen ? packagingText(chosen) : '';
    if (!text) {
      const spec = methods.filter((row) => sku === row.code || sku.startsWith(`${row.code}-`)).sort((a, b) => b.code.length - a.code.length)[0];
      text = packagingText({ method: spec?.method || null, items: [] });
    }
    out.set(sku, text);
  }
  return out;
}

/** One ZPL label per carton for the order this booking belongs to: order number, customer, address and 1/N. */
export async function sgkLabelsForBooking(bookingId: string): Promise<{ trackingNumber: string; format: string; content: string }[]> {
  const found = await query(`SELECT pick_list_id FROM collection_bookings WHERE id = $1 AND courier = 'SGK' AND status <> 'cancelled'`, [bookingId]);
  const pickListId = found.rows[0]?.pick_list_id as string | undefined;
  if (!pickListId) return [];
  const group = (await loadConsignments({ view: 'all', pickListIds: [pickListId] })).find((entry) => entry.bookingIds.includes(bookingId));
  if (!group || !group.pieces.length) return [];
  const address = group.address as Record<string, string>;
  const person = `${address.first_name || ''} ${address.last_name || ''}`.trim() || group.customerName;
  const lines = [address.company && address.company !== person ? address.company : '', address.address_1, address.address_2, [address.city, address.province].filter(Boolean).join(', ')].filter(Boolean);
  // The box, or sleeve and tray, each carton's product goes in: the first choice, or the option on the shelf when it is out
  const skus = group.pieces.map((piece) => String(piece.itemSku || piece.sku || '').trim());
  const packBySku = await packagingInStock(skus).catch(async () => {
    const packed = (await attachPackaging([skus.filter(Boolean).map((sku) => ({ sku, quantity_required: 1 }))]).catch(() => [[]]))[0] as { sku: string; packaging?: CartonPackaging }[];
    return new Map(packed.map((row) => [row.sku.toUpperCase(), packagingText(row.packaging)]));
  });
  const jobs = sgkCartonLabels({
    orderNo: group.orderNo,
    shopNumber: group.orderNumber,
    name: person,
    lines,
    postcode: group.postcode,
    // The delivery service the driver needs (hallway, or room of choice when upgraded), then any note for the order
    driverNotes: sgkDriverNotes(group.driverNotes, { roomOfChoice: group.roomOfChoice, nextDay: group.nextDay }),
    cartons: group.pieces.map((piece, index) => ({ title: String(piece.title || ''), sku: skus[index], pack: packBySku.get(skus[index].toUpperCase()) || '' })),
  });
  return jobs.map((job, index) => ({ trackingNumber: `${group.orderNo}-${index + 1}`, format: 'ZPL', content: Buffer.from(job, 'latin1').toString('base64') }));
}

/** Order_Date is the day the list is for: today unless a day is given (YYYY-MM-DD). */
function exportRows(consignments: Consignment[], day?: string): SgkRow[] {
  const exportedAt = day ? new Date(`${day}T12:00:00Z`) : new Date();
  return consignments.flatMap((consignment) => sgkRows({
    pickListNumber: consignment.pickListNumber,
    orderDate: consignment.orderDate,
    customerName: consignment.customerName,
    email: consignment.email,
    phone: consignment.phone,
    shippingAddress: consignment.address,
    driverNotes: consignment.driverNotes,
    roomOfChoice: consignment.roomOfChoice,
    nextDay: consignment.nextDay,
    pieces: consignment.pieces,
  }, exportedAt));
}

function stamp(): string {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  return parts;
}

/**
 * POST /api/sgk/export: { pickListIds?: string[], format?: 'csv' | 'xlsx', view?: 'queued' | 'sent' }.
 * Nothing is marked sent here, so an export can be repeated. Without ids the whole queue is exported.
 */
router.post('/export', authMiddleware, async (req: AuthRequest, res: Response) => {
  const pickListIds = ids(req.body?.pickListIds);
  const format = String(req.body?.format || 'csv').toLowerCase() === 'xlsx' ? 'xlsx' : 'csv';
  const view = String(req.body?.view || 'queued') === 'sent' ? 'sent' : 'queued';
  try {
    const consignments = await loadConsignments({ view, pickListIds });
    if (!consignments.length) return res.status(404).json({ error: 'Nothing in the SGK queue to export' });
    const rows = exportRows(consignments);
    const missing = consignments.filter((consignment) => !consignment.orderNo);
    if (missing.length) return res.status(409).json({ error: `Order ${missing[0].customerName || missing[0].pickListNumber} has no order number SGK can use` });
    const name = `SGK-orders-${stamp()}`;
    if (format === 'xlsx') {
      // Text cells, so a phone number keeps its leading zero.
      const sheet = XLSX.utils.aoa_to_sheet([[...SGK_COLUMNS], ...rows.map((row) => SGK_COLUMNS.map((column) => row[column] ?? ''))]);
      const book = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(book, sheet, 'Sheet1');
      const buffer = XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', `attachment; filename="${name}.xlsx"`);
      return res.send(buffer);
    }
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${name}.csv"`);
    return res.send(sgkCsv(rows));
  } catch (error) {
    console.error('SGK export failed', error instanceof Error ? error.message : 'query failed');
    return res.status(500).json({ error: 'Could not build the SGK export' });
  }
});

/**
 * POST /api/sgk/remove: { pickListIds }. Takes orders out of the SGK queue, so they can be queued again or sent another way.
 * Only orders SGK has not collected. Nothing had shipped or left stock while they were queued, so nothing is put back.
 */
router.post('/remove', authMiddleware, async (req: AuthRequest, res: Response) => {
  const pickListIds = ids(req.body?.pickListIds);
  if (!pickListIds.length) return res.status(400).json({ error: 'Choose at least one order' });
  try {
    const updated = await query(
      `UPDATE collection_bookings SET status = 'cancelled', updated_at = NOW()
        WHERE pick_list_id = ANY($1::uuid[]) AND courier = 'SGK' AND status <> 'cancelled' AND sent_at IS NULL
          AND COALESCE(direction, 'outbound') <> 'return'
        RETURNING pick_list_id`,
      [pickListIds],
    );
    const done = [...new Set((updated.rows as { pick_list_id: string }[]).map((row) => row.pick_list_id))];
    return res.json({ removed: done.length, pickListIds: done });
  } catch (error) {
    console.error('SGK remove failed', error instanceof Error ? error.message : 'query failed');
    return res.status(500).json({ error: 'Could not remove the orders from the SGK queue' });
  }
});

/** Marks the queued orders sent: each one ships the way a booked APC or DX collection does. Returns the orders it moved. */
async function markQueuedSent(pickListIds: string[], collectionDate: string): Promise<string[]> {
  const updated = await query(
    `UPDATE collection_bookings
        SET sent_at = NOW(), collection_date = $2, updated_at = NOW()
      WHERE pick_list_id = ANY($1::uuid[]) AND courier = 'SGK' AND status <> 'cancelled' AND sent_at IS NULL
        AND COALESCE(direction, 'outbound') <> 'return'
      RETURNING pick_list_id`,
    [pickListIds, collectionDate],
  );
  return [...new Set((updated.rows as { pick_list_id: string }[]).map((row) => row.pick_list_id))];
}

/** Shipping, fulfilling in the shop and taking stock for orders just marked sent. Runs after the answer has gone. */
async function finishSent(done: string[], actor: string, userId: string): Promise<void> {
  for (const pickListId of done) {
    await shipBookedPickList(pickListId, actor).catch((error) => console.warn('Marking the SGK order shipped failed', error instanceof Error ? error.message : 'failed'));
    await fulfillPickListInMedusa(pickListId).catch((error) => console.warn('Fulfilling the SGK order failed', error instanceof Error ? error.message : 'failed'));
    await takeStockForBookedCollection(pickListId, userId).catch((error) => console.warn('Removing SGK stock failed', error instanceof Error ? error.message : 'failed'));
  }
  void shipCollectionsDueToday().catch(() => undefined);
}

/**
 * Puts orders on a day's list. The day's CSV is re-done to include them: a new list is saved under that day, and the
 * day is the CSV of all its lists together. With email the full day's CSV goes to SGK (and a collection request for the
 * new orders); without it the list is only saved. Queued orders are marked sent and ship; orders already marked sent
 * (and not on any list) are only added to the day.
 */
async function addToDay(input: { pickListIds: string[]; date: string; email: boolean; by: string }) {
  const { date, email, by } = input;
  const batchNo = await nextBatchNo(date);
  const found = await loadConsignments({ view: 'all', pickListIds: input.pickListIds });
  const onLists = await query(`SELECT DISTINCT unnest(pick_list_ids)::text AS id FROM sgk_sends`);
  const taken = new Set((onLists.rows as { id: string }[]).map((row) => row.id));
  // Orders SGK has by API never go on a spreadsheet as well.
  for (const id of await apiSentPickListIds()) taken.add(id);
  const consignments = found.filter((consignment) => !taken.has(consignment.pickListId));
  if (!consignments.length) throw new SgkMailError(found.length ? 409 : 404, found.length ? 'Those orders are already on a saved list' : 'Nothing in the SGK queue to send');
  const missing = consignments.filter((consignment) => !consignment.orderNo);
  if (missing.length) throw new SgkMailError(409, `Order ${missing[0].customerName || missing[0].pickListNumber} has no order number SGK can use`);
  const csv = sgkCsv(exportRows(consignments, date));
  const orders = consignments.length;
  const collectionOn = nextWorkingDay(date);
  const weight = csvWeight(csv);
  const sentIds = consignments.map((consignment) => consignment.pickListId);
  let to: string | null = null;
  let providerId = '';
  let subject = `Marked sent to SGK, ${longDay(date)}${batchNo > 1 ? ` (list ${batchNo})` : ''}`;
  if (email) {
    const earlier = batchNo > 1 ? await batchesForDay(date) : [];
    const fullCsv = earlier.length ? joinBatchCsvs([...earlier.map((batch) => batch.csv), csv]) : csv;
    const total = earlier.reduce((sum, batch) => sum + Number(batch.order_count), 0) + orders;
    subject = earlier.length ? `Bisley orders for SGK, ${longDay(date)}: updated full list` : `Bisley orders for SGK, ${longDay(date)}`;
    const sent = await emailCsvToSgk({ subject, text: mailText({ date, orders: total, kind: earlier.length ? 'updated' : 'first' }), filename: batchFileName(date, null), csv: fullCsv });
    to = sent.to;
    providerId = sent.id;
  }
  // The list is saved before anything else can fail.
  const sendId = await saveBatch({ date, batchNo, csv, orders, pickListIds: sentIds, recipient: to || 'Not emailed', subject, by, providerId, collectionOn, kg: weight.kg, unweighed: weight.unweighed, emailed: email });
  const collection = email ? await sendCollectionForBatch({ sendId, date, by, request: { date, orders, kg: weight.kg, unweighed: weight.unweighed, collectionOn, kind: batchNo > 1 ? 'more' : 'new' } }) : null;
  const done = await markQueuedSent(sentIds, date);
  return { done, orders, date, batchNo, to, collection, collectionOn, weightKg: weight.kg };
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;

export type SgkApiSendResult = {
  pickListId: string;
  orderNo: string;
  sent: boolean;
  problems: string[];
  /** SGK's label file, kept under today's day. Null while SGK has none yet. */
  labelFileId?: string | null;
  labelCount?: number;
  boxes?: number;
  /** Set when SGK's labels do not match the planned cartons, or none came. */
  labelProblem?: string | null;
  /** Total box weight sent to SGK. */
  kg?: number;
};

/** Gets SGK's label PDF for a booked order and keeps it under today's day, replacing an earlier copy. */
async function pullSgkLabels(pickListId: string, by: string): Promise<{ labelFileId: string | null; labelCount: number; boxes: number; labelProblem: string | null }> {
  const send = (await apiSendsFor([pickListId])).get(pickListId);
  const boxes = send?.boxes ?? 0;
  if (send?.status !== 'booked') return { labelFileId: null, labelCount: 0, boxes, labelProblem: 'SGK has not booked this order' };
  const labels = await fetchSgkLabels(send.orderNo).catch(() => null);
  if (!labels || !looksLikePdf(labels.pdf)) return { labelFileId: null, labelCount: 0, boxes, labelProblem: 'SGK has no labels for this order yet' };
  const count = labels.count || 0;
  if (send.labelFileId) await deleteLabelFile(send.labelFileId).catch(() => false);
  const file = await saveLabelFile({ date: stamp(), filename: `SGK-${send.orderNo}.pdf`, pdf: labels.pdf, by, orderNo: send.orderNo });
  await recordSgkLabels(pickListId, { count, fileId: file.id });
  return { labelFileId: file.id, labelCount: count, boxes, labelProblem: labelCountProblem(count, boxes) };
}

/**
 * Sends queued orders to SGK by API, one at a time. Orders SGK books are marked sent for today and ship; the rest stay
 * queued with SGK's reason. An order already sent by spreadsheet or API, or whose number another order used, never goes.
 * The caller runs finishSent for the returned ids.
 */
export async function sendQueuedToSgkApi(pickListIds: string[], by: string): Promise<{ results: SgkApiSendResult[]; done: string[] }> {
  const results: SgkApiSendResult[] = [];
  const done: string[] = [];
  if (!sgkApiConfigured()) return { results, done };
  const all = await loadConsignments({ view: 'all', pickListIds });
  const onLists = await query(`SELECT DISTINCT unnest(pick_list_ids)::text AS id FROM sgk_sends WHERE pick_list_ids && $1::uuid[]`, [pickListIds]);
  const spreadsheet = new Set((onLists.rows as { id: string }[]).map((row) => row.id));
  let posted = 0;
  for (const pickListId of pickListIds) {
    const queued = all.find((group) => group.pickListId === pickListId && !group.sentAt);
    const sent = all.find((group) => group.pickListId === pickListId && group.sentAt);
    const orderNo = queued?.orderNo || sent?.orderNo || '';
    if (!queued) {
      results.push({ pickListId, orderNo, sent: false, problems: [sent ? 'already marked sent to SGK' : 'not in the SGK queue'] });
      continue;
    }
    const taken = await query(
      `SELECT pl.pick_list_number FROM collection_bookings cb JOIN pick_lists pl ON pl.id = cb.pick_list_id
        WHERE cb.courier = 'SGK' AND cb.status <> 'cancelled' AND cb.sent_at IS NOT NULL AND cb.waybill = $1 AND cb.pick_list_id <> $2
        LIMIT 1`,
      [orderNo, pickListId],
    );
    const refusal = sgkSendRefusal({
      sentAt: sent?.sentAt || null,
      onSpreadsheet: spreadsheet.has(pickListId),
      apiStatus: queued.apiStatus,
      numberTakenBy: (taken.rows[0] as { pick_list_number?: string } | undefined)?.pick_list_number || null,
    });
    if (refusal) {
      results.push({ pickListId, orderNo, sent: false, problems: [refusal] });
      continue;
    }
    const order = sgkApiOrder({ ...queued, shippingAddress: queued.address });
    const boxes = order.items.reduce((sum, item) => sum + item.boxes.length * item.quantity, 0);
    if (!(await claimSgkApiSend(pickListId, order.orderNumber, by, boxes))) {
      results.push({ pickListId, orderNo, sent: false, problems: ['already sent to SGK, or its order number is in use'] });
      continue;
    }
    const problems = sgkApiProblems(order);
    if (problems.length) {
      await recordSgkApiSend(pickListId, { outcome: 'refused', problems });
      results.push({ pickListId, orderNo, sent: false, problems });
      continue;
    }
    // SGK allows 60 calls a minute.
    if (posted++) await new Promise((resolve) => setTimeout(resolve, 1100));
    const reply = await postSgkOrder(order);
    await recordSgkApiSend(pickListId, reply);
    console.log(`SGK API ${order.orderNumber}: ${reply.httpStatus} ${reply.result || reply.outcome}`);
    if (reply.outcome !== 'booked') {
      results.push({ pickListId, orderNo, sent: false, problems: reply.problems });
      continue;
    }
    done.push(...(await markQueuedSent([pickListId], stamp())));
    // A 202 (SGK still booking it) has no labels yet: Get labels fetches them later.
    const labels = await pullSgkLabels(pickListId, by).catch(() => ({ labelFileId: null, labelCount: 0, boxes, labelProblem: 'Could not get the labels from SGK' }));
    const kg = order.items.flatMap((item) => item.boxes).reduce((sum, box) => sum + (box.weightKg || 0), 0);
    results.push({ pickListId, orderNo, sent: true, problems: [], kg, ...labels });
  }
  return { results, done };
}

/** POST /api/sgk/api-send: { pickListIds }. The Send to SGK button: sends the ticked queued orders and pulls SGK's labels. */
router.post('/api-send', authMiddleware, async (req: AuthRequest, res: Response) => {
  const pickListIds = ids(req.body?.pickListIds);
  if (!pickListIds.length) return res.status(400).json({ error: 'Choose at least one order' });
  if (!sgkApiConfigured()) return res.status(503).json({ error: 'SGK API is not set up' });
  try {
    const by = actorName(req.user);
    // Add to current collection: the orders join the collection already booked, and SGK collections is told.
    const collectionOn = req.body?.addToCollection === true ? await currentCollection() : null;
    if (req.body?.addToCollection === true && !collectionOn) return res.status(409).json({ error: 'There is no SGK collection still to come' });
    const { results, done } = await sendQueuedToSgkApi(pickListIds, by);
    let collection: { collectionOn: string; to: string | null; error: string | null } | null = null;
    const joined = results.filter((result) => result.sent);
    if (collectionOn && joined.length) {
      await setSgkApiCollection(joined.map((result) => result.pickListId), collectionOn);
      const kg = joined.reduce((sum, result) => sum + (result.kg || 0), 0);
      collection = await emailAddedToCollection({ collectionOn, orderNumbers: joined.map((result) => result.orderNo), kg, by })
        .then((sent) => ({ collectionOn, to: sent.to, error: null }))
        .catch((error) => ({ collectionOn, to: null, error: error instanceof Error ? error.message : 'failed' }));
    }
    res.json({ sent: done.length, results, collection });
    await finishSent(done, by, String(req.user?.id || ''));
  } catch (error) {
    console.error('SGK API send failed', error instanceof Error ? error.message : 'failed');
    if (!res.headersSent) res.status(500).json({ error: 'Could not send to SGK' });
  }
});

/** POST /api/sgk/api-labels: { pickListIds }. Gets SGK's labels again for orders SGK booked by API, replacing the kept copy. */
router.post('/api-labels', authMiddleware, async (req: AuthRequest, res: Response) => {
  const pickListIds = ids(req.body?.pickListIds);
  if (!pickListIds.length) return res.status(400).json({ error: 'Choose at least one order' });
  if (!sgkApiConfigured()) return res.status(503).json({ error: 'SGK API is not set up' });
  try {
    const by = actorName(req.user);
    const results: SgkApiSendResult[] = [];
    for (const [index, pickListId] of pickListIds.entries()) {
      if (index) await new Promise((resolve) => setTimeout(resolve, 1100));
      const send = (await apiSendsFor([pickListId])).get(pickListId);
      results.push({ pickListId, orderNo: send?.orderNo || '', sent: send?.status === 'booked', problems: [], ...(await pullSgkLabels(pickListId, by)) });
    }
    return res.json({ results });
  } catch (error) {
    console.error('SGK labels failed', error instanceof Error ? error.message : 'failed');
    return res.status(502).json({ error: 'Could not get the labels from SGK' });
  }
});

function dayFrom(value: unknown): string {
  const date = String(value || '').trim();
  return DAY.test(date) ? date : stamp();
}

/**
 * POST /api/sgk/mark-sent: { pickListIds, date? }. The day defaults to today.
 * SGK has the orders, so each queued one ships the way a booked APC or DX collection does: the order moves to Shipped,
 * the picked stock leaves the warehouse, and the shop order is fulfilled. The day's saved CSV is re-done to include them.
 */
router.post('/mark-sent', authMiddleware, async (req: AuthRequest, res: Response) => {
  const pickListIds = ids(req.body?.pickListIds);
  if (!pickListIds.length) return res.status(400).json({ error: 'Choose at least one order' });
  try {
    const by = actorName(req.user);
    const result = await addToDay({ pickListIds, date: dayFrom(req.body?.date ?? req.body?.collectionDate), email: false, by });
    res.json({ sent: result.done.length, added: result.orders, date: result.date, batchNo: result.batchNo, pickListIds: result.done });
    await finishSent(result.done, by, String(req.user?.id || ''));
  } catch (error) {
    if (error instanceof SgkMailError) return res.status(error.status).json({ error: error.message });
    console.error('SGK mark sent failed', error instanceof Error ? error.message : 'query failed');
    if (!res.headersSent) res.status(500).json({ error: 'Could not mark the orders as sent' });
  }
});

/**
 * POST /api/sgk/email: { pickListIds?, date? }. Emails the chosen queued orders (or the whole queue) to SGK operations as a
 * CSV and a collection request to SGK collections (4pm the next working day after the day, tail lift), saves the list under
 * the day (today unless a day is given), and marks the orders sent. When the day already has a list, the day's whole CSV is
 * re-done and sent. If the email does not go, nothing is saved and nothing is marked sent.
 */
router.post('/email', authMiddleware, async (req: AuthRequest, res: Response) => {
  let pickListIds = ids(req.body?.pickListIds);
  try {
    if (!pickListIds.length) pickListIds = (await loadConsignments({ view: 'queued' })).map((consignment) => consignment.pickListId);
    const by = actorName(req.user);
    const result = await addToDay({ pickListIds, date: dayFrom(req.body?.date), email: true, by });
    const { collection } = result;
    res.json({ sent: result.done.length, orders: result.orders, date: result.date, batchNo: result.batchNo, to: result.to, collectionsTo: collection?.ok ? collection.to : null, collectionError: collection && !collection.ok ? collection.error : null, collectionOn: result.collectionOn, weightKg: result.weightKg });
    await finishSent(result.done, by, String(req.user?.id || ''));
  } catch (error) {
    if (error instanceof SgkMailError) return res.status(error.status).json({ error: error.message });
    console.error('SGK email failed', error instanceof Error ? error.message : 'failed');
    if (!res.headersSent) res.status(500).json({ error: 'Could not email the list to SGK' });
  }
});

/**
 * POST /api/sgk/request-collection: { pickListIds, collectionOn, again? }. Emails SGK operations asking them to collect
 * those orders on that day. Nothing on the orders changes. Orders already asked for that day need again: true.
 */
router.post('/request-collection', authMiddleware, async (req: AuthRequest, res: Response) => {
  const pickListIds = ids(req.body?.pickListIds);
  const collectionOn = String(req.body?.collectionOn || '').trim();
  if (!pickListIds.length) return res.status(400).json({ error: 'Choose the orders SGK is to collect' });
  if (!DAY.test(collectionOn) || collectionOn < stamp()) return res.status(400).json({ error: 'Choose a collection day that has not passed' });
  try {
    const consignments = await loadConsignments({ view: 'all', pickListIds });
    if (!consignments.length) return res.status(404).json({ error: 'Those orders are not SGK orders' });
    const orderNumbers = consignments.map((consignment) => consignment.orderNo).filter(Boolean);
    const asked = await collectionAlreadyRequested(collectionOn, orderNumbers);
    if (asked.length && req.body?.again !== true) {
      return res.status(409).json({ error: `A collection on that day was already requested for ${asked.join(', ')}`, alreadyRequested: asked });
    }
    const weight = csvWeight(sgkCsv(exportRows(consignments)));
    const { to } = await requestCollection({
      by: actorName(req.user),
      request: { date: stamp(), orders: consignments.length, kg: weight.kg, unweighed: weight.unweighed, collectionOn, kind: asked.length ? 'again' : 'new', orderNumbers },
    });
    return res.json({ to, orders: consignments.length, weightKg: weight.kg, collectionOn });
  } catch (error) {
    if (error instanceof SgkMailError) return res.status(error.status).json({ error: error.message });
    console.error('SGK collection request failed', error instanceof Error ? error.message : 'failed');
    return res.status(500).json({ error: 'Could not send the collection request' });
  }
});

/**
 * PATCH /api/sgk/service: { pickListId, roomOfChoice?, nextDay? }. The delivery service for an order: hallway delivery
 * (the default) or room of choice (turning it on removes hallway), and whether it is wanted next day.
 */
router.patch('/service', authMiddleware, async (req: AuthRequest, res: Response) => {
  const pickListId = String(req.body?.pickListId || '').trim();
  if (!UUID.test(pickListId)) return res.status(400).json({ error: 'Choose an order' });
  const { roomOfChoice, nextDay } = req.body || {};
  if (roomOfChoice !== undefined && typeof roomOfChoice !== 'boolean') return res.status(400).json({ error: 'Send roomOfChoice as true or false' });
  if (nextDay !== undefined && typeof nextDay !== 'boolean') return res.status(400).json({ error: 'Send nextDay as true or false' });
  if (roomOfChoice === undefined && nextDay === undefined) return res.status(400).json({ error: 'Nothing to change' });
  try {
    let room: boolean | null = null;
    let next: boolean | null = null;
    if (roomOfChoice !== undefined) {
      room = await setRoomOfChoice(pickListId, roomOfChoice);
      if (room === null) return res.status(404).json({ error: 'Order not found' });
    }
    if (nextDay !== undefined) {
      next = await setNextDay(pickListId, nextDay);
      if (next === null) return res.status(404).json({ error: 'Order not found' });
    }
    const actor = String(req.headers['x-actor'] || '').trim().slice(0, 120) || actorName(req.user);
    const summary = [room === null ? '' : room ? 'Room of choice delivery' : 'Hallway delivery', next === null ? '' : next ? 'Next day' : 'Not next day'].filter(Boolean).join(', ');
    await recordPickListEvents({ ids: [pickListId], actor, action: 'sgk-service', summary }).catch(() => undefined);
    return res.json({ roomOfChoice: room, nextDay: next });
  } catch (error) {
    console.error('SGK service failed', error instanceof Error ? error.message : 'query failed');
    return res.status(500).json({ error: 'Could not save the delivery service' });
  }
});

/** GET /api/sgk/days: every day a list was emailed, newest first, with its lists. */
router.get('/days', authMiddleware, async (_req: AuthRequest, res: Response) => {
  try {
    const [days, files] = await Promise.all([listDays(), labelFilesByDay()]);
    const known = new Set(days.map((day) => day.date));
    // Orders marked sent without an emailed list have no day of their own, but their label PDFs still belong to one.
    const labelOnly = [...files.keys()].filter((date) => !known.has(date)).map((date) => ({ date, orders: 0, batches: [] as unknown[], labelFiles: files.get(date) || [] }));
    return res.json({ days: [...days.map((day) => ({ ...day, labelFiles: files.get(day.date) || [] })), ...labelOnly] });
  } catch (error) {
    console.error('SGK days failed', error instanceof Error ? error.message : 'failed');
    return res.status(500).json({ error: 'Could not load the sent lists' });
  }
});

/** GET /api/sgk/days/:date/file?sendId=: the saved CSV for a list, or for the whole day. */
router.get('/days/:date/file', authMiddleware, async (req: AuthRequest, res: Response) => {
  const date = String(req.params.date || '');
  if (!DAY.test(date)) return res.status(400).json({ error: 'The day must be YYYY-MM-DD' });
  const sendId = req.query.sendId ? String(req.query.sendId) : undefined;
  if (sendId && !UUID.test(sendId)) return res.status(400).json({ error: 'Not a list id' });
  try {
    const file = await savedFile(date, sendId);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${file.filename}"`);
    return res.send(file.csv);
  } catch (error) {
    if (error instanceof SgkMailError) return res.status(error.status).json({ error: error.message });
    console.error('SGK saved file failed', error instanceof Error ? error.message : 'failed');
    return res.status(500).json({ error: 'Could not read the saved list' });
  }
});

/** POST /api/sgk/days/:date/resend: { sendId? }. Emails a saved list, or the whole day, to SGK again. */
router.post('/days/:date/resend', authMiddleware, async (req: AuthRequest, res: Response) => {
  const date = String(req.params.date || '');
  if (!DAY.test(date)) return res.status(400).json({ error: 'The day must be YYYY-MM-DD' });
  const sendId = req.body?.sendId ? String(req.body.sendId) : undefined;
  if (sendId && !UUID.test(sendId)) return res.status(400).json({ error: 'Not a list id' });
  try {
    return res.json(await resend({ date, sendId, by: actorName(req.user) }));
  } catch (error) {
    if (error instanceof SgkMailError) return res.status(error.status).json({ error: error.message });
    console.error('SGK resend failed', error instanceof Error ? error.message : 'failed');
    return res.status(500).json({ error: 'Could not send the list again' });
  }
});

/**
 * POST /api/sgk/days/:date/labels?name=file.pdf: the body is the PDF itself (Content-Type application/pdf).
 * Keeps the label PDF SGK sent back for that day, so the labels can be printed from the Lists tab.
 */
router.post('/days/:date/labels', authMiddleware, express.raw({ type: ['application/pdf', 'application/octet-stream'], limit: MAX_LABEL_PDF_BYTES }), async (req: AuthRequest, res: Response) => {
  const date = String(req.params.date || '');
  if (!DAY.test(date)) return res.status(400).json({ error: 'The day must be YYYY-MM-DD' });
  if (!looksLikePdf(req.body)) return res.status(400).json({ error: 'That is not a PDF file' });
  try {
    return res.status(201).json(await saveLabelFile({ date, filename: cleanFileName(req.query.name), pdf: req.body, by: actorName(req.user) }));
  } catch (error) {
    console.error('SGK label file save failed', error instanceof Error ? error.message : 'failed');
    return res.status(500).json({ error: 'Could not keep the label file' });
  }
});

/** GET /api/sgk/labels/:id/file: the stored label PDF. */
router.get('/labels/:id/file', authMiddleware, async (req: AuthRequest, res: Response) => {
  const id = String(req.params.id || '');
  if (!UUID.test(id)) return res.status(400).json({ error: 'Not a label file id' });
  try {
    const file = await labelFilePdf(id);
    if (!file) return res.status(404).json({ error: 'That label file was not found' });
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${file.filename.replace(/"/g, '')}"`);
    return res.send(file.pdf);
  } catch (error) {
    console.error('SGK label file read failed', error instanceof Error ? error.message : 'failed');
    return res.status(500).json({ error: 'Could not read the label file' });
  }
});

/**
 * PUT /api/sgk/labels/:id/zpl: the page pictures made from the PDF, as text (a JSON array of ZPL jobs, Content-Type text/plain).
 * Kept so the labels print without the PDF being drawn again, from the dashboard or a handheld.
 */
router.put('/labels/:id/zpl', authMiddleware, express.text({ type: 'text/plain', limit: '24mb' }), async (req: AuthRequest, res: Response) => {
  const id = String(req.params.id || '');
  if (!UUID.test(id)) return res.status(400).json({ error: 'Not a label file id' });
  let upload: ReturnType<typeof cleanLabelUpload> = null;
  try {
    upload = cleanLabelUpload(JSON.parse(String(req.body || '')));
  } catch {
    upload = null;
  }
  if (!upload) return res.status(400).json({ error: 'Send the label jobs as JSON: { jobs: [ZPL], orders: [order numbers] }' });
  try {
    return (await saveLabelZpl(id, upload)) ? res.json({ pages: upload.jobs.length }) : res.status(404).json({ error: 'That label file was not found' });
  } catch (error) {
    console.error('SGK label zpl save failed', error instanceof Error ? error.message : 'failed');
    return res.status(500).json({ error: 'Could not keep the label jobs' });
  }
});

/** GET /api/sgk/labels/:id/zpl: { filename, jobs } ready to print, or 404 when the PDF has not been converted yet. */
router.get('/labels/:id/zpl', authMiddleware, async (req: AuthRequest, res: Response) => {
  const id = String(req.params.id || '');
  if (!UUID.test(id)) return res.status(400).json({ error: 'Not a label file id' });
  try {
    const file = await labelFileZpl(id);
    return file ? res.json(file) : res.status(404).json({ error: 'These labels have not been prepared for printing yet' });
  } catch (error) {
    console.error('SGK label zpl read failed', error instanceof Error ? error.message : 'failed');
    return res.status(500).json({ error: 'Could not read the label jobs' });
  }
});

/**
 * Labels forced onto an order when SGK's label page carries no order number we can read: on a day where exactly one sent
 * order has no label of its own, the day's unreadable pages are that order's labels.
 */
async function forcedLabels(counts: Map<string, number>): Promise<Map<string, string[]>> {
  const out = new Map<string, string[]>();
  const unassigned = await unassignedJobsByDay();
  if (!unassigned.size) return out;
  const sent = await query(
    `SELECT DISTINCT cb.pick_list_id, pl.pick_list_number, to_char(cb.sent_at AT TIME ZONE 'Europe/London', 'YYYY-MM-DD') AS day
       FROM collection_bookings cb JOIN pick_lists pl ON pl.id = cb.pick_list_id
      WHERE cb.courier = 'SGK' AND cb.status <> 'cancelled' AND COALESCE(cb.direction, 'outbound') <> 'return'
        AND cb.sent_at IS NOT NULL AND cb.sent_at > NOW() - INTERVAL '60 days'`,
  );
  const bare = new Map<string, string[]>();
  for (const row of sent.rows as { pick_list_id: string; pick_list_number: string; day: string }[]) {
    if (counts.get(sgkOrderNo(row.pick_list_number || ''))) continue;
    bare.set(row.day, [...(bare.get(row.day) || []), row.pick_list_id]);
  }
  for (const [day, lists] of bare) {
    const jobs = unassigned.get(day);
    if (lists.length === 1 && jobs?.length) out.set(lists[0], jobs);
  }
  return out;
}

/**
 * GET /api/sgk/order-labels: for the handheld's SGK tab. { labels: { [pickListId]: number of SGK labels ready to print }, days: { [YYYY-MM-DD]: labels
 * ready for the whole day } } for SGK orders from the last 60 days that have a label page in a stored PDF.
 */
router.get('/order-labels', authMiddleware, async (_req: AuthRequest, res: Response) => {
  try {
    const [counts, days] = await Promise.all([labelCountsByOrder(), labelPagesByDay()]);
    const forced = await forcedLabels(counts);
    const labels: Record<string, number> = {};
    for (const [id, jobs] of forced) labels[id] = jobs.length;
    if (!counts.size) return res.json({ labels, days });
    const lists = await query(
      `SELECT DISTINCT cb.pick_list_id, pl.pick_list_number
         FROM collection_bookings cb JOIN pick_lists pl ON pl.id = cb.pick_list_id
        WHERE cb.courier = 'SGK' AND cb.status <> 'cancelled' AND COALESCE(cb.direction, 'outbound') <> 'return'
          AND (cb.sent_at IS NULL OR cb.sent_at > NOW() - INTERVAL '60 days')`,
    );
    for (const row of lists.rows as { pick_list_id: string; pick_list_number: string }[]) {
      const count = counts.get(sgkOrderNo(row.pick_list_number || ''));
      if (count) labels[row.pick_list_id] = count;
    }
    return res.json({ labels, days });
  } catch (error) {
    console.error('SGK order labels failed', error instanceof Error ? error.message : 'failed');
    return res.status(500).json({ error: 'Could not look up the SGK labels' });
  }
});

/** GET /api/sgk/order-labels/:pickListId: { orderNo, jobs } ready to print for one order (every carton). 404 when it has none. */
router.get('/order-labels/:pickListId', authMiddleware, async (req: AuthRequest, res: Response) => {
  const pickListId = String(req.params.pickListId || '');
  if (!UUID.test(pickListId)) return res.status(400).json({ error: 'Not an order id' });
  try {
    const found = await query(`SELECT pick_list_number FROM pick_lists WHERE id = $1`, [pickListId]);
    if (!found.rows[0]) return res.status(404).json({ error: 'Order not found' });
    const orderNo = sgkOrderNo(found.rows[0].pick_list_number || '');
    let jobs = orderNo ? await labelJobsForOrder(orderNo) : [];
    if (!jobs.length) jobs = (await forcedLabels(await labelCountsByOrder())).get(pickListId) || [];
    return jobs.length ? res.json({ orderNo, jobs }) : res.status(404).json({ error: 'SGK has not sent labels for this order yet' });
  } catch (error) {
    console.error('SGK order labels read failed', error instanceof Error ? error.message : 'failed');
    return res.status(500).json({ error: 'Could not read the SGK labels' });
  }
});

/** GET /api/sgk/day-labels/:date: { date, jobs } every prepared label for that day, ready to print. 404 when there are none. */
router.get('/day-labels/:date', authMiddleware, async (req: AuthRequest, res: Response) => {
  const date = String(req.params.date || '');
  if (!DAY.test(date)) return res.status(400).json({ error: 'The day must be YYYY-MM-DD' });
  try {
    const jobs = await labelJobsForDay(date);
    return jobs.length ? res.json({ date, jobs }) : res.status(404).json({ error: 'No SGK labels have been prepared for that day' });
  } catch (error) {
    console.error('SGK day labels failed', error instanceof Error ? error.message : 'failed');
    return res.status(500).json({ error: 'Could not read the SGK labels' });
  }
});

/** DELETE /api/sgk/labels/:id: removes a stored label PDF (for one uploaded by mistake). */
router.delete('/labels/:id', authMiddleware, async (req: AuthRequest, res: Response) => {
  const id = String(req.params.id || '');
  if (!UUID.test(id)) return res.status(400).json({ error: 'Not a label file id' });
  try {
    return (await deleteLabelFile(id)) ? res.json({ removed: true }) : res.status(404).json({ error: 'That label file was not found' });
  } catch (error) {
    console.error('SGK label file delete failed', error instanceof Error ? error.message : 'failed');
    return res.status(500).json({ error: 'Could not remove the label file' });
  }
});

export default router;
