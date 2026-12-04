/**
 * Van routes: our own deliveries on a hired Luton. One route is one van on one date. See VAN-ROUTES.md.
 * Every call needs a token. The bot and the customer desk use the shared internal token and say who asked with `requested_by`.
 */
import express, { Response } from 'express';
import { authMiddleware, AuthRequest } from '../../middleware/auth.js';
import { actorName } from '../../lib/pick-list-events.js';
import {
  VanRouteError, addStops, cleanCustomStop, createRoute, deleteRoute, departRoute, labelsForRoute, labelsForStop, loadProofPhoto, markLabelsPrinted, ordersOnVans, recordOutcome, releaseDatedDeliveries, toTellCount, listChanges, loadCandidates, loadMap, loadRoute, loadRoutes, moveStop,
  plan, quote, recordContact, removeStop, reorderRoute, setRouteStatus, stopWithRoute, stopsToTell, undoChange, updateRoute, updateStop,
} from '../../lib/van-routes.js';
import { alongRoute, emailTrip, orderCards, orderWorth, planTrip, tripCsv } from '../../lib/van-trip.js';
import { devAuthAllowed } from '../../lib/auth-config.js';
import { dateEmail, sendDateEmail } from '../../lib/van-mail.js';
import { sendDateRequest, sendRunSheet } from '../../lib/van-schedule.js';
import { refuseStop } from '../../lib/van-refuse.js';
import { HEAVY_KG, LUTON } from '../../lib/van-planner.js';
import { driveProvider } from '../../lib/drive-times.js';

import { withoutVanPrice } from '../../lib/van-price.js';

const router = express.Router();
router.use(authMiddleware);

function actor(req: AuthRequest): string {
  const asked = String(req.body?.requested_by || req.query?.requested_by || '').trim().slice(0, 80);
  return asked ? `${asked} (via the API)` : actorName(req.user);
}

function list(value: unknown): string[] {
  if (Array.isArray(value)) return value.map((entry) => String(entry || '').trim()).filter(Boolean);
  return String(value || '').split(',').map((entry) => entry.trim()).filter(Boolean);
}

function day(value: unknown): string | undefined {
  const text = String(value || '').trim();
  if (!text) return undefined;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) throw new VanRouteError(400, 'Dates must be YYYY-MM-DD.');
  return text;
}

function handle(work: (req: AuthRequest, res: Response) => Promise<unknown>) {
  return async (req: AuthRequest, res: Response) => {
    try {
      const body = await work(req, res);
      // The shared internal token (the customer desk and the bot) never gets what a van run costs, as with order values.
      const deskUser = Boolean(req.user?.id) && String(req.user!.id) !== '1';
      if (!res.headersSent) res.json(deskUser ? body : withoutVanPrice(body));
    } catch (error) {
      if (error instanceof VanRouteError) return res.status(error.status).json({ error: error.message });
      console.error('Van routes error:', error);
      res.status(500).json({ error: 'The van route request failed.' });
    }
  };
}

/** GET /api/van-routes/settings: the rules the planner works to. */
router.get('/settings', handle(async () => ({
  default_van: LUTON,
  heavy_kg: HEAVY_KG,
  shift_minutes: 480,
  break_minutes: 30,
  drive_times: driveProvider(),
})));

/** GET /api/van-routes/orders?ids=a,b: which van each order is on. Without ids: every order on a van that has not finished. */
router.get('/orders', handle(async (req) => ({ orders: await ordersOnVans(req.query.ids === undefined ? undefined : list(req.query.ids)) })));

/** POST /api/van-routes/orders: the same for a long list of ids in the body. */
router.post('/orders', handle(async (req) => ({ orders: await ordersOnVans(list(req.body?.ids)) })));

/** GET /api/van-routes/count: customers on a coming van who still need telling the date. */
router.get('/count', handle(async () => ({ to_tell: await toTellCount() })));

/** GET /api/van-routes/candidates?all=1: orders that could go on a van. Without all=1, only Essentials, Plan Files and tall Fern. */
router.get('/candidates', handle(async (req) => ({ candidates: await loadCandidates({ all: ['1', 'true'].includes(String(req.query.all)) }) })));

