/**
 * The driver's page for a run: every drop in order, with a button to mark it delivered or not delivered once the
 * warehouse has marked the run as collected. Public: the long link, sent to MP with the run sheet, is the key. The link
 * for a run never changes, and stops working three days after the run is finished.
 */
import { createHash, createHmac } from 'node:crypto';
import { query } from '../db/index.js';
import { jwtSecret } from './auth-config.js';
import { baseUrl } from './mp-tracking.js';
import { createNotification } from './notifications.js';
import { COLUMN_CSS, columns, itemsBlock, legWords, mapBlock, routeMap, totalWords, type PageMap } from './van-page-map.js';
import { escapeHtml as escape, longDay } from './van-post.js';
import { ensureVanRoutes, loadRoute, recordOutcome, saveProof, type RouteView, type StopView } from './van-routes.js';

const hashOf = (token: string) => createHash('sha256').update(token).digest('hex');
const driverToken = (routeId: string) => createHmac('sha256', jwtSecret()).update(`van-run:${routeId}`).digest('base64url').slice(0, 32);

/** The driver's link for this run, or empty when the service has no web address. */
export async function driverLink(routeId: string): Promise<string> {
  const base = baseUrl();
  if (!base) return '';
  const token = driverToken(routeId);
  await query(`UPDATE van_routes SET driver_token_hash = $2 WHERE id = $1 AND driver_token_hash IS DISTINCT FROM $2`, [routeId, hashOf(token)]);
  return `${base}/run/${token}`;
}

async function routeFor(token: string): Promise<RouteView | null> {
  if (!/^[A-Za-z0-9_-]{32}$/.test(token)) return null;
  await ensureVanRoutes();
  const found = await query(
    `SELECT id FROM van_routes WHERE driver_token_hash = $1 AND (status <> 'DONE' OR updated_at > NOW() - INTERVAL '3 days')`,
    [hashOf(token)],
  );
  return found.rows[0] ? loadRoute(found.rows[0].id) : null;
}

function page(body: string): string {
  return `<!doctype html><html lang="en-GB"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow"><title>Bisley run</title>
<style>body{margin:0;background:#f1f2f4;color:#111;font:16px/1.45 Arial,sans-serif}main{max-width:520px;margin:0 auto;padding:16px}
h1{font-size:22px;margin:4px 0}.brand{font-weight:700;letter-spacing:2px}.drop{background:#fff;border-radius:10px;padding:10px 12px;margin:8px 0}.drop h2{font-size:16px;margin:0 0 2px;display:flex;justify-content:space-between;gap:8px}.drop h2 span{font-weight:400;font-size:13px;color:#555;white-space:nowrap}.drop p{margin:2px 0}.drop form{margin-top:8px}
p{margin:4px 0}.small{color:#555;font-size:14px}.done{color:#047857;font-weight:700}.failed{color:#b91c1c;font-weight:700}.note{background:#fef3c7;border-radius:8px;padding:10px;font-weight:700}
input{font-size:16px;padding:10px;width:100%;box-sizing:border-box;margin:8px 0;border:1px solid #bbb;border-radius:8px}label{display:block;font-size:14px;color:#555}.row{display:flex;gap:8px}
button{flex:1;font-size:16px;font-weight:700;border:0;border-radius:8px;padding:14px;color:#fff;background:#047857}button.no{background:#b91c1c}button.undo{background:#fff;color:#111;border:1px solid #999;padding:8px}a{color:#1d4ed8}
.go,.snap{display:block;text-align:center;font-size:16px;font-weight:700;border-radius:8px;padding:12px;margin:8px 0;text-decoration:none;cursor:pointer}.go{background:#1d4ed8;color:#fff}.snap{background:#fff;color:#111;border:2px solid #111}.snap.got{border-color:#047857;color:#047857}.snap input{display:none}.shot{display:none;width:100%;border-radius:8px;margin:0 0 8px}${COLUMN_CSS}</style>
</head><body><main><p class="brand">BISLEY</p>${body}</main>
<script>
// A photo is made small in the browser before it is sent, so it goes on a weak signal.
document.querySelectorAll('input[type=file]').forEach(function (pick) {
  pick.addEventListener('change', function () {
    var file = pick.files && pick.files[0];
    var keep = pick.form.querySelector('input[name=photo]');
    var words = pick.form.querySelector('.snap span');
    var shot = pick.form.querySelector('.shot');
    keep.value = '';
    pick.parentNode.className = 'snap';
    words.textContent = 'Take photo';
    shot.style.display = 'none';
    if (!file) return;
    var picture = new Image();
    picture.onload = function () {
      var scale = Math.min(1, 1280 / Math.max(picture.width, picture.height));
      var canvas = document.createElement('canvas');
      canvas.width = Math.round(picture.width * scale);
      canvas.height = Math.round(picture.height * scale);
      canvas.getContext('2d').drawImage(picture, 0, 0, canvas.width, canvas.height);
      keep.value = canvas.toDataURL('image/jpeg', 0.7);
      shot.src = keep.value;
      shot.style.display = 'block';
      pick.parentNode.className = 'snap got';
      words.textContent = 'Photo added. Take again';
      URL.revokeObjectURL(picture.src);
    };
    picture.src = URL.createObjectURL(file);
  });
});
</script></body></html>`;
}

