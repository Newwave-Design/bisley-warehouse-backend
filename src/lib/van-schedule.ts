/**
 * MP chooses a run's collection and delivery dates. They are emailed a secure link; the page it opens shows the drops
 * and takes the two dates. The link works for 14 days while the run is not locked and has not left, and the dates can be
 * changed with it until then. A newer email replaces it. Only a hash of it is kept. Once the dates are in, MP is sent the
 * run sheet: every drop in full, and the driver's link for the day.
 */
import { createHash, randomBytes } from 'node:crypto';
import { query } from '../db/index.js';
import { baseUrl } from './mp-tracking.js';
import { createNotification } from './notifications.js';
import { ukToday } from './van-departure.js';
import { driverLink } from './van-driver.js';
import { itemsBlock, legWords, mapBlock, routeMap, totalWords, type PageMap } from './van-page-map.js';
import { escapeHtml as escape, longDay, mpAddress, mpCopies, mpReplyTo, sendVanEmail } from './van-post.js';
import { MP_LINK_DAYS, VanRouteError, loadKey, loadRoute, updateRoute, type RouteView } from './van-routes.js';
import { isWorkingIsoDay } from './working-days.js';

const hashOf = (token: string) => createHash('sha256').update(token).digest('hex');
const count = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** One line per drop: where and how much. Names and street addresses wait for the run sheet. */
function dropLines(route: Pick<RouteView, 'stops'>): string[] {
  return route.stops.map((stop, index) => `${index + 1}. ${stop.postcode || 'No postcode'}, ${count(stop.load.pieces, 'piece')}, about ${Math.round(stop.load.weightKg)} kg`);
}

export function requestEmail(route: Pick<RouteView, 'name' | 'date' | 'deliveryDate' | 'stops'>, link: string): { subject: string; text: string } {
  const current = route.date ? `Dates at the moment: collection ${longDay(route.date)}, delivery ${route.deliveryDate ? longDay(route.deliveryDate) : 'not set'}.` : 'No dates are set yet.';
  return {
    subject: `Bisley run ${route.name}: choose collection and delivery dates`,
    text: [
      'Hello,',
      '',
      `Please choose the collection and delivery dates for our run "${route.name}" (${count(route.stops.length, 'drop')}).`,
      current,
      '',
      ...dropLines(route),
      '',
      `Choose the dates here. The link works for ${MP_LINK_DAYS} days, and you can change the dates with it until we confirm the run:`,
      link,
      '',
      'Thank you,',
      'Bisley Direct',
    ].join('\n'),
  };
}

/** Everything MP needs for the run: dates, every drop in full, and the link the driver uses on the day. */
export function runSheetEmail(route: Pick<RouteView, 'name' | 'date' | 'deliveryDate' | 'stops' | 'load'>, link: string, changed = false): { subject: string; text: string } {
  const drops = route.stops.flatMap((stop, index) => [
    `${index + 1}. ${stop.customerName}${stop.phone ? `, ${stop.phone}` : ''}`,
    `   ${[...stop.addressLines, stop.postcode].filter(Boolean).join(', ')}`,
    `   ${stop.pickListNumber ? `Order ${stop.pickListNumber}: ` : ''}${stop.items.map((item) => `${item.qty} x ${item.title}`).join(', ')}`,
    `   ${count(stop.load.pieces, 'piece')}, about ${Math.round(stop.load.weightKg)} kg${stop.roomOfChoice ? '. Room of choice' : ''}${stop.notes ? `. ${stop.notes}` : ''}`,
    '',
  ]);
  return {
    subject: `Bisley run ${route.name}: ${changed ? 'updated run sheet' : 'run sheet'}, collection ${longDay(route.date)}`,
    text: [
      'Hello,',
      '',
      changed ? `The drops on our run "${route.name}" have changed. This is the run as it now stands.` : `Here is the run sheet for our run "${route.name}".`,
      '',
      `Collection: ${longDay(route.date)}`,
      `Delivery: ${route.deliveryDate ? longDay(route.deliveryDate) : 'to be agreed'}`,
      `${count(route.stops.length, 'drop')}, ${count(route.load.pieces, 'piece')}, about ${Math.round(route.load.weightKg)} kg`,
      '',
      ...drops,
      ...(link ? ['On the day, mark each drop delivered or not delivered here. The customer is told as you go:', link, ''] : []),
      'Thank you,',
      'Bisley Direct',
    ].join('\n'),
  };
}

