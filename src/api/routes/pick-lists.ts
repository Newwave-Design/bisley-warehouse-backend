/**
 * Pick List API
 * Endpoints for managing pick lists and picking operations
 */

import express, { Request, Response } from 'express';
import { query, getPool } from '../../db/index.js';
import { authMiddleware, requirePermission, AuthRequest } from '../../middleware/auth.js';
import { applyDispatchStock } from '../../lib/dispatch-stock.js';
import { takeStockForShippedLists } from '../../lib/collection-stock.js';
import { consumeBoxesForShipments } from '../../lib/packaging-usage.js';
import { paidSql, isPaid } from '../../lib/payment-status.js';
import { scheduleAllocationRun } from '../../lib/allocation.js';
import { splitPairView, unsplitPickList, UnsplitError } from '../../lib/unsplit.js';
import { kitParts, lineCovered, refuseUnassignedPick } from '../../lib/stock-holds.js';
import { assignStockedToOlderOrders, awaitingListsCovered } from '../../lib/assign-arrived-stock.js';
import { promotePickList } from '../../lib/pick-progress.js';
import { toUuidOrNull } from './mobile.js';
import { v4 as uuidv4 } from 'uuid';
import { syncSkuToMedusa } from '../../lib/medusa-inventory.js';
import { createUpsShipmentLabel } from '../../lib/ups.js';
import { getOrderValues } from '../../lib/order-values.js';
import { refreshKitsForSkus } from '../../lib/kit-refresh.js';
import { getDeliveryDues } from '../../lib/delivery-due.js';
import { COLOUR_NAMES, componentDisplaySku, enrichSampleItems, extractColourCode, isSampleSku, sampleColourList, sampleColourName } from '../../lib/colour-names.js';
import { actorName, PICK_LIST_STATUSES, recordPickListEvents, type PickListStatus } from '../../lib/pick-list-events.js';
import { fulfillPickListInMedusa, fulfillPickListsInMedusa } from '../../lib/medusa-fulfillment.js';
import { buildSampleAddressZpl, formatSampleAddressLabel, formatShippingAddressText } from '../../lib/sample-address-label.js';
import { attachPackaging } from '../../lib/pick-list-packaging.js';
import { boxHoldsForItems } from '../../lib/box-holds.js';
import { ensureStockHolds } from '../../lib/stock-holds.js';
import { expandKitPicksByList } from '../../lib/pick-list-kits.js';
import { confirmPartFulfilment, inspectPartFulfilment, PartFulfilError } from '../../lib/part-fulfilment.js';
import { openPartsSend, PartsSendError } from '../../lib/parts-send.js';
import { stockReservations, takeReservedItem } from '../../lib/stock-reservations.js';
import { createDamageComplaint } from '../../lib/return-desk-mirror.js';
import { addDeskPhoto, addReturnRequestImage, cancelReturnRequests, deleteReturnRequestImage, listReturnRequests, requestReturns, returnRequestImage, ReturnRequestError } from '../../lib/return-requests.js';
import { isWorkingIsoDay } from '../../lib/working-days.js';
import { loadHoldups } from '../../lib/order-holdup.js';
import { loadCarrierStatus, loadReturnCollections } from '../../lib/carrier-status.js';
import { AddressError, cleanAddressPatch, cleanEmail, describeAddressChange } from '../../lib/delivery-address.js';
import { forceAdd, forcePlan, ForceAddError, undoForceAdd, undoForcePlan } from '../../lib/force-add.js';
import { issueRefund, listRefunds, refundPosition, RefundError, REFUND_REASONS } from '../../lib/refunds.js';
import { ensureDeliveryServiceColumns, setRoomOfChoice, setWhiteGlove } from '../../lib/delivery-services.js';

const router = express.Router();

function formatPickListOverview(items: any[] | null | undefined) {
  return (items || []).filter((item) => item?.product_sku).map((item) => {
    const code = (item.colour_code || extractColourCode(item.product_sku || '') || '').toLowerCase();
    const colourName = COLOUR_NAMES[code] || (isSampleSku(item.product_sku) ? sampleColourName(item) : '');
    const colour = code && colourName && colourName.toLowerCase() !== code
      ? `${colourName} (${code})`
      : (colourName || code || '');
    return {
      title: item.item_title || item.product_sku,
      sku: item.product_sku,
      colour_code: code || null,
      colour,
      id: item.id || null,
      quantity_required: Number(item.quantity_required) || 0,
      quantity_picked: Number(item.quantity_picked) || 0,
      assigned: item.assigned == null ? null : Number(item.assigned) || 0,
      thumbnail: item.variant_thumbnail || item.product_thumbnail || null,
    };
  });
}

/** GET /api/pick-lists/sandbox — list only sandbox pick lists (must be before /:pickListId) */
router.get('/sandbox', authMiddleware, async (req: Request, res: Response) => {
  try {
    const result = await query(
      `SELECT pl.id, pl.pick_list_number, pl.medusa_order_id, pl.status, pl.created_at,
              COUNT(pli.id)::int AS item_count, SUM(CASE WHEN pli.status='PICKED' THEN 1 ELSE 0 END)::int AS items_picked
       FROM pick_lists pl LEFT JOIN pick_list_items pli ON pli.pick_list_id = pl.id
       WHERE pl.is_sandbox = true GROUP BY pl.id ORDER BY pl.created_at DESC`
    );
    res.json({ pickLists: result.rows });
  } catch (e) { res.status(500).json({ error: 'Failed to load sandbox lists' }); }
});

/** POST /api/pick-lists/sandbox/reset — reset sandbox pick lists back to PENDING */
router.post('/sandbox/reset', authMiddleware, async (req: Request, res: Response) => {
  try {
    await query(`UPDATE pick_lists SET status='PENDING', updated_at=NOW() WHERE is_sandbox=true`);
    await query(`UPDATE pick_list_items SET status='PENDING', quantity_picked=0, picked_from_location_id=NULL, updated_at=NOW() WHERE is_sandbox=true`);
    const count = await query(`SELECT COUNT(*) AS c FROM pick_lists WHERE is_sandbox=true`);
    res.json({ success: true, message: `Reset ${count.rows[0].c} sandbox pick list(s) to PENDING` });
  } catch (e) { res.status(500).json({ error: 'Failed to reset sandbox' }); }
});

/** Every status that means "not yet left the warehouse" — used by the Customer Orders view and the
 *  "current orders" lookups from Products/Scanner (find which live orders contain a given SKU). */
const UNFULFILLED_STATUSES = ['PENDING', 'IN_PROGRESS', 'PICKED', 'PACKING', 'PACKED', 'LABEL_PRINTED', 'AWAITING_STOCK'];

/**
 * Helper: Calculate stock availability for a pick list
 * Returns { total_required, total_available, items_with_shortage, progress_percent }
 */
async function explodeKitStockLines(items: { product_sku: string; quantity_required: number; quantity_picked: number }[]) {
  const skus = [...new Set(items.map(i => i.product_sku).filter(Boolean))];
  if (!skus.length) return items;
  const kits = await query(
    `SELECT DISTINCT ON (variant_sku) variant_sku, is_kit, kit_components
     FROM wms_products WHERE variant_sku = ANY($1::text[])
     ORDER BY variant_sku, is_archived`,
    [skus]
  );
  const bySku = new Map(kits.rows.map((r: { variant_sku: string }) => [r.variant_sku, r]));
  return items.flatMap(item => {
    const kit = bySku.get(item.product_sku) as { is_kit?: boolean; kit_components?: { sku?: string; required_quantity?: number }[] } | undefined;
    const parts = (kit?.is_kit && Array.isArray(kit.kit_components) ? kit.kit_components : [])
      .filter(c => c?.sku && c.sku !== item.product_sku);
    if (!parts.length) return [item];
    return parts.map(c => {
      const per = Number(c.required_quantity) || 1;
      return {
        product_sku: c.sku as string,
        quantity_required: Number(item.quantity_required) * per,
        quantity_picked: Number(item.quantity_picked) * per,
      };
    });
  });
}

/** Detail page rows: a kit stays as a heading, and the pick rows are its components with their own stock. */
async function expandDetailKitItems(items: any[]) {
  const skus = [...new Set(items.map(i => i.product_sku).filter(Boolean))];
  if (!skus.length) return items;
  const kits = await query(
    `SELECT DISTINCT ON (variant_sku) variant_sku, is_kit, kit_components
     FROM wms_products WHERE variant_sku = ANY($1::text[])
     ORDER BY variant_sku, is_archived`,
    [skus]
  );
  const bySku = new Map(kits.rows.map((r: { variant_sku: string }) => [r.variant_sku, r]));
  const componentSkus = new Set<string>();
  for (const row of kits.rows as { variant_sku: string; is_kit: boolean; kit_components: { sku?: string }[] }[]) {
    if (!row.is_kit || !Array.isArray(row.kit_components)) continue;
    for (const c of row.kit_components) {
      if (c?.sku && c.sku !== row.variant_sku) componentSkus.add(c.sku);
    }
  }
  const info = new Map<string, any>();
  const stockBySku = new Map<string, { available_stock: number; location_code: string | null }>();
  if (componentSkus.size) {
    const lookup = [...new Set([...componentSkus].flatMap(sku => [sku, componentDisplaySku(sku)]))];
    const [found, stock] = await Promise.all([
      query(
        `SELECT DISTINCT ON (variant_sku) variant_sku, product_title, colour_name, colour_code
         FROM wms_products WHERE variant_sku = ANY($1::text[])
         ORDER BY variant_sku, is_archived`,
        [lookup]
      ),
      query(
        `SELECT wi.product_sku,
                COALESCE(SUM(wi.quantity), 0)::int AS available_stock,
                (ARRAY_AGG(wl.location_code ORDER BY wi.quantity DESC NULLS LAST))[1] AS location_code
         FROM warehouse_inventory wi
         LEFT JOIN warehouse_locations wl ON wl.id = wi.location_id
         WHERE wi.product_sku = ANY($1::text[])
         GROUP BY wi.product_sku`,
        [[...componentSkus]]
      ),
    ]);
    for (const row of found.rows) info.set(row.variant_sku, row);
    for (const row of stock.rows) stockBySku.set(row.product_sku, row);
  }
  return items.flatMap(item => {
    const kit = bySku.get(item.product_sku) as { is_kit?: boolean; kit_components?: { sku?: string; required_quantity?: number }[] } | undefined;
    const parts = (kit?.is_kit && Array.isArray(kit.kit_components) ? kit.kit_components : [])
      .filter(c => c?.sku && c.sku !== item.product_sku);
    if (!parts.length) return [item];
    const header = { ...item, kit_header: true, available_stock: null };
    return [header, ...parts.map(c => {
      const stock = stockBySku.get(c.sku as string);
      const meta = info.get(c.sku as string) || info.get(componentDisplaySku(c.sku as string));
      const per = Number(c.required_quantity) || 1;
      return {
        ...item,
        id: `${item.id}:${c.sku}`,
        pick_item_id: item.id,
        product_sku: c.sku,
        product_title: meta?.product_title || c.sku,
        colour_name: meta?.colour_name || null,
        colour_code: meta?.colour_code || extractColourCode(c.sku as string),
        quantity_required: Number(item.quantity_required) * per,
        quantity_picked: Number(item.quantity_picked) * per,
        available_stock: Number(stock?.available_stock) || 0,
        location_code: item.location_code || stock?.location_code || null,
        kit_part: true,
        kit_header: false,
      };
    })];
  });
}

async function getPickListStockStatus(pickListId: string) {
  const itemsResult = await query(
    `SELECT product_sku, quantity_required, quantity_picked FROM pick_list_items WHERE pick_list_id = $1`,
    [pickListId]
  );
  const items = await explodeKitStockLines(itemsResult.rows);
  
  let totalRequired = 0;
  let totalAvailable = 0;
  const itemsWithShortage = [];
  
  for (const item of items) {
    const remaining = item.quantity_required - item.quantity_picked;
    totalRequired += remaining;
    
    const stockRow = await query(
      `SELECT COALESCE(SUM(quantity), 0)::int AS qty FROM warehouse_inventory WHERE product_sku = $1`,
      [item.product_sku]
    );
    const available = Math.min(remaining, stockRow.rows[0].qty);
    totalAvailable += available;
    
    if (available < remaining) {
      itemsWithShortage.push({
        sku: item.product_sku,
        required: remaining,
        available,
        short: remaining - available,
      });
    }
  }
  
  const progressPercent = totalRequired > 0 ? Math.round((totalAvailable / totalRequired) * 100) : 100;
  
  return {
    total_required: totalRequired,
    total_available: totalAvailable,
    items_with_shortage: itemsWithShortage,
    progress_percent: progressPercent,
    is_fully_available: itemsWithShortage.length === 0,
  };
}

/**
 * GET /api/pick-lists
 * List all pick lists (with status filtering, customer/order search, and SKU lookup)
 *
 * Query params:
 *   status=PENDING,IN_PROGRESS   comma list, or ALL, or UNFULFILLED (everything but DISPATCHED/CANCELLED)
 *   is_archived=true|false       filter by archive status (default false = show active lists only)
 *   search=smith                 matches customer name/email, pick list number or Medusa order id
 *   sku=H2910NL-av1              only pick lists containing this SKU (also returns per-line qty for it)
 *   sample=true                  only orders whose lines are all samples (SKU contains SAMPLE); adds sample_item_count / sample_items_picked
 *   sample=false                 leave those sample-only orders out (Pick Lists v2)
 *   sort=asc|desc                default asc (oldest-first by pick-list created time); Customer Orders view uses desc
 *   limit=50&offset=0            limit=0 returns every matching list (desktop pick lists)
 *   include_values=true          adds order_value { gross, net, vat, refunded, currency } per list (live from Medusa)
 *   payment=all                  include orders that are not paid yet (default: paid orders only)
 *   lite=1                       rows only; stock, due dates, kits and packaging come from POST /enrichment
 */