/** GET /api/van-routes/map?from=&to=&all=1: positions and lines for the map. Default: from today. */
router.get('/map', handle(async (req) => loadMap({
  from: day(req.query.from) ?? (req.query.to ? undefined : new Date().toISOString().slice(0, 10)),
  to: day(req.query.to),
  all: ['1', 'true'].includes(String(req.query.all)),
})));

/** GET /api/van-routes/to-tell: stops whose customer has not been given the date, or was given another one. */
router.get('/to-tell', handle(async (req) => ({ stops: await stopsToTell(day(req.query.from)) })));

/** GET /api/van-routes/changes: what has been done to the plan, newest first. */
router.get('/changes', handle(async (req) => ({ changes: await listChanges(Number(req.query.limit) || 50) })));

/** POST /api/van-routes/undo: undo the latest change. */
router.post('/undo', handle(async (req) => undoChange(null, actor(req))));

/** POST /api/van-routes/changes/:id/undo: undo that change. Later changes to the same vans have to be undone first. */
router.post('/changes/:id/undo', handle(async (req) => undoChange(req.params.id, actor(req))));

/** POST /api/van-routes/quote: what adding orders or a loose load would do to each van. Changes nothing. */
router.post('/quote', handle(async (req) => quote({
  pickListIds: list(req.body?.pick_list_ids),
  custom: req.body?.custom ? cleanCustomStop(req.body.custom) : null,
  routeIds: list(req.body?.route_ids),
  from: day(req.body?.from),
  to: day(req.body?.to),
})));

/** POST /api/van-routes/plan: fill the unlocked vans. dry_run shows the result without saving it. */
router.post('/plan', handle(async (req) => plan({
  routeIds: list(req.body?.route_ids),
  from: day(req.body?.from),
  to: day(req.body?.to),
  pickListIds: req.body?.pick_list_ids === undefined ? undefined : list(req.body.pick_list_ids),
  replan: Boolean(req.body?.replan),
  includeWaiting: Boolean(req.body?.include_waiting),
  dryRun: Boolean(req.body?.dry_run),
}, actor(req))));

/** POST /api/van-routes/along: { destination }. Orders on the way there, with how far off the road each one is. Changes nothing. */
router.post('/along', handle(async (req) => alongRoute({ destination: req.body?.destination, destinations: req.body?.destinations })));

/** POST /api/van-routes/cards: { pick_list_ids }. Flag and item pictures for the map's hover cards. */
router.post('/cards', handle(async (req) => orderCards({ pick_list_ids: req.body?.pick_list_ids })));

/**
 * POST /api/van-routes/values: { pick_list_ids }. What each order is worth, for a signed-in warehouse user only.
 * The shared internal token (the customer desk and the bot) is refused: order values are not shared outside the warehouse desk.
 */
router.post('/values', handle(async (req) => {
  if (!req.user?.id || String(req.user.id) === '1') throw new VanRouteError(403, 'Order values are only shown on the warehouse desk.');
  return orderWorth({ pick_list_ids: req.body?.pick_list_ids });
}));

/** POST /api/van-routes/trip: { pick_list_ids }. The shortest route round those orders, with time and miles. Changes nothing. */
router.post('/trip', handle(async (req) => planTrip({ pick_list_ids: req.body?.pick_list_ids, day_hours: req.body?.day_hours, end: req.body?.end })));

/** POST /api/van-routes/trip/csv: the same route as a CSV file. */
router.post('/trip/csv', handle(async (req, res) => {
  const trip = await planTrip({ pick_list_ids: req.body?.pick_list_ids, day_hours: req.body?.day_hours, end: req.body?.end }, true);
  res.type('text/csv').attachment('delivery-route.csv').send(tripCsv(trip));
}));

/** POST /api/van-routes/trip/email: { to, destination, pick_list_ids }. Customer details leave the building, so only a signed-in person may send. */
router.post('/trip/email', handle(async (req) => {
  if (req.user?.id === '1' && !devAuthAllowed()) throw new VanRouteError(403, 'Only a person signed in to the warehouse can email a route.');
  return emailTrip(req.body || {}, actorName(req.user));
}));