function dropCard(stop: StopView, index: number, live: boolean): string {
  const phone = stop.phone.replace(/[^0-9+]/g, '');
  const address = [...stop.addressLines, stop.postcode].filter(Boolean).join(', ');
  const proof = stop.proof ? `${stop.proof.receivedBy ? ` to ${escape(stop.proof.receivedBy)}` : ''}${stop.proof.photo ? ', photo saved' : ''}` : '';
  const state = stop.outcome === 'delivered' ? `<p class="done">Delivered${proof}</p>`
    : stop.outcome === 'failed' ? `<p class="failed">Not delivered${stop.outcomeNote ? `: ${escape(stop.outcomeNote)}` : ''}</p>` : '';
  const buttons = !live ? '' : stop.outcome
    ? `<form method="post"><input type="hidden" name="stop" value="${stop.id}"><div class="row"><button class="undo" name="outcome" value="clear">Undo</button></div></form>`
    : `<form method="post"><input type="hidden" name="stop" value="${stop.id}">
<input name="received_by" maxlength="120" placeholder="Received by" aria-label="Received by">
<label class="snap"><span>Take photo</span><input type="file" accept="image/*" capture="environment"></label><img class="shot" alt="Delivery photo"><input type="hidden" name="photo">
<input name="note" maxlength="300" placeholder="Reason, if not delivered" aria-label="Reason, if not delivered">
<div class="row"><button name="outcome" value="delivered">Delivered</button><button class="no" name="outcome" value="failed">Not delivered</button></div></form>`;
  const links = [
    stop.outcome ? '' : `<a href="https://www.google.com/maps/dir/?api=1&destination=${encodeURIComponent(address)}">Directions</a>`,
    phone ? `<a href="tel:${phone}">${escape(stop.phone)}</a>` : '',
  ].filter(Boolean).join(' · ');
  const facts = [
    escape(stop.pickListNumber), `${stop.load.pieces} ${stop.load.pieces === 1 ? 'piece' : 'pieces'}`,
    stop.timing?.arrive ? `about ${stop.timing.arrive}` : '', stop.roomOfChoice ? 'Room of choice' : '',
  ].filter(Boolean).join(' · ');
  return `<section class="drop"><h2>${index + 1}. ${escape(stop.customerName)}<span>${legWords(stop)}</span></h2>
<p>${escape(address)}</p>
${links ? `<p>${links}</p>` : ''}
${itemsBlock(stop.items)}
<p class="small">${facts}</p>
${stop.notes ? `<p class="small">${escape(stop.notes)}</p>` : ''}${stop.safePlace && !stop.outcome ? `<p class="note">If no one is in, leave it: ${escape(stop.safePlace)}</p>` : ''}${state}${buttons}</section>`;
}

export function runPage(route: RouteView | null, message = '', map: PageMap | null = null): string {
  if (!route) return page('<h1>This link is no longer open</h1><p>The run is finished, or the link is not right. Please contact Bisley.</p>');
  const live = route.status === 'OUT' || route.status === 'DONE';
  const left = route.stops.filter((stop) => !stop.outcome).length;
  return page(columns(`<h1>${escape(route.name)}</h1>
<p>Collection ${escape(longDay(route.date) || 'date not set')}<br>Delivery ${escape(route.deliveryDate ? longDay(route.deliveryDate) : 'date not set')}</p>
${message ? `<p class="note">${escape(message)}</p>` : ''}
<p class="small">${live ? (left ? `${left} of ${route.stops.length} drops still to make.` : 'Every drop is marked. Thank you.') : 'Not collected yet.'}</p>
${totalWords(route) ? `<p class="small">${totalWords(route)}</p>` : ''}`, mapBlock(map), route.stops.map((stop, index) => dropCard(stop, index, live)).join('')));
}

export async function showRun(token: string): Promise<{ status: number; html: string }> {
  const route = await routeFor(token);
  return { status: route ? 200 : 404, html: runPage(route, '', route ? await routeMap(route, true) : null) };
}

export async function answerRun(token: string, input: { stop?: unknown; outcome?: unknown; note?: unknown; received_by?: unknown; photo?: unknown }): Promise<{ status: number; html: string }> {
  const route = await routeFor(token);
  if (!route) return { status: 404, html: runPage(null) };
  const stop = route.stops.find((entry) => entry.id === String(input.stop || ''));
  const outcome = String(input.outcome || '');
  if (!stop || !['delivered', 'failed', 'clear'].includes(outcome)) return { status: 400, html: runPage(route, 'That did not work. Try the button again.', await routeMap(route, true)) };
  if (route.status !== 'OUT' && route.status !== 'DONE') return { status: 409, html: runPage(route, 'The warehouse has not marked this run as collected yet.', await routeMap(route, true)) };
  const note = String(input.note || '').replace(/\s+/g, ' ').trim().slice(0, 300);
  if (outcome === 'delivered') {
    await saveProof(stop.id, String(input.received_by || ''), String(input.photo || '')).catch((error) => console.warn('Proof of delivery not saved', error instanceof Error ? error.message : 'failed'));
  }
  await recordOutcome(stop.id, { outcome, note }, 'MP driver (link)');
  const now = await loadRoute(route.id);
  if (outcome === 'failed') {
    await createNotification('van_delivery', `Not delivered: ${stop.customerName} (${route.name})`, note || 'The driver gave no reason.', { link: '/van-routes', severity: 'warning' });
  }
  const words = outcome === 'delivered' ? `${stop.customerName}: marked delivered.` : outcome === 'failed' ? `${stop.customerName}: marked not delivered. The warehouse has been told.` : `${stop.customerName}: put back to not yet done.`;
  return { status: 200, html: runPage(now, words, await routeMap(now, true)) };
}
