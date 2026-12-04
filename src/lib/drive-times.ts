/**
 * Where a postcode is, and how long the drive is between two places.
 *
 * Postcodes are looked up on postcodes.io (free, no key). Drive times come from a road routing service:
 *  - Google Routes when GOOGLE_MAPS_API_KEY is set,
 *  - else openrouteservice.org when ORS_API_KEY is set,
 *  - else an estimate from the straight-line distance, marked as an estimate everywhere it is shown.
 * Both answers are kept in the database, so a pair of places is only asked for once.
 *
 * VAN_DRIVE_FACTOR (default 1.1) scales every drive time: a loaded Luton is slower than the car the services assume.
 */
import { query } from '../db/index.js';

export interface Place {
  lat: number;
  lng: number;
}

export type DriveSource = 'google' | 'ors' | 'estimate';

export interface DriveMatrix {
  /** minutes[from][to], van factor applied. */
  minutes: number[][];
  km: number[][];
  /** 'estimate' when any pair had to be estimated. */
  source: DriveSource;
  note: string | null;
}

let ready: Promise<void> | null = null;

export function ensureDriveTimeTables(): Promise<void> {
  if (!ready) {
    ready = (async () => {
      await query(`CREATE TABLE IF NOT EXISTS van_geocodes (
        postcode VARCHAR(12) PRIMARY KEY,
        lat DOUBLE PRECISION,
        lng DOUBLE PRECISION,
        found BOOLEAN NOT NULL DEFAULT true,
        fetched_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`);
      await query(`CREATE TABLE IF NOT EXISTS van_drive_times (
        from_key VARCHAR(24) NOT NULL,
        to_key VARCHAR(24) NOT NULL,
        seconds INTEGER NOT NULL,
        metres INTEGER NOT NULL,
        source VARCHAR(12) NOT NULL,
        fetched_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (from_key, to_key)
      )`);
      await query(`CREATE TABLE IF NOT EXISTS van_route_shapes (
        shape_key TEXT PRIMARY KEY,
        line JSONB NOT NULL,
        fetched_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`);
    })().catch((error) => {
      ready = null;
      throw error;
    });
  }
  return ready;
}

/** "np4 0hz" and "NP40HZ" are both NP4 0HZ. Empty when it is not shaped like a UK postcode. */
export function cleanPostcode(value: unknown): string {
  const compact = String(value ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (!/^[A-Z]{1,2}\d[A-Z\d]?\d[A-Z]{2}$/.test(compact)) return '';
  return `${compact.slice(0, -3)} ${compact.slice(-3)}`;
}

/** A postcode Royal Mail has retired still has its last known spot. Customers go on giving old ones, so the order is placed there. */
async function retiredPostcode(postcode: string): Promise<{ latitude: number; longitude: number } | null> {
  try {
    const response = await fetch(`https://api.postcodes.io/terminated_postcodes/${encodeURIComponent(postcode)}`, { signal: AbortSignal.timeout(15000) });
    if (!response.ok) return null;
    const body = (await response.json()) as { result?: { latitude?: number; longitude?: number } | null };
    const { latitude, longitude } = body.result || {};
    return typeof latitude === 'number' && typeof longitude === 'number' && Number.isFinite(latitude) && Number.isFinite(longitude) ? { latitude, longitude } : null;
  } catch {
    return null;
  }
}

/** Looks up postcodes not seen before and returns every one that could be found. */
export async function geocodePostcodes(postcodes: string[]): Promise<Map<string, Place>> {
  await ensureDriveTimeTables();
  const wanted = [...new Set(postcodes.map(cleanPostcode).filter(Boolean))];
  const places = new Map<string, Place>();
  if (!wanted.length) return places;
  const known = await query(`SELECT postcode, lat, lng, found, fetched_at FROM van_geocodes WHERE postcode = ANY($1::text[])`, [wanted]);
  const seen = new Set<string>();
  for (const row of known.rows as any[]) {
    // A postcode that was not found is tried again after a day: new builds appear.
    if (!row.found && Date.now() - new Date(row.fetched_at).getTime() > 24 * 3600 * 1000) continue;
    seen.add(row.postcode);
    if (row.found) places.set(row.postcode, { lat: Number(row.lat), lng: Number(row.lng) });
  }
  const missing = wanted.filter((postcode) => !seen.has(postcode));
  for (let i = 0; i < missing.length; i += 100) {
    const chunk = missing.slice(i, i + 100);
    try {
      const response = await fetch('https://api.postcodes.io/postcodes', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ postcodes: chunk }),
        signal: AbortSignal.timeout(15000),
      });
      if (!response.ok) throw new Error(`postcodes.io answered ${response.status}`);
      const body = (await response.json()) as { result?: { query: string; result: { latitude: number; longitude: number } | null }[] };
      const found = new Map<string, { latitude: number; longitude: number } | null>();
      for (const entry of body.result || []) {
        const postcode = cleanPostcode(entry.query);
        if (!postcode || found.has(postcode)) continue;
        const hit = (entry.result && Number.isFinite(entry.result.latitude) && Number.isFinite(entry.result.longitude) ? entry.result : null) ?? (await retiredPostcode(postcode));
        if (hit) places.set(postcode, { lat: hit.latitude, lng: hit.longitude });
        found.set(postcode, hit);
      }
      // Kept in one write, not one per postcode.
      if (found.size) {
        const rows = [...found];
        await query(
          `INSERT INTO van_geocodes (postcode, lat, lng, found)
           SELECT * FROM unnest($1::text[], $2::double precision[], $3::double precision[], $4::boolean[])
           ON CONFLICT (postcode) DO UPDATE SET lat = EXCLUDED.lat, lng = EXCLUDED.lng, found = EXCLUDED.found, fetched_at = NOW()`,
          [rows.map(([postcode]) => postcode), rows.map(([, hit]) => hit?.latitude ?? null), rows.map(([, hit]) => hit?.longitude ?? null), rows.map(([, hit]) => Boolean(hit))],
        );
      }
    } catch (error) {
      console.warn('Postcode lookup failed:', error instanceof Error ? error.message : error);
    }
  }
  return places;
}

