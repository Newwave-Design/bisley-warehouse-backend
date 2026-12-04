/**
 * The label PDF SGK sends back for a day's orders (their tracking numbers, 4x6 inch, one label per carton).
 * It is kept against the day the list was sent, so the labels can be printed again at any time from the Lists tab.
 */
import { query } from '../db/index.js';

export const MAX_LABEL_PDF_BYTES = 25 * 1024 * 1024;

export type SgkLabelFile = { id: string; date: string; filename: string; size: number; pages: number | null; uploadedBy: string | null; uploadedAt: string };

let ready: Promise<void> | null = null;

export function ensureSgkLabelFiles(): Promise<void> {
  if (!ready) {
    ready = query(
      `CREATE TABLE IF NOT EXISTS sgk_label_files (
         id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
         list_date DATE NOT NULL,
         filename TEXT NOT NULL,
         pdf BYTEA NOT NULL,
         size_bytes INTEGER NOT NULL,
         uploaded_by TEXT,
         uploaded_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
       )`,
    )
      .then(() => query(`ALTER TABLE sgk_label_files ADD COLUMN IF NOT EXISTS zpl JSONB`))
      .then(() => query(`ALTER TABLE sgk_label_files ADD COLUMN IF NOT EXISTS pages INTEGER`))
      .then(() => query(`ALTER TABLE sgk_label_files ADD COLUMN IF NOT EXISTS orders JSONB`))
      .then(() => query(`ALTER TABLE sgk_label_files ADD COLUMN IF NOT EXISTS order_no TEXT`))
      .then(() => query(`CREATE INDEX IF NOT EXISTS idx_sgk_label_files_day ON sgk_label_files (list_date)`))
      .then(() => undefined)
      .catch((error) => {
        ready = null;
        throw error;
      });
  }
  return ready;
}

/** A PDF starts with %PDF-. Anything else is refused, whatever the file is called. */
export function looksLikePdf(data: unknown): data is Buffer {
  return Buffer.isBuffer(data) && data.length > 8 && data.subarray(0, 5).toString('latin1') === '%PDF-';
}

