/**
 * What a van run costs us: £2 a mile to the drop furthest from the warehouse (by road, one way, in whole miles),
 * plus £20 for each drop. Warehouse desk only: never on MP's pages or anything a customer sees.
 */
export const PRICE_PER_MILE = 2;
export const PRICE_PER_DROP = 20;

export function vanPrice(furthestKm: number, drops: number): { furthestMiles: number; price: number } {
  const furthestMiles = Number.isFinite(furthestKm) && furthestKm > 0 ? Math.round(furthestKm / 1.609344) : 0;
  const count = Math.max(0, Math.round(drops) || 0);
  return { furthestMiles, price: count ? furthestMiles * PRICE_PER_MILE + count * PRICE_PER_DROP : 0 };
}

/** A copy with every vanPrice taken out, for anyone who is not a signed-in warehouse user. */
export function withoutVanPrice(body: unknown): unknown {
  return body === undefined ? body : JSON.parse(JSON.stringify(body, (key, value) => (key === 'vanPrice' ? undefined : value)));
}
