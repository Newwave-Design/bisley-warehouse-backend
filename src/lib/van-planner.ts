/**
 * Van route planning: what fits in the van, how long a day takes, and which deliveries go on which van.
 * Pure functions, no database and no network. Drive times come in as a function of two point numbers:
 * point 0 is the warehouse, every other number is a delivery.
 *
 * Rules:
 *  - A working day is `shiftMinutes` of driving and unloading (8 hours), plus a `breakMinutes` break (30) near the middle.
 *  - Heavy items (HEAVY_KG or more) stand on the van floor. They are never stacked and never go on top of anything.
 *    Lighter items may go on top.
 *  - The van returns to the warehouse, and that drive counts.
 */

export const HEAVY_KG = 30;
/** Share of the floor that can really be covered once items are strapped and spaced. */
export const FLOOR_FILL = 0.85;
/** Share of the load space that can really be filled. */
export const VOLUME_FILL = 0.7;
/** A run shorter than this needs no break. */
export const BREAK_AFTER_WORK_MINUTES = 270;

export interface VanSpec {
  lengthMm: number;
  widthMm: number;
  heightMm: number;
  payloadKg: number;
}

/** A typical 3.5 tonne Luton box van. */
export const LUTON: VanSpec = { lengthMm: 4000, widthMm: 2000, heightMm: 2200, payloadKg: 1000 };

export interface LoadItem {
  title: string;
  sku?: string | null;
  qty: number;
  weightKg: number | null;
  widthMm: number | null;
  depthMm: number | null;
  heightMm: number | null;
}

/** Used for an item with no weight or size on file. Counted as heavy so the plan stays safe. */
const UNKNOWN = { weightKg: HEAVY_KG, widthMm: 600, depthMm: 600, heightMm: 1000 };

export interface Load {
  pieces: number;
  weightKg: number;
  heavyPieces: number;
  /** Floor taken by heavy items, in square metres. */
  heavyFloorM2: number;
  volumeM3: number;
  tallestMm: number;
  /** Pieces whose weight or size is missing and was assumed. */
  unknownPieces: number;
}

export const EMPTY_LOAD: Load = { pieces: 0, weightKg: 0, heavyPieces: 0, heavyFloorM2: 0, volumeM3: 0, tallestMm: 0, unknownPieces: 0 };

