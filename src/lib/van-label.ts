/**
 * Labels for our own van deliveries. One 102 x 76 mm label per piece, on the medium printer (^FXRoute MED).
 * They are made to be told apart from a carrier label at a glance: a black OUR VAN band across the top, the delivery
 * day and van in large type, and a black band along the bottom for a heavy piece.
 *
 * The drop number is left off on purpose. The order of a run changes on the day; the day and the van change less often.
 * When they do change the stop is flagged for a reprint (see labelState in van-routes.ts).
 */

const WIDTH = 812;
const HEIGHT = 608;

export interface VanLabel {
  /** Pick list number, PL-20261201-0161. Empty for a loose load. */
  orderNumber: string;
  /** Short shop order number, 161. Empty for a loose load. */
  shopNumber: string;
  name: string;
  /** Address lines without the name and postcode. */
  lines: string[];
  postcode: string;
  phone: string;
  /** "TUE 15 DEC" */
  day: string;
  /** YYYY-MM-DD, kept so a later change of day can be spotted. */
  date: string;
  van: string;
  /** Which drop this is on the run, and how many drops the run has, so the van is loaded in order. 0 when not known. */
  drop: number;
  drops: number;
  /** This piece, and how many pieces the drop has. */
  piece: number;
  pieces: number;
  title: string;
  sku: string;
  weightKg: number | null;
  heavy: boolean;
  /** Goes as it is, with no carton. */
  unpackaged: boolean;
  roomOfChoice: boolean;
}

export interface VanLabelSource {
  orderNumber: string;
  name: string;
  lines: string[];
  postcode: string;
  phone: string;
  date: string;
  van: string;
  drop?: number;
  drops?: number;
  unpackaged: boolean;
  roomOfChoice: boolean;
  items: { title: string; sku: string; qty: number; weightKg: number | null; heavy: boolean }[];
}

/** "2026-12-15" is "TUE 15 DEC". */
export function labelDay(date: string): string {
  const [y, m, d] = date.split('-').map(Number);
  if (!y || !m || !d) return date;
  return new Intl.DateTimeFormat('en-GB', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' })
    .format(new Date(Date.UTC(y, m - 1, d)))
    .replace(',', '')
    .toUpperCase();
}

function shopNumber(pickListNumber: string): string {
  const match = String(pickListNumber || '').match(/^PL-\d{8}-(\d+)/i);
  return match ? String(parseInt(match[1], 10)) : '';
}

/** One label per piece: an order line of 3 is three labels. Heavy pieces first, as they are loaded first. */
export function vanLabels(source: VanLabelSource): VanLabel[] {
  const units: VanLabelSource['items'][number][] = [];
  for (const item of source.items) for (let i = 0; i < Math.max(0, Math.round(item.qty)); i += 1) units.push(item);
  units.sort((a, b) => Number(b.heavy) - Number(a.heavy));
  return units.map((item, index) => ({
    orderNumber: source.orderNumber,
    shopNumber: shopNumber(source.orderNumber),
    name: source.name,
    lines: source.lines,
    postcode: source.postcode,
    phone: source.phone,
    day: labelDay(source.date),
    date: source.date,
    van: source.van,
    drop: source.drop || 0,
    drops: source.drops || 0,
    piece: index + 1,
    pieces: units.length,
    title: item.title,
    sku: item.sku,
    weightKg: item.weightKg,
    heavy: item.heavy,
    unpackaged: source.unpackaged,
    roomOfChoice: source.roomOfChoice,
  }));
}

function zpl(value: unknown): string {
  return String(value ?? '').replace(/[\^~\\]/g, ' ').replace(/\s+/g, ' ').trim();
}

function clip(value: unknown, max: number): string {
  const text = zpl(value);
  return text.length > max ? `${text.slice(0, max - 1)}.` : text;
}

export function vanLabelZpl(label: VanLabel): string {
  const count = `${label.piece}/${label.pieces}`;
  const cmds: string[] = [
    '^XA',
    '^FXRoute MED',
    '^CI27',
    '^PON',
    '^MMT',
    `^PW${WIDTH}`,
    `^LL${HEIGHT}`,
    '^LH0,0',
    '^PR2',
    // Black band: this is ours, not a carrier's.
    '^FO20,14^GB772,92,92^FS',
    '^FO36,24^A0N,76,76^FR^FDOUR VAN^FS',
    `^FO420,26^A0N,34,34^FR^FD${label.shopNumber ? `ORDER #${zpl(label.shopNumber)}` : 'LOOSE LOAD'}^FS`,
    '^FO420,66^A0N,28,28^FR^FDNOT FOR A COURIER^FS',
    // Day and van, with the piece count to the right
    `^FO30,118^A0N,84,84^FD${clip(label.day, 12)}^FS`,
    // The drop number, so the van is loaded last drop first.
    `^FO30,206^A0N,40,40^FD${clip(label.drop ? `DROP ${label.drop}${label.drops ? ` OF ${label.drops}` : ''} - ${label.van}` : label.van, 26)}^FS`,
    `^FO${label.pieces >= 10 ? 560 : 590},${label.pieces >= 10 ? 130 : 118}^A0N,${label.pieces >= 10 ? 96 : 130},${label.pieces >= 10 ? 96 : 130}^FD${count}^FS`,
    '^FO20,256^GB772,4,4^FS',
  ];
  let y = 268;
  cmds.push(`^FO30,${y}^A0N,46,46^FD${clip(label.name, 30)}^FS`);
  y += 50;
  for (const line of label.lines.slice(0, 2)) {
    cmds.push(`^FO30,${y}^A0N,32,32^FD${clip(line, 46)}^FS`);
    y += 36;
  }
  cmds.push(`^FO30,${y + 2}^A0N,62,62^FD${clip(label.postcode, 10)}^FS`);
  if (label.phone) cmds.push(`^FO340,${y + 16}^A0N,30,30^FDTEL ${clip(label.phone, 16)}^FS`);
  // The order number as a QR code the handhelds can read. A bar code of this length would not fit beside the address.
  if (label.orderNumber) cmds.push(`^FO640,262^BQN,2,5^FDQA,${zpl(label.orderNumber)}^FS`);
  // What this piece is.
  cmds.push('^FO20,468^GB772,3,3^FS');
  const what = [label.sku, label.title].filter(Boolean).join('  ');
  cmds.push(`^FO30,478^A0N,28,28^FD${clip(what, 54)}^FS`);
  const notes = [label.weightKg ? `${Math.round(label.weightKg)} KG` : '', label.unpackaged ? 'NO CARTON' : 'BOXED', label.roomOfChoice ? 'ROOM OF CHOICE' : ''].filter(Boolean).join(' / ');
  if (label.heavy) {
    cmds.push('^FO20,516^GB772,78,78^FS');
    cmds.push('^FO36,524^A0N,40,40^FR^FDHEAVY: FLOOR ONLY, DO NOT STACK^FS');
    cmds.push(`^FO36,566^A0N,24,24^FR^FD${clip(notes, 60)}^FS`);
  } else {
    cmds.push(`^FO30,528^A0N,34,34^FD${clip(notes, 44)}^FS`);
  }
  cmds.push('^XZ');
  return `${cmds.join('\n')}\n`;
}
