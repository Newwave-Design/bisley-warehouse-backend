/**
 * The map on the pages MP opens from an email: the run as the planning page draws it (the warehouse, the road out, a
 * numbered pin for every drop), to look at only. It carries places and labels, never an order's value.
 */
import { driveMatrix, geocodePostcodes, roadShape } from './drive-times.js';
import { escapeHtml as escape } from './van-post.js';
import { depotPlace, type RouteView, type StopView } from './van-routes.js';

export interface PageMap {
  depot: { lat: number; lng: number };
  stops: { lat: number; lng: number; drop: number; label: string }[];
  line: [number, number][];
  /** False when the line only joins the drops: it is drawn dashed, as on the planning page. */
  roads: boolean;
  /** The drop furthest from the warehouse by road, and the drive straight to it. */
  furthest?: { drop: number; km: number; minutes: number } | null;
  /** Nearby orders offered as optional extras: grey pins. */
  extras?: { lat: number; lng: number; label: string }[];
}

const miles = (km: number) => Math.round(km * 0.621371);
const duration = (minutes: number) => {
  const whole = Math.max(0, Math.round(minutes));
  return whole < 60 ? `${whole} min` : `${Math.floor(whole / 60)} h${whole % 60 ? ` ${whole % 60} min` : ''}`;
};

/** The drive to this drop from the one before it (or from the warehouse): "12 mi · 25 min". Empty when it is not known. */
export function legWords(stop: Pick<StopView, 'timing'>): string {
  return stop.timing ? `${miles(stop.timing.km)} mi · ${duration(stop.timing.driveMinutes)}` : '';
}

/** The whole run in a line, as the planning page says it. Empty when the run has no times. */
export function totalWords(route: Partial<Pick<RouteView, 'totals'>>): string {
  const totals = route.totals;
  if (!totals || !totals.stops) return '';
  return `${miles(totals.km)} miles · ${duration(totals.driveMinutes)} driving · ${duration(totals.workMinutes + totals.breakMinutes)} estimated in total`;
}

/** One unit's size and weight: "W 470 x D 622 x H 711 mm · 30 kg each". Only what is known is said. */
export function sizeWords(item: StopView['items'][number]): string {
  const mm = (value: unknown) => (Number(value) > 0 ? Math.round(Number(value)) : 0);
  const [w, d, h] = [mm(item.widthMm), mm(item.depthMm), mm(item.heightMm)];
  const size = w && d && h ? `W ${w} x D ${d} x H ${h} mm` : '';
  const kg = Number(item.weightKg) > 0 ? `${Math.round(Number(item.weightKg) * 10) / 10} kg${item.qty > 1 ? ' each' : ''}` : '';
  return [size, kg].filter(Boolean).join(' · ');
}

