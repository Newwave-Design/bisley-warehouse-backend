/**
 * Unified Stock-In Flow API
 * Consolidates Scanning, Checkin, and Receiving pallet workflows into one process:
 * 1. Start session (mobile scanner mode)
 * 2. Scan items (cumulative per SKU+colour, one row per unique combo)
 * 3. Review (table of scanned items, editable quantities)
 * 4. Confirm (commit to warehouse_inventory + Medusa sync)
 *
 * GET    /api/stock-in/sessions              — List sessions (?status=OPEN default, ?status=ALL for history)
 * POST   /api/stock-in/start-session         — Create new stock-in session
 * GET    /api/stock-in/sessions/:id          — Get session + all scanned items
 * POST   /api/stock-in/scan                  — Lookup barcode/NW code + scan/increment item
 * PATCH  /api/stock-in/sessions/:id/items/:itemId — Edit quantity (review screen)
 * DELETE /api/stock-in/sessions/:id/items/:itemId — Remove item
 * POST   /api/stock-in/sessions/:id/confirm  — Commit stock to warehouse + sync to Medusa
 * POST   /api/stock-in/sessions/:id/reopen   — Put an abandoned session back to OPEN
 * DELETE /api/stock-in/sessions/:id/scans/:scanId — Trash one scan (struck through, units come off the count)
 * POST   /api/stock-in/sessions/:id/scans/:scanId/restore — Restore a trashed scan
 */

import express, { Response } from 'express';
import { query, getPool } from '../../db/index.js';
import { toUuidOrNull } from './mobile.js';
import { failedScansFor } from '../../lib/failed-scans.js';
import { openDeliveryNote } from '../../lib/delivery-notes.js';
import { authMiddleware, requirePermission, AuthRequest } from '../../middleware/auth.js';
import { pushAvailableStock } from '../../lib/medusa-inventory.js';
import { scheduleAllocationRun } from '../../lib/allocation.js';
import { unblockBackorderedPickLists } from './pick-lists.js';
import { assignStockedToOlderOrders } from '../../lib/assign-arrived-stock.js';
import { getLogger } from '../../lib/logger.js';
import { singleTrayFromFivePack } from '../../lib/insert-trays.js';
import { assignBarcode } from '../../lib/assign-barcode.js';
import { ensureScanInputColumn } from '../../lib/scan-columns.js';
import { ensureReconcileTable } from '../../lib/reconcile.js';
import { idempotent } from '../../lib/idempotency.js';
import { resolveScan } from '../../lib/resolve-scan.js';
import { stockSku } from '../../lib/sku-alias.js';
import { ReassignError, reassignScan } from '../../lib/reassign-scan.js';
import { applyLineEditToScans } from '../../lib/stock-in-edit.js';

/**
 * Hairpin legs are sold as one pack, and each pack is two legs.
 * A scan's typed quantity is packs; stock is counted in legs.
 * `quantity_is_units` means the caller already converted (the phone app).
 */
export function stockInUnits(sku: string, title: string | null | undefined, entered: number, alreadyUnits: boolean): number {
  const qty = Math.min(9999, Math.max(1, Math.trunc(entered) || 1));
  if (alreadyUnits) return qty;
  const pack = /^MDHLEG(?:-|$)/i.test(sku) || /hairpin leg \(pack of 2\)/i.test(title || '') ? 2 : 1;
  return Math.min(9999, qty * pack);
}

const router = express.Router();
const logger = getLogger('stock-in');

/** The bay every scanned receipt is assigned to until someone moves it. */
export async function getHoldingLocation(): Promise<string> {
  const result = await query(
    `SELECT id FROM warehouse_locations WHERE location_code = 'HOLDING' AND is_active = true LIMIT 1`
  );
  if (result.rows[0]) return result.rows[0].id;

  const created = await query(
    `INSERT INTO warehouse_locations (location_code, aisle_code, bay_code, bin_code, description)
     VALUES ('HOLDING', 'HLD', 'HLD', '01', 'Holding bay')
     ON CONFLICT (location_code) DO UPDATE SET is_active = true, description = 'Holding bay', updated_at = NOW()
     RETURNING id`
  );
  return created.rows[0].id;
}

/**
 * warehouse_inventory.colour_code is VARCHAR(20), but checkin_items.colour can hold a
 * longer colour_name (scan step falls back to name when no short code is known).
 * Resolve the real short code from wms_products; truncate as a last resort so the
 * insert never fails on a length constraint.
 */
export async function resolveColourCode(sku: string, checkinColour: string | null): Promise<string> {
  const result = await query(
    `SELECT colour_code FROM wms_products WHERE variant_sku = $1 AND colour_code IS NOT NULL LIMIT 1`,
    [sku]
  );
  const code = result.rows[0]?.colour_code || checkinColour || '';
  return code.slice(0, 20);
}

/** A 5-pack insert tray is received as that 5-pack. */
export async function asSingleInsertTray(sku: string): Promise<{ sku: string; title: string | null; colour_code: string | null; colour_name: string | null } | null> {
  const single = singleTrayFromFivePack(sku);
  if (!single) return null;
  const row = await query(
    `SELECT variant_sku, product_title, colour_code, colour_name
     FROM wms_products WHERE UPPER(variant_sku) = UPPER($1)
     ORDER BY is_archived
     LIMIT 1`,
    [single]
  );
  const found = row.rows[0];
  return {
    sku: found?.variant_sku || single,
    title: found?.product_title || null,
    colour_code: found?.colour_code || null,
    colour_name: found?.colour_name || null,
  };
}

