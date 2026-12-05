/**
 * A claim batch: several claims against the same party (Bisley, or one courier) sent together.
 * The batch has a spreadsheet of every line with what we paid for it, and a long private link to a read-only page
 * showing each order with its photos. The link is the key: nobody signs in to open it.
 */
import { randomBytes } from 'node:crypto';
import * as XLSX from 'xlsx';
import { query } from '../db/index.js';
import { baseUrl } from './mp-tracking.js';
import { claimCourier, courierName, reasonTag } from './return-row.js';

export interface BatchItem { sku: string; title: string; qty: number; unitCost: number | null }
export interface BatchPhoto { key: string; label: string }
export interface BatchCase {
  claimId: string;
  rma: string;
  order: string;
  customer: string;
  postcode: string;
  carrier: string;
  tracking: string;
  delivered: string;
  reported: string;
  opened: string;
  tag: string;
  fault: string;
  note: string;
  items: BatchItem[];
  photos: BatchPhoto[];
}
export interface BatchData {
  id: string;
  token: string;
  kind: 'bisley' | 'carrier';
  courier: string | null;
  status: string;
  sentTo: string | null;
  sentAt: string | null;
  createdAt: string | null;
  cases: BatchCase[];
}

export function newBatchToken(): string {
  return randomBytes(24).toString('base64url');
}

export function batchLink(token: string): string {
  const base = baseUrl();
  return base ? `${base}/claim/${token}` : `/claim/${token}`;
}

/** Who a batch is against, in words. */
export function batchTarget(batch: { kind: string; courier?: string | null }): string {
  return batch.kind === 'carrier' ? courierName(batch.courier) : 'Bisley';
}

const day = (value: unknown) => (value ? new Date(value as string).toISOString().slice(0, 10) : '');
const PHOTO_LABEL: Record<string, string> = { delivery: 'Courier delivery photo', signature: 'Courier signature', box: 'Outer box', label: 'Shipping label', inner: 'Inner packing', item: 'The damage', other: 'Other' };

