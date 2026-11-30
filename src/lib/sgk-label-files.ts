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

export async function saveLabelFile(input: { date: string; filename: string; pdf: Buffer; by: string }): Promise<SgkLabelFile> {
  await ensureSgkLabelFiles();
  const saved = await query(
    `INSERT INTO sgk_label_files (list_date, filename, pdf, size_bytes, uploaded_by) VALUES ($1, $2, $3, $4, $5)
     RETURNING id, list_date, filename, size_bytes, pages, uploaded_by, uploaded_at`,
    [input.date, input.filename, input.pdf, input.pdf.length, input.by],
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

/** The label jobs a browser made from the PDF: one ZPL job per page, each a picture for the large printer. */
export function cleanZplJobs(value: unknown): string[] | null {
  if (!Array.isArray(value) || !value.length || value.length > 500) return null;
  const jobs = value.map((job) => (typeof job === 'string' ? job.trim() : ''));
  return jobs.every((job) => job.startsWith('^XA') && job.endsWith('^XZ') && job.length < 400_000) ? jobs : null;
}

export async function saveLabelZpl(id: string, jobs: string[]): Promise<boolean> {
  await ensureSgkLabelFiles();
  const saved = await query(`UPDATE sgk_label_files SET zpl = $2::jsonb, pages = $3 WHERE id = $1 RETURNING id`, [id, JSON.stringify(jobs), jobs.length]);
  return saved.rows.length > 0;
}

/** The ready-to-print jobs for a file, or null when it has not been converted yet. */
export async function labelFileZpl(id: string): Promise<{ filename: string; jobs: string[] } | null> {
  await ensureSgkLabelFiles();
  const found = await query(`SELECT filename, zpl FROM sgk_label_files WHERE id = $1`, [id]);
  const row = found.rows[0];
  if (!row || !Array.isArray(row.zpl)) return null;
  return { filename: row.filename, jobs: row.zpl as string[] };
}