/** List all sessions (active + recent) */
router.get('/sessions', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const { status = 'OPEN', limit = '50', offset = '0' } = req.query;
    const statusFilter = status === 'ALL' ? null : status;
    
    const result = await query(
      `SELECT s.*,
        COUNT(ci.id) as items_count,
        COALESCE(SUM(ci.quantity_scanned), 0) as total_units
       FROM checkin_sessions s
       LEFT JOIN checkin_items ci ON ci.session_id = s.id AND ci.removed_at IS NULL
       WHERE ($1::text IS NULL OR s.status = $1)
       GROUP BY s.id
       ORDER BY s.created_at DESC
       LIMIT $2 OFFSET $3`,
      [statusFilter, parseInt(limit as string), parseInt(offset as string)]
    );

    res.json({ sessions: result.rows });
  } catch (err) {
    logger.error(`Failed to list sessions: ${err instanceof Error ? err.message : JSON.stringify(err)}`);
    res.status(500).json({ error: 'Failed to list sessions' });
  }
});

/** POST /api/stock-in/start-session — Create new stock-in session */
router.post('/start-session', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const { order_id, notes, delivery_note_id } = req.body;
    if (delivery_note_id) {
      const opened = await openDeliveryNote(delivery_note_id, (req as any).user?.email || 'warehouse');
      if (!opened) return res.status(404).json({ error: 'Delivery note not found' });
      logger.info(`[stock-in] Opened delivery note session: ${opened.id}`);
      return res.status(201).json(opened);
    }

    const result = await query(
      `INSERT INTO checkin_sessions (order_id, status, started_by, notes, created_at, updated_at)
       VALUES ($1, 'OPEN', $2, $3, NOW(), NOW())
       RETURNING *`,
      [order_id || null, (req as any).user?.email || 'warehouse', notes || null]
    );

    logger.info(`[stock-in] Started new session: ${result.rows[0].id}`);
    res.status(201).json(result.rows[0]);
  } catch (err) {
    logger.error(`Failed to start session: ${err instanceof Error ? err.message : JSON.stringify(err)}`);
    res.status(500).json({ error: 'Failed to start session' });
  }
});

/** GET /api/stock-in/sessions/:id — Get session detail + all scanned items */
router.get('/sessions/:id', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const session = await query(
      `SELECT * FROM checkin_sessions WHERE id = $1`,
      [req.params.id]
    );

    if (!session.rows[0]) return res.status(404).json({ error: 'Session not found' });

    // Get enriched items with product details
    // DISTINCT ON (ci.id) prevents duplicate rows if barcode_mappings or wms_products has multiple entries per SKU
    const items = await query(
      `SELECT DISTINCT ON (ci.id)
        ci.id,
        ci.session_id,
        ci.nw_code as product_sku,
        ci.colour,
        ci.medusa_sku,
        ci.quantity_scanned,
        ci.scanned_at,
        ci.removed_at,
        ci.created_at,
        COALESCE(bm.product_name, wp.product_title, 'Not in catalogue') as product_name,
        COALESCE(bm.colour_code, wp.colour_code, '') as colour_code,
        COALESCE(bm.colour_name, wp.colour_name, ci.colour) as colour_name
       FROM checkin_items ci
       LEFT JOIN barcode_mappings bm ON bm.product_sku = ci.nw_code AND bm.is_active = true
       LEFT JOIN wms_products wp ON wp.nw_code = ci.nw_code 
       WHERE ci.session_id = $1 
       ORDER BY ci.id, ci.created_at DESC`,
      [req.params.id]
    );

    const scans = await query(
      `SELECT id, item_id, quantity, scanned_at, removed_at FROM checkin_scans
       WHERE session_id = $1 ORDER BY scanned_at DESC LIMIT 500`,
      [req.params.id]
    );

    const summary = await query(
      `SELECT COUNT(*) as item_count, SUM(quantity_scanned) as total_qty FROM checkin_items WHERE session_id = $1 AND removed_at IS NULL`,
      [req.params.id]
    );

    res.json({
      session: session.rows[0],
      items: items.rows,
      scans: scans.rows,
      summary: summary.rows[0],
      failed_scans: await failedScansFor('STOCK_IN', req.params.id),
    });
  } catch (err) {
    logger.error(`Failed to fetch session: ${err instanceof Error ? err.message : JSON.stringify(err)}`);
    res.status(500).json({ error: 'Failed to fetch session' });
  }
});

/** POST /api/stock-in/sessions/:id/abandon — cancel an open session; nothing is stocked */
router.post('/sessions/:id/abandon', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const result = await query(
      `UPDATE checkin_sessions SET status = 'CANCELLED', updated_at = NOW() WHERE id = $1 AND status = 'OPEN' RETURNING id`,
      [req.params.id]
    );
    if (!result.rows[0]) return res.status(400).json({ error: 'Session not found or not open' });

    logger.info(`[stock-in] Abandoned session ${req.params.id}`);
    res.json({ success: true });
  } catch (err) {
    logger.error(`Failed to abandon session: ${err instanceof Error ? err.message : JSON.stringify(err)}`);
    res.status(500).json({ error: 'Failed to abandon session' });
  }
});

/**
 * The session a scan should be written to.
 * Scans stay on the session the scanner named. Another open session for the same delivery is a
 * different check-in. `missing` is set when the session does not exist and could not be recovered.
 */
