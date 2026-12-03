/**
 * MP is a dedicated driver. As with SGK, booking an order only queues it: it ships, and stock leaves, when it is
 * marked collected. We print our own carton labels, one 102 × 76 mm label per carton on the medium printer.
 */

const WIDTH = 812;
const HEIGHT = 608;

export interface MpLabelInput {
  /** The shop order number, 161 */
  orderNumber: string;
  name: string;
  /** Address lines in order, without the name and postcode. */
  lines: string[];
  postcode: string;
  /** YYYY-MM-DD, or empty when no day has been chosen. */
  collectionDate?: string | null;
  notes?: string;
  /** Which drop this order is on its run, and the run's name, so the van is loaded in order. Left out when it is on no run. */
  drop?: number;
  run?: string;
  /** One entry per carton, in label order. */
  cartons: { title: string; sku?: string }[];
}

/** The collection day as stored: a real day, YYYY-MM-DD. Null when empty, undefined when it is not a date. */
export function mpDay(value: unknown): string | null | undefined {
  const given = String(value ?? '').trim();
  if (!given) return null;
  const parsed = new Date(`${given}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(given) || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== given) return undefined;
  return given;
}

function zpl(value: string): string {
  return String(value ?? '').replace(/\s+/g, ' ').replace(/[\^~\\]/g, ' ').trim();
}

function clip(value: string, max: number): string {
  const text = zpl(value);
  return text.length > max ? `${text.slice(0, max - 1)}.` : text;
}

export function mpCartonLabel(input: MpLabelInput, index: number): string {
  const total = input.cartons.length;
  const carton = input.cartons[index] || { title: '' };
  const day = mpDay(input.collectionDate);
  const cmds: string[] = [
    '^XA', '^FXRoute MED', '^CI27', '^PON', '^MMT', `^PW${WIDTH}`, `^LL${HEIGHT}`, '^LH0,0', '^PR2',
    // Header band: MP, order number, collection day
    '^FO20,14^GB772,76,76^FS',
    '^FO40,22^A0N,56,56^FR^FDMP^FS',
    `^FO170,30^A0N,44,44^FR^FDORDER ${zpl(input.orderNumber ? `#${input.orderNumber}` : '')}^FS`,
  ];
  if (day) cmds.push(`^FO560,34^A0N,36,36^FR^FD${day.slice(8)}/${day.slice(5, 7)}/${day.slice(0, 4)}^FS`);
  // Customer and address on the left, carton count on the right
  cmds.push(`^FO30,106^A0N,46,46^FD${clip(input.name, 22)}^FS`);
  let y = 158;
  for (const line of input.lines.slice(0, 4)) {
    cmds.push(`^FO30,${y}^A0N,32,32^FD${clip(line, 34)}^FS`);
    y += 36;
  }
  cmds.push(`^FO30,${y + 6}^A0N,66,66^FD${clip(input.postcode, 10)}^FS`);
  cmds.push(`^FO560,106^A0N,${total >= 10 ? 100 : 140},${total >= 10 ? 90 : 130}^FD${index + 1}/${total}^FS`);
  if (input.drop) {
    cmds.push(`^FO560,262^A0N,64,64^FDDROP ${input.drop}^FS`);
    if (input.run) cmds.push(`^FO560,332^A0N,28,28^FD${clip(input.run, 15)}^FS`);
  }
  // What is in this carton, over up to three lines
  cmds.push('^FO20,396^GB772,4,4^FS');
  cmds.push(`^FO30,410^A0N,40,40^FB752,3,4,L,0^FD${clip(carton.title || carton.sku || '', 105)}^FS`);
  if (carton.sku) cmds.push(`^FO30,544^A0N,28,28^FD${clip(carton.sku, 30)}^FS`);
  if (input.notes) cmds.push(`^FO30,576^A0N,24,24^FDNOTE: ${clip(input.notes, 60)}^FS`);
  cmds.push('^XZ');
  return `${cmds.join('\n')}\n`;
}

export function mpCartonLabels(input: MpLabelInput): string[] {
  return input.cartons.map((_, index) => mpCartonLabel(input, index));
}

export interface MpPickRow { pickListId: string; date: string; run: string; drop: number; confirmed: boolean }

/**
 * What the handheld's Pick MP list shows: orders on a van run with a collection day that have not been queued for MP yet.
 * Queuing an order takes it off this list; it is then on the MP tab, waiting to be collected.
 * `held` is orders on a run with no collection day yet: not to be picked or booked anywhere.
 */
export function mpPickList(
  queuedPickListIds: Iterable<string>,
  vans: { pickListId: string; date?: string | null; run: string; drop: number }[],
): { orders: MpPickRow[]; held: string[] } {
  const queued = new Set(queuedPickListIds);
  const waiting = vans.filter((stop) => !queued.has(stop.pickListId));
  return {
    orders: waiting.filter((stop) => stop.date).map((stop) => ({ pickListId: stop.pickListId, date: String(stop.date), run: stop.run, drop: stop.drop, confirmed: false })),
    held: waiting.filter((stop) => !stop.date).map((stop) => stop.pickListId),
  };
}
