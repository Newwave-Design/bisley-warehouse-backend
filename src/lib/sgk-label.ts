/**
 * SGK carton labels, printed when an order is queued for SGK. One 102 × 76 mm label per carton, on the medium printer:
 * SGK order number, customer, delivery address and the carton count (1/3, 2/3, 3/3).
 * The ^FXRoute MED comment tells the Mac print terminal to send it to the medium printer.
 */

const WIDTH = 812;
const HEIGHT = 608;

export interface SgkLabelInput {
  /** 000161OV */
  orderNo: string;
  /** The shop order number, 161 */
  shopNumber: string;
  name: string;
  /** Address lines in order, without the name and postcode. */
  lines: string[];
  postcode: string;
  driverNotes?: string;
  /** One entry per carton, in label order. pack is the box or sleeve it goes in (see packagingText). */
  cartons: { title: string; sku?: string; pack?: string }[];
}

/** What a product's packaging record says, as the packer reads it. Shape of pick-list-packaging's `packaging`. */
export interface CartonPackaging {
  method?: string | null;
  items?: { code?: string | null; name?: string | null; item_type?: string | null; qty?: number | null }[];
}

const METHOD_WORDS: Record<string, string> = {
  own_box: 'Own box',
  pack_to_fit: 'Pack to fit',
  pallet_wrap: 'Pallet wrap',
};

/**
 * The box, or the sleeve and tray, a carton is packed in: "Box BOX-8", "Sleeve SL-29 + Tray TR-29", "Own box".
 * Edge guards, tape and other consumables are left off. Empty when nothing is recorded.
 */
export function packagingText(packaging: CartonPackaging | null | undefined): string {
  if (!packaging) return '';
  const parts: string[] = [];
  for (const type of ['box', 'sleeve', 'tray']) {
    const codes = [...new Set((packaging.items || [])
      .filter((item) => String(item.item_type || '').toLowerCase() === type)
      .map((item) => String(item.code || item.name || '').trim())
      .filter(Boolean))];
    if (codes.length) parts.push(`${type[0].toUpperCase()}${type.slice(1)} ${codes.join(', ')}`);
  }
  if (parts.length) return parts.join(' + ');
  return METHOD_WORDS[String(packaging.method || '')] || '';
}

/** One way a product can be packed, with shelf stock for each item. */
export interface PackOption {
  rank: number;
  method?: string | null;
  items: { code?: string | null; name?: string | null; item_type?: string | null; stock_on_hand?: number | null }[];
}

/**
 * The option the packer should use: the first choice when its box, sleeve and tray are on the shelf, otherwise the
 * first option that is. A box and a sleeve with tray are interchangeable. Falls back to the first choice when none is.
 */
export function packToUse(options: PackOption[]): PackOption | null {
  const sorted = [...options].sort((a, b) => a.rank - b.rank);
  const inStock = (option: PackOption) => option.items
    .filter((item) => ['box', 'sleeve', 'tray'].includes(String(item.item_type || '').toLowerCase()))
    .every((item) => item.stock_on_hand == null || Number(item.stock_on_hand) > 0);
  return sorted.find(inStock) || sorted[0] || null;
}

function zpl(value: string): string {
  return String(value ?? '').replace(/\s+/g, ' ').replace(/[\^~\\]/g, ' ').trim();
}

function clip(value: string, max: number): string {
  const text = zpl(value);
  return text.length > max ? `${text.slice(0, max - 1)}.` : text;
}

export function sgkCartonLabel(input: SgkLabelInput, index: number): string {
  const total = input.cartons.length;
  const carton = input.cartons[index] || { title: '' };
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
    // Header band
    '^FO20,14^GB772,76,76^FS',
    '^FO40,22^A0N,56,56^FR^FDSGK^FS',
    `^FO330,28^A0N,44,44^FR^FDORDER ${zpl(input.shopNumber ? `#${input.shopNumber}` : '')}^FS`,
    // Order number as text and as a barcode, carton count to the right
    `^FO30,106^A0N,80,80^FD${zpl(input.orderNo)}^FS`,
    `^FO30,196^BY3,3,70^BCN,70,N,N,N^FD${zpl(input.orderNo)}^FS`,
    `^FO470,${total >= 10 ? 120 : 100}^A0N,${total >= 10 ? 100 : 150},${total >= 10 ? 100 : 150}^FD${index + 1}/${total}^FS`,
    '^FO20,290^GB772,4,4^FS',
  ];
  let y = 302;
  cmds.push(`^FO30,${y}^A0N,46,46^FD${clip(input.name, 30)}^FS`);
  y += 50;
  for (const line of input.lines.slice(0, 3)) {
    cmds.push(`^FO30,${y}^A0N,34,34^FD${clip(line, 44)}^FS`);
    y += 38;
  }
  cmds.push(`^FO30,${y + 4}^A0N,62,62^FD${clip(input.postcode, 10)}^FS`);
  if (input.driverNotes) cmds.push(`^FO340,${y + 12}^A0N,28,28^FDNOTE: ${clip(input.driverNotes, 26)}^FS`);
  const what = [carton.sku, carton.title].filter(Boolean).join('  ');
  if (what || carton.pack) {
    cmds.push('^FO20,540^GB772,3,3^FS');
    if (what) cmds.push(`^FO30,548^A0N,24,24^FD${clip(what, 62)}^FS`);
    // The box or sleeve this carton goes in, bold, so the packer can check it at a glance
    if (carton.pack) cmds.push(`^FO30,574^A0N,30,30^FDPACK: ${clip(carton.pack, 40)}^FS`);
  }
  cmds.push('^XZ');
  return `${cmds.join('\n')}\n`;
}

/** Every carton's label as one ZPL job per carton. */
export function sgkCartonLabels(input: SgkLabelInput): string[] {
  return input.cartons.map((_, index) => sgkCartonLabel(input, index));
}
