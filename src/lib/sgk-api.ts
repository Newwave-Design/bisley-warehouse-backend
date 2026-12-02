/**
 * SGK Connect order format (SGK's API integration guide, received 2 December 2026).
 * This only builds and checks the order. Nothing here sends it.
 */
import { sgkDriverNotes, sgkOrderNo, sgkPhones, type SgkConsignment, type SgkPiece } from './sgk.js';

export interface SgkApiPiece extends SgkPiece {
  lengthCm?: string | number | null;
  widthCm?: string | number | null;
  heightCm?: string | number | null;
}

export interface SgkApiBox { name: string; sku?: string; weightKg?: number; lengthCm?: number; widthCm?: number; heightCm?: number }

export interface SgkApiOrder {
  orderNumber: string;
  placedAt?: string;
  email?: string;
  phone?: string;
  deliveryAddress: { name: string; company?: string; line1: string; line2?: string; town?: string; county?: string; postcode: string; country: string };
  driverNote?: string;
  items: { sku: string; name: string; quantity: number; boxes: SgkApiBox[] }[];
}

function text(value: unknown): string {
  return value == null ? '' : String(value).trim();
}

function positive(value: unknown): number | undefined {
  const number = Number(text(value));
  return Number.isFinite(number) && number > 0 ? number : undefined;
}

/**
 * One item per SKU with every carton listed under it at quantity 1, so SGK prints exactly one label for each carton
 * the desk planned. Quantity is never used to multiply boxes.
 */
export function sgkApiOrder(consignment: Omit<SgkConsignment, 'pieces'> & { pieces: SgkApiPiece[] }): SgkApiOrder {
  const address = (consignment.shippingAddress || {}) as Record<string, unknown>;
  const person = text(`${text(address.first_name)} ${text(address.last_name)}`) || text(consignment.customerName);
  const phones = sgkPhones(text(address.phone) || consignment.phone);
  const placed = consignment.orderDate ? new Date(consignment.orderDate) : null;
  const items = new Map<string, SgkApiOrder['items'][number]>();
  for (const piece of consignment.pieces) {
    const sku = text(piece.itemSku) || text(piece.sku) || text(piece.reference);
    const name = text(piece.title) || sku;
    let item = items.get(sku);
    if (!item) {
      item = { sku, name: name.replace(/\s+\d+$/, ''), quantity: 1, boxes: [] };
      items.set(sku, item);
    }
    const weightKg = positive(piece.weightKg);
    const size = { lengthCm: positive(piece.lengthCm), widthCm: positive(piece.widthCm), heightCm: positive(piece.heightCm) };
    // SGK takes all three measurements or none.
    const sized = size.lengthCm && size.widthCm && size.heightCm ? size : {};
    item.boxes.push({ name, ...(weightKg ? { weightKg } : {}), ...sized });
  }
  const note = sgkDriverNotes(consignment.driverNotes, { roomOfChoice: !!consignment.roomOfChoice, nextDay: !!consignment.nextDay });
  return {
    orderNumber: sgkOrderNo(consignment.pickListNumber),
    ...(placed && !Number.isNaN(placed.getTime()) ? { placedAt: placed.toISOString() } : {}),
    ...(text(consignment.email) || text(address.email) ? { email: text(consignment.email) || text(address.email) } : {}),
    ...(phones.mobile || phones.tel1 ? { phone: phones.mobile || phones.tel1 } : {}),
    deliveryAddress: {
      name: person,
      ...(text(address.company) ? { company: text(address.company) } : {}),
      line1: text(address.address_1),
      ...(text(address.address_2) ? { line2: text(address.address_2) } : {}),
      ...(text(address.city) ? { town: text(address.city) } : {}),
      ...(text(address.province) ? { county: text(address.province) } : {}),
      postcode: text(address.postal_code).toUpperCase(),
      country: (text(address.country_code) || 'GB').toUpperCase(),
    },
    driverNote: note,
    items: [...items.values()],
  };
}

/** Why an order must not be sent. Empty when it is ready. Checked before every send. */
export function sgkApiProblems(order: SgkApiOrder): string[] {
  const problems: string[] = [];
  if (!/^[A-Za-z0-9_-]{3,40}$/.test(order.orderNumber)) problems.push('no order number');
  if (!order.phone || order.phone.length < 10) problems.push('no usable phone number');
  if (!order.deliveryAddress.name) problems.push('no name');
  if (!order.deliveryAddress.line1) problems.push('no street');
  if (!/^[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}$/.test(order.deliveryAddress.postcode)) problems.push('postcode is not a UK postcode');
  if (!['GB', 'UK'].includes(order.deliveryAddress.country)) problems.push('not a UK address');
  if ((order.driverNote || '').length > 500) problems.push('driver note over 500 characters');
  if (!order.items.length) problems.push('no boxes');
  if (order.items.length > 100) problems.push('over 100 items');
  if (order.items.some((item) => !item.sku)) problems.push('a box has no SKU');
  const boxes = order.items.flatMap((item) => item.boxes);
  if (boxes.some((box) => !box.weightKg)) problems.push('a box has no weight');
  if (boxes.some((box) => !box.lengthCm)) problems.push('a box has no size');
  return problems;
}
