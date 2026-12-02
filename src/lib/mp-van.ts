/**
 * MP drives our van routes, so an order on a coming van is an MP collection on that day. Read only: the van is still
 * planned, loaded and marked as left on Van routes.
 */
import { query } from '../db/index.js';
import { ensureVanRoutes } from './van-routes.js';

export interface VanCollection {
  pickListId: string;
  routeId: string;
  run: string;
  /** YYYY-MM-DD */
  date: string;
  drop: number;
}

/** Orders on vans that have not left, soonest first. */
export async function vanCollections(): Promise<VanCollection[]> {
  await ensureVanRoutes();
  const found = await query(
    `SELECT s.pick_list_id, s.position, r.id AS route_id, r.name, COALESCE(to_char(r.route_date, 'YYYY-MM-DD'), '') AS date
       FROM van_route_stops s
       JOIN van_routes r ON r.id = s.route_id
       JOIN pick_lists pl ON pl.id = s.pick_list_id
      WHERE r.status NOT IN ('OUT', 'DONE')
        AND pl.status NOT IN ('DISPATCHED', 'CANCELLED') AND NOT COALESCE(pl.is_archived, false)
      ORDER BY r.route_date, r.name, s.position`,
  );
  return (found.rows as any[]).map((row) => ({
    pickListId: row.pick_list_id, routeId: row.route_id, run: String(row.name || ''), date: row.date, drop: Number(row.position) + 1,
  }));
}