function placeKey(place: Place): string {
  return `${place.lat.toFixed(4)},${place.lng.toFixed(4)}`;
}

export function straightLineKm(a: Place, b: Place): number {
  const rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad;
  const dLng = (b.lng - a.lng) * rad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 6371 * 2 * Math.asin(Math.sqrt(h));
}

/** Road distance and time guessed from the straight line: short hops are slow, long runs use faster roads. */
export function estimateDrive(a: Place, b: Place): { seconds: number; metres: number } {
  const roadKm = straightLineKm(a, b) * 1.3;
  const kmh = roadKm < 8 ? 30 : roadKm < 40 ? 50 : 70;
  return { seconds: Math.round((roadKm / kmh) * 3600), metres: Math.round(roadKm * 1000) };
}

export function driveFactor(): number {
  const set = Number(process.env.VAN_DRIVE_FACTOR);
  return Number.isFinite(set) && set >= 0.5 && set <= 3 ? set : 1.1;
}

export function driveProvider(): DriveSource {
  if (String(process.env.GOOGLE_MAPS_API_KEY || '').trim()) return 'google';
  if (String(process.env.ORS_API_KEY || '').trim()) return 'ors';
  return 'estimate';
}

type Pair = { from: number; to: number; seconds: number; metres: number };

async function googleMatrix(origins: Place[], destinations: Place[]): Promise<Pair[]> {
  const point = (place: Place) => ({ waypoint: { location: { latLng: { latitude: place.lat, longitude: place.lng } } } });
  const response = await fetch('https://routes.googleapis.com/distanceMatrix/v2:computeRouteMatrix', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Goog-Api-Key': String(process.env.GOOGLE_MAPS_API_KEY).trim(),
      'X-Goog-FieldMask': 'originIndex,destinationIndex,duration,distanceMeters,condition',
    },
    body: JSON.stringify({ origins: origins.map(point), destinations: destinations.map(point), travelMode: 'DRIVE', routingPreference: 'TRAFFIC_UNAWARE' }),
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) throw new Error(`Google Routes answered ${response.status}: ${(await response.text()).slice(0, 200)}`);
  const rows = (await response.json()) as { originIndex?: number; destinationIndex?: number; duration?: string; distanceMeters?: number; condition?: string }[];
  const pairs: Pair[] = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    if (row.condition && row.condition !== 'ROUTE_EXISTS') continue;
    const seconds = Number(String(row.duration || '').replace(/s$/, ''));
    if (!Number.isFinite(seconds)) continue;
    pairs.push({ from: row.originIndex ?? 0, to: row.destinationIndex ?? 0, seconds: Math.round(seconds), metres: Math.round(row.distanceMeters ?? 0) });
  }
  return pairs;
}

