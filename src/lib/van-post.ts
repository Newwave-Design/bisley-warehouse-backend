/**
 * Plain emails about van runs, sent through Resend. Staging never emails a real person: it sends to
 * VAN_EMAIL_TEST_TO, or refuses when that is not set.
 */
import { VanRouteError } from './van-routes.js';

/** Sends one email and returns the address it went to. */
export async function sendVanEmail(to: string, subject: string, text: string): Promise<string> {
  const key = String(process.env.RESEND_API_KEY || '').trim();
  const from = String(process.env.VAN_EMAIL_FROM || process.env.RESEND_FROM_CONTACT || '').trim();
  if (!key || !from) throw new VanRouteError(503, 'The warehouse has no email sender set up (RESEND_API_KEY and VAN_EMAIL_FROM).');
  const test = String(process.env.VAN_EMAIL_TEST_TO || '').trim();
  if (process.env.WAREHOUSE_ENV === 'staging' && !test) throw new VanRouteError(409, 'Staging does not send these emails. Set VAN_EMAIL_TEST_TO to try it.');
  const address = test || to;
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(address)) throw new VanRouteError(409, 'There is no email address to send to.');
  const replyTo = String(process.env.VAN_EMAIL_REPLY_TO || '').trim();
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from, to: [address], subject, text, ...(replyTo ? { reply_to: replyTo } : {}) }),
    signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) throw new VanRouteError(502, `The email could not be sent (${response.status}).`);
  return address;
}

/** MP's address for run emails. */
export function mpAddress(): string {
  return String(process.env.MP_BOOKING_EMAIL || '').trim() || 'Mpservicesltd2020@gmail.com';
}

export function longDay(date: string | null | undefined): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(date || ''))) return '';
  return new Intl.DateTimeFormat('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${date}T12:00:00Z`)).replace(',', '');
}

export const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