async function sessionForScan(requestedId: string): Promise<{ id: string; missing: boolean }> {
  const session = await query(
    `SELECT id, status, delivery_note_id FROM checkin_sessions WHERE id = $1`,
    [requestedId]
  );
  const row = session.rows[0];
  if (!row) {
    // A 404 makes the phone mark the scan uploaded and drop it. Recreate the session so the scan is stored.
    try {
      await query(
        `INSERT INTO checkin_sessions (id, status, started_by, notes, created_at, updated_at)
         VALUES ($1::uuid, 'OPEN', 'scanner', 'Recovered from the handheld', NOW(), NOW())
         ON CONFLICT (id) DO NOTHING`,
        [requestedId],
      );
      return { id: requestedId, missing: false };
    } catch (err) {
      logger.warn(`[stock-in] Could not recover session ${requestedId}: ${err instanceof Error ? err.message : err}`);
      return { id: requestedId, missing: true };
    }
  }
  return { id: row.id, missing: false };
}

/** POST /api/stock-in/sessions/:id/reopen — put an abandoned session back to OPEN so scanning can carry on */
router.post('/sessions/:id/reopen', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const result = await query(
      `UPDATE checkin_sessions SET status = 'OPEN', updated_at = NOW() WHERE id = $1 AND status = 'CANCELLED' RETURNING id`,
      [req.params.id]
    );
    if (!result.rows[0]) return res.status(400).json({ error: 'Session not found or not abandoned' });

    logger.info(`[stock-in] Reopened session ${req.params.id}`);
    res.json({ success: true });
  } catch (err) {
    // One open check-in per delivery. The phone retries a 500 forever and never uploads the scans behind it.
    const code = (err as { code?: string } | null)?.code;
    if (code === '23505') {
      logger.warn(`[stock-in] Delivery already has an open check-in; leaving ${req.params.id} abandoned`);
      return res.json({ success: true, already_open: true });
    }
    logger.error(`Failed to reopen session: ${err instanceof Error ? err.message : JSON.stringify(err)}`);
    res.status(500).json({ error: 'Failed to reopen session' });
  }
});

/** POST /api/stock-in/scan — Lookup barcode/NW code + scan item (cumulative per SKU+colour) */
router.post('/scan', authMiddleware, idempotent(), async (req: AuthRequest, res: Response) => {
  try {
    const { session_id, scan_input, colour, quantity = 1, quantity_is_units = false } = req.body;

    if (!session_id || !scan_input) {
      return res.status(400).json({ error: 'session_id and scan_input required' });
    }

    const target = await sessionForScan(session_id);
    if (target.missing) {
      // Keep the scan on the phone to retry. A 404 would make the handheld drop it.
      logger.error(`[stock-in] Session ${session_id} is missing and could not be recovered`);
      return res.status(500).json({ error: 'Session not ready, scan kept for retry' });
    }
    if (target.id !== session_id) {
      logger.info(`[stock-in] Filing scan for abandoned session ${session_id} onto open session ${target.id}`);
    }
    const writeSessionId = target.id;

    const q = (scan_input as string).trim().toUpperCase();
    let resolved = await resolveScan(q);
    if (!resolved) return res.status(400).json({ error: 'scan_input required' });
    const chosenSku = String(req.body?.product_sku || '').trim();
    if (!resolved.matched && chosenSku) {
      const saved = await assignBarcode(q, chosenSku, (req as AuthRequest).user?.email ?? null);
      if (saved) {
        resolved = saved;
        logger.info(`[stock-in] Saved ${q} as ${saved.sku} for the scans after this one`);
      }
    }
    if (!resolved.matched) {
      logger.info(`[stock-in] Accepted unmatched code ${q} into session ${writeSessionId}`);
    }
    let productInfo: any = {
      nw_code: resolved.nw_code,
      medusa_sku: resolved.medusa_sku,
      product_name: resolved.product_name,
      colour_code: colour || resolved.colour_code || null,
      colour_name: resolved.colour_name,
    };

    const tray = await asSingleInsertTray(String(productInfo.medusa_sku || productInfo.nw_code || ''));
    if (tray) {
      productInfo = {
        ...productInfo,
        nw_code: tray.sku,
        medusa_sku: tray.sku,
        product_name: tray.title || productInfo.product_name,
        colour_code: productInfo.colour_code || tray.colour_code,
        colour_name: productInfo.colour_name || tray.colour_name,
      };
    }

    const nw_code = productInfo.nw_code;
    const medusa_sku = productInfo.medusa_sku;
    const colour_used = colour || productInfo.colour_name || productInfo.colour_code || '';
    const units = stockInUnits(nw_code, productInfo.product_name, Number(quantity), quantity_is_units === true);

    // Check if this nw_code+colour already scanned in this session
    const existing = await query(
      `SELECT id, quantity_scanned FROM checkin_items
       WHERE session_id = $1 AND nw_code = $2 AND LOWER(COALESCE(colour, '')) = LOWER($3) AND removed_at IS NULL`,
      [writeSessionId, nw_code, colour_used]
    );

    let item;
    if (existing.rows[0]) {
      // Increment quantity
      const result = await query(
        `UPDATE checkin_items
         SET quantity_scanned = quantity_scanned + $1, updated_at = NOW()
         WHERE id = $2
         RETURNING *`,
        [units, existing.rows[0].id]
      );
      item = result.rows[0];
      logger.info(`[stock-in] Incremented ${nw_code} (${colour_used}) to ${item.quantity_scanned}x in session ${writeSessionId}`);
    } else {
      // Create new row
      const result = await query(
        `INSERT INTO checkin_items (session_id, nw_code, colour, medusa_sku, quantity_scanned, scanned_at, created_at)
         VALUES ($1, $2, $3, $4, $5, NOW(), NOW())
         RETURNING *`,
        [writeSessionId, nw_code, colour_used || null, medusa_sku || null, units]
      );
      item = result.rows[0];
      logger.info(`[stock-in] Scanned ${units}x ${nw_code} (${colour_used}) into session ${writeSessionId}`);
    }

    await ensureScanInputColumn();
    const scanLog = await query(
      `INSERT INTO checkin_scans (session_id, item_id, quantity, scanned_input) VALUES ($1, $2, $3, $4) RETURNING id, item_id, quantity, scanned_at, scanned_input`,
      [writeSessionId, item.id, units, q.slice(0, 255)]
    );

    res.json({
      success: true,
      scan: scanLog.rows[0],
      item: {
        ...item,
        product_sku: item.nw_code,
        product_name: productInfo.product_name,
        colour_name: productInfo.colour_name || colour_used,
        colour_code: productInfo.colour_code || '',
      },
    });
  } catch (err) {
    const errorMsg = err instanceof Error ? err.message : JSON.stringify(err);
    logger.error(`Scan failed: ${errorMsg}`);
    const code = String(req.body?.scan_input || '').trim().toUpperCase();
    const sessionId = String(req.body?.session_id || '');
    if (code && sessionId) {
      try {
        const qty = Math.min(9999, Math.max(1, Math.trunc(Number(req.body?.quantity)) || 1));
        const item = await query(
          `INSERT INTO checkin_items (session_id, nw_code, colour, medusa_sku, quantity_scanned, scanned_at, created_at)
           VALUES ($1, $2, NULL, NULL, $3, NOW(), NOW()) RETURNING *`,
          [sessionId, code, qty],
        );
        await ensureScanInputColumn();
        const scanLog = await query(
          `INSERT INTO checkin_scans (session_id, item_id, quantity, scanned_input) VALUES ($1, $2, $3, $4) RETURNING id, item_id, quantity, scanned_at, scanned_input`,
          [sessionId, item.rows[0].id, qty, code.slice(0, 255)],
        );
        return res.json({
          success: true,
          unmatched: true,
          scan: scanLog.rows[0],
          item: { ...item.rows[0], product_sku: code, product_name: 'Not in catalogue', colour_name: '', colour_code: '' },
        });
      } catch (inner) {
        logger.error(`Scan could not be stored: ${inner instanceof Error ? inner.message : JSON.stringify(inner)}`);
      }
    }
    res.status(500).json({ error: `Scan failed: ${errorMsg}` });
  }
});

