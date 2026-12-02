/**
 * MP chooses a run's pickup and delivery dates. They are emailed a secure link; the page it opens shows the drops and
 * takes the two dates. The link works once, for 14 days, while the run has not been locked or left. Only a hash of it
 * is kept. Staging never emails MP: it sends to VAN_EMAIL_TEST_TO, or refuses when that is not set.
 */
import { createHash, randomBytes } from 'node:crypto';
import { query } from '../db/index.js';
import { baseUrl } from './mp-tracking.js';
import { createNotification } from './notifications.js';
import { ukToday } from './van-departure.js';
import { VanRouteError, loadRoute, updateRoute, type RouteView } from './van-routes.js';

const MP_ADDRESS = 'Mpservicesltd2020@gmail.com';
const LINK_DAYS = 14;

const hashOf = (token: string) => createHash('sha256').update(token).digest('hex');
const escape = (value: string) => value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);

function longDay(date: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return '';
  return new Intl.DateTimeFormat('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(`${date}T12:00:00Z`));
}

/** One line per drop: where and how much. Names and street addresses stay in the warehouse system. */
function dropLines(route: Pick<RouteView, 'stops'>): string[] {
  return route.stops.map((stop, index) => `${index + 1}. ${stop.postcode || 'No postcode'}, ${stop.load.pieces} ${stop.load.pieces === 1 ? 'piece' : 'pieces'}, about ${Math.round(stop.load.weightKg)} kg`);
}

export function requestEmail(route: Pick<RouteView, 'name' | 'date' | 'deliveryDate' | 'stops'>, link: string): { subject: string; text: string } {
  const current = route.date ? `Dates at the moment: pickup ${longDay(route.date)}, delivery ${longDay(route.deliveryDate || route.date)}.` : 'No dates are set yet.';
  return {
    subject: `Bisley run ${route.name}: choose pickup and delivery dates`,
    text: [
      'Hello,',
      '',
      `Please choose the pickup and delivery dates for our run "${route.name}" (${route.stops.length} ${route.stops.length === 1 ? 'drop' : 'drops'}).`,
      current,
      '',
      ...dropLines(route),
      '',
      `Choose the dates here (the link works once, for ${LINK_DAYS} days):`,
      link,
      '',
      'Thank you,',
      'Bisley Direct',
    ].join('\n'),
  };
}

export async function sendDateRequest(routeId: string, actor: string): Promise<{ to: string }> {
  const route = await loadRoute(routeId);
  if (route.status !== 'PLANNED') throw new VanRouteError(409, `${route.name} is locked or has left, so its dates cannot be changed by link.`);
  if (!route.stops.length) throw new VanRouteError(409, 'Put the orders on the run first, so MP can see what it is.');
  const key = String(process.env.RESEND_API_KEY || '').trim();
  const from = String(process.env.VAN_EMAIL_FROM || process.env.RESEND_FROM_CONTACT || '').trim();
  if (!key || !from) throw new VanRouteError(503, 'The warehouse has no email sender set up (RESEND_API_KEY and VAN_EMAIL_FROM).');
  const base = baseUrl();
  if (!base) throw new VanRouteError(503, 'No web address is set for the link. Add MP_TRACKING_BASE_URL to the warehouse service.');
  const test = String(process.env.VAN_EMAIL_TEST_TO || '').trim();
  if (process.env.WAREHOUSE_ENV === 'staging' && !test) throw new VanRouteError(409, 'Staging does not email MP. Set VAN_EMAIL_TEST_TO to try it.');
  const to = test || String(process.env.MP_BOOKING_EMAIL || '').trim() || MP_ADDRESS;

  const token = randomBytes(24).toString('base64url');
  const email = requestEmail(route, `${base}/schedule/${token}`);
  const replyTo = String(process.env.VAN_EMAIL_REPLY_TO || '').trim();
  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from, to: [to], subject: email.subject, text: email.text, ...(replyTo ? { reply_to: replyTo } : {}) }),
    signal: AbortSignal.timeout(20000),
  });
  if (!response.ok) throw new VanRouteError(502, `The email could not be sent (${response.status}).`);
  // Saved only once sent, so a failed send leaves an earlier link working.
  await query(
    `UPDATE van_routes SET schedule_token_hash = $2, schedule_sent_at = NOW(), schedule_sent_to = $3, schedule_answered_at = NULL WHERE id = $1`,
    [routeId, hashOf(token), to],
  );
  await createNotification('van_dates', `Asked MP for dates: ${route.name}`, `Emailed ${to} (${actor})`, { link: '/van-routes' });
  return { to };
}

