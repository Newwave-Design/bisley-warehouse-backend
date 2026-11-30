/**
 * Where goods are collected from: the Bisley warehouse. The same address is on every APC and DX collection booking
 * (`COLLECTION` in `api/routes/apc-preview.ts`); this copy is for emails to SGK.
 */
export const WAREHOUSE_COLLECTION = {
  company: 'OVARA PRODUCTS LIMITED',
  line1: 'Unit B7A, Brecon House',
  line2: 'Mamhilad Park Estate',
  city: 'Pontypool',
  county: 'Torfaen',
  postcode: 'NP4 0HZ',
  contactName: 'Ovara Products',
  phone: '01873 900095',
  email: 'orders@bisleydirect.co.uk',
} as const;

export function collectionAddressLines(): string[] {
  const a = WAREHOUSE_COLLECTION;
  return [a.company, a.line1, a.line2, a.city, a.county, a.postcode];
}
