/**
 * What one row of the Returns list says: a reason tag, a status, and which filter it sits under.
 * The tag says why the goods are coming back. The status says where the return has got to and who is being claimed against.
 */
export const REASON_TAGS = ['Change of mind', 'Damaged in transit', 'Faulty product', 'Wrong item', 'Lost in transit', 'Refused', 'Other'] as const;
export type ReasonTag = (typeof REASON_TAGS)[number];

export const CLAIM_COURIERS = ['APC', 'DX', 'SGK', 'MP', 'PROOVIA'] as const;
export type ClaimCourier = (typeof CLAIM_COURIERS)[number];

export const BUCKETS = ['collect', 'due', 'decide', 'claims', 'refunds', 'closed'] as const;
export type Bucket = (typeof BUCKETS)[number];

export interface RowInput {
  return_reason?: string | null;
  fault?: string | null;
  courier_problem?: string | null;
  desk_status?: string | null;
  how_back?: string | null;
  items?: { item_condition?: string | null; decision?: string | null; quantity_requested?: number | null; quantity_received?: number | null }[] | null;
  claims?: { kind?: string | null; status?: string | null; courier?: string | null }[] | null;
}

/** The courier named on an order or a booking, as one of ours. Null when it is none of them. */
export function claimCourier(value: string | null | undefined): ClaimCourier | null {
  const text = String(value || '').toUpperCase();
  if (!text) return null;
  if (text.includes('PROOVIA')) return 'PROOVIA';
  if (text.includes('SGK')) return 'SGK';
  if (/\bMP\b|MP SERVICES|VAN/.test(text)) return 'MP';
  if (text.includes('DX')) return 'DX';
  if (text.includes('APC')) return 'APC';
  return null;
}

export function courierName(courier: string | null | undefined): string {
  const known = claimCourier(courier);
  if (known === 'PROOVIA') return 'Proovia';
  return known || 'courier';
}

/** Why it is coming back. The fault staff set wins over the first reason given. */
export function reasonTag(row: RowInput): ReasonTag {
  const reason = String(row.return_reason || '').toLowerCase();
  const conditions = (row.items || []).map((item) => String(item.item_condition || '').toLowerCase());
  if (row.courier_problem === 'lost') return 'Lost in transit';
  if (row.fault === 'courier') return 'Damaged in transit';
  if (row.fault === 'manufacturing' || row.fault === 'packing') return 'Faulty product';
  if (row.courier_problem === 'wrong_item' || reason.includes('wrong item') || conditions.includes('wrong item')) return 'Wrong item';
  if (row.courier_problem === 'damaged' || /damag|courier problem|crush|broken/.test(reason)) return 'Damaged in transit';
  if (reason.includes('fault') || conditions.includes('faulty')) return 'Faulty product';
  if (conditions.includes('damaged')) return 'Damaged in transit';
  if (row.courier_problem === 'refused' || row.courier_problem === 'refused_sealed') return 'Refused';
  if (reason.includes('change of mind') || reason.includes('changed mind') || reason.includes('unwanted')) return 'Change of mind';
  return reason ? 'Other' : 'Change of mind';
}

const CLAIM_DONE = ['paid', 'rejected', 'withdrawn'];

function openClaims(row: RowInput) {
  return (row.claims || []).filter((claim) => !CLAIM_DONE.includes(String(claim.status || 'open')));
}

/** Who an open claim is against, in words: "Claim with Bisley", "Claim with APC". */
export function claimWords(claim: { kind?: string | null; courier?: string | null }): string {
  return claim.kind === 'carrier' ? `Claim with ${courierName(claim.courier)}` : 'Claim with Bisley';
}

function allBackInStock(row: RowInput) {
  const items = row.items || [];
  return items.length > 0 && items.every((item) => Number(item.quantity_received ?? 0) >= Number(item.quantity_requested ?? 1));
}

/** The status shown on the row and the filter it sits under. progressLabel is the label from returnProgress. */
export function rowStatus(row: RowInput, progressLabel: string): { status: string; bucket: Bucket } {
  const status = row.desk_status || 'due_back';
  if (status === 'closed') return { status: 'Closed', bucket: 'closed' };
  const claims = openClaims(row);
  if (claims.length) return { status: [...new Set(claims.map(claimWords))].join(' · '), bucket: 'claims' };
  if (status === 'claim') return { status: 'Claim to raise', bucket: 'claims' };
  if (status === 'to_refund') return { status: allBackInStock(row) ? 'Back in stock · refund to pay' : 'Refund to pay', bucket: 'refunds' };
  if (status === 'to_decide' || row.how_back === 'kept') return { status: 'To decide', bucket: 'decide' };
  if (status === 'to_inspect') return { status: 'Received', bucket: 'decide' };
  if (progressLabel === 'Collection to book') return { status: row.how_back === 'collection' ? 'Collection to book' : 'Due back by post', bucket: row.how_back === 'collection' ? 'collect' : 'due' };
  if (progressLabel === 'Collection booked') return { status: 'Collection booked', bucket: 'collect' };
  return { status: 'Due back', bucket: 'due' };
}

/** What we paid for the goods on a return: unit cost times the units asked back. Null when no line has a cost. */
export function costTotal(items: { unit_cost?: number | string | null; quantity_requested?: number | null }[]): number | null {
  let total = 0;
  let any = false;
  for (const item of items) {
    const cost = Number(item.unit_cost);
    if (item.unit_cost === null || item.unit_cost === undefined || !Number.isFinite(cost)) continue;
    any = true;
    total += cost * Math.max(1, Number(item.quantity_requested ?? 1));
  }
  return any ? Math.round(total * 100) / 100 : null;
}