router.get('/', authMiddleware, async (req: Request, res: Response) => {
  try {
    await ensureDeliveryServiceColumns();
    const lite = String(req.query.lite) === '1';
    const { status = 'UNFULFILLED', is_archived = 'false', limit = '50', offset = '0', search, sku, sort } = req.query;

    const statusParam = (status as string).toUpperCase();
    const statuses = statusParam === 'ALL' ? null
      : statusParam === 'UNFULFILLED' ? UNFULFILLED_STATUSES
      : statusParam.split(',').map(s => s.trim());

    const conditions: string[] = [];
    const params: any[] = [];
    let skuParamIndex = -1;

    if (statuses) {
      params.push(statuses);
      conditions.push(`pl.status = ANY($${params.length}::text[])`);
    }
    if (String(req.query.payment).toLowerCase() !== 'all') conditions.push(paidSql('pl'));
    
    // Filter by archive status (default: show active/non-archived lists)
    const isArchiveQuery = (is_archived as string).toLowerCase();
    if (isArchiveQuery === 'true') {
      conditions.push(`pl.is_archived = true`);
    } else if (isArchiveQuery === 'false') {
      conditions.push(`pl.is_archived = false`);
    }
    // If is_archived='all', don't filter by archive status at all
    
    if (search) {
      params.push(`%${(search as string).trim()}%`);
      conditions.push(`(pl.customer_name ILIKE $${params.length} OR pl.customer_email ILIKE $${params.length} OR pl.pick_list_number ILIKE $${params.length} OR pl.medusa_order_id ILIKE $${params.length})`);
    }
    if (sku) {
      params.push(sku as string);
      skuParamIndex = params.length;
      conditions.push(`EXISTS (SELECT 1 FROM pick_list_items pli2 WHERE pli2.pick_list_id = pl.id AND pli2.product_sku = $${skuParamIndex})`);
    }

    if (String(req.query.sample).toLowerCase() === 'true') {
      conditions.push(`EXISTS (SELECT 1 FROM pick_list_items pli3 WHERE pli3.pick_list_id = pl.id AND NOT pli3.is_archived AND pli3.product_sku ILIKE '%SAMPLE%')`);
      conditions.push(`NOT EXISTS (SELECT 1 FROM pick_list_items pli4 WHERE pli4.pick_list_id = pl.id AND NOT pli4.is_archived AND pli4.product_sku NOT ILIKE '%SAMPLE%')`);
    } else if (String(req.query.sample).toLowerCase() === 'false') {
      conditions.push(`NOT (
        EXISTS (SELECT 1 FROM pick_list_items pli3 WHERE pli3.pick_list_id = pl.id AND NOT pli3.is_archived AND pli3.product_sku ILIKE '%SAMPLE%')
        AND NOT EXISTS (SELECT 1 FROM pick_list_items pli4 WHERE pli4.pick_list_id = pl.id AND NOT pli4.is_archived AND pli4.product_sku NOT ILIKE '%SAMPLE%')
      )`);
    }

    const whereClause = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const orderDir = (sort as string)?.toLowerCase() === 'desc' ? 'DESC' : 'ASC';
    const countParams = params.slice();
    const unlimited = String(limit) === '0';
    let pageSql = '';
    if (!unlimited) {
      params.push(parseInt(limit as string) || 50, parseInt(offset as string) || 0);
      pageSql = `LIMIT $${params.length - 1} OFFSET $${params.length}`;
    }

    const result = await query(
      `SELECT 
         pl.id,
         pl.pick_list_number,
         pl.medusa_order_id,
         pl.status,
         pl.created_at,
         pl.is_return,
         CASE WHEN COALESCE(pl.is_return, false) THEN pl.created_at
         ELSE COALESCE(
           (SELECT parent.created_at FROM pick_lists parent WHERE parent.id = pl.parent_pick_list_id),
           pl.created_at
         ) END AS order_date,
         pl.customer_name,
         pl.customer_email,
         pl.shipping_address,
         pl.shipping_method_name,
         pl.dispatched_at,
         pl.is_archived,
         pl.archived_at,
         pl.deferred_at,
         pl.planned_at,
         pl.room_of_choice,
         pl.next_day,
         (pl.white_glove OR pl.room_of_choice) AS white_glove,
         to_char(pl.named_delivery_on, 'YYYY-MM-DD') AS named_delivery_on,
         pl.payment_status,
         pl.purchase_order_number,
         (SELECT parent.pick_list_number FROM pick_lists parent
           WHERE parent.id = pl.parent_pick_list_id AND (pl.medusa_order_id LIKE '%-PF%' OR pl.medusa_order_id LIKE 'manual-%' OR pl.medusa_order_id LIKE 'part-%')) AS part_of_number,
         (SELECT parent.id FROM pick_lists parent
           WHERE parent.id = pl.parent_pick_list_id AND COALESCE(pl.is_return, false)) AS return_of_id,
         (SELECT parent.pick_list_number FROM pick_lists parent
           WHERE parent.id = pl.parent_pick_list_id AND COALESCE(pl.is_return, false)) AS return_of_number,
         (SELECT string_agg(child.pick_list_number, ', ' ORDER BY child.created_at)
            FROM pick_lists child
           WHERE child.parent_pick_list_id = pl.id AND (child.medusa_order_id LIKE '%-PF%' OR child.medusa_order_id LIKE 'manual-%' OR child.medusa_order_id LIKE 'part-%')) AS part_numbers,
         pl.last_event_at,
         pl.last_event_by,
         pl.last_event_summary,
         EXISTS (SELECT 1 FROM pick_list_notes pln WHERE pln.pick_list_id = pl.id AND pln.is_flagged AND pln.resolved_at IS NULL) AS has_flag,
         (SELECT pln.note_text FROM pick_list_notes pln WHERE pln.pick_list_id = pl.id AND pln.is_flagged AND pln.resolved_at IS NULL ORDER BY pln.created_at DESC LIMIT 1) AS flag_preview,
         COUNT(pli.id) as item_count,
         SUM(CASE WHEN pli.status = 'PICKED' THEN 1 ELSE 0 END) as items_picked,
         SUM(CASE WHEN pli.product_sku ILIKE '%SAMPLE%' THEN 1 ELSE 0 END) as sample_item_count,
         SUM(CASE WHEN pli.product_sku ILIKE '%SAMPLE%' AND pli.status = 'PICKED' THEN 1 ELSE 0 END) as sample_items_picked,
         json_agg(json_build_object(
           'id', pli.id,
           'product_sku', pli.product_sku,
           'colour_code', pli.colour_code,
           'item_title', ${lite ? 'pli.item_title' : 'COALESCE(wp.product_title, pli.item_title)'},
           'quantity_required', pli.quantity_required,
           'quantity_picked', pli.quantity_picked
           ${lite ? `, 'assigned', COALESCE((
             SELECT COALESCE(
               (
                 SELECT MIN(FLOOR(COALESCE((
                   SELECT SUM(h.qty) FROM order_stock_holds h
                   WHERE h.pick_list_item_id = pli.id AND h.sku = comp->>'sku'
                 ), 0)::numeric / GREATEST(CASE WHEN (comp->>'required_quantity') ~ '^[0-9]+(\\\\.[0-9]+)?$' THEN (comp->>'required_quantity')::numeric ELSE 1 END, 1)))::int
                 FROM wms_products kit
                 CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(kit.kit_components) = 'array' THEN kit.kit_components ELSE '[]'::jsonb END) comp
                 WHERE kit.id = (
                   SELECT id FROM wms_products
                   WHERE variant_sku = pli.product_sku AND NOT COALESCE(is_archived, false)
                   ORDER BY CASE WHEN jsonb_typeof(kit_components) = 'array' AND jsonb_array_length(kit_components) > 0 THEN 0 ELSE 1 END
                   LIMIT 1
                 )
                   AND NULLIF(comp->>'sku', '') IS NOT NULL
                   AND comp->>'sku' <> pli.product_sku
                   AND comp->>'sku' NOT ILIKE '%SAMPLE%'
               ),
               (
                 SELECT COALESCE(SUM(h.qty), 0)::int FROM order_stock_holds h
                 WHERE h.pick_list_item_id = pli.id AND h.sku = pli.product_sku
               )
             )
           ), 0)` : ''}
           ${lite ? '' : `, 'variant_thumbnail', wp.variant_thumbnail, 'product_thumbnail', wp.product_thumbnail`}
         ) ORDER BY pli.line_number) FILTER (WHERE pli.id IS NOT NULL) AS items
         ${skuParamIndex > 0 ? `, MAX(CASE WHEN pli.product_sku = $${skuParamIndex} THEN pli.quantity_required END) as sku_quantity_required
                 , MAX(CASE WHEN pli.product_sku = $${skuParamIndex} THEN pli.quantity_picked END) as sku_quantity_picked` : ''}
       FROM pick_lists pl
       LEFT JOIN pick_list_items pli ON pli.pick_list_id = pl.id AND NOT COALESCE(pli.is_archived, false)
       ${lite ? '' : 'LEFT JOIN wms_products wp ON wp.variant_sku = pli.product_sku'}
       ${whereClause}
       GROUP BY pl.id
       ORDER BY pl.created_at ${orderDir}
       ${pageSql}`,
      params
    );

    const countResult = await query(
      `SELECT COUNT(*)::int AS total FROM pick_lists pl ${whereClause}`,
      countParams
    );

    if (lite) {
      return res.json({
        pickLists: result.rows.map((pl: any) => ({
          ...pl,
          items: formatPickListOverview(pl.items),
          sample_colours: sampleColourList(pl.items),
          due: null,
        })),
        total: countResult.rows[0]?.total ?? result.rows.length,
        limit: unlimited ? 0 : parseInt(limit as string),
        offset: unlimited ? 0 : parseInt(offset as string),
      });
    }

    // Enrich each pick list with stock status
    const values = String(req.query.include_values) === 'true'
      ? await getOrderValues(result.rows.map((pl: any) => pl.medusa_order_id))
      : null;
    const dues = await getDeliveryDues(result.rows.map((pl: any) => pl.id));
    const includeStock = String(req.query.include_stock) === 'true';
    const expandedItems = await attachPackaging(await expandKitPicksByList(result.rows.map((pl: any) => formatPickListOverview(pl.items))));
    const enrichedPickLists = await Promise.all(
      result.rows.map(async (pl: any, index: number) => ({
        ...pl,
        items: expandedItems[index],
        item_count: expandedItems[index].filter((item: { kit_header?: boolean }) => !item.kit_header).length,
        sample_colours: sampleColourList(pl.items),
        due: dues[pl.id] ?? null,
        ...(includeStock ? { stock_status: await getPickListStockStatus(pl.id) } : {}),
        ...(values ? { order_value: values[pl.medusa_order_id] ?? null } : {}),
      }))
    );

    return res.json({
      pickLists: enrichedPickLists,
      total: countResult.rows[0]?.total ?? result.rows.length,
      limit: unlimited ? 0 : parseInt(limit as string),
      offset: unlimited ? 0 : parseInt(offset as string),
    });
  } catch (error) {
    console.error('Pick list fetch error:', error);
    const errorMsg = error instanceof Error ? error.message : String(error);
    return res.status(500).json({ error: 'Failed to fetch pick lists', details: errorMsg });
  }
});

const PICK_LIST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Units of each line that this order has been given. The bay total stays on available_stock. */
async function holdCoverage(groups: any[][]): Promise<any[][]> {
  const itemIds = [...new Set(groups.flat().map((item) => String(item?.id || '')).filter((id) => PICK_LIST_ID.test(id)))];
  const held = new Map<string, Map<string, number>>();
  if (itemIds.length) {
    const rows = await query(
      `SELECT pick_list_item_id, sku, qty FROM order_stock_holds WHERE pick_list_item_id = ANY($1::uuid[])`,
      [itemIds],
    );
    for (const row of rows.rows) {
      if (!held.has(row.pick_list_item_id)) held.set(row.pick_list_item_id, new Map());
      held.get(row.pick_list_item_id)!.set(row.sku, Number(row.qty) || 0);
    }
  }
  return groups.map((items) => items.map((item) => {
    if (item?.kit_header) return { ...item, assigned: null };
    const sku = String(item?.sku || '');
    if (/sample/i.test(sku)) return { ...item, assigned: Number(item.quantity_required) || 0 };
    const bag = held.get(item?.id) ?? new Map<string, number>();
    const parts = item?.kit_part ? [] : kitParts(sku, item?.kit_components);
    return { ...item, assigned: lineCovered(sku, parts, bag) };
  }));
}

/**
 * POST /api/pick-lists/holdup
 * What is holding each order up: stage, whether it is on a pick list, missing stock or packaging, and the queue.
 * Body: { ids: string[] } (at most 50). Read only.
 */
router.post('/holdup', authMiddleware, async (req: Request, res: Response) => {
  try {
    const ids = [...new Set((Array.isArray(req.body?.ids) ? req.body.ids : [])
      .map((id: unknown) => String(id || '').trim())
      .filter((id: string) => PICK_LIST_ID.test(id)))].slice(0, 50) as string[];
    if (!ids.length) return res.json({ holdups: {} });
    return res.json({ holdups: await loadHoldups(ids) });
  } catch (error) {
    console.error('Pick list hold-up failed', error);
    return res.status(500).json({ error: 'Failed to read what is holding these orders up' });
  }
});

/**
 * POST /api/pick-lists/carrier-status
 * Booking and carrier scans for each order: courier, service, collection day, whether the carrier has it at a depot, delivered.
 * returns holds the same for any collection booked to bring goods back, one per item.
 * Body: { ids: string[] } (at most 50). Read only. Scans are cached for five minutes.
 */
router.post('/carrier-status', authMiddleware, async (req: Request, res: Response) => {
  try {
    const ids = [...new Set((Array.isArray(req.body?.ids) ? req.body.ids : [])
      .map((id: unknown) => String(id || '').trim())
      .filter((id: string) => PICK_LIST_ID.test(id)))].slice(0, 50) as string[];
    if (!ids.length) return res.json({ carriers: {}, returns: {} });
    const [carriers, returns] = await Promise.all([loadCarrierStatus(ids), loadReturnCollections(ids)]);
    return res.json({ carriers, returns });
  } catch (error) {
    console.error('Pick list carrier status failed', error);
    return res.status(500).json({ error: 'Failed to read the carrier status' });
  }
});

/**
 * GET /api/pick-lists/:pickListId/refunds
 * What was paid, what has been refunded and can still be, and each refund on this order. Read only.
 */
router.get('/:pickListId/refunds', authMiddleware, async (req: Request, res: Response) => {
  try {
    const pick = await query(`SELECT medusa_order_id FROM pick_lists WHERE id = $1`, [req.params.pickListId]);
    if (!pick.rows[0]) return res.status(404).json({ error: 'Order not found' });
    const orderId = String(pick.rows[0].medusa_order_id || '');
    const position = orderId.startsWith('order_') ? await refundPosition(orderId).catch(() => null) : null;
    const returns = (await listReturnRequests(req.params.pickListId)).map((row: any) => ({
      sku: row.sku, title: row.item_title || null, status: row.status, outcome: row.outcome || null,
      replacement_number: row.replacement_number || null, replacement_status: row.replacement_status || null,
    }));
    return res.json({ position, refunds: await listRefunds(req.params.pickListId), returns, reasons: REFUND_REASONS });
  } catch (error) {
    console.error('Refund list failed', error);
    return res.status(500).json({ error: 'Failed to read the refunds' });
  }
});

/**
 * POST /api/pick-lists/:pickListId/refund
 * Body: { amount (GBP), reason, note?, includes_shipping?, return_id?, idempotency_key? }
 * Refunds that amount to the customer's original payment through the shop. The row is issued only when the shop confirms.
 * Refuses more than is left to refund. The caller names the person in X-Actor.
 */
router.post('/:pickListId/refund', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const actor = String(req.headers['x-actor'] || '').trim().slice(0, 120) || actorName(req.user);
    const result = await issueRefund({
      pickListId: req.params.pickListId,
      amount: req.body?.amount,
      reason: req.body?.reason,
      note: req.body?.note,
      includesShipping: req.body?.includes_shipping === true,
      returnAuthorizationId: req.body?.return_id || null,
      idempotencyKey: req.body?.idempotency_key || null,
      actor,
    });
    if (!result.repeated) {
      await recordPickListEvents({
        ids: [req.params.pickListId],
        actor,
        action: 'refund',
        summary: `Refunded £${Number(result.refund.amount_gbp).toFixed(2)} (${result.refund.reason.replace(/_/g, ' ')})`,
      });
    }
    return res.status(result.repeated ? 200 : 201).json(result);
  } catch (error) {
    if (error instanceof RefundError) return res.status(error.status).json({ error: error.message });
    console.error('Refund failed', error);
    return res.status(500).json({ error: 'The refund failed' });
  }
});

/**
 * PATCH /api/pick-lists/:pickListId/shipping-address
 * Body: the address fields to change: first_name, last_name, company, address_1, address_2, city, province, postal_code, country_code, phone,
 * and acknowledge_booking: true to change it even though a collection is already booked.
 * Corrects the warehouse's copy of the delivery address, which is taken once when the order is placed and never refreshed.
 * Only an order that has not shipped. The history records what changed and who did it (X-Actor).
 */
