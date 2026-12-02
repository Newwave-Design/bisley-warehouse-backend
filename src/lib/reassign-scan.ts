import type { PoolClient } from 'pg';
import { getPool, query } from '../db/index.js';

export class ReassignError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

export type Reassigned = {
  sku: string;
  old_sku: string;
  units: number;
  barcode: string | null;
  product_name: string;
  colour_code: string | null;
  colour_name: string | null;
  thumbnail: string | null;
  in_catalogue: boolean;
  completed: boolean;
  /** Saved check-in only: units no longer in any bay, so no stock moved for them. */
  not_moved: number;
  /** Saved check-ins where the same barcode was counted as something else, corrected with this one. */
  also_sessions: number;
  also_units: number;
  /** Every SKU whose stock changed, for the shop and the orders waiting on it. */
  stock_skus: string[];
};

/** How far back a correction reaches into saved check-ins. */
const LOOK_BACK_DAYS = 30;

type Product = {
  variant_sku: string;
  product_title: string | null;
  colour_code: string | null;
  colour_name: string | null;
  variant_thumbnail: string | null;
  medusa_product_id: string | null;
  medusa_variant_id: string | null;
} | undefined;

type Moved = { oldSku: string; units: number; code: string | null; completed: boolean; notMoved: number };

/** Moves one scan, and every scan of the same code on its line, to [sku] inside the caller's transaction. */
async function moveScan(
  client: PoolClient,
  target: { sku: string; colour: string; product: Product },
  input: { sessionId: string; scanId: string; by: string | null; userId: string | null; holdingLocationId: string },
): Promise<Moved> {
  const { sku, colour, product } = target;
  const session = (await client.query(`SELECT status FROM checkin_sessions WHERE id = $1 FOR UPDATE`, [input.sessionId])).rows[0];
  if (!session) throw new ReassignError('Check-in not found', 404);
  const completed = session.status === 'COMPLETE';

  const scan = (await client.query(
    `SELECT s.item_id, s.scanned_input, i.nw_code, i.medusa_sku, i.removed_at AS item_removed, s.removed_at
       FROM checkin_scans s JOIN checkin_items i ON i.id = s.item_id
      WHERE s.id = $1 AND s.session_id = $2`,
    [input.scanId, input.sessionId],
  )).rows[0];
  if (!scan || scan.removed_at || scan.item_removed) throw new ReassignError('Scan not found', 404);
  const oldSku: string = scan.medusa_sku || scan.nw_code;
  if (oldSku.toUpperCase() === sku.toUpperCase()) throw new ReassignError(`That scan is already ${sku}`, 400);

  const code: string | null = scan.scanned_input || null;
  // A scan with no recorded code (an edit on the review list) moves on its own.
  const moving = (await client.query(
    code
      ? `SELECT id, quantity FROM checkin_scans WHERE item_id = $1 AND upper(scanned_input) = upper($2) AND removed_at IS NULL`
      : `SELECT id, quantity FROM checkin_scans WHERE item_id = $1 AND id = $2`,
    [scan.item_id, code ?? input.scanId],
  )).rows;
  const units = moving.reduce((sum: number, row: any) => sum + Number(row.quantity), 0);
  if (units <= 0) throw new ReassignError('There are no units on that scan', 400);

  const live = (await client.query(
    `SELECT id FROM checkin_items
      WHERE session_id = $1 AND upper(nw_code) = upper($2) AND lower(coalesce(colour, '')) = lower($3) AND removed_at IS NULL
      LIMIT 1`,
    [input.sessionId, sku, colour],
  )).rows[0];
  let targetId: string = live?.id;
  if (targetId) {
    await client.query(`UPDATE checkin_items SET quantity_scanned = quantity_scanned + $1, updated_at = NOW() WHERE id = $2`, [units, targetId]);
  } else {
    targetId = (await client.query(
      `INSERT INTO checkin_items (session_id, nw_code, colour, medusa_sku, quantity_scanned, scanned_at, created_at)
       VALUES ($1, $2, $3, $2, $4, NOW(), NOW()) RETURNING id`,
      [input.sessionId, sku, colour || null, units],
    )).rows[0].id;
  }
  await client.query(`UPDATE checkin_scans SET item_id = $1 WHERE id = ANY($2::uuid[])`, [targetId, moving.map((row: any) => row.id)]);
  const left = (await client.query(
    `UPDATE checkin_items SET quantity_scanned = GREATEST(quantity_scanned - $1, 0), updated_at = NOW() WHERE id = $2 RETURNING quantity_scanned`,
    [units, scan.item_id],
  )).rows[0];
  if (Number(left.quantity_scanned) === 0) {
    // Nothing is left on the old line. Trashed scans go with the move so the line can be dropped.
    await client.query(`UPDATE checkin_scans SET item_id = $1 WHERE item_id = $2`, [targetId, scan.item_id]);
    await client.query(`DELETE FROM checkin_items WHERE id = $1`, [scan.item_id]);
  }

  let notMoved = 0;
  if (completed) {
    // A code that matched nothing was never stocked; everything else is in stock under the old SKU.
    const wasStocked = Boolean(scan.medusa_sku) || Boolean((await client.query(
      `SELECT 1 FROM wms_products WHERE upper(variant_sku) = upper($1) LIMIT 1`, [oldSku])).rows[0]);
    const colourCode = String(product?.colour_code || '').slice(0, 20);
    const add = async (locationId: string, quantity: number) => {
      await client.query(
        `INSERT INTO warehouse_inventory (location_id, product_sku, colour_code, quantity, liability_status, created_at, updated_at)
         VALUES ($1, $2, $3, $4, 'Bisley', NOW(), NOW())
         ON CONFLICT (location_id, product_sku, COALESCE(colour_code, ''))
         DO UPDATE SET quantity = warehouse_inventory.quantity + $4, updated_at = NOW()`,
        [locationId, sku, colourCode, quantity],
      );
      await client.query(
        `INSERT INTO warehouse_movements (movement_type, location_id, product_sku, colour_code, quantity, notes, performed_by, checkin_session_id)
         VALUES ('RECEIVE', $1, $2, $3, $4, $5, $6, $7)`,
        [locationId, sku, colourCode, quantity, `Scan corrected from ${oldSku}`, input.userId, input.sessionId],
      );
    };
    if (wasStocked) {
      // The holding bay first, then wherever the units were put away. Each stays in the bay it is in.
      const rows = (await client.query(
        `SELECT id, location_id, quantity FROM warehouse_inventory
          WHERE upper(product_sku) = upper($2) AND quantity > 0
          ORDER BY (location_id = $1) DESC, quantity DESC FOR UPDATE`,
        [input.holdingLocationId, oldSku],
      )).rows;
      let wanted = units;
      for (const row of rows) {
        const take = Math.min(wanted, Number(row.quantity));
        if (take <= 0) break;
        await client.query(`UPDATE warehouse_inventory SET quantity = quantity - $2, updated_at = NOW() WHERE id = $1`, [row.id, take]);
        await add(row.location_id, take);
        wanted -= take;
      }
      notMoved = wanted;
    } else {
      await add(input.holdingLocationId, units);
    }
    // The desk's reconcile list no longer has to ask about these units.
    const parked = (await client.query(
      `SELECT id, quantity FROM stock_in_reconcile
        WHERE session_id::text = $1 AND status = 'OPEN' AND (upper(sku) = upper($2) OR upper(code) = upper($3))
        ORDER BY id LIMIT 1 FOR UPDATE`,
      [input.sessionId, oldSku, code ?? oldSku],
    )).rows[0];
    if (!product) {
      await client.query(
        `INSERT INTO stock_in_reconcile (kind, code, sku, quantity, session_id) VALUES ('NOT_IN_CATALOGUE', $1, $2, $3, $4)`,
        [code ?? sku, sku, units, input.sessionId],
      );
    }
    if (parked) {
      if (Number(parked.quantity) > units) {
        await client.query(`UPDATE stock_in_reconcile SET quantity = quantity - $2 WHERE id = $1`, [parked.id, units]);
      } else {
        await client.query(
          `UPDATE stock_in_reconcile SET status = 'DONE', resolved_sku = $2, resolved_by = $3, resolved_at = NOW() WHERE id = $1`,
          [parked.id, sku, input.by],
        );
      }
    }
  }
  return { oldSku, units, code, completed, notMoved };
}