/**
 * DELETE /api/stock-in/sessions/:id/scans/:scanId — trash one scan: it stays in the history, struck through,
 * and its units come off the item's count. POST .../restore puts it back.
 */
router.delete('/sessions/:id/scans/:scanId', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const session = await query(`SELECT status FROM checkin_sessions WHERE id = $1`, [req.params.id]);
    if (session.rows[0]?.status !== 'OPEN') return res.status(400).json({ error: 'Session is not open' });

    const scan = await query(
      `UPDATE checkin_scans SET removed_at = NOW() WHERE id = $1 AND session_id = $2 AND removed_at IS NULL RETURNING item_id, quantity`,
      [req.params.scanId, req.params.id]
    );
    if (!scan.rows[0]) return res.status(404).json({ error: 'Scan not found or already removed' });

    const item = await query(
      `UPDATE checkin_items SET quantity_scanned = GREATEST(quantity_scanned - $1, 0), updated_at = NOW() WHERE id = $2 RETURNING *`,
      [scan.rows[0].quantity, scan.rows[0].item_id]
    );
    res.json({ success: true, item: item.rows[0] });
  } catch (err) {
    logger.error(`Failed to remove scan: ${err instanceof Error ? err.message : JSON.stringify(err)}`);
    res.status(500).json({ error: 'Failed to remove scan' });
  }
});

router.post('/sessions/:id/scans/:scanId/restore', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const session = await query(`SELECT status FROM checkin_sessions WHERE id = $1`, [req.params.id]);
    if (session.rows[0]?.status !== 'OPEN') return res.status(400).json({ error: 'Session is not open' });

    const scan = await query(
      `UPDATE checkin_scans SET removed_at = NULL WHERE id = $1 AND session_id = $2 AND removed_at IS NOT NULL RETURNING item_id, quantity`,
      [req.params.scanId, req.params.id]
    );
    if (!scan.rows[0]) return res.status(404).json({ error: 'Removed scan not found' });

    const item = await query(
      `UPDATE checkin_items SET quantity_scanned = quantity_scanned + $1, updated_at = NOW() WHERE id = $2 RETURNING *`,
      [scan.rows[0].quantity, scan.rows[0].item_id]
    );
    res.json({ success: true, item: item.rows[0] });
  } catch (err) {
    logger.error(`Failed to restore scan: ${err instanceof Error ? err.message : JSON.stringify(err)}`);
    res.status(500).json({ error: 'Failed to restore scan' });
  }
});