router.patch('/:pickListId/shipping-address', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const { acknowledge_booking, email: rawEmail, ...fields } = (req.body || {}) as Record<string, unknown>;
    const email = rawEmail == null ? null : cleanEmail(rawEmail);
    if (rawEmail != null && !email) return res.status(400).json({ error: 'That does not look like an email address' });
    // An email-only change has no address fields; cleanAddressPatch refuses an empty patch.
    const patch = email && !Object.keys(fields).length ? {} : cleanAddressPatch(fields);
    const found = await query(
      `SELECT id, status, is_archived, is_return, shipping_address, customer_name, customer_email FROM pick_lists WHERE id = $1`,
      [req.params.pickListId]
    );
    const list = found.rows[0];
    if (!list) return res.status(404).json({ error: 'Pick list not found' });
    if (list.status === 'DISPATCHED' || list.status === 'CANCELLED' || list.is_archived) {
      return res.status(409).json({ error: 'This order has already shipped or been cancelled, so its delivery address cannot be changed here' });
    }
    const booked = await query(
      `SELECT courier, waybill FROM collection_bookings
        WHERE pick_list_id = $1 AND status <> 'cancelled' AND COALESCE(direction, 'outbound') <> 'return' ORDER BY created_at DESC LIMIT 1`,
      [list.id]
    );
    if (booked.rows[0] && acknowledge_booking !== true) {
      return res.status(409).json({
        error: `A ${booked.rows[0].courier} collection is already booked for this order with the old address. Changing it here does not change the booking: cancel and rebook the collection, then correct the address.`,
        booked: true,
      });
    }
    const before = (list.shipping_address && typeof list.shipping_address === 'object') ? list.shipping_address : {};
    const name = patch.first_name != null || patch.last_name != null
      ? [patch.first_name ?? before.first_name, patch.last_name ?? before.last_name].filter(Boolean).join(' ').trim() || null
      : null;
    const saved = await query(
      `UPDATE pick_lists
          SET shipping_address = COALESCE(shipping_address, '{}'::jsonb) || $2::jsonb,
              customer_name = COALESCE($3, customer_name),
              customer_email = COALESCE($4, customer_email),
              updated_at = NOW()
        WHERE id = $1 AND status NOT IN ('DISPATCHED', 'CANCELLED') AND NOT is_archived
        RETURNING id, shipping_address, customer_name, customer_email`,
      [list.id, JSON.stringify(patch), name, email]
    );
    if (!saved.rows[0]) return res.status(409).json({ error: 'The order changed while this was being saved. Try again.' });
    const summary = [
      Object.keys(patch).length ? describeAddressChange(before, patch) : '',
      email && email !== String(list.customer_email || '').toLowerCase() ? `Customer email "${list.customer_email || ''}" to "${email}"` : '',
    ].filter(Boolean).join('. ') || 'Delivery address confirmed, nothing changed';
    await recordPickListEvents({
      ids: [list.id],
      actor: String(req.headers['x-actor'] || '').trim().slice(0, 120) || actorName(req.user),
      action: 'address',
      summary: summary,
    });
    return res.json({ pickList: saved.rows[0], changed: summary });
  } catch (error) {
    if (error instanceof AddressError) return res.status(error.status).json({ error: error.message });
    console.error('Address correction failed', error);
    return res.status(500).json({ error: 'The address was not changed' });
  }
});

/**
 * POST /api/pick-lists/:pickListId/force-add
 * Body: { sku, quantity, note? }
 * Adds the item to this order and gives it stock and boxes before every other order, taking what other orders had reserved
 * but not picked. The result names each order that lost something. Those orders are flagged and their history records it.
 * Not for an order that is packed or shipped, or unpaid. X-Actor names who did it.
 */
router.post('/:pickListId/force-add', authMiddleware, requirePermission('manage_operations'), async (req: AuthRequest, res: Response) => {
  try {
    const actor = String(req.headers['x-actor'] || '').trim().slice(0, 120) || actorName(req.user);
    const started = Date.now();
    const added = await forceAdd({ pickListId: req.params.pickListId, sku: String(req.body?.sku || ''), quantity: Number(req.body?.quantity), actor, note: req.body?.note ? String(req.body.note) : undefined });
    console.log(`[force-add] force-add took ${Date.now() - started} ms`);
    return res.status(201).json(added);
  } catch (error) {
    if (error instanceof ForceAddError) return res.status(error.status).json({ error: error.message });
    console.error('Force add failed', error);
    return res.status(500).json({ error: 'The item was not added' });
  }
});

/**
 * POST /api/pick-lists/:pickListId/force-plan
 * Body: { note? }
 * Puts this whole order on the pick list however it is blocked (no stock, no box, on hold) and gives it the stock and boxes before
 * every other order. The result names each order that lost something; those orders are flagged. X-Actor names who did it.
 */
router.post('/:pickListId/force-plan', authMiddleware, requirePermission('manage_operations'), async (req: AuthRequest, res: Response) => {
  try {
    const actor = String(req.headers['x-actor'] || '').trim().slice(0, 120) || actorName(req.user);
    const started = Date.now();
    const planned = await forcePlan({ pickListId: req.params.pickListId, actor, note: req.body?.note ? String(req.body.note) : undefined });
    console.log(`[force-add] force-plan took ${Date.now() - started} ms`);
    return res.status(201).json(planned);
  } catch (error) {
    if (error instanceof ForceAddError) return res.status(error.status).json({ error: error.message });
    console.error('Force plan failed', error);
    return res.status(500).json({ error: 'The order was not added to the pick list' });
  }
});

/** DELETE /api/pick-lists/:pickListId/force-plan — takes it back off. */
router.delete('/:pickListId/force-plan', authMiddleware, requirePermission('manage_operations'), async (req: AuthRequest, res: Response) => {
  try {
    const actor = String(req.headers['x-actor'] || '').trim().slice(0, 120) || actorName(req.user);
    return res.json(await undoForcePlan({ pickListId: req.params.pickListId, actor }));
  } catch (error) {
    console.error('Undo force plan failed', error);
    return res.status(500).json({ error: 'It was not taken back off' });
  }
});

/** DELETE /api/pick-lists/:pickListId/force-add/:itemId — takes a forced line back off if none of it is picked. */
router.delete('/:pickListId/force-add/:itemId', authMiddleware, requirePermission('manage_operations'), async (req: AuthRequest, res: Response) => {
  try {
    const actor = String(req.headers['x-actor'] || '').trim().slice(0, 120) || actorName(req.user);
    return res.json(await undoForceAdd({ pickListId: req.params.pickListId, itemId: req.params.itemId, actor }));
  } catch (error) {
    if (error instanceof ForceAddError) return res.status(error.status).json({ error: error.message });
    console.error('Undo force add failed', error);
    return res.status(500).json({ error: 'The line was not taken off' });
  }
});

/**
 * POST /api/pick-lists/enrichment
 * Due dates, kit lines and packaging for lists already shown. The desktop loads the rows first.
 * Body: { ids: string[] }
 */
router.post('/enrichment', authMiddleware, async (req: Request, res: Response) => {
  try {
    const ids = [...new Set((Array.isArray(req.body?.ids) ? req.body.ids : [])
      .map((id: unknown) => String(id || '').trim())
      .filter((id: string) => PICK_LIST_ID.test(id)))].slice(0, 2000);
    if (!ids.length) return res.json({ dues: {}, items: {}, boxHolds: {} });
    await ensureStockHolds();

    const rows = await query(
      `SELECT id, pick_list_id, product_sku, colour_code, item_title, quantity_required, quantity_picked, line_number
       FROM pick_list_items
       WHERE pick_list_id = ANY($1::uuid[]) AND NOT COALESCE(is_archived, false)
       ORDER BY line_number`,
      [ids]
    );
    const grouped = new Map<string, any[]>(ids.map((id) => [id, []]));
    for (const row of rows.rows) grouped.get(row.pick_list_id)?.push(row);
    const ordered = ids.map((id) => formatPickListOverview(grouped.get(id)));
    const [dues, expanded, boxHolds] = await Promise.all([
      getDeliveryDues(ids),
      expandKitPicksByList(ordered).then((groups) => attachPackaging(groups)),
      boxHoldsForItems(ids),
    ]);
    const covered = await holdCoverage(expanded);
    const items: Record<string, unknown> = {};
    ids.forEach((id, index) => { items[id] = covered[index]; });
    return res.json({ dues, items, boxHolds });
  } catch (error) {
    console.error('Pick list enrichment failed', error);
    return res.status(500).json({ error: 'Failed to load stock and due dates' });
  }
});

/**
 * POST /api/pick-lists/sample-address-labels
 * Builds a single ZPL job of 102×40 mm address labels (Zebra ZD421D, 203 dpi) for sample orders.
 * Body: { pickListIds: string[] }
 */
router.post('/sample-address-labels', authMiddleware, async (req: Request, res: Response) => {
  try {
    const ids = Array.isArray(req.body?.pickListIds)
      ? [...new Set((req.body.pickListIds as unknown[])
          .map((id) => String(id || '').trim())
          .filter((id) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)))]
      : [];
    if (!ids.length) return res.status(400).json({ error: 'Select at least one sample order' });
    if (ids.length > 200) return res.status(400).json({ error: 'Print at most 200 labels at a time' });

    const result = await query(
      `SELECT pl.id, pl.pick_list_number, pl.customer_name, pl.shipping_address,
              (SELECT LEFT(pln.note_text, 120) FROM pick_list_notes pln
                WHERE pln.pick_list_id = pl.id AND pln.is_flagged AND pln.resolved_at IS NULL
                ORDER BY pln.created_at DESC LIMIT 1) AS flag_preview,
              EXISTS (
                SELECT 1 FROM pick_list_items pli
                WHERE pli.pick_list_id = pl.id AND pli.product_sku ILIKE '%SAMPLE%'
              ) AS is_sample
       FROM pick_lists pl
       WHERE pl.id = ANY($1::uuid[])`,
      [ids]
    );

    const byId = new Map(result.rows.map((row: any) => [row.id, row]));
    const labels = [];
    const skipped: { pick_list_number?: string; id: string; reason: string }[] = [];

    for (const id of ids) {
      const row = byId.get(id);
      if (!row) {
        skipped.push({ id, reason: 'Order not found' });
        continue;
      }
      if (!row.is_sample) {
        skipped.push({ id, pick_list_number: row.pick_list_number, reason: 'Not a sample order' });
        continue;
      }
      const formatted = formatSampleAddressLabel(row);
      if ('skip' in formatted) {
        skipped.push({ id, pick_list_number: row.pick_list_number, reason: formatted.skip });
        continue;
      }
      labels.push(formatted);
    }

    const printedIds = labels.map((label) => label.id);
    if (printedIds.length) {
      await recordPickListEvents({
        ids: printedIds,
        actor: actorName((req as AuthRequest).user),
        action: 'print',
        summary: 'Printed 102×40 mm address labels',
        status: 'LABEL_PRINTED',
      });
    }

    return res.json({
      count: labels.length,
      labels,
      skipped,
      zpl: buildSampleAddressZpl(labels),
      printer: { model: 'ZD421D', dpi: 203, label: '102x40mm' },
    });
  } catch (error) {
    console.error('Sample address label error:', error);
    return res.status(500).json({ error: 'Failed to build sample address labels' });
  }
});

function parseStatus(value: unknown): PickListStatus | null {
  const status = String(value || '').toUpperCase().replace(/[-\s]/g, '_') as PickListStatus;
  return (PICK_LIST_STATUSES as readonly string[]).includes(status) ? status : null;
}

function statusSummary(status: PickListStatus): string {
  const labels: Record<string, string> = {
    PENDING: 'Pending',
    IN_PROGRESS: 'In progress',
    PICKED: 'Picked',
    PACKING: 'Packing',
    PACKED: 'Packed',
    LABEL_PRINTED: 'Printed',
    AWAITING_STOCK: 'Awaiting stock',
    DISPATCHED: 'Shipped',
    CANCELLED: 'Cancelled',
  };
  return `Status changed to ${labels[status] || status}`;
}

/**
 * POST /api/pick-lists/bulk-status
 * Body: { pickListIds: string[], status: string }
 */
router.post('/bulk-status', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const status = parseStatus(req.body?.status);
    if (!status) return res.status(400).json({ error: 'Unknown status' });
    let ids = Array.isArray(req.body?.pickListIds)
      ? [...new Set((req.body.pickListIds as unknown[]).map((id) => String(id || '').trim()).filter(Boolean))]
      : [];
    if (!ids.length) return res.status(400).json({ error: 'Select at least one pick list' });
    let unpaid: string[] = [];
    if (status === 'DISPATCHED') {
      // Same rule as PATCH /:id/dispatch: an unpaid order is not shipped.
      const lists = await query(
        `SELECT id, pick_list_number, is_sandbox, payment_status, purchase_order_number FROM pick_lists WHERE id = ANY($1::uuid[])`,
        [ids],
      );
      const refused = lists.rows.filter((row) => !isPaid(row));
      unpaid = refused.map((row) => row.pick_list_number || row.id);
      const blocked = new Set(refused.map((row) => row.id));
      ids = ids.filter((id) => !blocked.has(id));
      if (!ids.length) return res.status(409).json({ error: `Not paid yet, so not marked shipped: ${unpaid.join(', ')}`, unpaid });
      await takeStockForShippedLists(ids, req.user?.id);
    }
    await recordPickListEvents({
      ids,
      actor: actorName(req.user),
      action: 'status',
      summary: statusSummary(status),
      status,
    });
    let medusa_sync = undefined;
    if (status === 'DISPATCHED') {
      medusa_sync = await fulfillPickListsInMedusa(ids);
    }
    return res.json({ success: true, updated: ids.length, status, medusa_sync, unpaid: unpaid.length ? unpaid : undefined });
  } catch (error) {
    console.error('Bulk status error:', error);
    return res.status(500).json({ error: 'Failed to update status' });
  }
});

/**
 * PATCH /api/pick-lists/:pickListId/status
 * Body: { status: string }
 */
/**
 * PATCH /api/pick-lists/:pickListId/room-of-choice
 * Body: { on: boolean }. Upgrades the delivery from hallway to room of choice, or back.
 */
router.patch('/:pickListId/room-of-choice', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    if (typeof req.body?.on !== 'boolean') return res.status(400).json({ error: 'Send on: true or false' })
    const saved = await setRoomOfChoice(req.params.pickListId, req.body.on)
    if (saved === null) return res.status(404).json({ error: 'Pick list not found' })
    await recordPickListEvents({
      ids: [req.params.pickListId],
      actor: String(req.headers['x-actor'] || '').trim().slice(0, 120) || actorName(req.user),
      action: 'room-of-choice',
      summary: saved ? 'Upgraded to room of choice delivery' : 'Back to hallway delivery',
    })
    return res.json({ room_of_choice: saved })
  } catch (error: any) {
    return res.status(500).json({ error: 'Failed to save the delivery upgrade', details: error.message })
  }
})

/**
 * PATCH /api/pick-lists/:pickListId/white-glove
 * Body: { on: boolean }. Tags the order white glove: it can then only be booked through SGK.
 */
router.patch('/:pickListId/white-glove', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    if (typeof req.body?.on !== 'boolean') return res.status(400).json({ error: 'Send on: true or false' })
    const saved = await setWhiteGlove(req.params.pickListId, req.body.on)
    if (saved === null) return res.status(404).json({ error: 'Pick list not found' })
    await recordPickListEvents({
      ids: [req.params.pickListId],
      actor: String(req.headers['x-actor'] || '').trim().slice(0, 120) || actorName(req.user),
      action: 'white-glove',
      summary: saved ? 'Hallway delivery: book through SGK only' : 'Hallway delivery tag removed',
    })
    return res.json({ white_glove: saved })
  } catch (error: any) {
    return res.status(500).json({ error: 'Failed to save the white glove tag', details: error.message })
  }
})

/**
 * PATCH /api/pick-lists/:pickListId/named-delivery
 * Body: { date: 'YYYY-MM-DD' | null }
 * The delivery day for this order. Collection is the day before. Empty clears it.
 */