/** PATCH /api/van-routes/stops/:id: unload minutes, notes, and whether it goes without a carton. `keep: true` clears MP's request to take it off. */
router.patch('/stops/:id', handle(async (req) => {
  const change = await updateStop(req.params.id, { unload_minutes: req.body?.unload_minutes, notes: req.body?.notes, unpackaged: req.body?.unpackaged, keep: req.body?.keep }, actor(req));
  return { change, ...(await stopWithRoute(req.params.id)) };
}));

/** POST /api/van-routes/stops/:id/move: to another van and/or another place in the order. */
router.post('/stops/:id/move', handle(async (req) => {
  const position = req.body?.position == null || req.body.position === '' ? null : Number(req.body.position);
  const change = await moveStop(req.params.id, { routeId: req.body?.route_id ? String(req.body.route_id) : undefined, position }, actor(req));
  return { change, ...(await stopWithRoute(req.params.id)) };
}));

/** DELETE /api/van-routes/stops/:id: take it off the van. The order goes back to the candidates. */
router.delete('/stops/:id', handle(async (req) => ({ change: await removeStop(req.params.id, actor(req)) })));

/** GET /api/van-routes/stops/:id/labels: one label per piece for this stop, as fields and as ZPL jobs. */
router.get('/stops/:id/labels', handle(async (req) => ({ stops: [await labelsForStop(req.params.id)] })));

/** POST /api/van-routes/labels/printed: { stop_ids }. Records what was printed, so a later change of day or van asks for a reprint. */
router.post('/labels/printed', handle(async (req) => ({ recorded: await markLabelsPrinted(list(req.body?.stop_ids), actor(req)) })));

/** GET /api/van-routes/stops/:id/proof: the driver's photo at the door, as { type, base64 }. */
router.get('/stops/:id/proof', handle(async (req) => loadProofPhoto(req.params.id)));

/** POST /api/van-routes/stops/:id/outcome: delivered, failed or clear, once the van has left. */
router.post('/stops/:id/outcome', handle(async (req) => recordOutcome(req.params.id, { outcome: req.body?.outcome, note: req.body?.note }, actor(req))));

/**
 * POST /api/van-routes/stops/:id/refused: { note }. The customer refused the delivery: recorded, taken off the van (a
 * confirmed van too, until it leaves) and Mark is emailed. Answers { removed, emailed, emailError }.
 */
router.post('/stops/:id/refused', handle(async (req) => refuseStop(req.params.id, { note: req.body?.note }, actor(req))));

/** POST /api/van-routes/stops/:id/contact: record a call or an email about the date. */
router.post('/stops/:id/contact', handle(async (req) => ({ stop: await recordContact(req.params.id, req.body || {}, actor(req)) })));

/** GET /api/van-routes/stops/:id/email: the email that would be sent. */
router.get('/stops/:id/email', handle(async (req) => {
  const { stop, route } = await stopWithRoute(req.params.id);
  return { to: stop.email, ...dateEmail(stop, route) };
}));

/** POST /api/van-routes/stops/:id/email: email the customer the date and record it. */
router.post('/stops/:id/email', handle(async (req) => {
  const { stop, route } = await stopWithRoute(req.params.id);
  const sent = await sendDateEmail(stop, route, { subject: req.body?.subject, text: req.body?.text });
  return { sent, stop: await recordContact(req.params.id, { method: 'email', outcome: 'told', note: `Emailed ${sent.to}` }, actor(req)) };
}));

/** GET /api/van-routes?from=&to=: every van in the range, with stops, times and warnings. Default: from today. */
router.get('/', handle(async (req) => {
  const from = day(req.query.from) ?? (req.query.to ? undefined : new Date().toISOString().slice(0, 10));
  return { routes: await loadRoutes({ from, to: day(req.query.to), pending: true }) };
}));

/** POST /api/van-routes: add a van for a date. Several vans can run on the same date. */
router.post('/', handle(async (req) => {
  const created = await createRoute(req.body || {}, actor(req));
  return { change: { changeId: created.changeId, summary: created.summary }, route: await loadRoute(created.routeId) };
}));