/** A file name safe to show and to put in a header. */
export function cleanFileName(value: unknown): string {
  const name = String(value || '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
  return name ? (/\.pdf$/i.test(name) ? name : `${name}.pdf`) : 'SGK-labels.pdf';
}

function dateOf(value: unknown): string {
  if (value instanceof Date) return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London', year: 'numeric', month: '2-digit', day: '2-digit' }).format(value);
  return String(value || '').slice(0, 10);
}

/** orderNo: the file is one order's labels (from the SGK API), so every page belongs to that order. */
export async function saveLabelFile(input: { date: string; filename: string; pdf: Buffer; by: string; orderNo?: string }): Promise<SgkLabelFile> {
  await ensureSgkLabelFiles();
  const saved = await query(
    `INSERT INTO sgk_label_files (list_date, filename, pdf, size_bytes, uploaded_by, order_no) VALUES ($1, $2, $3, $4, $5, $6)
     RETURNING id, list_date, filename, size_bytes, pages, uploaded_by, uploaded_at`,
    [input.date, input.filename, input.pdf, input.pdf.length, input.by, input.orderNo || null],
  );
  return toFile(saved.rows[0]);
}

function toFile(row: any): SgkLabelFile {
  return { id: String(row.id), date: dateOf(row.list_date), filename: row.filename, size: Number(row.size_bytes), pages: row.pages == null ? null : Number(row.pages), uploadedBy: row.uploaded_by || null, uploadedAt: new Date(row.uploaded_at).toISOString() };
}

/** The label files for every day, newest upload last within a day. */
export async function labelFilesByDay(): Promise<Map<string, SgkLabelFile[]>> {
  await ensureSgkLabelFiles();
  const found = await query(`SELECT id, list_date, filename, size_bytes, pages, uploaded_by, uploaded_at FROM sgk_label_files ORDER BY list_date DESC, uploaded_at ASC LIMIT 800`);
  const days = new Map<string, SgkLabelFile[]>();
  for (const row of found.rows as any[]) {
    const file = toFile(row);
    days.set(file.date, [...(days.get(file.date) || []), file]);
  }
  return days;
}

export async function labelFilePdf(id: string): Promise<{ filename: string; pdf: Buffer } | null> {
  await ensureSgkLabelFiles();
  const found = await query(`SELECT filename, pdf FROM sgk_label_files WHERE id = $1`, [id]);
  return found.rows[0] ? { filename: found.rows[0].filename, pdf: found.rows[0].pdf } : null;
}

export async function deleteLabelFile(id: string): Promise<boolean> {
  await ensureSgkLabelFiles();
  const removed = await query(`DELETE FROM sgk_label_files WHERE id = $1 RETURNING id`, [id]);
  return removed.rows.length > 0;
}

/**
 * The label jobs a browser made from the PDF: one ZPL job per page, each a picture for the large printer, and the SGK order
 * number each page belongs to (blank when it could not be read). A bare list of jobs is accepted too.
 */
export function cleanLabelUpload(value: unknown): { jobs: string[]; orders: string[] } | null {
  const source = Array.isArray(value) ? { jobs: value, orders: [] } : value && typeof value === 'object' ? (value as { jobs?: unknown; orders?: unknown }) : null;
  if (!source || !Array.isArray(source.jobs) || !source.jobs.length || source.jobs.length > 500) return null;
  const jobs = source.jobs.map((job) => (typeof job === 'string' ? job.trim() : ''));
  if (!jobs.every((job) => job.startsWith('^XA') && job.endsWith('^XZ') && job.length < 400_000)) return null;
  const given = Array.isArray(source.orders) ? source.orders : [];
  const orders = jobs.map((_job, index) => {
    const order = typeof given[index] === 'string' ? (given[index] as string).trim().toUpperCase() : '';
    return /^\d{6}OV$/.test(order) ? order : '';
  });
  return { jobs, orders };
}

export async function saveLabelZpl(id: string, upload: { jobs: string[]; orders: string[] }): Promise<boolean> {
  await ensureSgkLabelFiles();
  // SGK's API labels carry no readable text: the file's own order number fills every page.
  const own = (await query(`SELECT order_no FROM sgk_label_files WHERE id = $1`, [id])).rows[0]?.order_no as string | undefined;
  if (own) upload = { ...upload, orders: upload.jobs.map(() => own) };
  const saved = await query(
    `UPDATE sgk_label_files SET zpl = $2::jsonb, orders = $3::jsonb, pages = $4 WHERE id = $1 RETURNING id`,
    [id, JSON.stringify(upload.jobs), JSON.stringify(upload.orders), upload.jobs.length],
  );
  return saved.rows.length > 0;
}

/** The ready-to-print jobs for a file, or null when it has not been converted yet. */
export async function labelFileZpl(id: string): Promise<{ filename: string; jobs: string[]; orders: string[] } | null> {
  await ensureSgkLabelFiles();
  const found = await query(`SELECT filename, zpl, orders FROM sgk_label_files WHERE id = $1`, [id]);
  const row = found.rows[0];
  if (!row || !Array.isArray(row.zpl)) return null;
  return { filename: row.filename, jobs: row.zpl as string[], orders: Array.isArray(row.orders) ? (row.orders as string[]) : [] };
}

/** How many labels each SGK order number has across the stored files (newest file wins when an order is in two). */
export async function labelCountsByOrder(): Promise<Map<string, number>> {
  await ensureSgkLabelFiles();
  const found = await query(`SELECT orders FROM sgk_label_files WHERE orders IS NOT NULL ORDER BY uploaded_at ASC LIMIT 400`);
  const counts = new Map<string, number>();
  for (const row of found.rows as { orders: unknown }[]) {
    const here = new Map<string, number>();
    for (const order of Array.isArray(row.orders) ? (row.orders as string[]) : []) if (order) here.set(order, (here.get(order) || 0) + 1);
    for (const [order, count] of here) counts.set(order, count);
  }
  return counts;
}

/** How many label pages are ready to print for each day (YYYY-MM-DD), from the prepared files. */
export async function labelPagesByDay(): Promise<Record<string, number>> {
  await ensureSgkLabelFiles();
  const found = await query(`SELECT list_date, COALESCE(SUM(pages), 0)::int AS pages FROM sgk_label_files WHERE zpl IS NOT NULL GROUP BY list_date`);
  const days: Record<string, number> = {};
  for (const row of found.rows as { list_date: unknown; pages: number }[]) if (Number(row.pages) > 0) days[dateOf(row.list_date)] = Number(row.pages);
  return days;
}

/** Every prepared label for a day, in the order the files were added and the pages run. */
export async function labelJobsForDay(date: string): Promise<string[]> {
  await ensureSgkLabelFiles();
  const found = await query(`SELECT zpl FROM sgk_label_files WHERE list_date = $1 AND zpl IS NOT NULL ORDER BY uploaded_at ASC`, [date]);
  return (found.rows as { zpl: string[] }[]).flatMap((row) => (Array.isArray(row.zpl) ? row.zpl : []));
}

/** The print jobs for one SGK order: its pages from the newest file that has it. Empty when there are none. */
export async function labelJobsForOrder(orderNo: string): Promise<string[]> {
  await ensureSgkLabelFiles();
  const found = await query(
    `SELECT zpl, orders FROM sgk_label_files WHERE orders IS NOT NULL AND zpl IS NOT NULL AND jsonb_exists(orders, $1) ORDER BY uploaded_at DESC LIMIT 1`,
    [orderNo],
  );
  const row = found.rows[0] as { zpl: string[]; orders: string[] } | undefined;
  if (!row) return [];
  return row.zpl.filter((_job, index) => row.orders[index] === orderNo);
}

/** Label pages whose order number could not be read, by the day they were added. */
export async function unassignedJobsByDay(): Promise<Map<string, string[]>> {
  await ensureSgkLabelFiles();
  const found = await query(`SELECT list_date, zpl, orders FROM sgk_label_files WHERE zpl IS NOT NULL ORDER BY uploaded_at ASC LIMIT 400`);
  const days = new Map<string, string[]>();
  for (const row of found.rows as { list_date: unknown; zpl: string[]; orders: string[] | null }[]) {
    const orders = Array.isArray(row.orders) ? row.orders : [];
    const date = dateOf(row.list_date);
    row.zpl.forEach((job, index) => {
      if (orders[index]) return;
      days.set(date, [...(days.get(date) || []), job]);
    });
  }
  return days;
}