router.patch('/:pickListId/named-delivery', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const raw = req.body?.date
    const clearing = raw == null || String(raw).trim() === ''
    const day = clearing ? null : String(raw).slice(0, 10)
    if (day && (!/^\d{4}-\d{2}-\d{2}$/.test(day) || new Date(`${day}T00:00:00Z`).toISOString().slice(0, 10) !== day)) {
      return res.status(400).json({ error: 'Named delivery must be a date' })
    }
    // Saturday is allowed (collected Friday on a Saturday service). Sunday and bank holidays have no delivery.
    const saturday = day ? new Date(`${day}T12:00:00Z`).getUTCDay() === 6 : false
    if (day && !saturday && !isWorkingIsoDay(day)) {
      return res.status(400).json({ error: 'Named delivery cannot be a Sunday or a bank holiday' })
    }
    const result = await query(
      `UPDATE pick_lists
          SET named_delivery_on = $2::date, updated_at = NOW()
        WHERE id = $1
        RETURNING id, to_char(named_delivery_on, 'YYYY-MM-DD') AS named_delivery_on`,
      [req.params.pickListId, day],
    )
    if (!result.rows.length) return res.status(404).json({ error: 'Pick list not found' })
    const shown = (result.rows[0].named_delivery_on as string | null) || null
    await recordPickListEvents({
      ids: [req.params.pickListId],
      actor: actorName(req.user),
      action: 'named-delivery',
      summary: shown ? `Named delivery ${shown}` : 'Cleared the named delivery',
    })
    return res.json({ named_delivery_on: shown })
  } catch (error: any) {
    return res.status(500).json({ error: 'Failed to save the named delivery', details: error.message })
  }
})

router.patch('/:pickListId/defer', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const deferred = req.body?.deferred !== false
    const result = await query(
      `UPDATE pick_lists SET deferred_at = ${deferred ? 'NOW()' : 'NULL'}, updated_at = NOW()
       WHERE id = $1 RETURNING id, deferred_at`,
      [req.params.pickListId]
    )
    if (!result.rows.length) return res.status(404).json({ error: 'Pick list not found' })
    await recordPickListEvents({
      ids: [req.params.pickListId],
      actor: String(req.headers['x-actor'] || '').trim().slice(0, 120) || actorName(req.user),
      action: deferred ? 'hold' : 'release',
      summary: deferred ? 'Put on hold' : 'Taken off hold',
    })
    res.json({ pickList: result.rows[0] })
  } catch (error: any) {
    res.status(500).json({ error: 'Failed to update deferral', details: error.message })
  }
})

router.patch('/:pickListId/status', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const status = parseStatus(req.body?.status);
    if (!status) return res.status(400).json({ error: 'Unknown status' });
    const found = await query(
      `SELECT id, is_sandbox, payment_status, purchase_order_number FROM pick_lists WHERE id = $1`,
      [req.params.pickListId],
    );
    if (!found.rows[0]) return res.status(404).json({ error: 'Pick list not found' });
    if (status === 'DISPATCHED') {
      // Same rule as PATCH /:id/dispatch: an unpaid order is not shipped.
      if (!isPaid(found.rows[0])) return res.status(409).json({ error: 'This order has not been paid yet, so it cannot be marked shipped' });
      await takeStockForShippedLists([req.params.pickListId], req.user?.id);
    }
    await recordPickListEvents({
      ids: [req.params.pickListId],
      actor: actorName(req.user),
      action: 'status',
      summary: statusSummary(status),
      status,
    });
    let medusa_sync = undefined;
    if (status === 'DISPATCHED') {
      medusa_sync = await fulfillPickListInMedusa(req.params.pickListId);
    }
    return res.json({ success: true, status, medusa_sync });
  } catch (error) {
    console.error('Status change error:', error);
    return res.status(500).json({ error: 'Failed to update status' });
  }
});

/**
 * POST /api/pick-lists/:pickListId/resync (admin)
 * Re-reads the kit definitions (components and quantities) for this pick list's SKUs from Medusa, so changes made
 * to kits in Medusa show on the pick list straight away instead of waiting for the daily catalogue sync.
 * Response: { checked, changed: [{ sku, before, after }], not_found: [sku] }
 */
router.post('/:pickListId/resync', authMiddleware, requirePermission('system_admin'), async (req: Request, res: Response) => {
  try {
    const { pickListId } = req.params;
    const pl = await query(`SELECT id FROM pick_lists WHERE id = $1`, [pickListId]);
    if (!pl.rows[0]) return res.status(404).json({ error: 'Pick list not found' });

    const skus = await query(`SELECT DISTINCT product_sku FROM pick_list_items WHERE pick_list_id = $1`, [pickListId]);
    const result = await refreshKitsForSkus(skus.rows.map((r: any) => r.product_sku));
    await recordPickListEvents({
      ids: [pickListId],
      actor: actorName((req as AuthRequest).user),
      action: 'resync',
      summary: 'Resynced kit components from Medusa',
    });
    return res.json(result);
  } catch (error: any) {
    console.error('Pick list resync error:', error);
    return res.status(502).json({ error: 'Could not resync from Medusa', details: error?.message ?? String(error) });
  }
});

router.get('/:pickListId/fulfilment-plan', authMiddleware, async (req: Request, res: Response) => {
  try {
    const { pickListId } = req.params;

    const headerResult = await query(
      `SELECT id, pick_list_number, medusa_order_id, status, customer_name, customer_email,
              shipping_method_name, shipping_method_code, shipping_address,
              selected_courier_code, selected_service_code, shipping_requirements,
              parcel_count, packaging_cost_gbp, packing_notes,
              packing_started_at, packed_at, label_printed_at,
              created_at, updated_at
       FROM pick_lists
       WHERE id = $1`,
      [pickListId]
    );

    if (headerResult.rows.length === 0) {
      return res.status(404).json({ error: 'Pick list not found' });
    }

    const [packagesResult, itemsResult, servicesResult, packagingResult, templatesResult] = await Promise.all([
      query(
        `SELECT pkg.*, pp.name AS packaging_profile_name, pp.package_type,
                ss.courier_code, ss.courier_name, ss.service_name, ss.service_level, ss.shipment_mode
         FROM pick_list_packages pkg
         LEFT JOIN packaging_profiles pp ON pp.code = pkg.packaging_profile_code
         LEFT JOIN shipping_services ss ON ss.service_code = pkg.courier_service_code
         WHERE pkg.pick_list_id = $1
         ORDER BY pkg.package_number ASC`,
        [pickListId]
      ),
      query(
        `SELECT pli.id, pli.line_number, pli.product_sku, pli.quantity_required, pli.quantity_picked, pli.status, pli.is_custom,
                COALESCE(wp.product_title, pli.item_title) AS product_title, wp.colour_name, wp.colour_code, wp.variant_thumbnail, wp.metadata,
                COALESCE(wp.variant_width_mm, wp.width_mm) AS width_mm,
                COALESCE(wp.variant_height_mm, wp.height_mm) AS height_mm,
                COALESCE(wp.variant_depth_mm, wp.depth_mm) AS depth_mm,
                pfp.packaging_profile_code, pfp.checklist_template_code, pfp.shipping_group,
                pfp.fulfilment_tags, pfp.preferred_service_code, pfp.requires_manual_review,
                pfp.is_fragile, pfp.is_multi_box, pfp.pack_instructions
         FROM pick_list_items pli
         LEFT JOIN wms_products wp ON wp.variant_sku = pli.product_sku
         LEFT JOIN product_fulfillment_profiles pfp ON pfp.product_sku = pli.product_sku
         WHERE pli.pick_list_id = $1 AND NOT COALESCE(pli.is_archived, false)
         ORDER BY pli.line_number ASC`,
        [pickListId]
      ),
      query(
        `SELECT courier_code, courier_name, service_code, service_name, service_level, shipment_mode,
                integration_type, constraints, metadata, sort_order
         FROM shipping_services
         WHERE is_active = true
         ORDER BY sort_order ASC, courier_name ASC, service_name ASC`
      ),
      query(
        `SELECT code, name, package_type, inner_length_mm, inner_width_mm, inner_height_mm,
                max_weight_grams, tare_weight_grams, default_cost_gbp, notes
         FROM packaging_profiles
         WHERE is_active = true
         ORDER BY name ASC`
      ),
      query(
        `SELECT code, name, checklist_items
         FROM packaging_checklist_templates
         WHERE is_active = true
         ORDER BY name ASC`
      ),
    ]);

    return res.json({
      pickList: headerResult.rows[0],
      packages: packagesResult.rows,
      items: itemsResult.rows,
      reference: {
        shipping_services: servicesResult.rows,
        packaging_profiles: packagingResult.rows,
        checklist_templates: templatesResult.rows,
      },
    });
  } catch (error) {
    console.error('Fulfilment plan fetch error:', error);
    return res.status(500).json({ error: 'Failed to fetch fulfilment plan' });
  }
});

router.post('/:pickListId/packages/:packageNumber/ups-label', authMiddleware, async (req: Request, res: Response) => {
  try {
    const { pickListId, packageNumber } = req.params;
    const packageNum = parseInt(packageNumber, 10);
    if (!Number.isInteger(packageNum)) {
      return res.status(400).json({ error: 'Invalid package number' });
    }

    const pickListResult = await query(
      `SELECT id, pick_list_number, customer_name, customer_email, shipping_address,
              selected_service_code, selected_courier_code
       FROM pick_lists
       WHERE id = $1`,
      [pickListId]
    );
    const pickList = pickListResult.rows[0];
    if (!pickList) return res.status(404).json({ error: 'Pick list not found' });

    const packageResult = await query(
      `SELECT pkg.*, pp.name AS packaging_profile_name, pp.inner_length_mm, pp.inner_width_mm, pp.inner_height_mm,
              ss.service_code, ss.service_name, ss.courier_code, ss.courier_name
       FROM pick_list_packages pkg
       LEFT JOIN packaging_profiles pp ON pp.code = pkg.packaging_profile_code
       LEFT JOIN shipping_services ss ON ss.service_code = COALESCE(pkg.courier_service_code, $3)
       WHERE pkg.pick_list_id = $1 AND pkg.package_number = $2`,
      [pickListId, packageNum, pickList.selected_service_code ?? null]
    );
    const pkg = packageResult.rows[0];
    if (!pkg) return res.status(400).json({ error: 'Package not found - save the packing plan first' });

    const courierCode = pkg.courier_code ?? pickList.selected_courier_code
    if (courierCode !== 'ups') {
      return res.status(400).json({ error: 'Selected package is not configured for UPS' });
    }

    const shippingAddress = pickList.shipping_address ?? {}
    const shipToName = pickList.customer_name || pickList.customer_email || 'Customer'
    const packageWeightGrams = Number(pkg.package_weight_grams ?? 0)
    const weightKg = packageWeightGrams > 0 ? packageWeightGrams / 1000 : 1
    const lengthCm = Number(pkg.package_length_mm ?? pkg.inner_length_mm ?? 0) / 10 || null
    const widthCm = Number(pkg.package_width_mm ?? pkg.inner_width_mm ?? 0) / 10 || null
    const heightCm = Number(pkg.package_height_mm ?? pkg.inner_height_mm ?? 0) / 10 || null

    if (!shippingAddress.address_1 || !shippingAddress.city || !shippingAddress.postal_code || !shippingAddress.country_code) {
      return res.status(400).json({ error: 'Shipping address is incomplete for UPS label generation' });
    }

    const label = await createUpsShipmentLabel({
      serviceCode: pkg.service_code ?? pickList.selected_service_code,
      serviceDescription: pkg.service_name ?? 'UPS Service',
      customerContext: `${pickList.pick_list_number} pkg ${pkg.package_number}`,
      shipTo: {
        name: shipToName,
        attentionName: shipToName,
        phone: shippingAddress.phone ?? null,
        email: pickList.customer_email ?? null,
        addressLine1: shippingAddress.address_1,
        addressLine2: shippingAddress.address_2 ?? null,
        city: shippingAddress.city,
        stateProvinceCode: shippingAddress.province ?? null,
        postalCode: shippingAddress.postal_code,
        countryCode: shippingAddress.country_code,
      },
      package: {
        description: pkg.contents_summary || `${pickList.pick_list_number} package ${pkg.package_number}`,
        weightKg,
        lengthCm,
        widthCm,
        heightCm,
      },
    })

    const packageMetadata = {
      ...(pkg.metadata ?? {}),
      ups: {
        tracking_number: label.trackingNumber,
        label_format: label.labelFormat,
        graphic_image_base64: label.graphicImage,
        html_image_base64: label.htmlImage,
        alerts: label.alerts,
        generated_at: new Date().toISOString(),
      },
    }

    await query(
      `UPDATE pick_list_packages
       SET tracking_number = $1,
           label_status = 'PRINTED',
           courier_service_code = COALESCE(courier_service_code, $2),
           metadata = $3::jsonb,
           updated_at = NOW()
       WHERE id = $4`,
      [label.trackingNumber, pkg.service_code ?? pickList.selected_service_code, JSON.stringify(packageMetadata), pkg.id]
    )

    await query(
      `UPDATE pick_lists
       SET selected_courier_code = 'ups',
           selected_service_code = COALESCE(selected_service_code, $1),
           label_printed_at = COALESCE(label_printed_at, NOW()),
           status = CASE WHEN status IN ('PICKED', 'PACKING', 'PACKED') THEN 'LABEL_PRINTED' ELSE status END,
           updated_at = NOW()
       WHERE id = $2`,
      [pkg.service_code ?? pickList.selected_service_code, pickListId]
    )

    return res.json({
      success: true,
      tracking_number: label.trackingNumber,
      label_format: label.labelFormat,
      graphic_image_base64: label.graphicImage,
      html_image_base64: label.htmlImage,
      alerts: label.alerts,
    })
  } catch (error) {
    console.error('UPS label generation error:', error)
    return res.status(500).json({ error: error instanceof Error ? error.message : 'Failed to generate UPS label' })
  }
});

/** GET /api/pick-lists/return-requests — orders and items waiting for a return collection. */
router.get('/return-requests', authMiddleware, async (req: Request, res: Response) => {
  try {
    const pickListId = String(req.query.pickListId || '').trim();
    return res.json({ requests: await listReturnRequests(pickListId || undefined) });
  } catch (error) {
    console.error('Return requests failed', error instanceof Error ? error.message : error);
    return res.status(500).json({ error: 'Could not load return requests.' });
  }
});

/** POST /api/pick-lists/:pickListId/return-requests — mark the order, or the given items, for return. */
router.post('/:pickListId/return-requests', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const body = Array.isArray(req.body?.skus) ? req.body.skus.map((sku: unknown) => String(sku)) : null;
    const requests = await requestReturns(req.params.pickListId, body, String(req.headers['x-actor'] || '').trim().slice(0, 120) || req.user?.email || '', String(req.body?.outcome || ''), {
      reason: String(req.body?.reason || '').trim().slice(0, 40) || undefined,
      note: String(req.body?.note || '').trim().slice(0, 800) || undefined,
      ref: String(req.body?.ref || '').trim().slice(0, 60) || undefined,
      requestedBy: String(req.body?.requested_by || '').trim().slice(0, 120) || undefined,
      approvedBy: String(req.headers['x-actor'] || '').trim().slice(0, 120) || undefined,
    });
    return res.status(201).json({ requests });
  } catch (error) {
    if (error instanceof ReturnRequestError) return res.status(error.status).json({ error: error.message });
    console.error('Creating a return request failed', error instanceof Error ? error.message : error);
    return res.status(500).json({ error: 'Could not mark this return.' });
  }
});

/** GET /api/pick-lists/return-request-images/:imageId — one photo attached to a return. */
router.get('/return-request-images/:imageId', authMiddleware, async (req: Request, res: Response) => {
  try {
    const image = await returnRequestImage(req.params.imageId);
    if (!image) return res.status(404).json({ error: 'Photo not found' });
    res.setHeader('Content-Type', image.content_type);
    res.setHeader('Cache-Control', 'private, max-age=3600');
    return res.end(image.image);
  } catch (error) {
    console.error('Return photo failed', error instanceof Error ? error.message : error);
    return res.status(500).json({ error: 'Could not load that photo.' });
  }
});

/** DELETE /api/pick-lists/return-request-images/:imageId — remove a photo from a return. */
router.delete('/return-request-images/:imageId', authMiddleware, async (req: Request, res: Response) => {
  try {
    return res.json({ requests: await deleteReturnRequestImage(req.params.imageId) });
  } catch (error) {
    if (error instanceof ReturnRequestError) return res.status(error.status).json({ error: error.message });
    console.error('Removing a return photo failed', error instanceof Error ? error.message : error);
    return res.status(500).json({ error: 'Could not remove that photo.' });
  }
});

