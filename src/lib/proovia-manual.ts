/**
 * Proovia without their API (no PROOVIA_API_KEY): the collection is booked on Proovia's own site, recorded here, and
 * the label Proovia gives is attached on the desk so the scanner can print it.
 */
import { randomBytes } from 'node:crypto';
import { query } from '../db/index.js';
import { deskDate, isoDate } from './proovia.js';
import { isWorkingIsoDay } from './working-days.js';

const DAYS_OFFERED = 10;
export const PROOVIA_LABEL_LIMIT = 5 * 1024 * 1024;

/** Our own reference for a booking made by hand. It stays on the booking when Proovia's tracking number is added. */
export function manualProoviaRef(): string {
  return `PVM-${randomBytes(4).toString('hex').toUpperCase()}`;
}

export function isManualProoviaRef(value: unknown): boolean {
  return String(value ?? '').startsWith('PVM-');
}

/** The next working days, each offering ground floor and first floor. The shape matches the other couriers' quotes. */
export function manualProoviaQuote(now = new Date()) {
  const day = new Date(`${now.toLocaleDateString('en-CA', { timeZone: 'Europe/London' })}T12:00:00Z`);
  const collectionDates = [];
  while (collectionDates.length < DAYS_OFFERED) {
    const iso = day.toISOString().slice(0, 10);
    if (isWorkingIsoDay(iso)) {
      const services = [['ground', 'ground floor'], ['first_floor', 'first floor']].map(([level, floor]) => ({
        code: `${level}|${iso}`,
        name: `Proovia ${floor}`,
        ruleMatch: false,
        ruleName: '',
        collectionDate: deskDate(iso),
        estimatedDeliveryDate: '',
      }));
      collectionDates.push({ date: deskDate(iso), services });
    }
    day.setUTCDate(day.getUTCDate() + 1);
  }
  return { booked: false, manual: true, collectionDate: collectionDates[0].date, collectionDates, services: collectionDates[0].services };
}

/** The dates a person chose, as YYYY-MM-DD or empty. Delivery cannot be before collection. */
export function manualDates(collection: unknown, delivery: unknown): { collection: string; delivery: string } {
  const day = (value: unknown, label: string) => {
    const text = String(value ?? '').trim();
    if (!text) return '';
    const iso = isoDate(text);
    const real = /^\d{4}-\d{2}-\d{2}$/.test(iso) && new Date(`${iso}T12:00:00Z`).toJSON()?.slice(0, 10) === iso;
    if (!real) throw Object.assign(new Error(`That ${label} date is not a date`), { status: 400 });
    return iso;
  };
  const dates = { collection: day(collection, 'collection'), delivery: day(delivery, 'delivery') };
  if (dates.collection && dates.delivery && dates.delivery < dates.collection) {
    throw Object.assign(new Error('The delivery date is before the collection date'), { status: 400 });
  }
  return dates;
}

export type ProoviaLabelFormat = 'PDF' | 'PNG' | 'JPG';

/** Reads the file's own first bytes: the name and the browser's type are not trusted. */
export function prooviaLabelFormat(bytes: Buffer): ProoviaLabelFormat | null {
  if (bytes.subarray(0, 5).toString('latin1') === '%PDF-') return 'PDF';
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'PNG';
  if (bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) return 'JPG';
  return null;
}

export async function saveProoviaLabel(orderRef: string, bytes: Buffer, format: ProoviaLabelFormat, by: string): Promise<void> {
  await query(
    `INSERT INTO proovia_labels (order_ref, content, format, uploaded_by)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (order_ref) DO UPDATE SET content = EXCLUDED.content, format = EXCLUDED.format,
       uploaded_by = EXCLUDED.uploaded_by, uploaded_at = NOW()`,
    [orderRef, bytes, format, by],
  );
}

export async function readProoviaLabel(orderRef: string): Promise<{ content: string; format: ProoviaLabelFormat } | null> {
  const found = await query('SELECT content, format FROM proovia_labels WHERE order_ref = $1', [orderRef]);
  const row = found.rows[0] as { content: Buffer; format: ProoviaLabelFormat } | undefined;
  return row ? { content: row.content.toString('base64'), format: row.format } : null;
}

export async function dropProoviaLabel(orderRef: string): Promise<void> {
  await query('DELETE FROM proovia_labels WHERE order_ref = $1', [orderRef]);
}