/**
 * Change what a stock-in scan was counted as.
 * Every scan of the same code on that line moves with it, and the code is saved against the new SKU for every
 * scan after this one. It works on any check-in. On a saved one the stock moves too, wherever it now is;
 * units that have already gone out are reported and not added again.
 * A barcode is one product, so saved check-ins from the last 30 days that counted the same barcode as
 * something else are corrected in the same step. Open check-ins belong to the handheld that is scanning them.
 */
export async function reassignScan(input: {
  sessionId: string;
  scanId: string;
  sku: string;
  by: string | null;
  userId: string | null;
  holdingLocationId: string;
}): Promise<Reassigned> {
  const typed = input.sku.trim();
  if (!typed || typed.length > 50) throw new ReassignError('Enter a SKU', 400);

  const found = await query(
    `SELECT variant_sku, product_title, colour_code, colour_name, variant_thumbnail, medusa_product_id, medusa_variant_id
       FROM wms_products WHERE upper(variant_sku) = upper($1) ORDER BY is_archived ASC LIMIT 1`,
    [typed],
  );
  const product: Product = found.rows[0];
  const sku: string = product?.variant_sku || typed.toUpperCase();
  const colour: string = product?.colour_name || product?.colour_code || '';
  const name: string = product?.product_title || 'Typed on the scanner, to check';
  const target = { sku, colour, product };

  const client = await getPool().connect();
  try {
    await client.query('BEGIN');
    const first = await moveScan(client, target, input);
    const { oldSku, units, code, completed } = first;

    // A typed or scanned SKU is not a barcode, so there is nothing to remember for it.
    const isSku = code
      ? Boolean((await client.query(`SELECT 1 FROM wms_products WHERE upper(variant_sku) = upper($1) LIMIT 1`, [code])).rows[0])
      : true;
    const barcode = code && !isSku && code.length <= 100 ? code : null;

    let alsoSessions = 0;
    let alsoUnits = 0;
    let notMoved = first.notMoved;
    const stockSkus = new Set<string>(completed ? [oldSku, sku] : []);
    if (barcode) {
      // One scan per line is enough: moveScan takes every scan of the code on that line.
      const earlier = (await client.query(
        `SELECT DISTINCT ON (s.item_id) s.id, s.session_id
           FROM checkin_scans s
           JOIN checkin_items i ON i.id = s.item_id
           JOIN checkin_sessions c ON c.id = s.session_id
          WHERE upper(s.scanned_input) = upper($1) AND s.removed_at IS NULL AND i.removed_at IS NULL
            AND c.status = 'COMPLETE' AND c.id <> $2
            AND upper(coalesce(i.medusa_sku, i.nw_code)) <> upper($3)
            AND c.created_at > NOW() - make_interval(days => $4)
          ORDER BY s.item_id, s.id`,
        [barcode, input.sessionId, sku, LOOK_BACK_DAYS],
      )).rows;
      const sessions = new Set<string>();
      for (const row of earlier) {
        const moved = await moveScan(client, target, { ...input, sessionId: row.session_id, scanId: row.id });
        sessions.add(row.session_id);
        alsoUnits += moved.units;
        notMoved += moved.notMoved;
        stockSkus.add(moved.oldSku);
        stockSkus.add(sku);
      }
      alsoSessions = sessions.size;

      // source is cleared so a code from Bisley's list now downloads to the handhelds.
      await client.query(
        `INSERT INTO barcode_mappings
           (barcode, product_sku, colour_code, colour_name, product_name, thumbnail_url,
            medusa_product_id, medusa_variant_id, assigned_by, source, needs_review)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         ON CONFLICT (barcode) DO UPDATE SET
           product_sku = EXCLUDED.product_sku, colour_code = EXCLUDED.colour_code,
           colour_name = EXCLUDED.colour_name, product_name = EXCLUDED.product_name,
           thumbnail_url = EXCLUDED.thumbnail_url, medusa_product_id = EXCLUDED.medusa_product_id,
           medusa_variant_id = EXCLUDED.medusa_variant_id, assigned_by = EXCLUDED.assigned_by,
           source = EXCLUDED.source, needs_review = EXCLUDED.needs_review, is_active = true,
           reviewed_by = NULL, reviewed_at = NULL, updated_at = NOW()`,
        [barcode, sku, product?.colour_code ?? null, product?.colour_name ?? null, name, product?.variant_thumbnail ?? null,
          product?.medusa_product_id ?? null, product?.medusa_variant_id ?? null, input.by,
          product ? null : 'manual_sku', !product],
      );
      await client.query(
        `INSERT INTO sku_mappings (nw_code, medusa_sku, product_name, colour, status, notes, mapped_at, confidence)
         VALUES ($1, $2, $3, $4, 'VALIDATED', 'Corrected on the scanner', NOW(), 1)
         ON CONFLICT (nw_code) DO UPDATE SET
           medusa_sku = EXCLUDED.medusa_sku, product_name = EXCLUDED.product_name,
           colour = EXCLUDED.colour, status = 'VALIDATED', notes = EXCLUDED.notes, updated_at = NOW()`,
        [barcode, sku, name, product?.colour_name ?? null],
      );
    }
    await client.query('COMMIT');
    return {
      sku, old_sku: oldSku, units, barcode, product_name: name,
      colour_code: product?.colour_code ?? null, colour_name: product?.colour_name ?? null,
      thumbnail: product?.variant_thumbnail ?? null, in_catalogue: Boolean(product), completed, not_moved: notMoved,
      also_sessions: alsoSessions, also_units: alsoUnits, stock_skus: [...stockSkus],
    };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}
