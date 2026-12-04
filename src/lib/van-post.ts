/**
 * Plain emails about van runs, sent through Resend with the shop's own key, the same service the shop's emails use.
 * Staging never emails a real person: it sends to VAN_EMAIL_TEST_TO, or refuses when that is not set.
 */
import { VanRouteError } from './van-routes.js';

/** Where customers' replies go: the shop's orders mailbox, as on the shop's own emails. */
const ORDERS_MAILBOX = 'orders@bisleydirect.co.uk';

/** Deliveries have their own address on the shop's domain. */
const DELIVERIES = 'Bisley Shop <deliveries@bisleydirect.co.uk>';

/**
 * Senders to try, in order, each shown as "Bisley Shop" like the shop's emails: VAN_EMAIL_FROM when set, then the
 * deliveries address, then an address this service already sends from, in case Resend has not verified the first.
 */
export function vanSenders(): string[] {
  const named = (from: string) => `Bisley Shop <${from.match(/<([^>]+)>/)?.[1] ?? from}>`;
  const own = String(process.env.VAN_EMAIL_FROM || '').trim();
  const known = String(process.env.RESEND_FROM_CONTACT || process.env.SGK_EMAIL_FROM || process.env.RESEND_FROM_MARKETING || '').trim();
  return [...new Set([own, DELIVERIES, known ? named(known) : ''].filter(Boolean))];
}

/** Sends one email and returns the address it went to. `copies` are copied in, except when a test address stands in for the real one. `replies` is where a reply goes; left out, it is the orders mailbox. */
export async function sendVanEmail(to: string, subject: string, text: string, copies: string[] = [], replies = ''): Promise<string> {
  const key = String(process.env.RESEND_API_KEY || '').trim();
  if (!key) throw new VanRouteError(503, 'The warehouse cannot send email: it needs the shop\'s RESEND_API_KEY.');
  const test = String(process.env.VAN_EMAIL_TEST_TO || '').trim();
  if (process.env.WAREHOUSE_ENV === 'staging' && !test) throw new VanRouteError(409, 'Staging does not send these emails. Set VAN_EMAIL_TEST_TO to try it.');
  const address = test || to;
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(address)) throw new VanRouteError(409, 'There is no email address to send to.');
  const replyTo = replies || String(process.env.VAN_EMAIL_REPLY_TO || '').trim() || ORDERS_MAILBOX;
  const cc = test ? [] : copies.filter((copy) => copy.toLowerCase() !== address.toLowerCase());
  let status = 0;
  for (const from of vanSenders()) {
    const response = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ from, to: [address], subject, text, reply_to: replyTo, ...(cc.length ? { cc } : {}) }),
      signal: AbortSignal.timeout(20000),
    });
    if (response.ok) return address;
    status = response.status;
    // 403 and 422 are Resend refusing the sender or the request: the next sender may be accepted. Anything else is not about the sender.
    if (status !== 403 && status !== 422) break;
    console.warn(`Resend refused the sender ${from} (${status})`);
  }
  throw new VanRouteError(502, `The email could not be sent (${status}).`);
}

/** Who is copied on every email to MP: MP_COPY_EMAILS (commas between addresses) when set, or Matt and Mark. */
export function mpCopies(): string[] {
  const set = String(process.env.MP_COPY_EMAILS ?? 'matt@ovara.co.uk,mark@ovara.co.uk');
  return [...new Set(set.split(',').map((address) => address.trim()).filter((address) => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(address)))];
}

/** Where MP's replies go: MP_REPLY_TO when set, or Mark. */
export function mpReplyTo(): string {
  return String(process.env.MP_REPLY_TO || '').trim() || 'mark@ovara.co.uk';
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