/** Every claim asked for, written out with its items, costs and photo keys. */
export async function loadCases(claimIds: string[]): Promise<BatchCase[]> {
  if (!claimIds.length) return [];
  const claims = await query(
    `SELECT c.id AS claim_id, c.kind, c.courier AS claim_courier, c.note AS claim_note, ra.id AS return_id, ra.rma_number, ra.customer_name,
            ra.return_reason, ra.courier_problem, ra.fault, ra.fault_note, ra.tracking_number, ra.delivered_at, ra.damage_reported_at,
            ra.created_at, ra.pick_list_id, pl.pick_list_number, pl.tracking_number AS out_tracking, pl.carrier AS out_carrier, pl.shipping_address
       FROM return_claims c
       JOIN return_authorizations ra ON ra.id = c.return_authorization_id
       LEFT JOIN pick_lists pl ON pl.id = ra.pick_list_id
      WHERE c.id = ANY($1::uuid[])
      ORDER BY ra.created_at, c.created_at`,
    [claimIds]
  );
  const out: BatchCase[] = [];
  for (const row of claims.rows) {
    const items = await query(
      `SELECT ri.product_sku, ri.quantity_requested, ri.item_condition, COALESCE(pli.unit_cost_gbp, wp.unit_cost_gbp) AS unit_cost,
              COALESCE(pli.item_title, wp.product_title) AS title
         FROM return_items ri
         LEFT JOIN LATERAL (
           SELECT unit_cost_gbp, item_title FROM pick_list_items
            WHERE pick_list_id = $2 AND product_sku = ri.product_sku AND NOT COALESCE(is_archived, false) ORDER BY line_number LIMIT 1
         ) pli ON true
         LEFT JOIN LATERAL (SELECT unit_cost_gbp, product_title FROM wms_products WHERE variant_sku = ri.product_sku LIMIT 1) wp ON true
        WHERE ri.return_authorization_id = $1
        ORDER BY ri.created_at, ri.id`,
      [row.return_id, row.pick_list_id]
    );
    const desk = await query(
      `SELECT p.id, COALESCE(p.photo_kind, 'item') AS kind, p.caption, COALESCE(p.sku, ri.product_sku) AS sku
         FROM return_desk_photos p LEFT JOIN return_items ri ON ri.id = p.return_item_id
        WHERE p.return_authorization_id = $1
        ORDER BY CASE p.photo_kind WHEN 'delivery' THEN 0 WHEN 'signature' THEN 1 WHEN 'box' THEN 2 WHEN 'label' THEN 3 ELSE 4 END, p.created_at`,
      [row.return_id]
    );
    const older = row.pick_list_id
      ? await query(
          `SELECT i.id, r.sku FROM return_request_images i JOIN return_requests r ON r.id = i.return_request_id
            WHERE r.pick_list_id = $1 AND r.status <> 'cancelled' ORDER BY i.created_at`,
          [row.pick_list_id]
        )
      : { rows: [] as { id: string; sku: string }[] };
    const address = (row.shipping_address && typeof row.shipping_address === 'object' ? row.shipping_address : {}) as Record<string, unknown>;
    out.push({
      claimId: String(row.claim_id),
      rma: String(row.rma_number || ''),
      order: String(row.pick_list_number || ''),
      customer: String(row.customer_name || ''),
      postcode: String(address.postal_code || address.postcode || address.zip || '').toUpperCase(),
      carrier: row.kind === 'carrier' ? courierName(row.claim_courier || row.out_carrier) : String(claimCourier(row.out_carrier) || row.out_carrier || ''),
      tracking: String(row.out_tracking || row.tracking_number || ''),
      delivered: day(row.delivered_at),
      reported: day(row.damage_reported_at),
      opened: day(row.created_at),
      tag: reasonTag({ return_reason: row.return_reason, fault: row.fault, courier_problem: row.courier_problem, items: items.rows }),
      fault: String(row.fault || ''),
      note: [row.fault_note, row.claim_note].map((text) => String(text || '').trim()).filter((text) => text && !/claim$/.test(text) && text !== 'Claim pack').join(' · '),
      items: items.rows.map((item: Record<string, unknown>) => ({
        sku: String(item.product_sku || ''),
        title: String(item.title || ''),
        qty: Math.max(1, Number(item.quantity_requested ?? 1)),
        unitCost: item.unit_cost === null || item.unit_cost === undefined ? null : Number(item.unit_cost),
      })),
      photos: [
        ...desk.rows.map((photo: Record<string, unknown>) => ({ key: `d-${photo.id}`, label: String(photo.caption || `${PHOTO_LABEL[String(photo.kind)] || 'Photo'}${photo.sku ? `, ${photo.sku}` : ''}`) })),
        ...older.rows.map((photo: { id: string; sku: string }) => ({ key: `r-${photo.id}`, label: `${photo.sku}, sent by the customer` })),
      ],
    });
  }
  return out;
}

export async function loadBatch(by: { token: string } | { id: string }): Promise<BatchData | null> {
  const found = 'token' in by
    ? await query(`SELECT * FROM return_claim_batches WHERE token = $1`, [by.token])
    : await query(`SELECT * FROM return_claim_batches WHERE id = $1`, [by.id]);
  const batch = found.rows[0];
  if (!batch) return null;
  const claims = await query(`SELECT id FROM return_claims WHERE batch_id = $1`, [batch.id]);
  return {
    id: String(batch.id),
    token: String(batch.token),
    kind: batch.kind === 'carrier' ? 'carrier' : 'bisley',
    courier: batch.courier ? String(batch.courier) : null,
    status: String(batch.status || 'open'),
    sentTo: batch.sent_to ? String(batch.sent_to) : null,
    sentAt: batch.sent_at ? new Date(batch.sent_at).toISOString() : null,
    createdAt: batch.created_at ? new Date(batch.created_at).toISOString() : null,
    cases: await loadCases(claims.rows.map((row: { id: string }) => String(row.id))),
  };
}

/** A photo on a batch's page. Only photos that belong to a return in the batch are served. */
export async function batchPhoto(token: string, key: string): Promise<{ type: string; data: Buffer } | null> {
  const match = /^([dr])-([0-9a-f-]{36})$/i.exec(key);
  if (!match) return null;
  const found = match[1] === 'd'
    ? await query(
        `SELECT p.content_type, p.image FROM return_desk_photos p
           JOIN return_claims c ON c.return_authorization_id = p.return_authorization_id
           JOIN return_claim_batches b ON b.id = c.batch_id
          WHERE b.token = $1 AND p.id = $2 LIMIT 1`,
        [token, match[2]]
      )
    : await query(
        `SELECT i.content_type, i.image FROM return_request_images i
           JOIN return_requests r ON r.id = i.return_request_id
           JOIN return_authorizations ra ON ra.pick_list_id = r.pick_list_id
           JOIN return_claims c ON c.return_authorization_id = ra.id
           JOIN return_claim_batches b ON b.id = c.batch_id
          WHERE b.token = $1 AND i.id = $2 LIMIT 1`,
        [token, match[2]]
      );
  const row = found.rows[0];
  return row ? { type: String(row.content_type || 'image/jpeg'), data: row.image as Buffer } : null;
}

