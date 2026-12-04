/**
 * Sends SGK bookings to SGK Connect (POST /v1/orders) instead of the spreadsheet email.
 * An order goes once: never when it already went by spreadsheet, never twice by API, and never when another order
 * already used the same SGK order number (sending a known number again changes that booking at SGK).
 */
import { query } from '../db/index.js';
import type { SgkApiOrder } from './sgk-api.js';

export function sgkApiConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return String(env.SGK_API_URL || '').trim().startsWith('https://') && !!String(env.SGK_API_KEY || '').trim();
}

/** booked: SGK has it (201/200, or 202 when SGK keeps trying itself). refused: fix and send again. unknown: try later. */
export type SgkSendOutcome = {
  outcome: 'booked' | 'refused' | 'unknown';
  httpStatus: number;
  result: string;
  sgkOrderNo: string;
  consignmentNo: string;
  trackingNumber: string;
  trackingUrl: string;
  problems: string[];
};

function words(value: unknown): string {
  return value == null ? '' : String(value).trim();
}

/** What an answer from POST /v1/orders means. httpStatus 0 is no answer at all (timeout, network). */
export function sgkReplyOutcome(httpStatus: number, body: any): SgkSendOutcome {
  const order = body?.order || {};
  const delivery = order.delivery || {};
  const result = words(body?.result) || words(body?.error?.code);
  const problems = [...(Array.isArray(order.problems) ? order.problems : []), ...(Array.isArray(body?.error?.problems) ? body.error.problems : [])]
    .map(words).filter(Boolean);
  let outcome: SgkSendOutcome['outcome'];
  if ((httpStatus === 200 || httpStatus === 201 || httpStatus === 202) && ['booked', 'updated', 'unchanged', 'change_not_applied', 'retrying'].includes(result)) outcome = 'booked';
  else if (httpStatus === 400 || httpStatus === 422 || (httpStatus === 409 && result === 'order_cancelled')) outcome = 'refused';
  else outcome = 'unknown';
  if (!problems.length && outcome !== 'booked') {
    const why = words(body?.error?.message) || words(body?.message);
    if (httpStatus === 401) problems.push('SGK did not accept the API key');
    else if (httpStatus === 0) problems.push('SGK did not answer');
    else problems.push(why || `SGK answered ${httpStatus}`);
  }
  return {
    outcome,
    httpStatus,
    result,
    sgkOrderNo: words(delivery.sgkOrderNo),
    consignmentNo: words(delivery.consignmentNo),
    trackingNumber: words(delivery.trackingNumber),
    trackingUrl: words(delivery.trackingUrl),
    problems,
  };
}

/** One POST. Sending the same order number again is safe at SGK: it is never booked twice. */
export async function postSgkOrder(order: SgkApiOrder, deps: { fetch?: typeof fetch; env?: NodeJS.ProcessEnv } = {}): Promise<SgkSendOutcome> {
  const env = deps.env || process.env;
  const call = deps.fetch || fetch;
  const base = words(env.SGK_API_URL).replace(/\/+$/, '');
  try {
    const response = await call(`${base}/v1/orders`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${words(env.SGK_API_KEY)}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(order),
      signal: AbortSignal.timeout(30_000),
    });
    const body = await response.json().catch(() => ({}));
    return sgkReplyOutcome(response.status, body);
  } catch {
    return sgkReplyOutcome(0, {});
  }
}