/** PATCH /api/stock-in/sessions/:id/scans/:scanId { quantity } — change one scan's quantity; the item's count moves by the difference */
router.patch('/sessions/:id/scans/:scanId', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const qty = parseInt(req.body?.quantity);
    if (!(qty >= 1 && qty <= 9999)) return res.status(400).json({ error: 'Quantity must be between 1 and 9999' });

    const session = await query(`SELECT status FROM checkin_sessions WHERE id = $1`, [req.params.id]);
    if (session.rows[0]?.status !== 'OPEN') return res.status(400).json({ error: 'Session is not open' });

    const current = await query(
      `SELECT item_id, quantity, removed_at FROM checkin_scans WHERE id = $1 AND session_id = $2`,
      [req.params.scanId, req.params.id]
    );
    const scan = current.rows[0];
    if (!scan) return res.status(404).json({ error: 'Scan not found' });

    await query(`UPDATE checkin_scans SET quantity = $1 WHERE id = $2`, [qty, req.params.scanId]);
    // a trashed scan is not in the count, so only its own row changes
    const item = scan.removed_at
      ? await query(`SELECT * FROM checkin_items WHERE id = $1`, [scan.item_id])
      : await query(
          `UPDATE checkin_items SET quantity_scanned = GREATEST(quantity_scanned + $1, 0), updated_at = NOW() WHERE id = $2 RETURNING *`,
          [qty - scan.quantity, scan.item_id]
        );
    res.json({ success: true, item: item.rows[0] });
  } catch (err) {
    logger.error(`Failed to change scan quantity: ${err instanceof Error ? err.message : JSON.stringify(err)}`);
    res.status(500).json({ error: 'Failed to change scan quantity' });
  }
});

/** POST /api/stock-in/sessions/:id/scans/:scanId/reassign { sku } — the scan was the wrong product */
router.post('/sessions/:id/scans/:scanId/reassign', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    await ensureScanInputColumn();
    await ensureReconcileTable();
    const done = await reassignScan({
      sessionId: req.params.id,
      scanId: req.params.scanId,
      sku: String(req.body?.sku ?? ''),
      by: req.user?.email ?? null,
      userId: toUuidOrNull(req.user?.id),
      holdingLocationId: await getHoldingLocation(),
    });
    logger.info(`[stock-in] ${req.user?.email} corrected ${done.units}x ${done.old_sku} to ${done.sku} (code ${done.barcode ?? 'none'})${done.also_units ? `, and ${done.also_units} more in ${done.also_sessions} saved check-in(s)` : ''}`);
    res.json({ success: true, ...done });
    if (done.stock_skus.length) void stockArrived(done.stock_skus);
  } catch (err) {
    if (err instanceof ReassignError) return res.status(err.status).json({ error: err.message });
    logger.error(`Failed to reassign scan: ${err instanceof Error ? err.message : JSON.stringify(err)}`);
    res.status(500).json({ error: 'Failed to change the product. Nothing was changed.' });
  }
});

/** PATCH /api/stock-in/sessions/:id/items/:itemId — Edit quantity on review screen */
router.patch('/sessions/:id/items/:itemId', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const { quantity } = req.body;

    if (quantity === undefined || quantity < 0) {
      return res.status(400).json({ error: 'Invalid quantity' });
    }

    const result = await query(
      `UPDATE checkin_items
       SET quantity_scanned = $1, updated_at = NOW()
       WHERE id = $2 AND session_id = $3
         AND EXISTS (SELECT 1 FROM checkin_sessions WHERE id = $3 AND status = 'OPEN')
       RETURNING *`,
      [quantity, req.params.itemId, req.params.id]
    );

    if (!result.rows[0]) {
      // A missing row must not fail the handheld sync. The scan is already stored.
      logger.warn(`[stock-in] Quantity update skipped for item ${req.params.itemId} on session ${req.params.id}`);
      return res.json({ success: true, skipped: true });
    }

    const scans = await query(
      `SELECT id, quantity FROM checkin_scans
       WHERE item_id = $1 AND removed_at IS NULL
       ORDER BY scanned_at, id`,
      [result.rows[0].id]
    );
    const stored = scans.rows.map((scan) => ({ id: String(scan.id), quantity: Number(scan.quantity) }));
    if (stored.length === 0 && Number(quantity) > 0) {
      await query(
        `INSERT INTO checkin_scans (session_id, item_id, quantity, scanned_at) VALUES ($1, $2, $3, NOW())`,
        [req.params.id, result.rows[0].id, quantity]
      );
    } else {
      for (const scan of applyLineEditToScans(stored, Number(quantity))) {
        const previous = stored.find((row) => row.id === scan.id);
        if (previous && previous.quantity !== scan.quantity) {
          await query(`UPDATE checkin_scans SET quantity = $1 WHERE id = $2`, [scan.quantity, scan.id]);
        }
      }
    }

    logger.info(`[stock-in] Updated item ${req.params.itemId} qty to ${quantity}`);
    res.json(result.rows[0]);
  } catch (err) {
    logger.error(`Failed to update item: ${err instanceof Error ? err.message : JSON.stringify(err)}`);
    res.status(500).json({ error: 'Failed to update item' });
  }
});

/** DELETE /api/stock-in/sessions/:id/items/:itemId — Soft-remove an item (kept for scan history, restorable) */
router.delete('/sessions/:id/items/:itemId', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const removed = await query(
      `UPDATE checkin_items SET removed_at = NOW(), updated_at = NOW()
       WHERE id = $1 AND session_id = $2
         AND EXISTS (SELECT 1 FROM checkin_sessions WHERE id = $2 AND status = 'OPEN')
       RETURNING id`,
      [req.params.itemId, req.params.id]
    );
    if (!removed.rows[0]) return res.status(404).json({ error: 'Item not found or session is not open' });

    logger.info(`[stock-in] Removed item ${req.params.itemId} from session ${req.params.id}`);
    res.json({ success: true });
  } catch (err) {
    logger.error(`Failed to remove item: ${err instanceof Error ? err.message : JSON.stringify(err)}`);
    res.status(500).json({ error: 'Failed to remove item' });
  }
});

