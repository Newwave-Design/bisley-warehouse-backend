/**
 * Telling SGK Distribution about the orders, and keeping every list as it was sent.
 *
 * Two emails go out through Resend, the same service the shop uses for its own email:
 *  - the CSV of orders, to SGK operations
 *  - a collection request, to SGK collections: where, how many orders, when, how heavy, and the vehicle needed
 *
 * Each send is saved as a batch for its London day, with the CSV exactly as it was sent. A day's list is all of that
 * day's batches together, so a second send on the same day adds to the day. Any batch, or the whole day, can be sent again.
 */
import { query } from '../db/index.js';
import { WAREHOUSE_COLLECTION, collectionAddressLines } from './warehouse-address.js';

export const SGK_OPERATIONS = 'operations@sgkdistribution.co.uk';
export const SGK_COLLECTIONS = 'collections@sgkdistribution.co.uk';
/** Every SGK collection is at 4pm, the working day after the list is sent. */
export const COLLECTION_TIME = '4:00pm';
export const VEHICLE_REQUIREMENTS = 'Tail lift required';

export class SgkMailError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

let ready: Promise<void> | null = null;

/** The tables are also created here, so a request that arrives before the startup schema has run still works. */
export function ensureSgkSendTables(): Promise<void> {
  if (!ready) {
    ready = query(
      `CREATE TABLE IF NOT EXISTS sgk_sends (
         id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
         list_date DATE NOT NULL,
         batch_no INTEGER NOT NULL,
         csv TEXT NOT NULL,
         order_count INTEGER NOT NULL,
         pick_list_ids UUID[] NOT NULL DEFAULT '{}',
         recipient TEXT NOT NULL,
         subject TEXT NOT NULL,
         sent_by TEXT,
         sent_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
         resend_count INTEGER NOT NULL DEFAULT 0,
         last_resent_at TIMESTAMPTZ
       )`,
    )
      .then(() => query(`ALTER TABLE sgk_sends ADD COLUMN IF NOT EXISTS collection_on DATE`))
      .then(() => query(`ALTER TABLE sgk_sends ADD COLUMN IF NOT EXISTS weight_kg NUMERIC(10,1)`))
      .then(() => query(`ALTER TABLE sgk_sends ADD COLUMN IF NOT EXISTS unweighed_lines INTEGER NOT NULL DEFAULT 0`))
      .then(() => query(`ALTER TABLE sgk_sends ADD COLUMN IF NOT EXISTS collections_sent BOOLEAN NOT NULL DEFAULT false`))
      .then(() => query(`ALTER TABLE sgk_sends ADD COLUMN IF NOT EXISTS emailed BOOLEAN NOT NULL DEFAULT true`))
      .then(() => query(`CREATE INDEX IF NOT EXISTS idx_sgk_sends_day ON sgk_sends (list_date, batch_no)`))
      .then(() => query(
        `CREATE TABLE IF NOT EXISTS sgk_mail_log (
           id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
           list_date DATE NOT NULL,
           send_id UUID,
           kind TEXT NOT NULL,
           recipient TEXT NOT NULL,
           subject TEXT NOT NULL,
           sent_by TEXT,
           ok BOOLEAN NOT NULL,
           error TEXT,
           provider_id TEXT,
           created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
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

/** Where the order list goes. The warehouse staging site never emails SGK unless a test address is set. */
export function sgkRecipient(): string {
  const set = String(process.env.SGK_EMAIL_TO || '').trim();
  if (set) return set;
  if (process.env.WAREHOUSE_ENV === 'staging') throw new SgkMailError(409, 'Staging does not email SGK. Set SGK_EMAIL_TO to a test address to try it.');
  return SGK_OPERATIONS;
}

/** Where the collection request goes. Same staging rule; SGK_COLLECTIONS_EMAIL_TO overrides it. */
export function collectionsRecipient(): string {
  const set = String(process.env.SGK_COLLECTIONS_EMAIL_TO || '').trim();
  if (set) return set;
  if (process.env.WAREHOUSE_ENV === 'staging') throw new SgkMailError(409, 'Staging does not email SGK. Set SGK_COLLECTIONS_EMAIL_TO to a test address to try it.');
  return SGK_COLLECTIONS;
}

function sender(): string {
  const from = String(process.env.SGK_EMAIL_FROM || process.env.RESEND_FROM_CONTACT || process.env.RESEND_FROM_MARKETING || '').trim();
  if (!from) throw new SgkMailError(503, 'No sender is set for the SGK email. Add SGK_EMAIL_FROM (an address on a domain verified in Resend) to the warehouse service.');
  return from;
}

/** A day (YYYY-MM-DD) as people say it. */
export function longDay(date: string): string {
  const parsed = new Date(`${date}T12:00:00Z`);
  return Number.isNaN(parsed.getTime()) ? date : parsed.toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }).replace(',', '');
}

/** The next working day after a date (Monday to Friday). Bank holidays are not known. */
export function nextWorkingDay(date: string): string {
  const day = new Date(`${date}T12:00:00Z`);
  do {
    day.setUTCDate(day.getUTCDate() + 1);
  } while (day.getUTCDay() === 0 || day.getUTCDay() === 6);
  return day.toISOString().slice(0, 10);
}

export function batchFileName(date: string, batchNo: number | null): string {
  return batchNo && batchNo > 1 ? `SGK-orders-${date}-${batchNo}.csv` : `SGK-orders-${date}.csv`;
}

/** The CSVs of a day's batches as one file: the header once, then every batch's rows in the order they were sent. */
export function joinBatchCsvs(csvs: string[]): string {
  const lines = (csv: string) => csv.replace(/^﻿/, '').split(/\r\n|\n/).filter((line) => line.length);
  const all = csvs.map(lines);
  if (!all.length) return '';
  const rows = all.flatMap((list, index) => (index === 0 ? list : list.slice(1)));
  return `﻿${rows.join('\r\n')}\r\n`;
}

/** Splits one CSV line into its fields, honouring quotes. */
function csvFields(line: string): string[] {
  const out: string[] = [];
  let field = '';
  let quoted = false;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index];
    if (quoted) {
      if (char === '"' && line[index + 1] === '"') {
        field += '"';
        index += 1;
      } else if (char === '"') quoted = false;
      else field += char;
    } else if (char === '"') quoted = true;
    else if (char === ',') {
      out.push(field);
      field = '';
    } else field += char;
  }
  out.push(field);
  return out;
}

/** The weight on a CSV: every Item_Wgt added up, and how many lines have none. Quoted line breaks are not expected. */
export function csvWeight(csv: string): { kg: number; unweighed: number } {
  const lines = csv.replace(/^﻿/, '').split(/\r\n|\n/).filter((line) => line.length);
  if (!lines.length) return { kg: 0, unweighed: 0 };
  const column = csvFields(lines[0]).indexOf('Item_Wgt');
  if (column < 0) return { kg: 0, unweighed: 0 };
  let kg = 0;
  let unweighed = 0;
  for (const line of lines.slice(1)) {
    const value = Number(csvFields(line)[column]);
    if (Number.isFinite(value) && value > 0) kg += value;
    else unweighed += 1;
  }
  return { kg: Math.round(kg * 10) / 10, unweighed };
}

export function formatKg(kg: number): string {
  return `${Number.isInteger(kg) ? kg : kg.toFixed(1)} kg`;
}

type Attachment = { filename: string; csv: string };

/** One email through Resend. Returns Resend's id for the message. */
async function sendResend(input: { to: string; subject: string; text: string; attachment?: Attachment }): Promise<string> {
  const key = String(process.env.RESEND_API_KEY || '').trim();
  if (!key) throw new SgkMailError(503, "The warehouse has no RESEND_API_KEY, so it cannot send email. Add the shop's Resend key to the warehouse service.");
  const from = sender();
  const replyTo = String(process.env.SGK_EMAIL_REPLY_TO || '').trim();
  const cc = String(process.env.SGK_EMAIL_CC || '').split(',').map((value) => value.trim()).filter(Boolean);
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from,
      to: [input.to],
      ...(cc.length ? { cc } : {}),
      ...(replyTo ? { reply_to: replyTo } : {}),
      subject: input.subject,
      text: input.text,
      ...(input.attachment ? { attachments: [{ filename: input.attachment.filename, content: Buffer.from(input.attachment.csv, 'utf8').toString('base64') }] } : {}),
    }),
    signal: AbortSignal.timeout(30_000),
  });
  const data = (await response.json().catch(() => ({}))) as { id?: string; message?: string; name?: string };
  if (!response.ok || !data.id) throw new SgkMailError(502, `Resend did not send it: ${data.message || data.name || response.status}`);
  return data.id;
}

/** Sends the order CSV to SGK operations. */
export async function emailCsvToSgk(input: { subject: string; text: string; filename: string; csv: string }): Promise<{ to: string; id: string }> {
  const to = sgkRecipient();
  const id = await sendResend({ to, subject: input.subject, text: input.text, attachment: { filename: input.filename, csv: input.csv } });
  return { to, id };
}

export type CollectionRequest = {
  /** The day the list was sent. */
  date: string;
  orders: number;
  kg: number;
  unweighed: number;
  /** The day SGK is asked to collect (YYYY-MM-DD). */
  collectionOn: string;
  kind: 'new' | 'more' | 'again';
  /** Set when the collection is asked for on its own, with no CSV: the SGK order numbers to be collected. */
  orderNumbers?: string[];
};

export function collectionSubject(input: CollectionRequest): string {
  const prefix = input.kind === 'more' ? 'Additional collection' : input.kind === 'again' ? 'Collection request, sent again' : 'Collection request';
  const named = input.orderNumbers ? ` [${input.collectionOn}] ${input.orderNumbers.join(' ')}` : '';
  return `${prefix}: ${input.orders} ${input.orders === 1 ? 'order' : 'orders'}, ${longDay(input.collectionOn)} ${COLLECTION_TIME}${named}`;
}

/** The collection request: address and contact, orders, preferred date and time, weight, vehicle. */
export function collectionText(input: CollectionRequest): string {
  const lead = input.kind === 'more' && input.orderNumbers
    ? `Please add these Bisley orders to the collection already booked for ${longDay(input.collectionOn)} at ${COLLECTION_TIME}.`
    : input.kind === 'more'
    ? `More Bisley orders to collect on the same collection. These are in addition to the earlier request sent ${longDay(input.date)}.`
    : input.kind === 'again'
      ? 'This collection request is being sent again. If you already have it, nothing has changed.'
      : 'Please arrange a collection of Bisley orders for delivery.';
  const weight = input.unweighed
    ? `${formatKg(input.kg)} (${input.unweighed} ${input.unweighed === 1 ? 'line has' : 'lines have'} no weight on the list, so the true weight is higher)`
    : formatKg(input.kg);
  return [
    lead,
    '',
    'Collection address',
    ...collectionAddressLines(),
    `Contact: ${WAREHOUSE_COLLECTION.contactName}, ${WAREHOUSE_COLLECTION.phone}, ${WAREHOUSE_COLLECTION.email}`,
    '',
    `Total orders to be collected: ${input.orders}`,
    `Preferred collection: ${longDay(input.collectionOn)} at ${COLLECTION_TIME}`,
    `Total weight of the goods: ${weight}`,
    `Vehicle requirements: ${VEHICLE_REQUIREMENTS}`,
    '',
    input.orderNumbers ? `Order numbers: ${input.orderNumbers.join(', ')}` : `The order list as a CSV has gone to ${SGK_OPERATIONS}.`,
    '',
    'Reply to this email with any questions.',
    '',
    'Bisley Shop warehouse',
  ].join('\n');
}

/** A collection asked for on its own goes to SGK operations. Recorded in the mail log, sent or not. */
export async function requestCollection(input: { request: CollectionRequest; by: string }): Promise<{ to: string }> {
  await ensureSgkSendTables();
  const to = sgkRecipient();
  const subject = collectionSubject(input.request);
  const entry = { date: input.request.date, sendId: null, kind: 'collection' as const, recipient: to, subject, by: input.by };
  try {
    const id = await sendResend({ to, subject, text: collectionText(input.request) });
    await logMail({ ...entry, ok: true, providerId: id });
    return { to };
  } catch (error) {
    await logMail({ ...entry, ok: false, error: error instanceof Error ? error.message : 'failed' });
    throw error;
  }
}

/** The order numbers already on a collection request for that day, so the same goods are not asked for twice by mistake. */
export async function collectionAlreadyRequested(collectionOn: string, orderNumbers: string[]): Promise<string[]> {
  await ensureSgkSendTables();
  const found = await query(
    `SELECT subject FROM sgk_mail_log WHERE ok AND kind = 'collection' AND subject LIKE $1`,
    [`%[${collectionOn}]%`],
  );
  const asked = found.rows.map((row: { subject: string }) => row.subject).join(' ');
  return orderNumbers.filter((number) => asked.includes(number));
}

/**
 * The collection still to come: the earliest asked-for day that is after today, or today before the collection time.
 * Days are YYYY-MM-DD; now is the London date and hour.
 */
export function pickCurrentCollection(days: string[], now: { date: string; hour: number }): string | null {
  const open = [...new Set(days)].filter((day) => /^\d{4}-\d{2}-\d{2}$/.test(day) && (day > now.date || (day === now.date && now.hour < 16))).sort();
  return open[0] || null;
}

function londonNow(): { date: string; hour: number } {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date()).map((part) => [part.type, part.value]));
  return { date: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour) };
}

/** The SGK collection still to come that was asked for (by a day's list or a collection request), or null. */
export async function currentCollection(): Promise<string | null> {
  await ensureSgkSendTables();
  const now = londonNow();
  const lists = await query(`SELECT DISTINCT to_char(collection_on, 'YYYY-MM-DD') AS day FROM sgk_sends WHERE collections_sent AND collection_on >= $1::date`, [now.date]);
  const asked = await query(`SELECT subject FROM sgk_mail_log WHERE ok AND kind = 'collection' AND created_at > NOW() - INTERVAL '14 days'`);
  const days = [
    ...(lists.rows as { day: string }[]).map((row) => row.day),
    ...(asked.rows as { subject: string }[]).map((row) => row.subject.match(/\[(\d{4}-\d{2}-\d{2})\]/)?.[1] || ''),
  ];
  return pickCurrentCollection(days, now);
}

/** Tells SGK collections that more orders join a collection already booked. Logged, sent or not. */
export async function emailAddedToCollection(input: { collectionOn: string; orderNumbers: string[]; kg: number; by: string }): Promise<{ to: string }> {
  await ensureSgkSendTables();
  const request: CollectionRequest = { date: londonNow().date, orders: input.orderNumbers.length, kg: input.kg, unweighed: 0, collectionOn: input.collectionOn, kind: 'more', orderNumbers: input.orderNumbers };
  const subject = collectionSubject(request);
  const entry = { date: request.date, sendId: null, kind: 'collection' as const, subject, by: input.by };
  try {
    const sent = await emailCollectionRequest(request);
    await logMail({ ...entry, recipient: sent.to, ok: true, providerId: sent.id });
    return { to: sent.to };
  } catch (error) {
    await logMail({ ...entry, recipient: SGK_COLLECTIONS, ok: false, error: error instanceof Error ? error.message : 'failed' });
    throw error;
  }
}

/** Sends the collection request to SGK collections. */
export async function emailCollectionRequest(input: CollectionRequest): Promise<{ to: string; id: string }> {
  const to = collectionsRecipient();
  const id = await sendResend({ to, subject: collectionSubject(input), text: collectionText(input) });
  return { to, id };
}

export function mailText(input: { date: string; orders: number; kind: 'first' | 'more' | 'day' | 'batch' | 'updated' }): string {
  const lead = input.kind === 'updated'
    ? `This is the updated full list for ${longDay(input.date)}, now including further orders. Orders you already have on it are not new.`
    : input.kind === 'more'
    ? `Further Bisley orders for delivery, added to ${longDay(input.date)}.`
    : input.kind === 'day'
      ? `This is the full list for ${longDay(input.date)} sent again. Orders you already have on it are not new.`
      : input.kind === 'batch'
        ? `This list from ${longDay(input.date)} is being sent again. The orders on it are not new.`
        : `Bisley orders for delivery, ${longDay(input.date)}.`;
  return `${lead}\n\n${input.orders} ${input.orders === 1 ? 'order is' : 'orders are'} on the attached CSV in your upload layout. Driver notes say whether each one is hallway delivery or room of choice.\n\nA collection request has gone to ${SGK_COLLECTIONS}.\n\nReply to this email with any questions.\n\nBisley Shop warehouse`;
}

type SendRow = {
  id: string; list_date: string; batch_no: number; csv: string; order_count: number; pick_list_ids: string[]; recipient: string; subject: string;
  sent_by: string | null; sent_at: string; resend_count: number; last_resent_at: string | null;
  collection_on: string | null; weight_kg: string | null; unweighed_lines: number; collections_sent: boolean;
};

/** A day's date from a row, as YYYY-MM-DD whatever the driver returns for DATE. */
function dateOf(value: unknown): string {
  if (value instanceof Date) return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit' }).format(value);
  return String(value || '').slice(0, 10);
}

export async function nextBatchNo(date: string): Promise<number> {
  await ensureSgkSendTables();
  const found = await query(`SELECT COALESCE(MAX(batch_no), 0)::int AS last FROM sgk_sends WHERE list_date = $1`, [date]);
  return Number(found.rows[0]?.last || 0) + 1;
}

export async function logMail(input: { date: string; sendId: string | null; kind: 'send' | 'resend' | 'collection' | 'collection-resend'; recipient: string; subject: string; by: string; ok: boolean; error?: string; providerId?: string }): Promise<void> {
  await ensureSgkSendTables();
  await query(
    `INSERT INTO sgk_mail_log (list_date, send_id, kind, recipient, subject, sent_by, ok, error, provider_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [input.date, input.sendId, input.kind, input.recipient, input.subject, input.by, input.ok, input.error || null, input.providerId || null],
  ).catch((error) => console.warn('SGK mail log failed', error instanceof Error ? error.message : 'failed'));
}

export async function saveBatch(input: { date: string; batchNo: number; csv: string; orders: number; pickListIds: string[]; recipient: string; subject: string; by: string; providerId: string; collectionOn: string; kg: number; unweighed: number; emailed?: boolean }): Promise<string> {
  await ensureSgkSendTables();
  const saved = await query(
    `INSERT INTO sgk_sends (list_date, batch_no, csv, order_count, pick_list_ids, recipient, subject, sent_by, collection_on, weight_kg, unweighed_lines, emailed)
     VALUES ($1, $2, $3, $4, $5::uuid[], $6, $7, $8, $9, $10, $11, $12) RETURNING id`,
    [input.date, input.batchNo, input.csv, input.orders, input.pickListIds, input.recipient, input.subject, input.by, input.collectionOn, input.kg, input.unweighed, input.emailed !== false],
  );
  const id = String(saved.rows[0].id);
  if (input.emailed === false) return id;
  await logMail({ date: input.date, sendId: id, kind: 'send', recipient: input.recipient, subject: input.subject, by: input.by, ok: true, providerId: input.providerId });
  return id;
}

/** Sends the collection request for a saved batch and records it. Never throws: the CSV is already with SGK. */
export async function sendCollectionForBatch(input: { sendId: string; date: string; request: CollectionRequest; by: string }): Promise<{ ok: true; to: string } | { ok: false; error: string }> {
  const subject = collectionSubject(input.request);
  const kind = input.request.kind === 'again' ? 'collection-resend' : 'collection';
  try {
    const sent = await emailCollectionRequest(input.request);
    await query(`UPDATE sgk_sends SET collections_sent = true WHERE id = $1`, [input.sendId]);
    await logMail({ date: input.date, sendId: input.sendId, kind, recipient: sent.to, subject, by: input.by, ok: true, providerId: sent.id });
    return { ok: true, to: sent.to };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'failed';
    await logMail({ date: input.date, sendId: input.sendId, kind, recipient: SGK_COLLECTIONS, subject, by: input.by, ok: false, error: message });
    return { ok: false, error: message };
  }
}

export type SgkDay = {
  date: string;
  orders: number;
  batches: { id: string; pickListIds: string[]; batchNo: number; orders: number; sentAt: string; sentBy: string | null; recipient: string; resendCount: number; lastResentAt: string | null; collectionOn: string | null; weightKg: number | null; collectionsSent: boolean; emailed: boolean }[];
};

/** Every day that has been sent, newest first, with its batches. The CSV itself stays out of the list. */
export async function listDays(): Promise<SgkDay[]> {
  await ensureSgkSendTables();
  const found = await query(
    `SELECT id, list_date, batch_no, order_count, pick_list_ids, recipient, sent_by, sent_at, resend_count, last_resent_at, collection_on, weight_kg, collections_sent, emailed
       FROM sgk_sends ORDER BY list_date DESC, batch_no ASC LIMIT 800`,
  );
  const days = new Map<string, SgkDay>();
  for (const row of found.rows as any[]) {
    const date = dateOf(row.list_date);
    const day = days.get(date) || { date, orders: 0, batches: [] };
    day.orders += Number(row.order_count);
    day.batches.push({
      id: String(row.id), pickListIds: ((row.pick_list_ids || []) as unknown[]).map(String), batchNo: Number(row.batch_no), orders: Number(row.order_count), sentAt: new Date(row.sent_at).toISOString(),
      sentBy: row.sent_by || null, recipient: row.recipient, resendCount: Number(row.resend_count), lastResentAt: row.last_resent_at ? new Date(row.last_resent_at).toISOString() : null,
      collectionOn: row.collection_on ? dateOf(row.collection_on) : null, weightKg: row.weight_kg == null ? null : Number(row.weight_kg), collectionsSent: Boolean(row.collections_sent), emailed: row.emailed !== false,
    });
    days.set(date, day);
  }
  return [...days.values()];
}

export async function batchesForDay(date: string): Promise<SendRow[]> {
  await ensureSgkSendTables();
  const found = await query(`SELECT * FROM sgk_sends WHERE list_date = $1 ORDER BY batch_no`, [date]);
  return (found.rows as any[]).map((row) => ({ ...row, list_date: dateOf(row.list_date), collection_on: row.collection_on ? dateOf(row.collection_on) : null }));
}

/** The saved file for a batch, or for the whole day. */
export async function savedFile(date: string, sendId?: string): Promise<{ filename: string; csv: string; orders: number }> {
  const batches = await batchesForDay(date);
  const picked = sendId ? batches.filter((batch) => batch.id === sendId) : batches;
  if (!picked.length) throw new SgkMailError(404, 'No SGK list was sent on that day');
  return {
    filename: sendId ? batchFileName(date, picked[0].batch_no) : batchFileName(date, null),
    csv: sendId ? picked[0].csv : joinBatchCsvs(picked.map((batch) => batch.csv)),
    orders: picked.reduce((sum, batch) => sum + Number(batch.order_count), 0),
  };
}

/** Sends a saved batch, or the whole day, again: the CSV to operations and the collection request to collections. */
export async function resend(input: { date: string; sendId?: string; by: string }): Promise<{ to: string; orders: number; filename: string; collectionsTo: string | null; collectionError: string | null }> {
  const batches = await batchesForDay(input.date);
  const picked = input.sendId ? batches.filter((batch) => batch.id === input.sendId) : batches;
  if (!picked.length) throw new SgkMailError(404, input.sendId ? 'That list was not found on that day' : 'No SGK list was sent on that day');
  const file = await savedFile(input.date, input.sendId);
  const whole = !input.sendId;
  const subject = whole
    ? `Bisley orders for SGK, ${longDay(input.date)}: full list sent again`
    : `Bisley orders for SGK, ${longDay(input.date)}${picked[0].batch_no > 1 ? ` (list ${picked[0].batch_no})` : ''}: sent again`;
  try {
    const sent = await emailCsvToSgk({ subject, text: mailText({ date: input.date, orders: file.orders, kind: whole ? 'day' : 'batch' }), filename: file.filename, csv: file.csv });
    await query(`UPDATE sgk_sends SET resend_count = resend_count + 1, last_resent_at = NOW() WHERE id = ANY($1::uuid[])`, [picked.map((batch) => batch.id)]);
    await logMail({ date: input.date, sendId: whole ? null : picked[0].id, kind: 'resend', recipient: sent.to, subject, by: input.by, ok: true, providerId: sent.id });
    // The request goes again with the collection day it first asked for, and the weight from the saved CSV.
    const weight = csvWeight(file.csv);
    const collectionOn = picked.map((batch) => batch.collection_on).filter((value): value is string => !!value).sort().pop() || nextWorkingDay(input.date);
    const collection = await sendCollectionForBatch({ sendId: picked[0].id, date: input.date, by: input.by, request: { date: input.date, orders: file.orders, kg: weight.kg, unweighed: weight.unweighed, collectionOn, kind: 'again' } });
    return { to: sent.to, orders: file.orders, filename: file.filename, collectionsTo: collection.ok ? collection.to : null, collectionError: collection.ok ? null : collection.error };
  } catch (error) {
    await logMail({ date: input.date, sendId: whole ? null : picked[0].id, kind: 'resend', recipient: String(process.env.SGK_EMAIL_TO || SGK_OPERATIONS), subject, by: input.by, ok: false, error: error instanceof Error ? error.message : 'failed' });
    throw error;
  }
}