/** POST /api/pick-lists/:pickListId/return-requests/:sku/images — add a photo. Body is the image file. */
router.post(
  '/:pickListId/return-requests/:sku/images',
  authMiddleware,
  express.raw({ type: ['image/jpeg', 'image/png', 'image/webp', 'image/gif'], limit: '8mb' }),
  async (req: AuthRequest, res: Response) => {
    try {
      const bytes = req.body as Buffer;
      if (!Buffer.isBuffer(bytes) || !bytes.length) return res.status(400).json({ error: 'Choose a photo to upload.' });
      const requests = await addReturnRequestImage(
        req.params.pickListId,
        decodeURIComponent(req.params.sku),
        bytes,
        String(req.headers['content-type'] || ''),
        req.user?.email || '',
      );
      return res.status(201).json({ requests });
    } catch (error) {
      if (error instanceof ReturnRequestError) return res.status(error.status).json({ error: error.message });
      console.error('Adding a return photo failed', error instanceof Error ? error.message : error);
      return res.status(500).json({ error: 'Could not add that photo.' });
    }
  },
);

/** A header the desk sends URI-encoded (a caption can hold any text). A badly encoded one is used as it came. */
function headerText(value: unknown): string {
  const raw = String(value || '');
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/** POST /api/pick-lists/:pickListId/damage-cases — put a damage complaint from the customer desk on the Returns screen's Damage view. */
router.post('/:pickListId/damage-cases', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const made = await createDamageComplaint(req.params.pickListId, {
      caseId: String(req.body?.case_id || ''),
      reason: String(req.body?.reason || '').trim().slice(0, 40) || undefined,
      note: String(req.body?.note || '').trim().slice(0, 800) || undefined,
      ref: String(req.body?.ref || '').trim().slice(0, 60) || undefined,
      requestedBy: String(req.body?.requested_by || '').trim().slice(0, 120) || undefined,
    });
    if (!made) return res.status(404).json({ error: 'Order not found, or case_id missing.' });
    return res.status(made.created ? 201 : 200).json(made);
  } catch (error) {
    console.error('Creating a damage case failed', error instanceof Error ? error.message : error);
    return res.status(500).json({ error: 'Could not add that damage case.' });
  }
});

/** POST /api/pick-lists/:pickListId/return-photos — a photo from the customer desk for this order's return or damage case. Header X-Photo-Key is the desk's picture id. */
router.post(
  '/:pickListId/return-photos',
  authMiddleware,
  express.raw({ type: ['image/jpeg', 'image/png', 'image/webp', 'image/gif'], limit: '8mb' }),
  async (req: AuthRequest, res: Response) => {
    try {
      const bytes = req.body as Buffer;
      if (!Buffer.isBuffer(bytes) || !bytes.length) return res.status(400).json({ error: 'Choose a photo to upload.' });
      const done = await addDeskPhoto(
        req.params.pickListId,
        bytes,
        String(req.headers['content-type'] || ''),
        String(req.headers['x-photo-key'] || ''),
        String(req.headers['x-actor'] || '').trim() || req.user?.email || '',
        {
          caseId: String(req.headers['x-desk-case'] || ''),
          kind: String(req.headers['x-photo-kind'] || ''),
          sku: headerText(req.headers['x-photo-sku']),
          caption: headerText(req.headers['x-photo-caption']),
        },
      );
      return res.status(done.attached ? 201 : 200).json(done);
    } catch (error) {
      if (error instanceof ReturnRequestError) return res.status(error.status).json({ error: error.message });
      console.error('Adding a desk photo failed', error instanceof Error ? error.message : error);
      return res.status(500).json({ error: 'Could not add that photo.' });
    }
  },
);

/** POST /api/pick-lists/:pickListId/return-requests/cancel — take an unbooked request off the list. */
router.post('/:pickListId/return-requests/cancel', authMiddleware, async (req: Request, res: Response) => {
  try {
    const skus = Array.isArray(req.body?.skus) ? req.body.skus.map((sku: unknown) => String(sku)) : [];
    return res.json({ requests: await cancelReturnRequests(req.params.pickListId, skus) });
  } catch (error) {
    if (error instanceof ReturnRequestError) return res.status(error.status).json({ error: error.message });
    console.error('Cancelling a return request failed', error instanceof Error ? error.message : error);
    return res.status(500).json({ error: 'Could not remove that return request.' });
  }
});

/** GET /api/pick-lists/:pickListId/stock-reservations — on-hand stock and the other orders holding it. */
router.get('/:pickListId/stock-reservations', authMiddleware, async (req: Request, res: Response) => {
  try {
    return res.json(await stockReservations(req.params.pickListId));
  } catch (error) {
    console.error('Stock reservations failed', error instanceof Error ? error.message : error);
    return res.status(500).json({ error: 'Could not check which order has this item reserved.' });
  }
});

/** POST /api/pick-lists/:pickListId/take-reserved — give one reserved unit to this return. */
router.post('/:pickListId/take-reserved', authMiddleware, async (req: Request, res: Response) => {
  try {
    const result = await takeReservedItem(req.params.pickListId, String(req.body?.fromItemId || ''), String(req.body?.sku || ''));
    if (!result.ok) return res.status(409).json({ error: result.error });
    return res.json(await stockReservations(req.params.pickListId));
  } catch (error) {
    console.error('Taking reserved stock failed', error instanceof Error ? error.message : error);
    return res.status(500).json({ error: 'Could not take that item from the other order.' });
  }
});

/**
 * GET /api/pick-lists/:pickListId
 * Get detailed view of a specific pick list with all items
 */
router.get('/:pickListId', authMiddleware, async (req: Request, res: Response) => {
  try {
    const { pickListId } = req.params;

    // Get pick list header
    const headerResult = await query(
      'SELECT * FROM pick_lists WHERE id = $1',
      [pickListId]
    );

    if (headerResult.rows.length === 0) {
      return res.status(404).json({ error: 'Pick list not found' });
    }

    const pickList = headerResult.rows[0];

    // Get items in pick list — includes current physical stock so the UI can flag shortfalls
    const itemsResult = await query(
      `SELECT 
         pli.*,
         wl.location_code,
         wl.bay_code,
         wl.bin_code,
         COALESCE(wp.product_title, pli.item_title) AS product_title,
         wp.colour_name,
         wp.variant_thumbnail,
         COALESCE((SELECT SUM(quantity) FROM warehouse_inventory WHERE product_sku = pli.product_sku), 0)::int AS available_stock
       FROM pick_list_items pli
       LEFT JOIN warehouse_locations wl ON wl.id = pli.picked_from_location_id
       LEFT JOIN wms_products wp ON wp.variant_sku = pli.product_sku
       WHERE pli.pick_list_id = $1 AND NOT COALESCE(pli.is_archived, false)
       ORDER BY pli.line_number`,
      [pickListId]
    );

    const packagesResult = await query(
      `SELECT pkg.id, pkg.package_number, pkg.packaging_profile_code, pkg.courier_service_code,
              pkg.label_status, pkg.tracking_number, pkg.package_cost_gbp,
              pp.name AS packaging_profile_name,
              ss.courier_name, ss.service_name
       FROM pick_list_packages pkg
       LEFT JOIN packaging_profiles pp ON pp.code = pkg.packaging_profile_code
       LEFT JOIN shipping_services ss ON ss.service_code = pkg.courier_service_code
       WHERE pkg.pick_list_id = $1
       ORDER BY pkg.package_number ASC`,
      [pickListId]
    );

    // Related backorder split — either the list this one was split off, or lists split off it
    const [parentResult, childrenResult] = await Promise.all([
      pickList.parent_pick_list_id
        ? query(`SELECT id, pick_list_number, status, customer_name, medusa_order_id, is_return FROM pick_lists WHERE id = $1`, [pickList.parent_pick_list_id])
        : Promise.resolve({ rows: [] as any[] }),
      query(`SELECT id, pick_list_number, status, customer_name, medusa_order_id, is_return FROM pick_lists WHERE parent_pick_list_id = $1`, [pickListId]),
    ]);

    const stockStatus = await getPickListStockStatus(pickListId);

    const due = (await getDeliveryDues([pickListId]))[pickListId] ?? null;

    const notesResult = await query(
      `SELECT id, note_text, is_flagged, created_by, created_at, resolved_at, resolved_by
       FROM pick_list_notes WHERE pick_list_id = $1 ORDER BY created_at DESC`,
      [pickListId]
    );

    enrichSampleItems(itemsResult.rows);
    pickList.address_text = formatShippingAddressText(pickList.shipping_address, pickList.customer_name);
    const expanded = await expandDetailKitItems(itemsResult.rows);
    const [items] = await attachPackaging([
      expanded.map((item: { product_sku?: string; quantity_required?: number }) => ({
        ...item,
        sku: item.product_sku || '',
        quantity_required: Number(item.quantity_required) || 0,
      })),
    ]);

    return res.json({
      pickList,
      due,
      stock_status: stockStatus,
      items,
      packages: packagesResult.rows,
      parentPickList: parentResult.rows[0] ?? null,
      childPickLists: childrenResult.rows,
      order_notes: notesResult.rows,
    });
  } catch (error) {
    console.error('Pick list detail error:', error);
    return res.status(500).json({ error: 'Failed to fetch pick list details' });
  }
});

/**
 * POST /api/pick-lists/:pickListId/notes
 * Adds a staff note to a customer order. is_flagged=true raises the alert until resolved.
 * Body: { note_text: string, is_flagged?: boolean }
 */
router.post('/:pickListId/notes', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const { pickListId } = req.params;
    const noteText = typeof req.body?.note_text === 'string' ? req.body.note_text.trim() : '';
    const isFlagged = req.body?.is_flagged === true;
    if (!noteText) return res.status(400).json({ error: 'note_text is required' });
    if (noteText.length > 2000) return res.status(400).json({ error: 'note_text must be 2000 characters or fewer' });

    const pl = await query(`SELECT id FROM pick_lists WHERE id = $1`, [pickListId]);
    if (!pl.rows[0]) return res.status(404).json({ error: 'Pick list not found' });

    const result = await query(
      `INSERT INTO pick_list_notes (pick_list_id, note_text, is_flagged, created_by)
       VALUES ($1, $2, $3, $4) RETURNING *`,
      [pickListId, noteText, isFlagged, req.user?.email ?? null]
    );
    return res.status(201).json({ note: result.rows[0] });
  } catch (error) {
    console.error('Pick list note create error:', error);
    return res.status(500).json({ error: 'Failed to add note' });
  }
});

/**
 * PATCH /api/pick-lists/:pickListId/notes/:noteId
 * Edits the note text, raises or clears a flag, and resolves or reopens it.
 * Body: { note_text?: string, is_flagged?: boolean, resolved?: boolean }
 */
router.get('/:pickListId/notes', authMiddleware, async (req: Request, res: Response) => {
  try {
    const result = await query(
      `SELECT id, note_text, is_flagged, created_at, resolved_at
       FROM pick_list_notes WHERE pick_list_id = $1 ORDER BY created_at DESC`,
      [req.params.pickListId]
    );
    return res.json({ notes: result.rows });
  } catch (error) {
    console.error('Pick list notes error:', error);
    return res.status(500).json({ error: 'Could not load notes' });
  }
});

router.patch('/:pickListId/notes/:noteId', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const { pickListId, noteId } = req.params;
    const isFlagged = req.body?.is_flagged;
    const resolved = req.body?.resolved;
    const hasNoteText = req.body?.note_text !== undefined;
    const noteText = hasNoteText && typeof req.body.note_text === 'string' ? req.body.note_text.trim() : '';
    if (isFlagged !== undefined && typeof isFlagged !== 'boolean') return res.status(400).json({ error: 'is_flagged must be a boolean' });
    if (resolved !== undefined && typeof resolved !== 'boolean') return res.status(400).json({ error: 'resolved must be a boolean' });
    if (hasNoteText && !noteText) return res.status(400).json({ error: 'note_text cannot be empty' });
    if (noteText.length > 2000) return res.status(400).json({ error: 'note_text must be 2000 characters or fewer' });
    if (!hasNoteText && isFlagged === undefined && resolved === undefined) return res.status(400).json({ error: 'Nothing to update' });

    const result = await query(
      `UPDATE pick_list_notes SET
         note_text = COALESCE($6, note_text),
         is_flagged = COALESCE($3::boolean, is_flagged),
         resolved_at = CASE WHEN $4::boolean IS NULL THEN resolved_at WHEN $4::boolean THEN NOW() ELSE NULL END,
         resolved_by = CASE WHEN $4::boolean IS NULL THEN resolved_by WHEN $4::boolean THEN $5 ELSE NULL END
       WHERE id = $1 AND pick_list_id = $2
       RETURNING *`,
      [noteId, pickListId, isFlagged ?? null, resolved ?? null, req.user?.email ?? null, hasNoteText ? noteText : null]
    );
    if (!result.rows[0]) return res.status(404).json({ error: 'Note not found' });
    return res.json({ note: result.rows[0] });
  } catch (error) {
    console.error('Pick list note update error:', error);
    return res.status(500).json({ error: 'Failed to update note' });
  }
});

/**
 * POST /api/pick-lists/:pickListId/part-fulfil
 *
 * Without confirm, says whether booking should ask to part fulfil.
 * With confirm, moves scanned goods onto a linked pick list and leaves the rest in To pick.
 * A normal line can split by the quantity already scanned. An inventory kit stays whole. This does not raise a reorder.
 */
router.post('/:pickListId/parts', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const created = await openPartsSend(req.params.pickListId, {
      sku: req.body?.sku,
      quantity: req.body?.quantity,
      items: req.body?.items,
      reason: req.body?.reason,
      byHand: req.body?.by_hand !== false,
      by: String(req.body?.requested_by || '').trim() || actorName(req.user),
    });
    return res.status(201).json(created);
  } catch (error) {
    if (error instanceof PartsSendError) return res.status(error.status).json({ error: error.message });
    console.error('Parts send error:', error);
    return res.status(500).json({ error: 'Failed to raise that part' });
  }
});

router.post('/:pickListId/part-fulfil', authMiddleware, async (req: Request, res: Response) => {
  try {
    const { pickListId } = req.params;
    if (req.body?.confirm === true) {
      const result = await confirmPartFulfilment(pickListId, actorName((req as AuthRequest).user));
      return res.json(result);
    }
    const plan = await inspectPartFulfilment(pickListId);
    if (plan.action === 'prompt') {
      const { ready_ids, qty_splits, ...rest } = plan;
      void ready_ids;
      void qty_splits;
      return res.json(rest);
    }
    return res.json(plan);
  } catch (error) {
    if (error instanceof PartFulfilError) return res.status(error.status).json({ error: error.message });
    console.error('Part fulfilment error:', error);
    return res.status(500).json({ error: error instanceof Error ? error.message : 'Failed to part fulfil' });
  }
});

/**
 * POST /api/pick-lists/:pickListId/split-backorder
 *
 * For any item that can't be fully picked from current physical stock, moves the
 * short quantity out into a new "AWAITING_STOCK" pick list (or, if every item is
 * short, blocks this whole list) and raises a pending-reorder request for Bisley
 * per backordered SKU so it can be approved from Pending Reorders.
 */
