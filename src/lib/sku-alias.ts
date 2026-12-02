/**
 * The SKU that stock is booked under.
 * Bisley sometimes uses another code for one of our products: AOC2A for our AOC2E, or YECB1019/4S for YECB1019-4S.
 * Those are aliases, not unknown items, so stock scanned under one is booked under our product and needs no reconciling.
 * Only a code with no live product and no alias is left as scanned, for the desk to identify.
 */
import { query } from '../db/index.js';

export interface StockSku {
  /** The SKU to book the stock under. */
  sku: string;
  /** The code it was scanned as, when that was an alias. */
  aliasOf: string | null;
}

/** The same code as Bisley may write it: as given, without a trailing -001, and with slashes as hyphens. */
export function aliasKeys(value: string): string[] {
  const raw = String(value || '').trim().toUpperCase();
  if (!raw) return [];
  const stripped = raw.replace(/-001$/, '');
  return [...new Set([raw, stripped, stripped.replace(/\//g, '-')])];
}

export async function stockSku(scanned: string): Promise<StockSku> {
  const same: StockSku = { sku: scanned, aliasOf: null };
  const keys = aliasKeys(scanned);
  // Plinth stock is kept as PLINTH-{colour} on purpose; the planners count it for the MDHP product.
  if (!keys.length || /^PLINTH-/i.test(keys[0])) return same;
  const found = (sku: string): StockSku => (sku.toUpperCase() === keys[0] ? { sku, aliasOf: null } : { sku, aliasOf: scanned });

  const exact = await query(`SELECT variant_sku FROM wms_products WHERE upper(variant_sku) = $1 AND NOT COALESCE(is_archived, false) LIMIT 1`, [keys[0]]);
  if (exact.rows[0]) return found(String(exact.rows[0].variant_sku));

  // An alias someone recorded, pointing at a live product.
  const alias = await query(
    `SELECT wp.variant_sku
       FROM sku_mappings sm
       JOIN wms_products wp ON upper(wp.variant_sku) = upper(sm.medusa_sku) AND NOT COALESCE(wp.is_archived, false)
      WHERE upper(sm.nw_code) = ANY($1::text[]) AND upper(sm.medusa_sku) <> upper(sm.nw_code)
      ORDER BY (upper(sm.nw_code) = $2) DESC
      LIMIT 1`,
    [keys, keys[0]],
  );
  if (alias.rows[0]) return found(String(alias.rows[0].variant_sku));

  // The same code written another way. Only when it points at one product.
  const written = await query(
    `SELECT DISTINCT variant_sku FROM wms_products WHERE upper(variant_sku) = ANY($1::text[]) AND NOT COALESCE(is_archived, false) LIMIT 2`,
    [keys],
  );
  if (written.rows.length === 1) return found(String(written.rows[0].variant_sku));
  return same;
}