function page(body: string): string {
  return `<!doctype html><html lang="en-GB"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow"><title>Bisley run dates</title>
<style>body{margin:0;background:#f1f2f4;color:#111;font:16px/1.5 Arial,sans-serif}main{max-width:480px;margin:24px auto;background:#fff;border-radius:12px;padding:24px}
h1{font-size:22px;margin:4px 0 8px}.brand{font-weight:700;letter-spacing:2px}label{display:block;margin:14px 0;font-weight:700}input{display:block;margin-top:4px;font-size:16px;padding:8px;width:100%;box-sizing:border-box}
button{font-size:16px;font-weight:700;background:#111;color:#fff;border:0;border-radius:8px;padding:12px;width:100%}ul{padding-left:0;list-style:none}.error{color:#b91c1c;font-weight:700}</style>
</head><body><main><p class="brand">BISLEY</p>${body}</main></body></html>`;
}

const gone = () => ({ status: 404, html: page('<h1>This link is no longer open</h1><p>It has been used, replaced by a newer email, or the run has since been fixed. Please contact Bisley to change the dates.</p>') });

async function routeFor(token: string): Promise<string | null> {
  if (!/^[A-Za-z0-9_-]{32}$/.test(token)) return null;
  const found = await query(
    `SELECT id FROM van_routes WHERE schedule_token_hash = $1 AND schedule_answered_at IS NULL AND status = 'PLANNED'
        AND schedule_sent_at > NOW() - make_interval(days => $2::int)`,
    [hashOf(token), LINK_DAYS],
  );
  return (found.rows[0]?.id as string) || null;
}

export function formPage(route: Pick<RouteView, 'name' | 'date' | 'deliveryDate' | 'stops'>, today: string, error = ''): string {
  return page(`<h1>${escape(route.name)}</h1><p>Choose when you will pick up and when you will deliver.</p>
${error ? `<p class="error">${escape(error)}</p>` : ''}
<ul>${dropLines(route).map((line) => `<li>${escape(line)}</li>`).join('')}</ul>
<form method="post"><label>Pickup date<input type="date" name="collection" required min="${today}" value="${route.date}"></label>
<label>Delivery date<input type="date" name="delivery" required min="${today}" value="${route.deliveryDate || route.date}"></label>
<button type="submit">Confirm these dates</button></form>`);
}

export async function showDateRequest(token: string): Promise<{ status: number; html: string }> {
  const id = await routeFor(token);
  return id ? { status: 200, html: formPage(await loadRoute(id), ukToday()) } : gone();
}

/** Why the two dates cannot be taken; empty when they can. */
export function dateProblem(collection: string, delivery: string, today: string): string {
  const real = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value) && new Date(`${value}T12:00:00Z`).toJSON()?.slice(0, 10) === value;
  if (!real(collection) || !real(delivery)) return 'Choose both dates.';
  if (collection < today) return 'The pickup date has passed.';
  if (delivery < collection) return 'The delivery date is before the pickup date.';
  return '';
}

export async function answerDateRequest(token: string, collection: string, delivery: string): Promise<{ status: number; html: string }> {
  const id = await routeFor(token);
  if (!id) return gone();
  const problem = dateProblem(collection, delivery, ukToday());
  if (problem) return { status: 400, html: formPage(await loadRoute(id), ukToday(), problem) };
  // Claimed first, so two presses cannot both apply.
  const claimed = await query('UPDATE van_routes SET schedule_answered_at = NOW() WHERE id = $1 AND schedule_answered_at IS NULL RETURNING id', [id]);
  if (!claimed.rows.length) return gone();
  try {
    await updateRoute(id, { date: collection, delivery_date: delivery }, 'MP (date link)');
  } catch (error) {
    await query('UPDATE van_routes SET schedule_answered_at = NULL WHERE id = $1', [id]);
    throw error;
  }
  const route = await loadRoute(id);
  await createNotification('van_dates', `MP chose dates: ${route.name}`, `Pickup ${longDay(collection)}, delivery ${longDay(delivery)}`, { link: '/van-routes' });
  return { status: 200, html: page(`<h1>Thank you</h1><p>${escape(route.name)} is set.</p><p><b>Pickup:</b> ${escape(longDay(collection))}<br><b>Delivery:</b> ${escape(longDay(delivery))}</p><p>To change these, please contact Bisley.</p>`) };
}