router.post('/:pickListId/split-backorder', authMiddleware, requirePermission('manage_operations'), async (req: Request, res: Response) => {
  try {
    const { pickListId } = req.params;

    const header = await query(`SELECT * FROM pick_lists WHERE id = $1`, [pickListId]);
    if (!header.rows[0]) return res.status(404).json({ error: 'Pick list not found' });
    const pl = header.rows[0];
    if (!['PENDING', 'IN_PROGRESS'].includes(pl.status)) {
      return res.status(400).json({ error: `Cannot split a pick list with status ${pl.status}` });
    }

    const itemsResult = await query(`SELECT * FROM pick_list_items WHERE pick_list_id = $1 ORDER BY line_number`, [pickListId]);
    const items = itemsResult.rows;
    const outstanding = items.filter(i => i.quantity_required - i.quantity_picked > 0);
    const sampleSplit = req.body?.samples === true;
    const pickedIds = Array.isArray(req.body?.pick_item_ids)
      ? [...new Set(req.body.pick_item_ids.map((id: unknown) => String(id || '').trim()).filter(Boolean))]
      : null;

    // Work out which lines leave this list. A chosen set sends those lines now and moves the rest, whole.
    // With no choice, the shortfall against physical stock moves, as before.
    const shortItems: { item: any; shortQty: number }[] = [];
    if (pickedIds) {
      const outstandingIds = new Set(outstanding.map(item => String(item.id)));
      if (pickedIds.some(id => !outstandingIds.has(id))) {
        return res.status(400).json({ error: 'Those lines are not on this order' });
      }
      if (!pickedIds.length || pickedIds.length === outstanding.length) {
        return res.status(400).json({ error: 'Tick at least one line to send now, and leave at least one waiting' });
      }
      const sending = new Set(pickedIds);
      for (const item of outstanding) {
        if (sending.has(String(item.id))) continue;
        shortItems.push({ item, shortQty: item.quantity_required - item.quantity_picked });
      }
    } else {
      for (const item of outstanding) {
        const remaining = item.quantity_required - item.quantity_picked;
        const stockRow = await query(`SELECT COALESCE(SUM(quantity), 0)::int AS qty FROM warehouse_inventory WHERE product_sku = $1`, [item.product_sku]);
        const available = stockRow.rows[0].qty;
        const shortQty = Math.max(0, Math.min(remaining, remaining - available));
        if (shortQty > 0) shortItems.push({ item, shortQty });
      }
    }

    if (!shortItems.length) {
      return res.status(400).json({ error: 'Every remaining item has enough stock to pick right now — nothing to split' });
    }

    const fullyBackordered = shortItems.length === outstanding.length
      && shortItems.every(s => s.shortQty === s.item.quantity_required - s.item.quantity_picked);

    let childPickListNumber: string | null = null;
    let pickPartNumber: string | null = null;

    if (fullyBackordered) {
      // Nothing on this list can be picked at all right now — block it in place
      await query(`UPDATE pick_lists SET status = 'AWAITING_STOCK', updated_at = NOW() WHERE id = $1`, [pickListId]);
    } else {
      const suffix = Date.now().toString(36).slice(-4).toUpperCase();
      const childOrderId = `${pl.medusa_order_id}-BO${suffix}`;
      const baseNumber = String(pl.pick_list_number || '').replace(/-(?:1|2|B)$/i, '');
      // -1 stays on plan picks with the short lines. -2 is the part that can be picked.
      childPickListNumber = `${baseNumber}-1`;
      pickPartNumber = `${baseNumber}-2`;

      const child = await query(
        `INSERT INTO pick_lists (
           medusa_order_id, pick_list_number, status, parent_pick_list_id,
           customer_name, customer_email, shipping_method_name, shipping_method_code, shipping_address,
           is_sandbox, notes, created_at, updated_at,
           payment_status, purchase_order_number, named_delivery_on
         )
         VALUES ($1, $2, $15, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11, NOW(), $12, $13, $14)
         RETURNING id`,
        [
          childOrderId, childPickListNumber, pickListId,
          pl.customer_name, pl.customer_email, pl.shipping_method_name, pl.shipping_method_code,
          JSON.stringify(pl.shipping_address || {}), pl.is_sandbox,
          sampleSplit ? `Split from ${baseNumber} — remaining colours` : `Split from ${baseNumber} — awaiting stock`,
          pl.created_at,
          pl.payment_status, pl.purchase_order_number, pl.named_delivery_on,
          sampleSplit ? 'PENDING' : 'AWAITING_STOCK',
        ]
      );
      const childId = child.rows[0].id;

      let childLineNumber = 1;
      for (const { item, shortQty } of shortItems) {
        const keepQty = item.quantity_required - item.quantity_picked - shortQty;
        if (keepQty <= 0 && !(item.quantity_picked > 0)) {
          // Whole line moves across: keep the same row so its id, order-line id, date and supplier-send history survive
          await query(
            `UPDATE pick_list_items SET pick_list_id = $1, line_number = $2, quantity_required = $3, updated_at = NOW() WHERE id = $4`,
            [childId, childLineNumber++, shortQty, item.id]
          );
          continue;
        }

        // Part of the line stays: reduce the parent (never below what is already picked) and copy the short part across
        await query(`UPDATE pick_list_items SET quantity_required = $1, updated_at = NOW() WHERE id = $2`, [item.quantity_picked + Math.max(keepQty, 0), item.id]);
        await query(
          `INSERT INTO pick_list_items (pick_list_id, line_number, product_sku, colour_code, quantity_required, status, is_sandbox,
             medusa_order_line_item_id, medusa_variant_id, medusa_product_id, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, 'PENDING', $6, $7, $8, $9, $10, NOW())`,
          [childId, childLineNumber++, item.product_sku, item.colour_code, shortQty, pl.is_sandbox,
           item.medusa_order_line_item_id, item.medusa_variant_id, item.medusa_product_id, item.created_at]
        );
      }
      // The ready lines keep this list, now numbered as the pick-list part. The time moves so the scanner re-downloads it.
      await query(
        `UPDATE pick_lists
         SET pick_list_number = $2, planned_at = CASE WHEN $3 THEN planned_at ELSE COALESCE(planned_at, NOW()) END, updated_at = NOW()
         WHERE id = $1`,
        [pickListId, pickPartNumber, sampleSplit]
      );
    }

    // Raise (or top up) a pending reorder request per backordered SKU
    // AND automatically create supplier orders (no manager approval needed)
    let reorderRequestsCreated = 0;
    let supplierOrdersCreated = 0;
    
    for (const { item, shortQty } of sampleSplit ? [] : shortItems) {
      const [stockRow, productRow] = await Promise.all([
        query(`SELECT COALESCE(SUM(quantity), 0)::int AS qty FROM warehouse_inventory WHERE product_sku = $1`, [item.product_sku]),
        query(`SELECT product_title FROM wms_products WHERE variant_sku = $1`, [item.product_sku]),
      ]);
      const onShelf = Number(stockRow.rows[0].qty) || 0;
      const reorderQty = pickedIds ? Math.max(0, Math.min(shortQty, shortQty - onShelf)) : shortQty;
      if (reorderQty <= 0) continue;

      // Check if pending_reorder already exists for this backorder
      const existing = await query(
        `SELECT id, supplier_order_id FROM pending_reorders WHERE sku = $1 AND origin_pick_list_id = $2 AND status IN ('PENDING', 'DELAYED')`,
        [item.product_sku, pickListId]
      );

      let prId: string;
      if (existing.rows[0]) {
        // Update existing pending_reorder with additional qty
        await query(
          `UPDATE pending_reorders SET qty_to_order = qty_to_order + $1, updated_at = NOW() WHERE id = $2`,
          [reorderQty, existing.rows[0].id]
        );
        prId = existing.rows[0].id;
      } else {
        // Create new pending_reorder
        const prResult = await query(
          `INSERT INTO pending_reorders (sku, product_name, qty_to_order, current_stock, reorder_point, source, origin_pick_list_id)
           VALUES ($1, $2, $3, $4, 0, 'BACKORDER', $5)
           RETURNING id`,
          [item.product_sku, productRow.rows[0]?.product_title ?? null, reorderQty, stockRow.rows[0].qty, pickListId]
        );
        prId = prResult.rows[0].id;
        reorderRequestsCreated++;
      }

      // Create or find supplier order for this backorder
      // Use a consistent order number per day to consolidate same-day backorders
      const today = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const orderNum = `ORD-BACKORDER-${today}`;
      
      let soResult = await query(`SELECT id FROM supplier_orders WHERE order_number = $1`, [orderNum]);
      let soId: string;
      
      if (!soResult.rows[0]) {
        // Create new supplier order for backorders
        const newSo = await query(
          `INSERT INTO supplier_orders (order_number, status, supplier, created_by, notes, created_at, updated_at)
           VALUES ($1, 'PENDING', 'New Wave', 'system', 'Auto-created from backorder split', NOW(), NOW())
           RETURNING id`,
          [orderNum]
        );
        soId = newSo.rows[0].id;
        supplierOrdersCreated++;
      } else {
        soId = soResult.rows[0].id;
      }

      // Add or update line item in supplier order
      const existingLineItem = await query(
        `SELECT id, quantity_ordered FROM supplier_order_items WHERE supplier_order_id = $1 AND product_sku = $2`,
        [soId, item.product_sku]
      );
      
      if (existingLineItem.rows[0]) {
        // Update existing line item quantity
        await query(
          `UPDATE supplier_order_items SET quantity_ordered = quantity_ordered + $1, updated_at = NOW() WHERE id = $2`,
          [reorderQty, existingLineItem.rows[0].id]
        );
      } else {
        // Create new line item
        await query(
          `INSERT INTO supplier_order_items (supplier_order_id, product_sku, quantity_ordered, status, created_at, updated_at)
           VALUES ($1, $2, $3, 'PENDING', NOW(), NOW())`,
          [soId, item.product_sku, reorderQty]
        );
      }

      // Link pending_reorder to supplier order
      await query(
        `UPDATE pending_reorders SET supplier_order_id = $1, updated_at = NOW() WHERE id = $2`,
        [soId, prId]
      );
    }

    scheduleAllocationRun(`pick list ${pickListId} split into a backorder`);
    return res.json({
      success: true,
      fully_backordered: fullyBackordered,
      child_pick_list_number: childPickListNumber,
      pick_part_number: pickPartNumber,
      backordered_skus: shortItems.map(s => s.item.product_sku),
      reorder_requests_created: reorderRequestsCreated,
      supplier_orders_created: supplierOrdersCreated,
    });
  } catch (error) {
    console.error('Split backorder error:', error);
    return res.status(500).json({ error: error instanceof Error ? error.message : 'Failed to split backorder' });
  }
});

router.get('/:pickListId/split-pair', authMiddleware, async (req: Request, res: Response) => {
  try {
    return res.json(await splitPairView(req.params.pickListId));
  } catch (error) {
    console.error('Split pair error:', error);
    return res.status(500).json({ error: 'Failed to load the split' });
  }
});

router.post('/:pickListId/unsplit', authMiddleware, requirePermission('manage_operations'), async (req: Request, res: Response) => {
  try {
    const result = await unsplitPickList(req.params.pickListId);
    return res.json({ success: true, ...result });
  } catch (error) {
    if (error instanceof UnsplitError) return res.status(error.status).json({ error: error.message });
    console.error('Unsplit error:', error);
    return res.status(500).json({ error: error instanceof Error ? error.message : 'Failed to unsplit' });
  }
});

/**
 * POST /api/pick-lists/:pickListId/split-for-picking
 *
 * Split the pick list into available and unavailable items:
 * - Available items → new PENDING pick list (can be picked immediately)
 * - Unavailable items → new list (derived as awaiting-stock based on inventory check)
 *
 * This is a DYNAMIC split — no hardcoded AWAITING_STOCK status, just calculated state.
 */
router.post('/:pickListId/split-for-picking', authMiddleware, requirePermission('manage_operations'), async (_req: Request, res: Response) => {
  // Retired: the child list reuses the parent's UNIQUE medusa_order_id so this has never been able to succeed; use split-backorder.
  return res.status(410).json({ error: 'Split for picking is retired - use "Split backorder" instead' });
});

/**
 * Called after physical stock increases (receiving) — checks whether any AWAITING_STOCK
 * pick lists containing the given SKUs can now be fully covered, and if so puts them
 * back into the normal picking queue (PENDING).
 */
export async function unblockBackorderedPickLists(skus: string[]): Promise<string[]> {
  if (!skus.length) return [];
  await assignStockedToOlderOrders(skus);
  const covered = new Set(await awaitingListsCovered(skus));
  if (!covered.size) return [];
  const candidates = await query(
    `SELECT DISTINCT pl.id, pl.pick_list_number
     FROM pick_lists pl
     JOIN pick_list_items pli ON pli.pick_list_id = pl.id
     WHERE pl.status = 'AWAITING_STOCK' AND pl.id = ANY($1::uuid[])`,
    [[...covered]]
  );
  const unblocked: string[] = [];
  for (const candidate of candidates.rows) {
    await query(`UPDATE pick_lists SET status = 'PENDING', updated_at = NOW() WHERE id = $1 AND status = 'AWAITING_STOCK'`, [candidate.id]);
    unblocked.push(candidate.pick_list_number);
  }
  return unblocked;
}

/**
 * POST /api/pick-lists
 * Create a new pick list from a Medusa order
 * 
 * Input: { medusaOrderId: "...", notes?: "..." }
 */
router.post('/', authMiddleware, async (req: Request, res: Response) => {
  try {
    const { medusaOrderId, notes } = req.body;

    if (!medusaOrderId) {
      return res.status(400).json({ error: 'medusaOrderId required' });
    }

    // Check if pick list already exists
    const existingResult = await query(
      'SELECT id FROM pick_lists WHERE medusa_order_id = $1',
      [medusaOrderId]
    );

    if (existingResult.rows.length > 0) {
      return res.status(400).json({ error: 'Pick list already exists for this order' });
    }

    // Generate pick list number (e.g., PL-20260818-0001)
    const datePrefix = new Date().toISOString().split('T')[0].replace(/-/g, '');
    const counterResult = await query(
      `SELECT COUNT(*) as count FROM pick_lists 
       WHERE pick_list_number LIKE $1`,
      [`PL-${datePrefix}-%`]
    );
    const pickNumber = `PL-${datePrefix}-${String(counterResult.rows[0].count + 1).padStart(4, '0')}`;

    // Create pick list
    const result = await query(
      `INSERT INTO pick_lists (id, medusa_order_id, pick_list_number, notes)
       VALUES ($1, $2, $3, $4)
       RETURNING *`,
      [uuidv4(), medusaOrderId, pickNumber, notes || null]
    );

    return res.status(201).json({
      pickList: result.rows[0],
      message: `Pick list ${pickNumber} created`,
    });
  } catch (error) {
    console.error('Pick list creation error:', error);
    return res.status(500).json({ error: 'Failed to create pick list' });
  }
});

/**
 * POST /api/pick-lists/:pickListId/items
 * Add an item to a pick list
 * 
 * Input: {
 *   lineNumber: 1,
 *   productSku: "H2910NL",
 *   colourCode: "BLK",
 *   quantityRequired: 5
 * }
 */
router.post('/:pickListId/items', authMiddleware, async (req: Request, res: Response) => {
  try {
    const { pickListId } = req.params;
    const { lineNumber, productSku, colourCode, quantityRequired } = req.body;

    if (!lineNumber || !productSku || !quantityRequired) {
      return res.status(400).json({ error: 'Missing required fields' });
    }

    const result = await query(
      `INSERT INTO pick_list_items 
       (id, pick_list_id, line_number, product_sku, colour_code, quantity_required)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (pick_list_id, line_number) 
       DO UPDATE SET product_sku = $4, colour_code = $5, quantity_required = $6
       RETURNING *`,
      [uuidv4(), pickListId, lineNumber, productSku, colourCode || null, quantityRequired]
    );

    return res.json({
      item: result.rows[0],
      message: `Added line ${lineNumber}: ${productSku}`,
    });
  } catch (error) {
    console.error('Pick item error:', error);
    return res.status(500).json({ error: 'Failed to add pick item' });
  }
});

/**
 * POST /api/pick-lists/:pickListId/mark-samples-picked
 * Marks every outstanding sample line (SKU contains SAMPLE) on this list as picked in full, without a barcode scan.
 * Other lines are untouched. Sample lines have no warehouse location, so nothing is reserved here
 * (same as the desktop "Mark Picked" button). A PENDING list moves to IN_PROGRESS, as Start Picking would.
 * Response: { success, marked }
 */
