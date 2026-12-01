/**
 * Delivery services tagged on an order. Room of choice is an upgrade from the standard hallway delivery, set from the
 * customer desk; the SGK driver notes and carton labels say "Room of choice" instead of "Hallway delivery".
 */
import { query } from '../db/index.js';

let ready: Promise<void> | null = null;

/** The column is also in the startup schema; this covers a request that arrives before that has run. */
export function ensureDeliveryServiceColumns(): Promise<void> {
  if (!ready) {
    ready = query(`ALTER TABLE pick_lists ADD COLUMN IF NOT EXISTS room_of_choice BOOLEAN NOT NULL DEFAULT false`)
      .then(() => query(`ALTER TABLE pick_lists ADD COLUMN IF NOT EXISTS white_glove BOOLEAN NOT NULL DEFAULT false`))
      .then(() => query(`ALTER TABLE pick_lists ADD COLUMN IF NOT EXISTS next_day BOOLEAN NOT NULL DEFAULT false`))
      .then(() => undefined)
      .catch((error) => {
        ready = null;
        throw error;
      });
  }
  return ready;
}

/** True when the order is tagged hallway delivery (stored as white_glove) or room of choice: both can only be booked through SGK. */
export async function isWhiteGlove(pickListId: string): Promise<boolean> {
  await ensureDeliveryServiceColumns();
  const result = await query(`SELECT (white_glove OR room_of_choice) AS white_glove FROM pick_lists WHERE id = $1`, [pickListId]);
  return Boolean(result.rows[0]?.white_glove);
}

/** Tags the order white glove or removes the tag. Null when the order does not exist. */
export async function setWhiteGlove(pickListId: string, on: boolean): Promise<boolean | null> {
  await ensureDeliveryServiceColumns();
  const result = await query(
    `UPDATE pick_lists SET white_glove = $2, room_of_choice = CASE WHEN $2 THEN false ELSE room_of_choice END, updated_at = NOW() WHERE id = $1 RETURNING white_glove`,
    [pickListId, on],
  );
  return result.rows[0] ? Boolean(result.rows[0].white_glove) : null;
}

export const WHITE_GLOVE_MESSAGE = 'This order is tagged for hallway or room of choice delivery, so it can only be booked through SGK.';

/** Turns the room of choice upgrade on or off. Null when the order does not exist. */
export async function setRoomOfChoice(pickListId: string, on: boolean): Promise<boolean | null> {
  await ensureDeliveryServiceColumns();
  const result = await query(
    `UPDATE pick_lists SET room_of_choice = $2, white_glove = CASE WHEN $2 THEN false ELSE white_glove END, updated_at = NOW() WHERE id = $1 RETURNING room_of_choice`,
    [pickListId, on],
  );
  return result.rows[0] ? Boolean(result.rows[0].room_of_choice) : null;
}

/** Marks the order as wanted on the next working day, or clears it. Null when the order does not exist. */
export async function setNextDay(pickListId: string, on: boolean): Promise<boolean | null> {
  await ensureDeliveryServiceColumns();
  const result = await query(`UPDATE pick_lists SET next_day = $2, updated_at = NOW() WHERE id = $1 RETURNING next_day`, [pickListId, on]);
  return result.rows[0] ? Boolean(result.rows[0].next_day) : null;
}