router.get('/:id', handle(async (req) => ({ route: await loadRoute(req.params.id) })));

/** POST /api/van-routes/:id/run-sheet: email MP every drop in full, with the driver's link for the day. */
router.post('/:id/run-sheet', handle(async (req) => {
  const sent = await sendRunSheet(req.params.id, actor(req));
  return { sent, route: await loadRoute(req.params.id) };
}));

/** POST /api/van-routes/:id/request-dates: email MP a link to choose the collection and delivery dates. */
router.post('/:id/request-dates', handle(async (req) => {
  const sent = await sendDateRequest(req.params.id, actor(req));
  return { sent, route: await loadRoute(req.params.id) };
}));

/** PATCH /api/van-routes/:id: date, name, driver, hours, van size, notes. */
router.patch('/:id', handle(async (req) => {
  const change = await updateRoute(req.params.id, req.body || {}, actor(req));
  const route = await loadRoute(req.params.id);
  // Orders that left without a delivery date were waiting for this to be told to the shop.
  if (req.body?.delivery_date) await releaseDatedDeliveries(route.stops.flatMap((stop) => (stop.pickListId ? [stop.pickListId] : [])));
  return { change, route };
}));

/** DELETE /api/van-routes/:id: remove the van. Its orders go back to the candidates. */
router.delete('/:id', handle(async (req) => ({ change: await deleteRoute(req.params.id, actor(req)) })));

/** POST /api/van-routes/:id/stops: add orders (pick_list_ids) or a loose load (custom). */
router.post('/:id/stops', handle(async (req) => {
  const position = req.body?.position == null || req.body.position === '' ? null : Number(req.body.position);
  const added = await addStops(req.params.id, {
    pickListIds: list(req.body?.pick_list_ids),
    custom: req.body?.custom ? cleanCustomStop(req.body.custom) : null,
    position,
    notes: req.body?.notes,
  }, actor(req));
  return { change: { changeId: added.changeId, summary: added.summary }, stop_ids: added.stopIds, route: await loadRoute(req.params.id) };
}));

/** GET /api/van-routes/:id/labels?needed=1: every label for the van in loading order. needed=1 leaves out stops already labelled correctly. */
router.get('/:id/labels', handle(async (req) => ({ stops: await labelsForRoute(req.params.id, ['1', 'true'].includes(String(req.query.needed))) })));

/** POST /api/van-routes/:id/order: stop_ids sets the order; without it the shortest order is worked out. */
router.post('/:id/order', handle(async (req) => {
  const change = await reorderRoute(req.params.id, req.body?.stop_ids === undefined ? null : list(req.body.stop_ids), actor(req));
  return { change, route: await loadRoute(req.params.id) };
}));

for (const [path, status] of [['lock', 'LOCKED'], ['unlock', 'PLANNED']] as const) {
  router.post(`/:id/${path}`, handle(async (req) => {
    const change = await setRouteStatus(req.params.id, status, actor(req));
    return { change, route: await loadRoute(req.params.id) };
  }));
}

/** POST /api/van-routes/:id/depart: the van has left. Its orders ship and stock leaves. Cannot be undone. `force` ships unpicked orders too. */
router.post('/:id/depart', handle(async (req) => {
  // Drops the driver could not take come off the run first, and go back to waiting for a van.
  const behind = [...new Set(list(req.body?.left_behind))];
  if (behind.length) {
    const route = await loadRoute(req.params.id);
    if (route.status === 'OUT' || route.status === 'DONE') throw new VanRouteError(409, `${route.name} has already left.`);
    const mine = new Set(route.stops.map((stop) => stop.id));
    if (behind.some((id) => !mine.has(id))) throw new VanRouteError(400, 'left_behind names a drop that is not on this run.');
    if (behind.length >= route.stops.length) throw new VanRouteError(409, 'Every drop is marked as left behind, so the van has nothing to take.');
    for (const id of behind) await removeStop(id, actor(req));
  }
  const result = await departRoute(req.params.id, { force: Boolean(req.body?.force) }, actor(req), String(req.user?.id || ''));
  return { ...result, route: await loadRoute(req.params.id) };
}));

export default router;