router.post('/:pickListId/mark-samples-picked', authMiddleware, async (req: Request, res: Response) => {
  try {
    const { pickListId } = req.params;

    const header = await query(`SELECT id, status FROM pick_lists WHERE id = $1`, [pickListId]);
    const pl = header.rows[0];
    if (!pl) return res.status(404).json({ error: 'Pick list not found' });
    if (['DISPATCHED', 'CANCELLED'].includes(pl.status)) {
      return res.status(400).json({ error: `Cannot pick samples on a pick list with status ${pl.status}` });
    }

    const sampleLines = await query(
      `SELECT COUNT(*)::int AS n FROM pick_list_items WHERE pick_list_id = $1 AND product_sku ILIKE '%SAMPLE%'`,
      [pickListId]
    );
    if (sampleLines.rows[0].n === 0) {
      return res.status(400).json({ error: 'This pick list has no sample items' });
    }

    const marked = await query(
      `UPDATE pick_list_items
       SET status = 'PICKED', quantity_picked = quantity_required, updated_at = NOW()
       WHERE pick_list_id = $1 AND product_sku ILIKE '%SAMPLE%' AND status <> 'PICKED'
       RETURNING id`,
      [pickListId]
    );

    if (marked.rows.length > 0) {
      await query(
        `UPDATE pick_lists SET status = 'IN_PROGRESS', updated_at = NOW() WHERE id = $1 AND status = 'PENDING'`,
        [pickListId]
      );
      await recordPickListEvents({
        ids: [pickListId],
        actor: actorName((req as AuthRequest).user),
        action: 'pick',
        summary: `Marked ${marked.rows.length} sample colour${marked.rows.length === 1 ? '' : 's'} picked`,
      });
    }

    return res.json({ success: true, marked: marked.rows.length });
  } catch (error) {
    console.error('Mark samples picked error:', error);
    return res.status(500).json({ error: 'Failed to mark sample items picked' });
  }
});

/**
 * PATCH /api/pick-lists/:pickListId/items/:itemId/pick
 * Mark an item as picked (scan to confirm)
 * 
 * Input: {
 *   quantityPicked: 5,
 *   pickedFromLocationCode: "A1",
 *   notes?: "Item damaged, substituted with..."
 * }
 */
router.patch('/:pickListId/items/:itemId/pick', authMiddleware, async (req: Request, res: Response) => {
  try {
    const { pickListId, itemId } = req.params;
    const { pickedFromLocationCode, notes } = req.body;
    const quantityPicked = Number(req.body?.quantityPicked);

    // Check if this is a sandbox pick list — skip real inventory updates if so
    const plCheck = await query(`SELECT is_sandbox, status FROM pick_lists WHERE id = $1`, [pickListId]);
    if (!plCheck.rows[0]) return res.status(404).json({ error: 'Pick list not found' });
    if (['DISPATCHED', 'CANCELLED'].includes(plCheck.rows[0].status)) {
      return res.status(409).json({ error: 'This order is shipped or cancelled, so its picks cannot change' });
    }
    const isSandbox = plCheck.rows[0].is_sandbox ?? false;
    const before = (await query(
      `SELECT quantity_required, quantity_picked, picked_from_location_id FROM pick_list_items WHERE id = $1 AND pick_list_id = $2`,
      [itemId, pickListId],
    )).rows[0];
    if (!before) return res.status(404).json({ error: 'Pick item not found' });
    if (!Number.isInteger(quantityPicked) || quantityPicked < 0 || quantityPicked > Number(before.quantity_required)) {
      return res.status(400).json({ error: `Picked quantity must be a whole number from 0 to ${before.quantity_required}` });
    }

    if (!isSandbox && quantityPicked > 0) {
      const line = await query(
        `SELECT pli.product_sku, pli.is_custom, wp.kit_components
           FROM pick_list_items pli
           LEFT JOIN LATERAL (
             SELECT kit_components FROM wms_products WHERE variant_sku = pli.product_sku ORDER BY is_archived LIMIT 1
           ) wp ON true
          WHERE pli.id = $1 AND pli.pick_list_id = $2`,
        [itemId, pickListId]
      );
      const row = line.rows[0];
      if (row && !row.is_custom && !/SAMPLE/i.test(row.product_sku || '')) {
        const parts = kitParts(row.product_sku, row.kit_components);
        const checks = parts.length
          ? parts.map((part) => ({ sku: part.sku, take: quantityPicked * part.per }))
          : [{ sku: row.product_sku, take: quantityPicked }];
        for (const check of checks) {
          const held = await refuseUnassignedPick({ pickListId, itemId, sku: check.sku, already: 0, take: check.take });
          if (held) return res.status(409).json({ error: held });
        }
      }
    }

    // Get location ID
    let locationId = null;
    if (pickedFromLocationCode) {
      const locResult = await query('SELECT id FROM warehouse_locations WHERE location_code = $1', [pickedFromLocationCode]);
      if (locResult.rows.length > 0) locationId = locResult.rows[0].id;
    }

    // Mark item as picked
    const result = await query(
      `UPDATE pick_list_items 
       SET status = 'PICKED', quantity_picked = $1, picked_from_location_id = $2,
           notes = $3, updated_at = NOW()
       WHERE id = $4 AND pick_list_id = $5 RETURNING *`,
      [quantityPicked, locationId, notes || null, itemId, pickListId]
    );

    if (result.rows.length === 0) return res.status(404).json({ error: 'Pick item not found' });
    await promotePickList(pickListId);

    // Reserve only the units added by this confirm, so confirming the same line again never reserves twice.
    // Nothing is released here: other reservations share the column. Skipped for sandbox lists.
    const added = quantityPicked - (Number(before.quantity_picked) || 0);
    if (!isSandbox && locationId && added > 0) {
      await query(
        `UPDATE warehouse_inventory
         SET quantity_reserved = quantity_reserved + $1, updated_at = NOW()
         WHERE location_id = $2 AND product_sku = (SELECT product_sku FROM pick_list_items WHERE id = $3)`,
        [added, locationId, itemId]
      );
    }

    return res.json({
      item: result.rows[0],
      sandbox: isSandbox,
      message: isSandbox ? `[Sandbox] Marked ${quantityPicked} units picked (no real stock change)` : `Picked ${quantityPicked} units`,
    });
  } catch (error) {
    console.error('Pick confirmation error:', error);
    return res.status(500).json({ error: 'Failed to confirm pick' });
  }
});

/**
 * PATCH /api/pick-lists/:pickListId/complete
 * Mark pick list as completed
 */
router.patch('/:pickListId/plan', authMiddleware, async (req: Request, res: Response) => {
  try {
    const on = req.body?.on === true;
    const toPick = req.body?.toPick === true;
    const result = await query(
      `UPDATE pick_lists
       SET planned_at = CASE WHEN $2::boolean THEN COALESCE(planned_at, NOW()) ELSE NULL END,
           status = CASE WHEN $3::boolean AND status IN ('IN_PROGRESS', 'PICKED', 'PACKING') THEN 'PENDING' ELSE status END,
           updated_at = NOW()
       WHERE id = $1
       RETURNING id, planned_at, status`,
      [req.params.pickListId, on, toPick]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: 'Pick list not found' });
    return res.json({ pickList: result.rows[0] });
  } catch (error) {
    console.error('Pick list plan error', error);
    return res.status(500).json({ error: 'Failed to update the pick list' });
  }
});

router.patch('/:pickListId/start', authMiddleware, async (req: Request, res: Response) => {
  try {
    const { pickListId } = req.params;
    const result = await query(
      `UPDATE pick_lists SET status = 'IN_PROGRESS', updated_at = NOW()
       WHERE id = $1 AND status = 'PENDING' RETURNING *`,
      [pickListId]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'Pick list not found or already started' });
    }
    return res.json({ pickList: result.rows[0] });
  } catch (error) {
    console.error('Pick list start error:', error);
    return res.status(500).json({ error: 'Failed to start pick list' });
  }
});

router.patch('/:pickListId/complete', authMiddleware, async (req: Request, res: Response) => {
  try {
    const { pickListId } = req.params;
    const { notes } = req.body;

    const result = await query(
      `UPDATE pick_lists
       SET status = 'PICKED', completed_at = NOW(), notes = COALESCE($1, notes), updated_at = NOW()
       WHERE id = $2 AND status IN ('PENDING', 'IN_PROGRESS', 'PICKED')
       RETURNING *`,
      [notes || null, pickListId]
    );

    if (result.rows.length === 0) {
      const exists = await query(`SELECT status FROM pick_lists WHERE id = $1`, [pickListId]);
      if (!exists.rows[0]) return res.status(404).json({ error: 'Pick list not found' });
      return res.status(409).json({ error: `This order is already ${String(exists.rows[0].status).toLowerCase().replace('_', ' ')}, so it cannot go back to picked` });
    }

    return res.json({ pickList: result.rows[0], message: 'Pick list completed' });
  } catch (error) {
    console.error('Pick completion error:', error);
    return res.status(500).json({ error: 'Failed to complete pick list' });
  }
});

router.patch('/:pickListId/fulfilment-plan', authMiddleware, async (req: Request, res: Response) => {
  try {
    const { pickListId } = req.params;
    const {
      selectedCourierCode,
      selectedServiceCode,
      shippingRequirements,
      parcelCount,
      packagingCostGbp,
      packingNotes,
      packages,
    } = req.body ?? {};

    const existing = await query(`SELECT id FROM pick_lists WHERE id = $1`, [pickListId]);
    if (!existing.rows[0]) return res.status(404).json({ error: 'Pick list not found' });

    await query(
      `UPDATE pick_lists
       SET selected_courier_code = COALESCE($1, selected_courier_code),
           selected_service_code = COALESCE($2, selected_service_code),
           shipping_requirements = CASE WHEN $3::jsonb IS NULL THEN shipping_requirements ELSE $3::jsonb END,
           parcel_count = COALESCE($4, parcel_count),
           packaging_cost_gbp = COALESCE($5, packaging_cost_gbp),
           packing_notes = COALESCE($6, packing_notes),
           updated_at = NOW()
       WHERE id = $7`,
      [
        selectedCourierCode ?? null,
        selectedServiceCode ?? null,
        shippingRequirements ? JSON.stringify(shippingRequirements) : null,
        parcelCount ?? null,
        packagingCostGbp ?? null,
        packingNotes ?? null,
        pickListId,
      ]
    );

    if (Array.isArray(packages)) {
      for (const pkg of packages) {
        const packageId = pkg.id || uuidv4();
        await query(
          `INSERT INTO pick_list_packages (
             id, pick_list_id, package_number, packaging_profile_code, courier_service_code,
             label_status, tracking_number, package_weight_grams, package_length_mm,
             package_width_mm, package_height_mm, package_cost_gbp, contents_summary,
             checklist_state, metadata, updated_at
           )
           VALUES (
             $1, $2, $3, $4, $5,
             COALESCE($6, 'NOT_PRINTED'), $7, $8, $9,
             $10, $11, COALESCE($12, 0), $13,
             COALESCE($14::jsonb, '[]'::jsonb), COALESCE($15::jsonb, '{}'::jsonb), NOW()
           )
           ON CONFLICT (pick_list_id, package_number)
           DO UPDATE SET packaging_profile_code = EXCLUDED.packaging_profile_code,
                         courier_service_code = EXCLUDED.courier_service_code,
                         label_status = EXCLUDED.label_status,
                         tracking_number = EXCLUDED.tracking_number,
                         package_weight_grams = EXCLUDED.package_weight_grams,
                         package_length_mm = EXCLUDED.package_length_mm,
                         package_width_mm = EXCLUDED.package_width_mm,
                         package_height_mm = EXCLUDED.package_height_mm,
                         package_cost_gbp = EXCLUDED.package_cost_gbp,
                         contents_summary = EXCLUDED.contents_summary,
                         checklist_state = EXCLUDED.checklist_state,
                         metadata = EXCLUDED.metadata,
                         updated_at = NOW()`,
          [
            packageId,
            pickListId,
            pkg.packageNumber,
            pkg.packagingProfileCode ?? null,
            pkg.courierServiceCode ?? null,
            pkg.labelStatus ?? null,
            pkg.trackingNumber ?? null,
            pkg.packageWeightGrams ?? null,
            pkg.packageLengthMm ?? null,
            pkg.packageWidthMm ?? null,
            pkg.packageHeightMm ?? null,
            pkg.packageCostGbp ?? null,
            pkg.contentsSummary ?? null,
            pkg.checklistState ? JSON.stringify(pkg.checklistState) : null,
            pkg.metadata ? JSON.stringify(pkg.metadata) : null,
          ]
        );
      }
    }

    return res.json({ success: true, message: 'Fulfilment plan updated' });
  } catch (error) {
    console.error('Fulfilment plan update error:', error);
    return res.status(500).json({ error: 'Failed to update fulfilment plan' });
  }
});

router.patch('/:pickListId/packing/start', authMiddleware, async (req: Request, res: Response) => {
  try {
    const { pickListId } = req.params;
    const result = await query(
      `UPDATE pick_lists
       SET status = 'PACKING',
           packing_started_at = COALESCE(packing_started_at, NOW()),
           updated_at = NOW()
       WHERE id = $1 AND status IN ('PICKED', 'IN_PROGRESS')
       RETURNING *`,
      [pickListId]
    );
    if (!result.rows[0]) return res.status(400).json({ error: 'Pick list must be picked before packing starts' });
    return res.json({ pickList: result.rows[0] });
  } catch (error) {
    console.error('Packing start error:', error);
    return res.status(500).json({ error: 'Failed to start packing' });
  }
});

router.patch('/:pickListId/packing/complete', authMiddleware, async (req: Request, res: Response) => {
  try {
    const { pickListId } = req.params;
    const { packagingCostGbp, parcelCount, packingNotes } = req.body ?? {};
    const result = await query(
      `UPDATE pick_lists
       SET status = 'PACKED',
           packed_at = NOW(),
           packaging_cost_gbp = COALESCE($1, packaging_cost_gbp),
           parcel_count = COALESCE($2, parcel_count),
           packing_notes = COALESCE($3, packing_notes),
           updated_at = NOW()
       WHERE id = $4 AND status IN ('PACKING', 'PICKED')
       RETURNING *`,
      [packagingCostGbp ?? null, parcelCount ?? null, packingNotes ?? null, pickListId]
    );
    if (!result.rows[0]) return res.status(400).json({ error: 'Pick list must be in packing before completion' });
    return res.json({ pickList: result.rows[0] });
  } catch (error) {
    console.error('Packing completion error:', error);
    return res.status(500).json({ error: 'Failed to complete packing' });
  }
});

router.patch('/:pickListId/label-printed', authMiddleware, async (req: Request, res: Response) => {
  try {
    const { pickListId } = req.params;
    const result = await query(
      `UPDATE pick_lists
       SET label_printed_at = NOW(),
           status = CASE WHEN status IN ('PACKED', 'PACKING', 'PICKED') THEN 'LABEL_PRINTED' ELSE status END,
           updated_at = NOW()
       WHERE id = $1
       RETURNING *`,
      [pickListId]
    );
    if (!result.rows[0]) return res.status(404).json({ error: 'Pick list not found' });
    return res.json({ pickList: result.rows[0] });
  } catch (error) {
    console.error('Label printed update error:', error);
    return res.status(500).json({ error: 'Failed to update label status' });
  }
});

/**
 * PATCH /api/pick-lists/:pickListId/dispatch
 * Mark pick list as dispatched (items have physically left the warehouse).
 * Decrements warehouse_inventory.quantity, clears reservations, pushes to Medusa.
 * This is the only point where physical stock numbers change on outbound.
 * If the order has an unresolved flag, returns 409 FLAG_ACKNOWLEDGEMENT_REQUIRED unless
 * the body contains flag_acknowledged: true, in which case the flags are stamped as acknowledged.
 */