/** The label PDF SGK made for an order, one 4x6 page per box. Null until SGK has booked it. */
export async function fetchSgkLabels(orderNumber: string, deps: { fetch?: typeof fetch; env?: NodeJS.ProcessEnv } = {}): Promise<{ pdf: Buffer; count: number } | null> {
  const env = deps.env || process.env;
  const call = deps.fetch || fetch;
  const base = words(env.SGK_API_URL).replace(/\/+$/, '');
  const response = await call(`${base}/v1/orders/${encodeURIComponent(orderNumber)}/labels`, {
    headers: { Authorization: `Bearer ${words(env.SGK_API_KEY)}` },
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) return null;
  return { pdf: Buffer.from(await response.arrayBuffer()), count: Number(response.headers.get('x-label-count') || 0) };
}

export type SgkSendGuard = {
  /** The booking is already marked sent (spreadsheet, by hand, or API). */
  sentAt: string | null;
  /** The order is on a saved spreadsheet list. */
  onSpreadsheet: boolean;
  /** Where an earlier API send for this order stands. */
  apiStatus: string | null;
  /** Another order already went to SGK under this order number. */
  numberTakenBy: string | null;
};

/** Why this order must not go to SGK by API. Null when it may. */
export function sgkSendRefusal(guard: SgkSendGuard): string | null {
  if (guard.onSpreadsheet) return 'already sent to SGK by spreadsheet';
  if (guard.apiStatus === 'booked') return 'already sent to SGK';
  if (guard.apiStatus === 'sending') return 'already being sent to SGK';
  if (guard.sentAt) return 'already marked sent to SGK';
  if (guard.numberTakenBy) return `order number already used with SGK by ${guard.numberTakenBy}`;
  return null;
}

let ready: Promise<void> | null = null;

/** Why SGK's labels do not match the cartons planned. Null when they match. */
export function labelCountProblem(labels: number, boxes: number): string | null {
  if (!labels) return 'SGK sent no labels';
  if (labels !== boxes) return `SGK sent ${labels} ${labels === 1 ? 'label' : 'labels'} for ${boxes} ${boxes === 1 ? 'box' : 'boxes'}`;
  return null;
}

/** One row per order sent, or tried, by API. */
export function ensureSgkApiTable(): Promise<void> {
  if (!ready) {
    ready = query(
      `CREATE TABLE IF NOT EXISTS sgk_api_sends (
         pick_list_id UUID PRIMARY KEY,
         order_no TEXT NOT NULL,
         status TEXT NOT NULL,
         http_status INTEGER,
         result TEXT,
         problems TEXT,
         sgk_order_no TEXT,
         consignment_no TEXT,
         tracking_number TEXT,
         tracking_url TEXT,
         tries INTEGER NOT NULL DEFAULT 0,
         sent_by TEXT,
         booked_at TIMESTAMPTZ,
         created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
         updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
       )`,
    )
      .then(() => query(`ALTER TABLE sgk_api_sends ADD COLUMN IF NOT EXISTS boxes INTEGER`))
      .then(() => query(`ALTER TABLE sgk_api_sends ADD COLUMN IF NOT EXISTS label_count INTEGER`))
      .then(() => query(`ALTER TABLE sgk_api_sends ADD COLUMN IF NOT EXISTS label_file_id UUID`))
      .then(() => query(`ALTER TABLE sgk_api_sends ADD COLUMN IF NOT EXISTS collection_on DATE`))
      .then(() => query(`CREATE UNIQUE INDEX IF NOT EXISTS uq_sgk_api_sends_order_no ON sgk_api_sends (order_no) WHERE status IN ('sending', 'booked')`))
      .then(() => undefined)
      .catch((error) => {
        ready = null;
        throw error;
      });
  }
  return ready;
}

/** Order ids that went, or are going, to SGK by API: kept off the spreadsheet so they are never sent twice. */
export async function apiSentPickListIds(): Promise<Set<string>> {
  await ensureSgkApiTable();
  const rows = await query(`SELECT pick_list_id::text AS id FROM sgk_api_sends WHERE status IN ('sending', 'booked')`);
  return new Set((rows.rows as { id: string }[]).map((row) => row.id));
}

/** The latest API answer for each order, for the SGK page. */
export type SgkApiSendRow = { status: string; orderNo: string; problems: string; sgkOrderNo: string; trackingUrl: string; boxes: number | null; labelCount: number | null; labelFileId: string | null };

export async function apiSendsFor(pickListIds: string[]): Promise<Map<string, SgkApiSendRow>> {
  const found = new Map<string, SgkApiSendRow>();
  if (!pickListIds.length) return found;
  await ensureSgkApiTable();
  const rows = await query(
    `SELECT pick_list_id::text AS id, status, order_no, problems, sgk_order_no, tracking_url, boxes, label_count, label_file_id::text AS label_file_id
       FROM sgk_api_sends WHERE pick_list_id = ANY($1::uuid[])`,
    [pickListIds],
  );
  for (const row of rows.rows as any[]) {
    found.set(row.id, {
      status: row.status, orderNo: row.order_no, problems: row.problems || '', sgkOrderNo: row.sgk_order_no || '', trackingUrl: row.tracking_url || '',
      boxes: row.boxes == null ? null : Number(row.boxes), labelCount: row.label_count == null ? null : Number(row.label_count), labelFileId: row.label_file_id || null,
    });
  }
  return found;
}

/**
 * Claims an order for sending. False when it is already booked or being sent, or its number is in use, so two
 * requests can never both send it.
 */
export async function claimSgkApiSend(pickListId: string, orderNo: string, by: string, boxes: number): Promise<boolean> {
  await ensureSgkApiTable();
  try {
    const claimed = await query(
      `INSERT INTO sgk_api_sends (pick_list_id, order_no, status, sent_by, tries, boxes)
       VALUES ($1, $2, 'sending', $3, 1, $4)
       ON CONFLICT (pick_list_id) DO UPDATE
         SET status = 'sending', order_no = EXCLUDED.order_no, sent_by = EXCLUDED.sent_by, boxes = EXCLUDED.boxes, tries = sgk_api_sends.tries + 1, updated_at = NOW()
         WHERE sgk_api_sends.status NOT IN ('sending', 'booked')
       RETURNING pick_list_id`,
      [pickListId, orderNo, by, boxes],
    );
    return claimed.rows.length > 0;
  } catch (error) {
    // The order number is already sending or booked for another order.
    if ((error as { code?: string })?.code === '23505') return false;
    throw error;
  }
}

/** The SGK collection (day) these orders were added to. */
export async function setSgkApiCollection(pickListIds: string[], collectionOn: string): Promise<void> {
  await query(`UPDATE sgk_api_sends SET collection_on = $2, updated_at = NOW() WHERE pick_list_id = ANY($1::uuid[])`, [pickListIds, collectionOn]);
}

export async function recordSgkLabels(pickListId: string, labels: { count: number; fileId: string }): Promise<void> {
  await query(`UPDATE sgk_api_sends SET label_count = $2, label_file_id = $3, updated_at = NOW() WHERE pick_list_id = $1`, [pickListId, labels.count, labels.fileId]);
}

export async function recordSgkApiSend(pickListId: string, sent: SgkSendOutcome | { outcome: 'refused'; problems: string[] }): Promise<void> {
  const full = sent as Partial<SgkSendOutcome>;
  await query(
    `UPDATE sgk_api_sends
        SET status = $2, http_status = $3, result = $4, problems = $5, sgk_order_no = $6, consignment_no = $7,
            tracking_number = $8, tracking_url = $9, booked_at = CASE WHEN $2 = 'booked' THEN NOW() ELSE booked_at END, updated_at = NOW()
      WHERE pick_list_id = $1`,
    [pickListId, sent.outcome, full.httpStatus ?? null, full.result || null, sent.problems.join('; ') || null, full.sgkOrderNo || null, full.consignmentNo || null, full.trackingNumber || null, full.trackingUrl || null],
  );
}