export async function sendDateRequest(routeId: string, actor: string, reminder = false): Promise<{ to: string }> {
  const route = await loadRoute(routeId);
  if (route.status !== 'PLANNED') throw new VanRouteError(409, `${route.name} is confirmed or has left, so its dates cannot be changed by link.`);
  if (!route.stops.length) throw new VanRouteError(409, 'Put the orders on the run first, so MP can see what it is.');
  const base = baseUrl();
  if (!base) throw new VanRouteError(503, 'No web address is set for the link. Add MP_TRACKING_BASE_URL to the warehouse service.');
  const token = randomBytes(24).toString('base64url');
  const email = requestEmail(route, `${base}/schedule/${token}`);
  const to = await sendVanEmail(mpAddress(), reminder ? `Reminder: ${email.subject}` : email.subject, email.text, mpCopies(), mpReplyTo());
  // Saved only once sent, so a failed send leaves an earlier link working.
  await query(
    `UPDATE van_routes SET schedule_token_hash = $2, schedule_sent_at = NOW(), schedule_sent_to = $3, schedule_answered_at = NULL, schedule_load_key = $4 WHERE id = $1`,
    [routeId, hashOf(token), to, loadKey(route.stops)],
  );
  if (reminder) await query(`UPDATE van_routes SET schedule_chased_at = NOW() WHERE id = $1`, [routeId]);
  await createNotification('van_dates', `${reminder ? 'Reminded MP about dates' : 'Asked MP for dates'}: ${route.name}`, `Emailed ${to} (${actor})`, { link: '/van-routes' });
  return { to };
}

/** One reminder, on a working day, to MP for each run they were asked about two days ago and have not answered. */
export async function chaseMpDates(): Promise<number> {
  if (!isWorkingIsoDay(ukToday())) return 0;
  const waiting = await query(
    `SELECT id FROM van_routes WHERE status = 'PLANNED' AND schedule_sent_at IS NOT NULL AND schedule_answered_at IS NULL AND schedule_chased_at IS NULL
        AND schedule_sent_at < NOW() - INTERVAL '2 days' AND schedule_sent_at > NOW() - INTERVAL '${MP_LINK_DAYS} days'
        AND EXISTS (SELECT 1 FROM van_route_stops s WHERE s.route_id = van_routes.id)`,
  );
  let sent = 0;
  for (const row of waiting.rows as { id: string }[]) {
    try {
      await sendDateRequest(row.id, 'automatic reminder', true);
      sent += 1;
    } catch (error) {
      console.warn('MP reminder not sent', error instanceof Error ? error.message : 'failed');
    }
  }
  return sent;
}

/** Emails MP the run in full. `actor` is empty when it follows MP choosing the dates. */
export async function sendRunSheet(routeId: string, actor = ''): Promise<{ to: string }> {
  const route = await loadRoute(routeId);
  if (!route.date) throw new VanRouteError(409, 'Set the collection date first. A run sheet without one is no use to MP.');
  if (!route.stops.length) throw new VanRouteError(409, `${route.name} has no drops to send.`);
  const email = runSheetEmail(route, await driverLink(routeId), route.mpLoadChanged);
  const to = await sendVanEmail(mpAddress(), email.subject, email.text, mpCopies(), mpReplyTo());
  await query(`UPDATE van_routes SET run_sheet_sent_at = NOW(), schedule_load_key = $2 WHERE id = $1`, [routeId, loadKey(route.stops)]);
  if (actor) await createNotification('van_dates', `Run sheet sent to MP: ${route.name}`, `Emailed ${to} (${actor})`, { link: '/van-routes' });
  return { to };
}

function page(body: string): string {
  return `<!doctype html><html lang="en-GB"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow"><title>Bisley run dates</title>
<style>body{margin:0;background:#f1f2f4;color:#111;font:16px/1.5 Arial,sans-serif}main{max-width:480px;margin:24px auto;background:#fff;border-radius:12px;padding:24px}
h1{font-size:22px;margin:4px 0 8px}.brand{font-weight:700;letter-spacing:2px}label{display:block;margin:14px 0;font-weight:700}input{display:block;margin-top:4px;font-size:16px;padding:8px;width:100%;box-sizing:border-box}
button{font-size:16px;font-weight:700;background:#111;color:#fff;border:0;border-radius:8px;padding:12px;width:100%}ul{padding-left:0;list-style:none}.error{color:#b91c1c;font-weight:700}.small{color:#666;font-size:14px}</style>
</head><body><main><p class="brand">BISLEY</p>${body}</main></body></html>`;
}

const gone = () => ({ status: 404, html: page('<h1>This link is no longer open</h1><p>It has run out, been replaced by a newer email, or the run has been confirmed or collected. Please contact Bisley to change the dates.</p>') });

async function routeFor(token: string): Promise<string | null> {
  if (!/^[A-Za-z0-9_-]{32}$/.test(token)) return null;
  const found = await query(
    `SELECT id FROM van_routes WHERE schedule_token_hash = $1 AND status = 'PLANNED' AND schedule_sent_at > NOW() - make_interval(days => $2::int)`,
    [hashOf(token), MP_LINK_DAYS],
  );
  return (found.rows[0]?.id as string) || null;
}

const dayAfter = (date: string) => new Date(new Date(`${date}T12:00:00Z`).getTime() + 864e5).toJSON().slice(0, 10);

