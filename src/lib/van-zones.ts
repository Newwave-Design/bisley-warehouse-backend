/**
 * Day-run zones from the warehouse, by postcode area. A van is filled from one zone.
 * These follow the usual regional pattern; they are not a carrier's map.
 */
const ZONES: Record<string, string> = {
  'South Wales and Severn': 'NP CF SA LD HR GL BS BA SN',
  'South West': 'TA EX TQ PL TR DT SP BH SO PO',
  'Midlands': 'WR B CV LE NG DE ST WS WV DY TF NN OX',
  'London and South East': 'E EC N NW SE SW W WC BR CR DA EN HA IG KT RM SM TW UB WD RG SL GU RH BN TN ME CT CM SS MK LU SG AL HP',
  'East Anglia': 'PE NR IP CO CB LN',
  'North West and North Wales': 'CH LL SY WA L M BL OL SK PR FY BB LA CW WN',
  'Yorkshire and North East': 'S LS BD HD HX WF HG YO HU DN DH SR TS DL NE',
  'Scottish Lowlands': 'EH G ML PA KA KY FK TD DG',
};

const BY_AREA = new Map(Object.entries(ZONES).flatMap(([zone, areas]) => areas.split(' ').map((area) => [area, zone] as const)));

/**
 * The zone of a UK postcode, or null when it is not a day run: the Highlands, islands, Northern Ireland,
 * the Channel Islands, the Isle of Man, Scilly, or a postcode that cannot be read. Those are added to a van by hand.
 */
export function zoneOf(postcode: string): string | null {
  const text = String(postcode || '').toUpperCase().replace(/\s+/g, '');
  const area = text.match(/^([A-Z]{1,2})\d/)?.[1];
  if (!area || /^TR2[1-5]\d[A-Z]{2}$/.test(text)) return null;
  return BY_AREA.get(area) || null;
}
