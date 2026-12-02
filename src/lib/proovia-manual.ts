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

/** A date typed for a hand booking, YYYY-MM-DD or DD/MM/YYYY, as YYYY-MM-DD. Null when it is not a real day. */
export function manualDay(value: unknown): string | null {
  const given = String(value ?? '').trim();
  const slash = given.match(/^(\d{2})\/(\d{2})\/(\d{4})$/);
  const iso = slash ? `${slash[3]}-${slash[2]}-${slash[1]}` : given;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return null;
  const parsed = new Date(`${iso}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === iso ? iso : null;
}

/** The dates of a hand booking, or why they cannot be used. The delivery date may be left out by older scanners. */
export function manualDates(collection: unknown, delivery: unknown, now = new Date()): { collection: string; delivery: string | null } | { error: string } {
  const from = manualDay(collection);
  if (!from) return { error: 'Choose the Proovia collection date' };
  if (from < now.toLocaleDateString('en-CA', { timeZone: 'Europe/London' })) return { error: 'The collection date has passed' };
  if (!String(delivery ?? '').trim()) return { collection: deskDate(from), delivery: null };
  const to = manualDay(delivery);
  if (!to) return { error: 'The delivery date is not a real date' };
  if (to < from) return { error: 'The delivery date is before the collection date' };
  return { collection: deskDate(from), delivery: deskDate(to) };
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

/** A hand-booked collection has no scans to read: it counts as on its way once its collection day arrives. */
export function manualProoviaDue(collectionDate: unknown, now = new Date()): boolean {
  const day = isoDate(String(collectionDate ?? ''));
  return /^\d{4}-\d{2}-\d{2}$/.test(day) && day <= now.toLocaleDateString('en-CA', { timeZone: 'Europe/London' });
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