export const SHEET_COLUMNS = ['Claim ref', 'Order', 'Customer', 'Postcode', 'Courier', 'Tracking', 'Delivered', 'Reported', 'Reason', 'SKU', 'Item', 'Qty', 'Unit cost (GBP)', 'Line cost (GBP)', 'Photos', 'Notes'] as const;

const money = (value: number) => Math.round(value * 100) / 100;

/** The total we paid for everything in the batch. Lines with no cost count as nothing. */
export function batchTotal(cases: BatchCase[]): number {
  return money(cases.reduce((sum, entry) => sum + entry.items.reduce((part, item) => part + (item.unitCost ?? 0) * item.qty, 0), 0));
}

/** One spreadsheet row per item; a case with no items (the customer kept the goods) gets one row. A total row closes it. */
export function sheetRows(cases: BatchCase[]): (string | number)[][] {
  const rows: (string | number)[][] = [];
  for (const entry of cases) {
    const lead = [entry.rma, entry.order, entry.customer, entry.postcode, entry.carrier, entry.tracking, entry.delivered, entry.reported, entry.tag];
    const items: (BatchItem | null)[] = entry.items.length ? entry.items : [null];
    items.forEach((item, index) => {
      rows.push([
        ...lead,
        item?.sku || '',
        item ? item.title : 'Customer kept the goods',
        item ? item.qty : '',
        item && item.unitCost !== null ? money(item.unitCost) : '',
        item && item.unitCost !== null ? money(item.unitCost * item.qty) : '',
        index === 0 ? entry.photos.length : '',
        index === 0 ? entry.note : '',
      ]);
    });
  }
  rows.push(['Total', '', '', '', '', '', '', '', '', '', '', '', '', batchTotal(cases), '', '']);
  return rows;
}