router.patch('/:pickListId/dispatch', authMiddleware, async (req: AuthRequest, res: Response) => {
  const { pickListId } = req.params;
  const userId = toUuidOrNull(req.user?.id);
  const client = await getPool().connect();
  let syncSkus: string[] = [];
  let shortfalls: { sku: string; short: number }[] = [];
  let itemCount = 0;
  try {
    await client.query('BEGIN');

    const pickList = (await client.query(`SELECT * FROM pick_lists WHERE id = $1 FOR UPDATE`, [pickListId])).rows[0];
    if (!pickList) { await client.query('ROLLBACK'); return res.status(404).json({ error: 'Pick list not found' }); }
    if (!['PICKED', 'IN_PROGRESS', 'PACKING', 'PACKED', 'LABEL_PRINTED'].includes(pickList.status)) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Pick list must be picked or packed before dispatch' });
    }

    // Open flags block dispatch until a member of staff acknowledges them (same transaction as the dispatch)
    const openFlags = (await client.query(
      `SELECT id, note_text, created_by, created_at FROM pick_list_notes
       WHERE pick_list_id = $1 AND is_flagged AND resolved_at IS NULL ORDER BY created_at`,
      [pickListId]
    )).rows;
    if (openFlags.length > 0) {
      if (req.body?.flag_acknowledged !== true) {
        await client.query('ROLLBACK');
        return res.status(409).json({
          error: 'FLAG_ACKNOWLEDGEMENT_REQUIRED',
          message: 'This order has an open flag. Read the note and acknowledge it before dispatching.',
          flags: openFlags,
        });
      }
      await client.query(
        `UPDATE pick_list_notes SET dispatch_acknowledged_at = NOW(), dispatch_acknowledged_by = $2
         WHERE pick_list_id = $1 AND is_flagged AND resolved_at IS NULL`,
        [pickListId, req.user?.email ?? null]
      );
    }

    // Sandbox lists must never move real stock
    if (!pickList.is_sandbox) {
      if (!isPaid(pickList)) { await client.query('ROLLBACK'); return res.status(409).json({ error: 'This order has not been paid yet, so it cannot be dispatched' }); }
      if (!userId) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'A real user login is required to dispatch' }); }
      ({ syncSkus, shortfalls } = await applyDispatchStock(client, pickList, userId));
    }
    itemCount = (await client.query(`SELECT COUNT(*)::int AS n FROM pick_list_items WHERE pick_list_id = $1 AND quantity_picked > 0`, [pickListId])).rows[0].n;

    await client.query(
      `UPDATE pick_lists SET status = 'DISPATCHED', dispatched_at = NOW(), updated_at = NOW() WHERE id = $1`,
      [pickListId]
    );
    if (!pickList.is_sandbox) await consumeBoxesForShipments(client, [pickListId], userId);
    await client.query('COMMIT');
    scheduleAllocationRun(`pick list ${pickListId} dispatched`);
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    console.error('Pick list dispatch error:', error);
    return res.status(500).json({ error: 'Failed to dispatch pick list' });
  } finally {
    client.release();
  }

  try {
    // A refund or a replacement stays in the warehouse. Shop stock, fulfilment, and tracking are updated by hand.
    if (pickList.is_return) {
      return res.json({
        success: true,
        dispatched: itemCount,
        skus_synced: 0,
        short_skus: shortfalls.length > 0 ? shortfalls : undefined,
        medusa_sync: { ok: true, skipped: true },
      });
    }
    // Push new WMS totals to Medusa for all affected SKUs
    const syncErrors: string[] = [];
    for (const sku of syncSkus) {
      const totalResult = await query(
        `SELECT SUM(quantity) as qty, SUM(quantity_reserved) as reserved FROM warehouse_inventory WHERE product_sku = $1`,
        [sku]
      );
      const newTotal = Math.max(0, parseInt(totalResult.rows[0]?.qty ?? '0') - parseInt(totalResult.rows[0]?.reserved ?? '0'));
      const result = await syncSkuToMedusa(sku, newTotal);
      if (!result.ok) syncErrors.push(`${sku}: ${result.error}`);
    }

    const medusa_sync = await fulfillPickListInMedusa(pickListId);
    res.json({
      success: true,
      dispatched: itemCount,
      skus_synced: syncSkus.length - syncErrors.length,
      sync_errors: syncErrors.length > 0 ? syncErrors : undefined,
      short_skus: shortfalls.length > 0 ? shortfalls : undefined,
      medusa_sync,
    });
  } catch (error) {
    console.error('Pick list dispatch Medusa sync error:', error);
    const medusa_sync = pickList.is_return ? { ok: true, skipped: true } : await fulfillPickListInMedusa(pickListId);
    res.json({
      success: true,
      dispatched: itemCount,
      sync_errors: pickList.is_return ? undefined : ['Medusa stock sync failed - run a stock sync'],
      short_skus: shortfalls.length > 0 ? shortfalls : undefined,
      medusa_sync,
    });
  }
});

/**
 * POST /api/pick-lists/:pickListId/archive
 * Archive a pick list and all its items (soft delete — data retained forever)
 * 
 * Sets is_archived=true, archived_at=NOW() on pick list and all items
 * Pick list becomes hidden from active views but remains in database
 * 
 * Response: { success: true, archived_pick_list_id, archived_item_count }
 */
router.post('/:pickListId/archive', authMiddleware, requirePermission('manage_operations'), async (req: Request, res: Response) => {
  try {
    const { pickListId } = req.params;
    
    // Get pick list
    const existing = await query(
      `SELECT id, is_archived FROM pick_lists WHERE id = $1`,
      [pickListId]
    );
    if (!existing.rows[0]) return res.status(404).json({ error: 'Pick list not found' });
    
    const pickList = existing.rows[0];
    if (pickList.is_archived) {
      return res.status(400).json({ error: 'Pick list is already archived' });
    }
    
    // Archive the pick list
    await query(
      `UPDATE pick_lists
       SET is_archived = true, archived_at = NOW(), updated_at = NOW()
       WHERE id = $1`,
      [pickListId]
    );
    
    // Archive all related items (cascade)
    const itemsResult = await query(
      `UPDATE pick_list_items
       SET is_archived = true, archived_at = NOW(), updated_at = NOW()
       WHERE pick_list_id = $1
       RETURNING id`,
      [pickListId]
    );
    
    console.log(`✓ Archived pick list ${pickListId} with ${itemsResult.rows.length} items`);
    scheduleAllocationRun(`pick list ${pickListId} archived`);
    res.json({
      success: true,
      archived_pick_list_id: pickListId,
      archived_item_count: itemsResult.rows.length,
    });
  } catch (error) {
    console.error('Archive error:', error);
    res.status(500).json({ error: 'Failed to archive pick list' });
  }
});

/**
 * POST /api/pick-lists/:pickListId/restore
 * Restore an archived pick list and all its items back to PENDING status
 * 
 * Sets is_archived=false, archived_at=NULL, status=PENDING on pick list and items
 * Items retain their existing quantity_picked values
 * 
 * Response: { success: true, restored_pick_list_id, restored_item_count }
 */
router.post('/:pickListId/restore', authMiddleware, requirePermission('manage_operations'), async (req: Request, res: Response) => {
  try {
    const { pickListId } = req.params;
    
    // Get archived pick list
    const existing = await query(
      `SELECT id, is_archived FROM pick_lists WHERE id = $1`,
      [pickListId]
    );
    if (!existing.rows[0]) return res.status(404).json({ error: 'Pick list not found' });
    
    const pickList = existing.rows[0];
    if (!pickList.is_archived) {
      return res.status(400).json({ error: 'Pick list is not archived' });
    }
    
    // Restore the pick list
    await query(
      `UPDATE pick_lists
       SET is_archived = false, archived_at = NULL, status = 'PENDING', updated_at = NOW()
       WHERE id = $1`,
      [pickListId]
    );
    
    // Restore all related items to PENDING (cascade)
    const itemsResult = await query(
      `UPDATE pick_list_items
       SET is_archived = false, archived_at = NULL, status = 'PENDING', updated_at = NOW()
       WHERE pick_list_id = $1
       RETURNING id`,
      [pickListId]
    );
    
    console.log(`✓ Restored pick list ${pickListId} with ${itemsResult.rows.length} items`);
    scheduleAllocationRun(`pick list ${pickListId} restored`);
    res.json({
      success: true,
      restored_pick_list_id: pickListId,
      restored_item_count: itemsResult.rows.length,
    });
  } catch (error) {
    console.error('Restore error:', error);
    res.status(500).json({ error: 'Failed to restore pick list' });
  }
});

/**
 * DELETE /api/pick-lists/:pickListId
 * Permanently delete a pick list (admin only, requires confirm=PERMANENT_DELETE parameter)
 * 
 * Warning: This is irreversible and removes all data including archived history
 * Use POST /archive for soft delete (recommended)
 * 
 * Query params:
 *   confirm=PERMANENT_DELETE  required to proceed
 * 
 * Response: { success: true, message: "Pick list permanently deleted" }
 */
router.delete('/:pickListId', authMiddleware, requirePermission('manage_operations'), async (req: Request, res: Response) => {
  try {
    const { pickListId } = req.params;
    const { confirm } = req.query;
    
    // Require explicit confirmation parameter
    if (confirm !== 'PERMANENT_DELETE') {
      return res.status(400).json({
        error: 'Permanent deletion requires ?confirm=PERMANENT_DELETE parameter',
        hint: 'Use POST /archive for soft delete (recommended) or provide confirm parameter for permanent deletion',
      });
    }
    
    const existing = await query(
      `SELECT id, medusa_order_id, pick_list_number FROM pick_lists WHERE id = $1`,
      [pickListId]
    );
    if (!existing.rows[0]) return res.status(404).json({ error: 'Pick list not found' });

    // Remember the order so the Medusa catch-up doesn't bring it back (children are keyed `<order_id>-BO...`)
    await query(
      `INSERT INTO suppressed_orders (medusa_order_id, pick_list_number, deleted_by)
       VALUES (split_part($1::text, '-', 1), $2, $3) ON CONFLICT (medusa_order_id) DO NOTHING`,
      [existing.rows[0].medusa_order_id, existing.rows[0].pick_list_number, (req as any).user?.email ?? null]
    );
    
    // Cascade delete all associated items (pick_list_items has ON DELETE CASCADE)
    // then delete the pick list
    await query(`DELETE FROM pick_lists WHERE id = $1`, [pickListId]);
    
    console.log(`✓ Permanently deleted pick list ${pickListId}`);
    scheduleAllocationRun(`pick list ${existing.rows[0].pick_list_number} permanently deleted`);
    res.json({ success: true, message: 'Pick list permanently deleted' });
  } catch (error) {
    console.error('Permanent delete error:', error);
    res.status(500).json({ error: 'Failed to permanently delete pick list' });
  }
});

/**
 * POST /api/pick-lists/:pickListId/sync-to-medusa
 *
 * Create a fulfillment in Medusa for this pick list.
 * 
 * Requirements:
 *   - Pick list status must be PACKED (items picked, packed, label printed)
 *   - All line items must have medusa_order_line_item_id stored
 *   - Calls Medusa POST /admin/orders/{order_id}/fulfillments
 *
 * Response: { success: true, medusa_fulfillment_id: "ful_..." }
 */
router.post('/:pickListId/sync-to-medusa', authMiddleware, requirePermission('manage_operations'), async (req: Request, res: Response) => {
  try {
    const { pickListId } = req.params;
    const { medusaPost } = await import('../../lib/medusa-client.js');

    // Get pick list
    const plResult = await query(
      `SELECT id, medusa_order_id, status, is_return FROM pick_lists WHERE id = $1`,
      [pickListId]
    );

    if (!plResult.rows[0]) return res.status(404).json({ error: 'Pick list not found' });

    const pickList = plResult.rows[0];
    if (pickList.is_return) return res.status(409).json({ error: 'A return is not sent to the shop. Update Medusa by hand.' });
    if (pickList.status !== 'PACKED' && pickList.status !== 'LABEL_PRINTED') {
      return res.status(400).json({ error: `Pick list must be PACKED or LABEL_PRINTED, currently ${pickList.status}` });
    }

    // Get all items with their line item IDs
    const itemsResult = await query(
      `SELECT id, medusa_order_line_item_id, quantity_picked, product_sku
       FROM pick_list_items
       WHERE pick_list_id = $1 AND medusa_order_line_item_id IS NOT NULL
       ORDER BY line_number`,
      [pickListId]
    );

    if (itemsResult.rows.length === 0) {
      return res.status(400).json({ error: 'No items with Medusa line item IDs found' });
    }

    // Build fulfillment payload for Medusa
    const fulfillmentItems = itemsResult.rows.map((row: any) => ({
      id: row.medusa_order_line_item_id,
      quantity: row.quantity_picked || 1,
    }));

    // Call Medusa API to create fulfillment
    const fulfillmentResponse = await medusaPost(
      `/admin/orders/${pickList.medusa_order_id}/fulfillments`,
      { items: fulfillmentItems }
    );

    const fulfillmentId = fulfillmentResponse.fulfillment?.id;
    if (!fulfillmentId) {
      throw new Error(`No fulfillment ID in Medusa response: ${JSON.stringify(fulfillmentResponse)}`);
    }

    // Store fulfillment ID in pick_lists for later shipment sync
    await query(
      `UPDATE pick_lists
       SET medusa_fulfillment_id = $1, updated_at = NOW()
       WHERE id = $2`,
      [fulfillmentId, pickListId]
    );

    console.log(`✓ Fulfillment ${fulfillmentId} created for order ${pickList.medusa_order_id}`);
    res.json({ success: true, medusa_fulfillment_id: fulfillmentId });
  } catch (error: any) {
    console.error('Fulfillment sync error:', error);
    res.status(500).json({ error: error.message || 'Failed to sync to Medusa' });
  }
});

/**
 * POST /api/pick-lists/:pickListId/shipment-to-medusa
 *
 * Create shipment tracking in Medusa for a fulfillment.
 *
 * Requirements:
 *   - Pick list must have been synced (medusa_fulfillment_id must exist)
 *   - Requires tracking_number in request body or from pick_lists.selected_courier_code
 *   - Calls Medusa POST /admin/fulfillments/{fulfillment_id}/shipment
 *
 * Body: { tracking_number?: "..." }
 * Response: { success: true, shipment_tracking_id: "..." }
 */
router.post('/:pickListId/shipment-to-medusa', authMiddleware, requirePermission('manage_operations'), async (req: Request, res: Response) => {
  try {
    const { pickListId } = req.params;
    const { tracking_number } = req.body;
    const { medusaPost } = await import('../../lib/medusa-client.js');

    // Get pick list
    const plResult = await query(
      `SELECT id, medusa_fulfillment_id, status, is_return FROM pick_lists WHERE id = $1`,
      [pickListId]
    );

    if (!plResult.rows[0]) return res.status(404).json({ error: 'Pick list not found' });

    const pickList = plResult.rows[0];
    if (pickList.is_return) return res.status(409).json({ error: 'A return is not sent to the shop. Update Medusa by hand.' });
    if (!pickList.medusa_fulfillment_id) {
      return res.status(400).json({ error: 'Pick list has not been synced to Medusa yet. Call /sync-to-medusa first.' });
    }

    // Call Medusa API to create shipment
    const shipmentResponse = await medusaPost(
      `/admin/fulfillments/${pickList.medusa_fulfillment_id}/shipment`,
      tracking_number ? { tracking_numbers: [tracking_number] } : {}
    );

    // Update pick list status to DISPATCHED
    await query(
      `UPDATE pick_lists SET status = 'DISPATCHED', dispatched_at = NOW(), updated_at = NOW() WHERE id = $1`,
      [pickListId]
    );
    await consumeBoxesForShipments({ query }, [pickListId], toUuidOrNull((req as AuthRequest).user?.id));

    console.log(`✓ Shipment created for fulfillment ${pickList.medusa_fulfillment_id} with tracking ${tracking_number || '(none)'}`);
    res.json({ success: true, shipment_tracking_id: shipmentResponse.shipment?.id });
  } catch (error: any) {
    console.error('Shipment sync error:', error);
    res.status(500).json({ error: error.message || 'Failed to sync shipment to Medusa' });
  }
});

export default router;