/** A drop's products, one short line each with its picture, size and weight. */
export function itemsBlock(items: StopView['items']): string {
  return (items || []).map((item) => {
    const picture = /^https:\/\/[^\s"'<>]+$/.test(item.thumbnail || '')
      ? `<img src="${escape(item.thumbnail!)}" alt="" loading="lazy" referrerpolicy="no-referrer" style="width:36px;height:36px;object-fit:contain;border-radius:6px;background:#fff;border:1px solid #e5e7eb;flex:none">`
      : '<span style="width:36px;height:36px;border-radius:6px;background:#eef0f2;border:1px solid #e5e7eb;flex:none"></span>';
    return `<div style="display:flex;align-items:center;gap:8px;margin:4px 0;font-size:14px;line-height:1.25">${picture}<span>${item.qty} x ${escape(item.title)}${sizeWords(item) ? `<br><span style="color:#555;font-size:13px">${sizeWords(item)}</span>` : ''}</span></div>`;
  }).join('');
}

/**
 * On a wide screen the map fills the left of the window and stays put, and the rest of the page runs down a column on
 * the right. On a phone it is one column: the heading, the map, then the rest.
 */
export const COLUMN_CSS = `.c-brand{display:none}@media(min-width:900px){main:has(.cols){max-width:none;margin:0;padding:0;border-radius:0;background:none}main:has(.cols)>.brand{display:none}.c-brand{display:block}
.cols{display:grid;grid-template-columns:minmax(0,1fr) 500px;grid-template-areas:"map head" "map rest";grid-template-rows:auto 1fr;min-height:100vh}
.c-map{grid-area:map;position:sticky;top:0;align-self:start;height:100vh;padding:12px;box-sizing:border-box}.c-head{grid-area:head;padding:16px 20px 0}.c-rest{grid-area:rest;padding:0 20px 20px}
.cols.white .c-head,.cols.white .c-rest{background:#fff}#run-map{height:calc(100vh - 64px)!important;margin:6px 0 0!important}}`;

/** The page's three parts, laid out by COLUMN_CSS. With no map it is the plain single column. */
export function columns(head: string, map: string, rest: string, white = false): string {
  if (!map) return `${head}\n${rest}`;
  return `<div class="cols${white ? ' white' : ''}"><div class="c-head"><p class="brand c-brand">BISLEY</p>${head}</div><div class="c-map">${map}</div><div class="c-rest">${rest}</div></div>`;
}

const LEAFLET = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet';

/** The map's HTML. Empty when there is nothing to place. */
export function mapBlock(map: PageMap | null): string {
  if (!map || !map.stops.length) return '';
  // "<" is written as a code so nothing in a label can end the script.
  const data = JSON.stringify(map).replace(/</g, '\\u003c');
  const far = map.furthest;
  const furthest = far ? `<p class="small" style="margin:4px 0">Furthest drop: <strong>${miles(far.km)} miles</strong> from the warehouse · ${duration(far.minutes)} (drop ${far.drop})</p>
` : '';
  return `${furthest}<link rel="stylesheet" href="${LEAFLET}.css" integrity="sha256-p4NxAoJBhIIN+hmNHrzRCf9tD/miZyoHS5obTRR9BMY=" crossorigin="">
<div id="run-map" style="display:none;height:360px;border-radius:12px;margin:12px 0;background:#e5e7eb"></div>
<script src="${LEAFLET}.js" integrity="sha256-20nQCchB9co0qIjJZRGuk2/Z9VM+kNiyxNV1lvTlZBo=" crossorigin=""></script>
<script>
(function () {
  if (!window.L) return;
  var run = ${data};
  // The box stays hidden if the map's code could not be fetched.
  document.getElementById('run-map').style.display = 'block';
  // The page itself sends no referrer, to keep its link private. The map tiles are refused without one, so they are
  // sent the site's address only, never the link.
  var map = L.map('run-map', { scrollWheelZoom: false });
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, referrerPolicy: 'origin', attribution: '&copy; OpenStreetMap contributors' }).addTo(map);
  function pin(label, background) {
    return L.divIcon({ className: '', iconSize: [24, 24], iconAnchor: [12, 12],
      html: '<span style="display:flex;width:24px;height:24px;align-items:center;justify-content:center;border-radius:12px;border:2px solid #fff;box-shadow:0 1px 4px rgba(0,0,0,.45);color:#fff;font:600 11px system-ui;background:' + background + '">' + label + '</span>' });
  }
  L.polyline(run.line, { color: '#2563eb', weight: 4, opacity: 0.8, dashArray: run.roads ? null : '6 8', interactive: false }).addTo(map);
  var bounds = L.latLngBounds([[run.depot.lat, run.depot.lng]]);
  run.stops.forEach(function (stop) {
    var note = document.createElement('span');
    note.textContent = 'Drop ' + stop.drop + (stop.label ? ': ' + stop.label : '');
    L.marker([stop.lat, stop.lng], { icon: pin(String(stop.drop), '#2563eb') }).bindTooltip(note).addTo(map);
    bounds.extend([stop.lat, stop.lng]);
  });
  (run.extras || []).forEach(function (extra) {
    var note = document.createElement('span');
    note.textContent = 'Optional extra: ' + extra.label;
    L.marker([extra.lat, extra.lng], { icon: pin('+', '#6b7280') }).bindTooltip(note).addTo(map);
    bounds.extend([extra.lat, extra.lng]);
  });
  L.marker([run.depot.lat, run.depot.lng], { icon: pin('W', '#111827'), zIndexOffset: 1000 }).bindTooltip('Warehouse').addTo(map);
  run.line.forEach(function (point) { bounds.extend(point); });
  map.fitBounds(bounds, { padding: [20, 20] });
})();
</script>`;
}

/**
 * Where a run's drops are, with the road between them. `names` adds the customer's name to each pin; without it a pin
 * says only its postcode, for the page that is sent before the run sheet. Null when it cannot be worked out: the page
 * is shown without a map.
 */
export async function routeMap(route: Pick<RouteView, 'stops'>, names: boolean): Promise<PageMap | null> {
  try {
    const [depot, places] = await Promise.all([depotPlace(), geocodePostcodes(route.stops.map((stop) => stop.postcode))]);
    const stops = route.stops.flatMap((stop, index) => {
      const place = places.get(stop.postcode);
      return place ? [{ lat: place.lat, lng: place.lng, drop: index + 1, label: [names ? stop.customerName : '', stop.postcode, legWords(stop)].filter(Boolean).join(', ') }] : [];
    });
    if (!stops.length) return null;
    const [shape, matrix] = await Promise.all([roadShape([depot, ...stops]), driveMatrix([depot, ...stops]).catch(() => null)]);
    let furthest: PageMap['furthest'] = null;
    if (matrix) {
      stops.forEach((stop, index) => {
        const km = matrix.km[0][index + 1];
        if (Number.isFinite(km) && (!furthest || km > furthest.km)) furthest = { drop: stop.drop, km, minutes: matrix.minutes[0][index + 1] };
      });
    }
    return { depot: { lat: depot.lat, lng: depot.lng }, stops, line: shape.line as [number, number][], roads: shape.roads, furthest };
  } catch (error) {
    console.warn('The run map could not be made:', error instanceof Error ? error.message : error);
    return null;
  }
}