async function orsMatrix(origins: Place[], destinations: Place[]): Promise<Pair[]> {
  const locations = [...origins, ...destinations].map((place) => [place.lng, place.lat]);
  const response = await fetch('https://api.heigit.org/openrouteservice/v2/matrix/driving-car', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: String(process.env.ORS_API_KEY).trim() },
    body: JSON.stringify({
      locations,
      sources: origins.map((_, i) => i),
      destinations: destinations.map((_, i) => origins.length + i),
      metrics: ['duration', 'distance'],
    }),
    signal: AbortSignal.timeout(30000),
  });
  if (!response.ok) throw new Error(`openrouteservice answered ${response.status}: ${(await response.text()).slice(0, 200)}`);
  const body = (await response.json()) as { durations?: (number | null)[][]; distances?: (number | null)[][] };
  const pairs: Pair[] = [];
  (body.durations || []).forEach((row, from) => row.forEach((seconds, to) => {
    if (seconds == null) return;
    pairs.push({ from, to, seconds: Math.round(seconds), metres: Math.round(body.distances?.[from]?.[to] ?? 0) });
  }));
  return pairs;
}

/**
 * Drive minutes and km between every pair of places. Pairs already known come from the database; the rest are asked
 * for from the routing service and kept. Anything the service could not answer is estimated, and the result says so.
 */
export async function driveMatrix(places: Place[]): Promise<DriveMatrix> {
  await ensureDriveTimeTables();
  const n = places.length;
  const keys = places.map(placeKey);
  const seconds: (number | null)[][] = places.map(() => places.map(() => null));
  const metres: number[][] = places.map(() => places.map(() => 0));
  const sources = new Set<string>();
  const provider = driveProvider();
  let note: string | null = null;

  const unique = [...new Set(keys)];
  if (unique.length > 1) {
    const known = await query(
      `SELECT from_key, to_key, seconds, metres, source FROM van_drive_times WHERE from_key = ANY($1::text[]) AND to_key = ANY($1::text[])`,
      [unique],
    );
    const cache = new Map<string, { seconds: number; metres: number; source: string }>();
    for (const row of known.rows as any[]) cache.set(`${row.from_key}>${row.to_key}`, row);
    const fill = () => {
      for (let i = 0; i < n; i += 1) {
        for (let j = 0; j < n; j += 1) {
          if (keys[i] === keys[j]) { seconds[i][j] = 0; continue; }
          const hit = cache.get(`${keys[i]}>${keys[j]}`);
          if (hit) { seconds[i][j] = hit.seconds; metres[i][j] = hit.metres; sources.add(hit.source); }
        }
      }
    };
    fill();

    if (provider !== 'estimate') {
      // Ask only for the rows that have a gap, in blocks the services accept (25 by 25).
      const index = new Map(unique.map((key) => [key, places[keys.indexOf(key)]] as const));
      const needFrom = unique.filter((from) => unique.some((to) => to !== from && !cache.has(`${from}>${to}`)));
      try {
        for (let a = 0; a < needFrom.length; a += 25) {
          const fromKeys = needFrom.slice(a, a + 25);
          for (let b = 0; b < unique.length; b += 25) {
            const toKeys = unique.slice(b, b + 25);
            if (!fromKeys.some((from) => toKeys.some((to) => to !== from && !cache.has(`${from}>${to}`)))) continue;
            const origins = fromKeys.map((key) => index.get(key)!);
            const destinations = toKeys.map((key) => index.get(key)!);
            const pairs = provider === 'google' ? await googleMatrix(origins, destinations) : await orsMatrix(origins, destinations);
            const fresh = new Map<string, { from: string; to: string; seconds: number; metres: number }>();
            for (const pair of pairs) {
              const from = fromKeys[pair.from];
              const to = toKeys[pair.to];
              if (!from || !to || from === to) continue;
              cache.set(`${from}>${to}`, { seconds: pair.seconds, metres: pair.metres, source: provider });
              fresh.set(`${from}>${to}`, { from, to, seconds: pair.seconds, metres: pair.metres });
            }
            // One write for the block, not one per pair: a new drop on a long run brings dozens of pairs.
            if (fresh.size) {
              const rows = [...fresh.values()];
              await query(
                `INSERT INTO van_drive_times (from_key, to_key, seconds, metres, source)
                 SELECT f, t, s, m, $5::text FROM unnest($1::text[], $2::text[], $3::double precision[], $4::double precision[]) AS x(f, t, s, m)
                 ON CONFLICT (from_key, to_key) DO UPDATE SET seconds = EXCLUDED.seconds, metres = EXCLUDED.metres, source = EXCLUDED.source, fetched_at = NOW()`,
                [rows.map((row) => row.from), rows.map((row) => row.to), rows.map((row) => row.seconds), rows.map((row) => row.metres), provider],
              );
            }
          }
        }
      } catch (error) {
        note = `Road drive times could not be fetched (${error instanceof Error ? error.message : 'error'}). Missing ones are estimated.`;
        console.warn(note);
      }
      fill();
    } else {
      note = 'No routing service is set up, so drive times are estimated from the straight-line distance. Set GOOGLE_MAPS_API_KEY or ORS_API_KEY on the warehouse service for road times.';
    }
  }

  const factor = driveFactor();
  let estimated = false;
  const minutes = places.map((from, i) => places.map((to, j) => {
    if (i === j) return 0;
    let value = seconds[i][j];
    if (value == null) {
      const guess = estimateDrive(from, to);
      value = guess.seconds;
      metres[i][j] = guess.metres;
      estimated = true;
    }
    return (value / 60) * factor;
  }));
  if (estimated && !note) note = 'Some drive times are estimated from the straight-line distance.';
  const source: DriveSource = estimated ? 'estimate' : sources.has('google') ? 'google' : sources.has('ors') ? 'ors' : provider;
  return { minutes, km: metres.map((row) => row.map((value) => value / 1000)), source, note: estimated || provider === 'estimate' ? note : null };
}