function positive(value: unknown): number | null {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

export function loadOf(items: LoadItem[]): Load {
  const load = { ...EMPTY_LOAD };
  for (const item of items) {
    const qty = Math.max(0, Math.round(Number(item.qty) || 0));
    if (!qty) continue;
    const weight = positive(item.weightKg);
    const width = positive(item.widthMm);
    const depth = positive(item.depthMm);
    const height = positive(item.heightMm);
    const sized = width && depth && height;
    if (!weight || !sized) load.unknownPieces += qty;
    const w = weight ?? UNKNOWN.weightKg;
    const [x, y, z] = sized ? [width, depth, height] : [UNKNOWN.widthMm, UNKNOWN.depthMm, UNKNOWN.heightMm];
    load.pieces += qty;
    load.weightKg += w * qty;
    load.volumeM3 += (x * y * z * qty) / 1e9;
    load.tallestMm = Math.max(load.tallestMm, z);
    if (w >= HEAVY_KG) {
      load.heavyPieces += qty;
      load.heavyFloorM2 += (x * y * qty) / 1e6;
    }
  }
  return load;
}

export function addLoads(loads: Load[]): Load {
  const total = { ...EMPTY_LOAD };
  for (const load of loads) {
    total.pieces += load.pieces;
    total.weightKg += load.weightKg;
    total.heavyPieces += load.heavyPieces;
    total.heavyFloorM2 += load.heavyFloorM2;
    total.volumeM3 += load.volumeM3;
    total.tallestMm = Math.max(total.tallestMm, load.tallestMm);
    total.unknownPieces += load.unknownPieces;
  }
  return total;
}

export interface Fit {
  ok: boolean;
  reasons: string[];
  /** 0 to 100 and beyond: how much of each limit is used. */
  weightPct: number;
  floorPct: number;
  volumePct: number;
}

export function fitInVan(van: VanSpec, load: Load): Fit {
  const floor = (van.lengthMm * van.widthMm) / 1e6 * FLOOR_FILL;
  const volume = (van.lengthMm * van.widthMm * van.heightMm) / 1e9 * VOLUME_FILL;
  const weightPct = Math.round((load.weightKg / van.payloadKg) * 100);
  const floorPct = Math.round((load.heavyFloorM2 / floor) * 100);
  const volumePct = Math.round((load.volumeM3 / volume) * 100);
  const reasons: string[] = [];
  if (load.weightKg > van.payloadKg) reasons.push(`Too heavy: ${Math.round(load.weightKg)} kg against a ${van.payloadKg} kg payload`);
  if (load.heavyFloorM2 > floor) reasons.push(`Not enough floor: heavy items cannot be stacked and need ${load.heavyFloorM2.toFixed(1)} m² of ${floor.toFixed(1)} m²`);
  if (load.volumeM3 > volume) reasons.push(`Not enough space: ${load.volumeM3.toFixed(1)} m³ against ${volume.toFixed(1)} m³ usable`);
  if (load.tallestMm > van.heightMm) reasons.push(`An item is ${load.tallestMm} mm tall and the van is ${van.heightMm} mm inside`);
  return { ok: reasons.length === 0, reasons, weightPct, floorPct, volumePct };
}

/** Minutes at the door: a base, a little per piece, more per heavy piece, more again for room of choice. */
export function unloadMinutes(load: Load, roomOfChoice = false): number {
  const minutes = 10 + 2 * load.pieces + 4 * load.heavyPieces + (roomOfChoice ? 10 : 0);
  return Math.min(90, minutes);
}

/** Drive minutes from one point to another. Point 0 is the warehouse. */
export type Drive = (from: number, to: number) => number;

export interface Shift {
  /** Minutes after midnight the van leaves the warehouse. */
  startMinutes: number;
  shiftMinutes: number;
  breakMinutes: number;
}

export const DEFAULT_SHIFT: Shift = { startMinutes: 8 * 60, shiftMinutes: 480, breakMinutes: 30 };

export interface StopTiming {
  point: number;
  driveMinutes: number;
  arrive: number;
  depart: number;
  /** True when the driver's break is taken after leaving this stop. */
  breakAfter: boolean;
}

export interface RouteTiming {
  stops: StopTiming[];
  driveMinutes: number;
  unloadMinutes: number;
  /** Driving plus unloading. This is what is held against the 8 hours. */
  workMinutes: number;
  breakMinutes: number;
  returnDriveMinutes: number;
  /** Minutes after midnight the van is back at the warehouse. */
  finish: number;
  /** Work minutes beyond the shift. 0 when the day fits. */
  overMinutes: number;
  spareMinutes: number;
}

export function workMinutes(order: number[], service: (point: number) => number, drive: Drive): number {
  let total = 0;
  let at = 0;
  for (const point of order) {
    total += drive(at, point) + service(point);
    at = point;
  }
  return order.length ? total + drive(at, 0) : 0;
}

export function routeTiming(order: number[], service: (point: number) => number, drive: Drive, shift: Shift = DEFAULT_SHIFT): RouteTiming {
  const work = workMinutes(order, service, drive);
  const takesBreak = shift.breakMinutes > 0 && work > BREAK_AFTER_WORK_MINUTES;
  const stops: StopTiming[] = [];
  let clock = shift.startMinutes;
  let worked = 0;
  let driveTotal = 0;
  let unloadTotal = 0;
  let at = 0;
  let breakTaken = false;
  for (let i = 0; i < order.length; i += 1) {
    const point = order[i];
    const leg = drive(at, point);
    const arrive = clock + leg;
    const depart = arrive + service(point);
    worked += leg + service(point);
    driveTotal += leg;
    unloadTotal += service(point);
    // The break goes after the first stop that takes the day past its half way point, but never after the last stop.
    const breakAfter = takesBreak && !breakTaken && worked >= work / 2 && i < order.length - 1;
    stops.push({ point, driveMinutes: leg, arrive, depart, breakAfter });
    clock = depart;
    if (breakAfter) {
      breakTaken = true;
      clock += shift.breakMinutes;
    }
    at = point;
  }
  const back = order.length ? drive(at, 0) : 0;
  driveTotal += back;
  // One long stop: the break is taken before the drive home.
  const breakMinutes = takesBreak ? shift.breakMinutes : 0;
  if (takesBreak && !breakTaken) {
    clock += shift.breakMinutes;
    if (stops.length) stops[stops.length - 1].breakAfter = true;
  }
  return {
    stops,
    driveMinutes: driveTotal,
    unloadMinutes: unloadTotal,
    workMinutes: work,
    breakMinutes,
    returnDriveMinutes: back,
    finish: clock + back,
    overMinutes: Math.max(0, work - shift.shiftMinutes),
    spareMinutes: Math.max(0, shift.shiftMinutes - work),
  };
}

function driveOnly(order: number[], drive: Drive): number {
  return workMinutes(order, () => 0, drive);
}

/** The shortest order to visit these points, starting and ending at the warehouse. Good, not provably best. */
export function bestOrder(points: number[], drive: Drive): number[] {
  if (points.length < 2) return [...points];
  // Start with the nearest point each time.
  const left = new Set(points);
  let order: number[] = [];
  let at = 0;
  while (left.size) {
    let next = -1;
    let nearest = Infinity;
    for (const point of left) {
      const minutes = drive(at, point);
      if (minutes < nearest) { nearest = minutes; next = point; }
    }
    order.push(next);
    left.delete(next);
    at = next;
  }
  // Then keep any change that shortens the day: reversing a stretch, or moving one stop elsewhere.
  let best = driveOnly(order, drive);
  let improved = true;
  let rounds = 0;
  while (improved && rounds < 50) {
    improved = false;
    rounds += 1;
    for (let i = 0; i < order.length - 1; i += 1) {
      for (let j = i + 1; j < order.length; j += 1) {
        const trial = [...order.slice(0, i), ...order.slice(i, j + 1).reverse(), ...order.slice(j + 1)];
        const cost = driveOnly(trial, drive);
        if (cost < best - 0.01) { order = trial; best = cost; improved = true; }
      }
    }
    for (let i = 0; i < order.length; i += 1) {
      for (let j = 0; j < order.length; j += 1) {
        if (i === j) continue;
        const trial = [...order];
        const [moved] = trial.splice(i, 1);
        trial.splice(j, 0, moved);
        const cost = driveOnly(trial, drive);
        if (cost < best - 0.01) { order = trial; best = cost; improved = true; }
      }
    }
  }
  return order;
}

/** Where a new point adds the least driving, and how many drive minutes it adds there. */
export function cheapestInsertion(order: number[], point: number, drive: Drive): { position: number; addedDriveMinutes: number } {
  let position = 0;
  let added = Infinity;
  for (let i = 0; i <= order.length; i += 1) {
    const before = i === 0 ? 0 : order[i - 1];
    const after = i === order.length ? 0 : order[i];
    const extra = drive(before, point) + drive(point, after) - (order.length ? drive(before, after) : 0);
    if (extra < added) { added = extra; position = i; }
  }
  return { position, addedDriveMinutes: added };
}

export interface PlanStop {
  point: number;
  load: Load;
  serviceMinutes: number;
  /** Day-run zone. null: not a day run, so it is never planned automatically. Left out: zones are not in play. */
  zone?: string | null;
  /** When the order was placed (ms). Smaller is older and goes first. */
  age?: number;
}

export interface PlanRoute {
  id: string;
  van: VanSpec;
  shift: Shift;
  /** Points already on this van, in order. */
  order: number[];
}

export interface Quote {
  fits: boolean;
  reasons: string[];
  position: number;
  addedMinutes: number;
  workMinutes: number;
  spareMinutes: number;
  fit: Fit;
}

/** What adding these points to a van would do. Changes nothing. */
export function quoteInsertion(route: PlanRoute, adding: number[], stops: Map<number, PlanStop>, drive: Drive): Quote {
  const service = (point: number) => stops.get(point)?.serviceMinutes ?? 0;
  const before = workMinutes(route.order, service, drive);
  let order = [...route.order];
  let position = 0;
  for (const point of adding) {
    const best = cheapestInsertion(order, point, drive);
    position = best.position;
    order = [...order.slice(0, best.position), point, ...order.slice(best.position)];
  }
  const work = workMinutes(order, service, drive);
  const fit = fitInVan(route.van, addLoads(order.map((point) => stops.get(point)?.load ?? EMPTY_LOAD)));
  const reasons = [...fit.reasons];
  if (work > route.shift.shiftMinutes) reasons.push(`Day too long: ${formatDuration(work)} of driving and unloading against ${formatDuration(route.shift.shiftMinutes)}`);
  return {
    fits: reasons.length === 0,
    reasons,
    position,
    addedMinutes: Math.round(work - before),
    workMinutes: Math.round(work),
    spareMinutes: Math.max(0, Math.round(route.shift.shiftMinutes - work)),
    fit,
  };
}

export interface PlanResult {
  /** Route id to its points in order, for every route given. */
  orders: Map<string, number[]>;
  /** Points that were placed, and on which route. */
  placed: Map<number, string>;
  /** Points left over, with the reason. */
  unplaced: { point: number; reason: string }[];
}

/**
 * Fills the vans one at a time, each from one zone, oldest orders first.
 * A van that already has stops keeps to their zone and is topped up first. An empty van takes the zone of the oldest
 * delivery it can make; every later delivery in that zone that still fits is added, oldest before newer.
 * `allowed` can keep a delivery off a van, for example when the customer named another day.
 */
export function planRoutes(
  routes: PlanRoute[],
  unassigned: number[],
  stops: Map<number, PlanStop>,
  drive: Drive,
  allowed: (point: number, routeId: string) => string | null = () => null,
): PlanResult {
  const orders = new Map<string, number[]>();
  const placed = new Map<number, string>();
  const zoneOfPoint = (point: number) => { const zone = stops.get(point)?.zone; return zone === undefined ? '' : zone; };
  const age = (point: number) => stops.get(point)?.age ?? Number.MAX_SAFE_INTEGER;
  const waiting = new Set([...unassigned].sort((a, b) => age(a) - age(b)));
  const lastReason = new Map<number, string>();
  const servedZones = new Set<string>();
  const sorted = [...routes].sort((a, b) => Number(b.order.length > 0) - Number(a.order.length > 0));

  for (const route of sorted) {
    const current: PlanRoute = { ...route, order: [...route.order] };
    // The zone most of its stops are in. Undecided while it is empty.
    const counts = new Map<string, number>();
    for (const point of current.order) { const zone = zoneOfPoint(point); if (zone != null) counts.set(zone, (counts.get(zone) || 0) + 1); }
    let zone = [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
    for (const point of waiting) {
      const own = zoneOfPoint(point);
      if (own == null || (zone != null && own !== zone)) continue;
      const refused = allowed(point, route.id);
      if (refused) { lastReason.set(point, refused); continue; }
      const quote = quoteInsertion(current, [point], stops, drive);
      if (!quote.fits) { lastReason.set(point, quote.reasons[0]); continue; }
      zone = own;
      current.order.splice(quote.position, 0, point);
      // Tidy the order as the van fills: a shorter run leaves room for another drop.
      current.order = bestOrder(current.order, drive);
      waiting.delete(point);
      placed.set(point, route.id);
    }
    if (zone != null) servedZones.add(zone);
    orders.set(route.id, current.order);
  }
  const unplaced = [...waiting].map((point) => {
    const zone = zoneOfPoint(point);
    let reason = lastReason.get(point) || 'No van had room';
    if (!routes.length) reason = 'No van to plan onto';
    else if (zone == null) reason = 'Not a day run from the warehouse: add it to a van by hand, or use a partner';
    else if (zone && !servedZones.has(zone) && !lastReason.has(point)) reason = `No van left for ${zone}: add another van`;
    return { point, reason };
  });
  return { orders, placed, unplaced };
}

export function formatDuration(minutes: number): string {
  const total = Math.max(0, Math.round(minutes));
  const hours = Math.floor(total / 60);
  const rest = total % 60;
  if (!hours) return `${rest} min`;
  return rest ? `${hours} h ${rest} min` : `${hours} h`;
}

/** 510 is 08:30. */
export function clockTime(minutes: number): string {
  const total = Math.max(0, Math.round(minutes));
  return `${String(Math.floor(total / 60) % 24).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

/** 08:30 is 510. Null when it is not a time. */
export function parseClock(value: unknown): number | null {
  const match = String(value ?? '').trim().match(/^(\d{1,2}):(\d{2})$/);
  if (!match) return null;
  const hours = Number(match[1]);
  const minutes = Number(match[2]);
  if (hours > 23 || minutes > 59) return null;
  return hours * 60 + minutes;
}