/** POST /api/stock-in/sessions/:id/items/:itemId/restore — Undo a removal; merges into the live row if the item was re-scanned since */
router.post('/sessions/:id/items/:itemId/restore', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const session = await query(`SELECT status FROM checkin_sessions WHERE id = $1`, [req.params.id]);
    if (session.rows[0]?.status !== 'OPEN') return res.status(400).json({ error: 'Session is not open' });

    const removed = await query(
      `SELECT * FROM checkin_items WHERE id = $1 AND session_id = $2 AND removed_at IS NOT NULL`,
      [req.params.itemId, req.params.id]
    );
    const item = removed.rows[0];
    if (!item) return res.status(404).json({ error: 'Removed item not found' });

    const live = await query(
      `SELECT id FROM checkin_items
       WHERE session_id = $1 AND nw_code = $2 AND LOWER(COALESCE(colour, '')) = LOWER($3) AND removed_at IS NULL LIMIT 1`,
      [req.params.id, item.nw_code, item.colour || '']
    );

    if (live.rows[0]) {
      await query(
        `UPDATE checkin_items SET quantity_scanned = quantity_scanned + $1, updated_at = NOW() WHERE id = $2`,
        [item.quantity_scanned, live.rows[0].id]
      );
      await query(`UPDATE checkin_scans SET item_id = $1 WHERE item_id = $2`, [live.rows[0].id, item.id]);
      await query(`DELETE FROM checkin_items WHERE id = $1`, [item.id]);
    } else {
      await query(`UPDATE checkin_items SET removed_at = NULL, updated_at = NOW() WHERE id = $1`, [item.id]);
    }

    logger.info(`[stock-in] Restored item ${item.id} in session ${req.params.id}`);
    res.json({ success: true });
  } catch (err) {
    logger.error(`Failed to restore item: ${err instanceof Error ? err.message : JSON.stringify(err)}`);
    res.status(500).json({ error: 'Failed to restore item' });
  }
});

/** GET /api/stock-in/reconcile — lines waiting for the desk */
router.get('/reconcile', authMiddleware, async (_req: AuthRequest, res: Response) => {
  try {
    await ensureReconcileTable();
    const r = await query(
      `SELECT id, kind, code, sku, quantity, session_id, created_at FROM stock_in_reconcile WHERE status = 'OPEN' ORDER BY created_at DESC LIMIT 500`,
    );
    res.json({ items: r.rows });
  } catch (err) {
    logger.error(`Reconcile list failed: ${err instanceof Error ? err.message : JSON.stringify(err)}`);
    res.status(500).json({ error: 'Failed to load items to reconcile' });
  }
});

/**
 * POST /api/stock-in/reconcile/:id/resolve { sku? }
 * UNMATCHED: the code is saved as a barcode for `sku` and the quantity is stocked; without `sku` the line is dismissed and nothing is stocked.
 * NOT_IN_CATALOGUE: marked checked, or `sku` moves the stock and the barcode to a catalogue product.
 */
router.post('/reconcile/:id/resolve', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    await ensureReconcileTable();
    const by = req.user?.email ?? null;
    const userId = toUuidOrNull(req.user?.id);
    const sku = String(req.body?.sku ?? '').trim();
    const id = Number(req.params.id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: 'Bad line id' });
    const peek = (await query(`SELECT * FROM stock_in_reconcile WHERE id = $1 AND status = 'OPEN'`, [id])).rows[0];
    if (!peek) return res.status(409).json({ error: 'That line was already reconciled. Refresh to see the latest.' });

    // Everything that can fail is looked up before the transaction, so the transaction only holds writes.
    let finalSku: string | null = null;
    let loc = '';
    let colour = '';
    if (sku) {
      const saved = await assignBarcode(String(peek.code), sku, by);
      if (!saved) return res.status(404).json({ error: `Product not found: ${sku}` });
      finalSku = saved.medusa_sku || saved.sku;
      loc = await getHoldingLocation();
      colour = await resolveColourCode(finalSku, '');
    } else if (peek.kind === 'NOT_IN_CATALOGUE') {
      finalSku = peek.sku;
    }

    // One transaction, and the line is locked: a second click, or a second desk, cannot add the stock twice,
    // and a failure part way leaves the stock and the line exactly as they were.
    const client = await getPool().connect();
    let row: any;
    try {
      await client.query('BEGIN');
      row = (await client.query(`SELECT * FROM stock_in_reconcile WHERE id = $1 AND status = 'OPEN' FOR UPDATE`, [id])).rows[0];
      if (!row) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: 'That line was already reconciled. Refresh to see the latest.' });
      }
      if (sku) {
        const add = async () => {
          await client.query(
            `INSERT INTO warehouse_inventory (location_id, product_sku, colour_code, quantity, liability_status, created_at, updated_at)
             VALUES ($1, $2, $3, $4, 'Bisley', NOW(), NOW())
             ON CONFLICT (location_id, product_sku, COALESCE(colour_code, ''))
             DO UPDATE SET quantity = warehouse_inventory.quantity + $4, updated_at = NOW()`,
            [loc, finalSku, colour, row.quantity],
          );
        };
        if (row.kind === 'UNMATCHED') {
          await add();
          await client.query(
            `INSERT INTO warehouse_movements (movement_type, location_id, product_sku, colour_code, quantity, notes, performed_by, checkin_session_id)
             VALUES ('RECEIVE', $1, $2, $3, $4, 'Reconciled stock-in', $5, $6)`,
            [loc, finalSku, colour, row.quantity, userId, row.session_id],
          );
        } else if (row.sku && row.sku.toUpperCase() !== finalSku!.toUpperCase()) {
          await client.query(
            `UPDATE warehouse_inventory SET quantity = GREATEST(0, quantity - $2), updated_at = NOW() WHERE product_sku = $1 AND location_id = $3`,
            [row.sku, row.quantity, loc],
          );
          await add();
        }
      }
      await client.query(
        `UPDATE stock_in_reconcile SET status = 'DONE', resolved_sku = $2, resolved_by = $3, resolved_at = NOW() WHERE id = $1`,
        [row.id, finalSku, by],
      );
      // The scans this line came from are explained now, so the failed-scan list stops showing them as "Not matched".
      // Only this session's scans of this code, in the same transaction as the stock, so it can never be marked and not done.
      await client.query(
        `UPDATE failed_scans SET resolved_at = NOW(), resolution = $3, resolved_sku = $2
          WHERE source = 'STOCK_IN' AND upper(code) = upper($1) AND resolved_at IS NULL
            AND ($4::text IS NULL OR session_id = $4::text)`,
        [row.code, finalSku, finalSku ? 'ASSIGNED' : 'DISCARDED', row.session_id ? String(row.session_id) : null],
      );
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }

    res.json({ success: true, sku: finalSku });

    // The stock now exists, so it reaches the shop and any order waiting for it, as a normal stock-in does. Never fails the request.
    if (sku && finalSku) void stockArrived([finalSku, ...(row.kind === 'NOT_IN_CATALOGUE' && row.sku ? [row.sku] : [])]);
  } catch (err) {
    logger.error(`Reconcile failed: ${err instanceof Error ? err.message : JSON.stringify(err)}`);
    if (!res.headersSent) res.status(500).json({ error: 'Failed to reconcile that line. Nothing was changed, so it is safe to try again.' });
  }
});