/** [latitude, longitude], the order a map wants. */
export type LinePoint = [number, number];

export interface RoadShape {
  line: LinePoint[];
  /** False when the line just joins the stops: it is not the way the van drives. */
  roads: boolean;
  note: string | null;
}

/** openrouteservice takes 50 waypoints at a time. Blocks share their end point so the line has no gap. */
export function waypointBlocks<T>(points: T[], size = 50): T[][] {
  const blocks: T[][] = [];
  for (let start = 0; start < points.length - 1; start += size - 1) blocks.push(points.slice(start, start + size));
  return blocks;
}

/**
 * The line to draw for a run through these places, in order. Road shapes come from openrouteservice only: Google's
 * terms do not allow its route lines on another company's map. Shapes are kept, so a run is only asked for once.
 */
export async function roadShape(places: Place[]): Promise<RoadShape> {
  const straight = (note: string | null): RoadShape => ({ line: places.map((place) => [place.lat, place.lng]), roads: false, note });
  if (places.length < 2) return straight(null);
  await ensureDriveTimeTables();
  const key = places.map(placeKey).join(';');
  const known = await query(`SELECT line FROM van_route_shapes WHERE shape_key = $1`, [key]);
  if (known.rows[0]) return { line: (known.rows[0] as any).line, roads: true, note: null };
  const apiKey = String(process.env.ORS_API_KEY || '').trim();
  if (!apiKey) return straight('The lines join the stops directly. Set ORS_API_KEY on the warehouse service to draw the roads.');
  try {
    const line: LinePoint[] = [];
    for (const block of waypointBlocks(places)) {
      const response = await fetch('https://api.heigit.org/openrouteservice/v2/directions/driving-car/geojson', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: apiKey },
        // A postcode centre can be some way from a road; -1 snaps to the nearest one however far.
        body: JSON.stringify({ coordinates: block.map((place) => [place.lng, place.lat]), instructions: false, radiuses: block.map(() => -1) }),
        signal: AbortSignal.timeout(30000),
      });
      if (!response.ok) throw new Error(`openrouteservice answered ${response.status}`);
      const body = (await response.json()) as { features?: { geometry?: { coordinates?: number[][] } }[] };
      const coordinates = body.features?.[0]?.geometry?.coordinates;
      if (!coordinates?.length) throw new Error('openrouteservice sent no route');
      for (const [lng, lat] of coordinates) line.push([lat, lng]);
    }
    await query(
      `INSERT INTO van_route_shapes (shape_key, line) VALUES ($1, $2::jsonb) ON CONFLICT (shape_key) DO UPDATE SET line = EXCLUDED.line, fetched_at = NOW()`,
      [key, JSON.stringify(line)],
    );
    return { line, roads: true, note: null };
  } catch (error) {
    console.warn('Road shape not fetched:', error instanceof Error ? error.message : error);
    return straight('The roads could not be fetched, so some lines join the stops directly.');
  }
}
