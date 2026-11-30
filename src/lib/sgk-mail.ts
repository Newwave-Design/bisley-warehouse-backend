/**
 * Emailing the SGK list to SGK Distribution, and keeping every list as it was sent.
 *
 * The mail goes out through Resend, the same service the shop uses for its own email. Each send is saved as a batch for
 * its London day, with the CSV exactly as it was sent. A day's list is all of that day's batches together, so a second
 * send on the same day adds to the day. Any batch, or the whole day, can be sent again whenever it is needed.
 */
import { query } from '../db/index.js';

export const SGK_TO = 'collections@sgkdistribution.co.uk';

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

/** Where the mail goes. The warehouse staging site never emails SGK unless a test address is set. */
export function sgkRecipient(): string {
  const set = String(process.env.SGK_EMAIL_TO || '').trim();
  if (set) return set;
  if (process.env.WAREHOUSE_ENV === 'staging') throw new SgkMailError(409, 'Staging does not email SGK. Set SGK_EMAIL_TO to a test address to try it.');
  return SGK_TO;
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

/** Sends one CSV to SGK. Returns Resend's id for the message. */
export async function emailCsvToSgk(input: { subject: string; text: string; filename: string; csv: string }): Promise<{ to: string; id: string }> {
  const key = String(process.env.RESEND_API_KEY || '').trim();
  if (!key) throw new SgkMailError(503, "The warehouse has no RESEND_API_KEY, so it cannot send email. Add the shop's Resend key to the warehouse service.");
  const to = sgkRecipient();
  const from = sender();
  const replyTo = String(process.env.SGK_EMAIL_REPLY_TO || '').trim();
  const cc = String(process.env.SGK_EMAIL_CC || '').split(',').map((value) => value.trim()).filter(Boolean);
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from,
      to: [to],
      ...(cc.length ? { cc } : {}),
      ...(replyTo ? { reply_to: replyTo } : {}),
      subject: input.subject,
      text: input.text,
      attachments: [{ filename: input.filename, content: Buffer.from(input.csv, 'utf8').toString('base64') }],
    }),
    signal: AbortSignal.timeout(30_000),
  });
  const data = (await response.json().catch(() => ({}))) as { id?: string; message?: string; name?: string };
  if (!response.ok || !data.id) throw new SgkMailError(502, `Resend did not send it: ${data.message || data.name || response.status}`);
  return { to, id: data.id };
}

export function mailText(input: { date: string; orders: number; kind: 'first' | 'more' | 'day' | 'batch' }): string {
  const lead = input.kind === 'more'
    ? `Further Bisley orders for delivery, added to ${longDay(input.date)}.`
    : input.kind === 'day'
      ? `This is the full list for ${longDay(input.date)} sent again. Orders you already have on it are not new.`
      : input.kind === 'batch'
        ? `This list from ${longDay(input.date)} is being sent again. The orders on it are not new.`
        : `Bisley orders for delivery, ${longDay(input.date)}.`;
  return `${lead}\n\n${input.orders} ${input.orders === 1 ? 'order is' : 'orders are'} on the attached CSV in your upload layout. Driver notes say whether each one is hallway delivery or room of choice.\n\nReply to this email with any questions.\n\nBisley Shop warehouse`;
}

type SendRow = { id: string; list_date: string; batch_no: number; csv: string; order_count: number; pick_list_ids: string[]; recipient: string; subject: string; sent_by: string | null; sent_at: string; resend_count: number; last_resent_at: string | null };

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

export async function logMail(input: { date: string; sendId: string | null; kind: 'send' | 'resend'; recipient: string; subject: string; by: string; ok: boolean; error?: string; providerId?: string }): Promise<void> {
  await ensureSgkSendTables();
  await query(
    `INSERT INTO sgk_mail_log (list_date, send_id, kind, recipient, subject, sent_by, ok, error, provider_id) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [input.date, input.sendId, input.kind, input.recipient, input.subject, input.by, input.ok, input.error || null, input.providerId || null],
  ).catch((error) => console.warn('SGK mail log failed', error instanceof Error ? error.message : 'failed'));
}

export async function saveBatch(input: { date: string; batchNo: number; csv: string; orders: number; pickListIds: string[]; recipient: string; subject: string; by: string; providerId: string }): Promise<string> {
  await ensureSgkSendTables();
  const saved = await query(
    `INSERT INTO sgk_sends (list_date, batch_no, csv, order_count, pick_list_ids, recipient, subject, sent_by)
     VALUES ($1, $2, $3, $4, $5::uuid[], $6, $7, $8) RETURNING id`,
    [input.date, input.batchNo, input.csv, input.orders, input.pickListIds, input.recipient, input.subject, input.by],
  );
  const id = String(saved.rows[0].id);
  await logMail({ date: input.date, sendId: id, kind: 'send', recipient: input.recipient, subject: input.subject, by: input.by, ok: true, providerId: input.providerId });
  return id;
}

export type SgkDay = { date: string; orders: number; batches: { id: string; pickListIds: string[]; batchNo: number; orders: number; sentAt: string; sentBy: string | null; recipient: string; resendCount: number; lastResentAt: string | null }[] };

/** Every day that has been sent, newest first, with its batches. The CSV itself stays out of the list. */
export async function listDays(): Promise<SgkDay[]> {
  await ensureSgkSendTables();
  const found = await query(
    `SELECT id, list_date, batch_no, order_count, pick_list_ids, recipient, sent_by, sent_at, resend_count, last_resent_at FROM sgk_sends ORDER BY list_date DESC, batch_no ASC LIMIT 800`,
  );
  const days = new Map<string, SgkDay>();
  for (const row of found.rows as any[]) {
    const date = dateOf(row.list_date);
    const day = days.get(date) || { date, orders: 0, batches: [] };
    day.orders += Number(row.order_count);
    day.batches.push({
      id: String(row.id), pickListIds: ((row.pick_list_ids || []) as unknown[]).map(String), batchNo: Number(row.batch_no), orders: Number(row.order_count), sentAt: new Date(row.sent_at).toISOString(),
      sentBy: row.sent_by || null, recipient: row.recipient, resendCount: Number(row.resend_count), lastResentAt: row.last_resent_at ? new Date(row.last_resent_at).toISOString() : null,
    });
    days.set(date, day);
  }
  return [...days.values()];
}

export async function batchesForDay(date: string): Promise<SendRow[]> {
  await ensureSgkSendTables();
  const found = await query(`SELECT * FROM sgk_sends WHERE list_date = $1 ORDER BY batch_no`, [date]);
  return (found.rows as any[]).map((row) => ({ ...row, list_date: dateOf(row.list_date) }));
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

/** Sends a saved batch, or the whole day, again, and counts it. */
export async function resend(input: { date: string; sendId?: string; by: string }): Promise<{ to: string; orders: number; filename: string }> {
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
    return { to: sent.to, orders: file.orders, filename: file.filename };
  } catch (error) {
    await logMail({ date: input.date, sendId: whole ? null : picked[0].id, kind: 'resend', recipient: String(process.env.SGK_EMAIL_TO || SGK_TO), subject, by: input.by, ok: false, error: error instanceof Error ? error.message : 'failed' });
    throw error;
  }
}