export function formPage(route: Pick<RouteView, 'name' | 'date' | 'deliveryDate' | 'stops'> & Partial<Pick<RouteView, 'totals'>>, today: string, error = '', map: PageMap | null = null): string {
  const from = dayAfter(today);
  return page(`<h1>${escape(route.name)}</h1><p>Choose when you will collect and when you will deliver.</p>
${error ? `<p class="error">${escape(error)}</p>` : ''}
${totalWords(route) ? `<p class="small">${totalWords(route)}</p>` : ''}
${mapBlock(map)}
<ul>${route.stops.map((stop, index) => `<li style="border-top:1px solid #e5e7eb;padding:6px 0"><strong>${escape(dropLines({ stops: [stop] })[0].replace(/^1\./, `${index + 1}.`))}</strong>${legWords(stop) ? ` <span class="small">${legWords(stop)}</span>` : ''}${stop.postcode ? ` <a class="small" style="color:#1d4ed8" target="_blank" rel="noopener noreferrer" href="https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(stop.postcode)}">Directions</a>` : ''}${itemsBlock(stop.items)}</li>`).join('')}</ul>
<form method="post"><label>Collection date<input type="date" name="collection" required min="${from}" value="${route.date}"></label>
<label>Delivery date<input type="date" name="delivery" required min="${from}" value="${route.deliveryDate || ''}"></label>
<button type="submit">Confirm these dates</button></form>
<p class="small">Collection is on a weekday the warehouse is open, from tomorrow. We do not deliver on Sundays.</p>`);
}

export async function showDateRequest(token: string): Promise<{ status: number; html: string }> {
  const id = await routeFor(token);
  if (!id) return gone();
  const route = await loadRoute(id);
  // Postcodes only on this page: names and addresses wait for the run sheet.
  return { status: 200, html: formPage(route, ukToday(), '', await routeMap(route, false)) };
}

/** Why the two dates cannot be taken; empty when they can. */
export function dateProblem(collection: string, delivery: string, today: string): string {
  const real = (value: string) => /^\d{4}-\d{2}-\d{2}$/.test(value) && new Date(`${value}T12:00:00Z`).toJSON()?.slice(0, 10) === value;
  if (!real(collection) || !real(delivery)) return 'Choose both dates.';
  if (collection <= today) return 'Choose a collection date from tomorrow onwards.';
  if (!isWorkingIsoDay(collection)) return 'The warehouse is closed on that collection date. Choose a weekday that is not a bank holiday.';
  if (delivery < collection) return 'The delivery date is before the collection date.';
  if (new Date(`${delivery}T12:00:00Z`).getUTCDay() === 0) return 'We do not deliver on Sundays. Choose another delivery date.';
  return '';
}

export async function answerDateRequest(token: string, collection: string, delivery: string): Promise<{ status: number; html: string }> {
  const id = await routeFor(token);
  if (!id) return gone();
  const problem = dateProblem(collection, delivery, ukToday());
  if (problem) {
    const route = await loadRoute(id);
    return { status: 400, html: formPage(route, ukToday(), problem, await routeMap(route, false)) };
  }
  const before = await loadRoute(id);
  const told = before.stops.filter((stop) => stop.contact.status === 'told' || stop.contact.status === 'confirmed').length;
  const moved = before.date !== collection || before.deliveryDate !== delivery;
  if (moved) await updateRoute(id, { date: collection, delivery_date: delivery }, 'MP (date link)');
  await query('UPDATE van_routes SET schedule_answered_at = NOW() WHERE id = $1', [id]);
  const route = await loadRoute(id);
  const retell = moved && told ? ` ${count(told, 'customer')} had been told the old date and ${told === 1 ? 'needs' : 'need'} telling again.` : '';
  await createNotification(
    'van_dates',
    `MP ${before.datesAsked?.answeredAt ? 'changed the dates' : 'chose dates'}: ${route.name}`,
    `Collection ${longDay(collection)}, delivery ${longDay(delivery)}. ${retell || `Tell the ${count(route.stops.length, 'customer')} their day.`}`.trim(),
    { link: '/van-routes', severity: 'warning' },
  );
  // The run in full, now there are dates to put on it. A failure here leaves the dates saved.
  const sheet = await sendRunSheet(id).then(() => 'We have emailed you the run sheet with every address.').catch((error) => {
    console.warn('Run sheet not sent after MP chose dates', error instanceof Error ? error.message : 'failed');
    return 'We will send you the run sheet with every address.';
  });
  return {
    status: 200,
    html: page(`<h1>Thank you</h1><p>${escape(route.name)} is set.</p><p><b>Collection:</b> ${escape(longDay(collection))}<br><b>Delivery:</b> ${escape(longDay(delivery))}</p>
<p>${sheet}</p><p class="small">To change these, open the same link again. It stops working once we confirm the run.</p>`),
  };
}
