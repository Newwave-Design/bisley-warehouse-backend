/** Why a van cannot be marked as left. Kept apart from the database so it can be tested. */

export interface DepartureStop {
  pickListNumber: string;
  orderStatus: string | null;
}

const BLOCKING: Record<string, string> = {
  AWAITING_STOCK: 'waiting for stock',
  CANCELLED: 'cancelled',
  MISSING: 'no longer there',
};

/** Today's date in the UK, as YYYY-MM-DD. */
export function ukToday(now = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London' }).format(now);
}

/** An empty string when the van may leave. `force` does not get past any of these. */
export function departureBlock(date: string, today: string, stops: DepartureStop[]): string {
  if (!date) return 'This run has no collection date yet.';
  if (date > today) return 'This van is for a later day. Change its date if it is leaving today.';
  const stuck = stops.filter((stop) => BLOCKING[String(stop.orderStatus)]);
  if (!stuck.length) return '';
  const list = stuck.map((stop) => `${stop.pickListNumber || 'an order'} is ${BLOCKING[String(stop.orderStatus)]}`).join(', ');
  return `${list}. Take ${stuck.length === 1 ? 'it' : 'them'} off the van first.`;
}
