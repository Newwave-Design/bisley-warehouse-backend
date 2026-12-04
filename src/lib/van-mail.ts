/**
 * The email that tells a customer which day the van is coming. Sent through Resend, like the SGK emails.
 * Staging never emails a customer: it sends to VAN_EMAIL_TEST_TO, or refuses when that is not set.
 */
import { VanRouteError, deliveryDay, longDate, type RouteView, type StopView } from './van-routes.js';
import { clockTime, parseClock } from './van-planner.js';
import { sendVanEmail } from './van-post.js';

/** An hour and a half either side of the planned arrival, as on the tracking page: 10:40 is "between 09:10 and 12:10". */
export function arrivalWindow(arrive: string | null | undefined, leaves?: string | null): string {
  const minutes = parseClock(arrive);
  if (minutes == null) return '';
  // Never earlier than the van leaves the warehouse.
  const from = Math.max(parseClock(leaves) ?? 0, minutes - 90);
  return `between ${clockTime(from)} and ${clockTime(Math.min(23 * 60 + 59, minutes + 90))}`;
}

export function dateEmail(stop: StopView, route: RouteView): { subject: string; text: string } {
  const date = deliveryDay(stop, route.date);
  const [y, m, d] = date.split('-').map(Number);
  const day = new Intl.DateTimeFormat('en-GB', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' }).format(new Date(Date.UTC(y, m - 1, d)));
  // The planned arrivals are for the run's delivery day, so an order delivering another day has no time to give.
  const runDay = route.deliveryDate || route.date;
  // A shared run's arrival times are not reliable: the customer gets the day only.
  const window = date === runDay && !route.shared ? arrivalWindow(stop.timing?.arrive, route.startTime) : '';
  const first = stop.customerName.split(' ')[0] || 'there';
  const order = stop.pickListNumber ? ` (${stop.pickListNumber})` : '';
  const lines = [
    `Hello ${first},`,
    '',
    `Your Bisley order${order} will be delivered ${date === runDay ? 'by our own van ' : ''}on ${day}${window ? `, ${window}` : ''}.`,
    '',
    'What is coming:',
    ...stop.items.map((item) => `  ${item.qty} x ${item.title}`),
    '',
    `Delivery address: ${[...stop.addressLines, stop.postcode].filter(Boolean).join(', ')}`,
    '',
    'Please reply to this email to confirm that someone will be in, or to tell us the day does not suit you.',
    '',
    'Thank you,',
    'Bisley Direct',
  ];
  return { subject: `Your Bisley delivery on ${longDate(date)}`, text: lines.join('\n') };
}

export async function sendDateEmail(stop: StopView, route: RouteView, override?: { subject?: string; text?: string }): Promise<{ to: string; subject: string }> {
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(stop.email)) throw new VanRouteError(409, 'This stop has no email address. Call the customer instead.');
  if (!route.date) throw new VanRouteError(409, 'This run has no date to tell the customer yet.');
  const draft = dateEmail(stop, route);
  const subject = String(override?.subject || '').trim() || draft.subject;
  const text = String(override?.text || '').trim() || draft.text;
  const to = await sendVanEmail(stop.email, subject, text);
  return { to, subject };
}