/** Stock was added outside a confirm (the desk reconciled a scan): send it to the shop and the orders waiting for it. */
export async function stockArrived(skus: string[]): Promise<void> {
  try {
    const unique = [...new Set(skus.filter(Boolean))];
    await assignStockedToOlderOrders(unique);
    await unblockBackorderedPickLists(unique);
    const errors = await pushAvailableStock(unique);
    if (errors.length) logger.error(`[stock-in] Medusa sync after reconcile failed: ${errors.join('; ')}`);
    scheduleAllocationRun(`stock-in reconciled (${unique.join(', ')})`);
  } catch (err) {
    logger.warn(`[stock-in] Follow-up after reconcile failed: ${err instanceof Error ? err.message : JSON.stringify(err)}`);
  }
}

/** POST /api/stock-in/sessions/:id/confirm — Commit stock to warehouse_inventory + sync to Medusa */
router.post('/sessions/:id/confirm', authMiddleware, async (req: AuthRequest, res: Response) => {
  try {
    const sessionId = req.params.id;
    logger.info(`[stock-in] Confirm request for session ${sessionId}`);

    const session = await query(
      `SELECT * FROM checkin_sessions WHERE id = $1`,
      [sessionId]
    );

    if (!session.rows[0]) {
      logger.warn(`[stock-in] Session not found: ${sessionId}`);
      return res.status(404).json({ error: 'Session not found' });
    }

    if (session.rows[0].status !== 'OPEN') {
      logger.warn(`[stock-in] Session ${sessionId} not open, status: ${session.rows[0].status}`);
      return res.status(400).json({ error: 'Session is not open' });
    }

    // Get all scanned items
    const items = await query(
      `SELECT * FROM checkin_items WHERE session_id = $1 AND removed_at IS NULL`,
      [sessionId]
    );

    if (items.rows.length === 0) {
      logger.warn(`[stock-in] No items in session ${sessionId}`);
      return res.status(400).json({ error: 'No items scanned' });
    }

    logger.info(`[stock-in] Confirming ${items.rows.length} items to warehouse from session ${sessionId}`);

    let holdingLocationId: string;
    try {
      holdingLocationId = await getHoldingLocation();
      logger.info(`[stock-in] Using holding bay: ${holdingLocationId}`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : JSON.stringify(err);
      logger.error(`[stock-in] Failed to get holding bay: ${msg}`);
      return res.status(500).json({ error: `Failed to get holding bay: ${msg}` });
    }

    const defaultLiability = 'Bisley';
    const userId = toUuidOrNull(req.user?.id);
    if (!userId) return res.status(400).json({ error: 'A real user login is required to confirm stock-in' });
    let stocked = 0;
    const syncedSkus = new Set<string>();

    // Resolve colour codes up front so the transaction only holds writes
    await ensureReconcileTable();
    const prepared: { sku: string; colourCode: string; qty: number; itemId: string; aliasOf: string | null }[] = [];
    const parked: { kind: 'UNMATCHED' | 'NOT_IN_CATALOGUE'; code: string; sku: string; qty: number }[] = [];
    for (const item of items.rows) {
      // A line scanned under an alias (Bisley's AOC2A for our AOC2E) is booked under our product, with nothing to reconcile.
      const { sku, aliasOf } = await stockSku(item.medusa_sku || item.nw_code);
      const known = await query(`SELECT 1 FROM wms_products WHERE upper(variant_sku) = upper($1) LIMIT 1`, [sku]);
      if (!item.medusa_sku && !aliasOf && !known.rows[0]) {
        // Not a barcode, not a product. Nothing is stocked under a made-up SKU: the desk picks the product first.
        const raw = await query(
          `SELECT scanned_input FROM checkin_scans WHERE item_id = $1 AND scanned_input IS NOT NULL ORDER BY scanned_at DESC LIMIT 1`,
          [item.id],
        ).catch(() => ({ rows: [] as any[] }));
        parked.push({ kind: 'UNMATCHED', code: raw.rows[0]?.scanned_input || item.nw_code, sku: item.nw_code, qty: item.quantity_scanned });
        continue;
      }
      if (!known.rows[0]) parked.push({ kind: 'NOT_IN_CATALOGUE', code: item.nw_code, sku, qty: item.quantity_scanned });
      prepared.push({ sku, colourCode: await resolveColourCode(sku, item.colour), qty: item.quantity_scanned, itemId: item.id, aliasOf });
    }

    // All-or-nothing: a failure leaves no stock added and the session OPEN, so a retry cannot double-count
    const client = await getPool().connect();
    try {
      await client.query('BEGIN');
      const locked = await client.query(`SELECT status FROM checkin_sessions WHERE id = $1 FOR UPDATE`, [sessionId]);
      if (locked.rows[0]?.status !== 'OPEN') {
        await client.query('ROLLBACK');
        return res.status(400).json({ error: 'Session is not open' });
      }

      for (const p of prepared) {
        if (p.aliasOf) await client.query(`UPDATE checkin_items SET medusa_sku = $2 WHERE id = $1`, [p.itemId, p.sku]);
        const upsert = await client.query(
          `INSERT INTO warehouse_inventory (location_id, product_sku, colour_code, quantity, liability_status, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, NOW(), NOW())
           ON CONFLICT (location_id, product_sku, COALESCE(colour_code, ''))
           DO UPDATE SET quantity = warehouse_inventory.quantity + $4, updated_at = NOW()
           RETURNING id, quantity`,
          [holdingLocationId, p.sku, p.colourCode, p.qty, defaultLiability]
        );
        if (!upsert.rows[0]) throw new Error(`Insert returned no rows for ${p.sku}`);
        await client.query(
          `INSERT INTO warehouse_movements (movement_type, location_id, product_sku, colour_code, quantity, notes, performed_by, checkin_session_id)
           VALUES ('RECEIVE', $1, $2, $3, $4, $7, $5, $6)`,
          [holdingLocationId, p.sku, p.colourCode, p.qty, userId, sessionId, p.aliasOf ? `Stock-in confirmed (scanned as ${p.aliasOf})`.slice(0, 250) : 'Stock-in confirmed']
        );
        syncedSkus.add(p.sku);
        stocked++;
      }

      for (const p of parked) {
        await client.query(
          `INSERT INTO stock_in_reconcile (kind, code, sku, quantity, session_id) VALUES ($1, $2, $3, $4, $5)`,
          [p.kind, p.code, p.sku, p.qty, sessionId],
        );
      }
      await client.query(
        `UPDATE checkin_sessions SET status = 'COMPLETE', completed_at = NOW(), updated_at = NOW() WHERE id = $1`,
        [sessionId]
      );
      await client.query('COMMIT');
    } catch (stockErr) {
      await client.query('ROLLBACK').catch(() => undefined);
      const stockMsg = stockErr instanceof Error ? stockErr.message : JSON.stringify(stockErr);
      logger.error(`[stock-in] Confirm rolled back for session ${sessionId}: ${stockMsg}`);
      return res.status(500).json({
        error: `Failed to stock items: ${stockMsg}`,
        items_stocked: 0,
        note: 'Nothing was stocked. Your session is still open and you can retry.',
      });
    } finally {
      client.release();
    }

    logger.info(`[stock-in] Successfully stocked ${stocked} items, attempting to unblock pick lists...`);
    scheduleAllocationRun(`stock-in session ${sessionId} confirmed (${stocked} lines)`);

    await assignStockedToOlderOrders([...syncedSkus]);
    // Unblock any backorder pick lists that can now be fulfilled
    let unblocked: string[] = [];
    try {
      unblocked = await unblockBackorderedPickLists([...syncedSkus]);
      if (unblocked && unblocked.length > 0) {
        logger.info(`[stock-in] Unblocked ${unblocked.length} pick lists: ${unblocked.join(', ')}`);
      }
    } catch (unlockErr) {
      const unlockMsg = unlockErr instanceof Error ? unlockErr.message : JSON.stringify(unlockErr);
      logger.error(`[stock-in] Failed to unblock pick lists: ${unlockMsg}`);
      // Non-fatal - continue to mark session complete
    }

    const syncErrors = await pushAvailableStock([...syncedSkus]);
    if (syncErrors.length) logger.error(`[stock-in] Medusa sync failed: ${syncErrors.join('; ')}`);
    else logger.info(`[stock-in] Sent free stock for ${syncedSkus.size} SKUs to Medusa`);

    res.json({
      success: true,
      session_id: sessionId,
      items_stocked: stocked,
      unique_skus: syncedSkus.size,
      unblocked_pick_lists: unblocked?.length ?? 0,
      sync_errors: syncErrors.length ? syncErrors : undefined,
    });
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : JSON.stringify(err);
    logger.error(`[stock-in] Confirm failed with unhandled error: ${errMsg}`);
    logger.error(`[stock-in] Stack trace: ${err instanceof Error ? err.stack : 'N/A'}`);
    res.status(500).json({ error: `Failed to confirm stock-in: ${errMsg}` });
  }
});

export default router;