export function batchSheet(data: BatchData): Buffer {
  const sheet = XLSX.utils.aoa_to_sheet([[...SHEET_COLUMNS], ...sheetRows(data.cases), [], ['Photos and details', batchLink(data.token)]]);
  sheet['!cols'] = SHEET_COLUMNS.map((name) => ({ wch: name === 'Item' || name === 'Notes' ? 40 : name === 'Customer' ? 24 : 15 }));
  const book = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(book, sheet, 'Claims');
  return XLSX.write(book, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
}

export function batchFileName(data: BatchData): string {
  return `claims-${batchTarget(data).toLowerCase()}-${(data.createdAt || new Date().toISOString()).slice(0, 10)}.xlsx`;
}

/** The email that carries a batch: a short note, one line per order, the total and the link. */
export function batchEmail(data: BatchData, message: string): { subject: string; body: string } {
  const count = data.cases.length;
  const subject = `${data.kind === 'carrier' ? 'Damage claim' : 'Claim'}: ${count} order${count === 1 ? '' : 's'} (${data.cases.slice(0, 4).map((entry) => entry.order || entry.rma).join(', ')}${count > 4 ? ', …' : ''})`;
  const opening = message.trim() || (data.kind === 'carrier'
    ? 'Please find our claim for goods damaged in transit. The attached spreadsheet lists every item with its cost, and the link below shows each order with its photos.'
    : 'Please find our claim for the items below. The attached spreadsheet lists every item with its cost, and the link below shows each order with its photos.');
  const lines = data.cases.map((entry) => {
    const cost = entry.items.reduce((sum, item) => sum + (item.unitCost ?? 0) * item.qty, 0);
    return `${entry.order || entry.rma}: ${entry.tag}, ${entry.items.map((item) => `${item.sku} x${item.qty}`).join(', ') || 'customer kept the goods'}${entry.tracking ? `, tracking ${entry.tracking}` : ''}${cost ? `, £${cost.toFixed(2)}` : ''}`;
  });
  return {
    subject: subject.slice(0, 250),
    body: [opening, '', ...lines, '', `Total: £${batchTotal(data.cases).toFixed(2)}`, '', `Orders and photos: ${batchLink(data.token)}`].join('\n'),
  };
}

const esc = (value: unknown) => String(value ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** The read-only page behind the link. */
export function batchPage(data: BatchData | null): string {
  const head = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex">
<title>Claim</title><style>
body{font-family:Arial,Helvetica,sans-serif;margin:0;background:#eef0f3;color:#111;font-size:14px}
main{max-width:980px;margin:0 auto;padding:16px}
h1{font-size:20px;margin:0 0 4px}h2{font-size:16px;margin:0}
.card{background:#fff;border:1px solid #d9dde3;border-radius:8px;padding:14px;margin-top:12px}
.tag{display:inline-block;background:#111;color:#fff;border-radius:999px;padding:2px 10px;font-size:12px;font-weight:bold;margin-left:6px}
.meta{color:#555;margin:4px 0 0}table{border-collapse:collapse;width:100%;margin-top:10px}
th,td{text-align:left;padding:5px 8px;border-bottom:1px solid #e6e8ec;font-size:13px}th{color:#555;font-weight:normal}
td.n,th.n{text-align:right}.photos{display:flex;flex-wrap:wrap;gap:8px;margin-top:10px}
.photos a{display:block;width:150px;text-decoration:none;color:#555;font-size:11px}
.photos img{width:150px;height:150px;object-fit:cover;border:1px solid #d9dde3;border-radius:6px;display:block}
.btn{display:inline-block;background:#111;color:#fff;border-radius:6px;padding:8px 14px;text-decoration:none;font-weight:bold;margin-top:10px}
</style></head><body><main>`;
  if (!data) return `${head}<h1>Claim not found</h1><p class="meta">This link is not valid.</p></main></body></html>`;
  const cases = data.cases.map((entry) => {
    const cost = entry.items.reduce((sum, item) => sum + (item.unitCost ?? 0) * item.qty, 0);
    const meta = [
      entry.customer && `${esc(entry.customer)}${entry.postcode ? `, ${esc(entry.postcode)}` : ''}`,
      entry.carrier && `Sent with ${esc(entry.carrier)}`,
      entry.tracking && `Tracking ${esc(entry.tracking)}`,
      entry.delivered && `Delivered ${esc(entry.delivered)}`,
      entry.reported && `Reported ${esc(entry.reported)}`,
    ].filter(Boolean).join(' · ');
    const items = entry.items.length
      ? `<table><tr><th>SKU</th><th>Item</th><th class="n">Qty</th><th class="n">Unit cost</th><th class="n">Cost</th></tr>${entry.items.map((item) => `<tr><td>${esc(item.sku)}</td><td>${esc(item.title)}</td><td class="n">${item.qty}</td><td class="n">${item.unitCost === null ? '' : `£${item.unitCost.toFixed(2)}`}</td><td class="n">${item.unitCost === null ? '' : `£${(item.unitCost * item.qty).toFixed(2)}`}</td></tr>`).join('')}${cost ? `<tr><td colspan="4" class="n"><b>Total</b></td><td class="n"><b>£${cost.toFixed(2)}</b></td></tr>` : ''}</table>`
      : '<p class="meta">The customer kept the goods.</p>';
    const photos = entry.photos.length
      ? `<div class="photos">${entry.photos.map((photo) => `<a href="/claim/${esc(data.token)}/photo/${esc(photo.key)}" target="_blank" rel="noopener"><img loading="lazy" src="/claim/${esc(data.token)}/photo/${esc(photo.key)}" alt="">${esc(photo.label)}</a>`).join('')}</div>`
      : '<p class="meta">No photos.</p>';
    return `<section class="card"><h2>Order ${esc(entry.order || entry.rma)}<span class="tag">${esc(entry.tag)}</span></h2><p class="meta">${meta}</p>${entry.note ? `<p class="meta">${esc(entry.note)}</p>` : ''}${items}${photos}</section>`;
  }).join('');
  return `${head}<h1>Claim with ${esc(batchTarget(data))}</h1>
<p class="meta">${data.cases.length} order${data.cases.length === 1 ? '' : 's'} · total £${batchTotal(data.cases).toFixed(2)}${data.sentAt ? ` · sent ${esc(data.sentAt.slice(0, 10))}` : ''}</p>
<a class="btn" href="/claim/${esc(data.token)}/sheet.xlsx">Download spreadsheet</a>${cases}</main></body></html>`;
}
