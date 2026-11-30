# Purchase orders

What we buy from suppliers (Bisley first). The warehouse (WMS) owns them. Staff, the customer desk and the Grok bot can raise one; **only a signed-in admin can approve it**; only an approved one can be turned into a PDF for the supplier and recorded against an order to Bisley.

This is separate from `supplier_orders` (the New Wave / Genero replenishment request) and from the customer's PO number on a shop order.

## Flow

1. **Raise** a PO: supplier, lines (SKU, quantity, unit price in pounds), optional expected date, delivery address and notes. It is saved as `DRAFT` and numbered `PO-1001`, `PO-1002`, ...
2. **Submit** it: `AWAITING_APPROVAL`.
3. **An admin approves** it in the warehouse dashboard (Purchase Orders), or sends it back to draft with a reason. Editing an approved PO puts it back to `AWAITING_APPROVAL`.
4. **PDF**: `GET /api/purchase-orders/:id/pdf` (dashboard: Download PDF). Refused with 409 until the PO is approved. To check a PO that is not approved yet, `?preview=1` returns the same sheet stamped across the page "NOT APPROVED - DO NOT SEND" (dashboard: Preview PDF). The customer desk never uses the preview, so it cannot attach one to an email.
5. **Send** the PDF to the supplier by email, quoting the PO number. From a customer-desk thread with Sue: attach the PO to the email held for Sue on Ready to send (the screen lists approved POs; the bot uses `{ po }` on `enquiry.hold_sue` or `enquiry.sue_attach_po`). A person presses Send to Sue. The attached PDF is a copy as of that moment, so attach it again if the PO is edited.
6. **Record the order** against the PO: `POST /api/bisley-orders/sheets` or `/upload` with `po_number` (header `X-Po-Number` on upload). The warehouse refuses a PO that is not approved or sent, stores the number on the workbook, and marks an approved PO as `SENT`.
7. Receiving updates `quantity_received`; the PO becomes `PART_RECEIVED`, `RECEIVED`, then `CLOSED`.

Statuses: `DRAFT`, `AWAITING_APPROVAL`, `APPROVED`, `SENT`, `PART_RECEIVED`, `RECEIVED`, `CLOSED`, `CANCELLED`. Moves are validated in `src/lib/purchase-orders.ts` (`canMove`).

## Approval rules

- Needs the permission `approve_purchase_orders` (shown as "Approve Purchase Orders"). The **Admin** group gets it automatically on startup (only added when missing, so turning it off for the group sticks). Anyone else needs it granted under Users & Permissions (group or per user). Without it the PO screen shows "Waiting for ... to approve" and no Approve button.
- A person cannot approve a PO they created, unless `PO_ALLOW_SELF_APPROVAL=1`.
- **The shared internal token (`DEMO_AUTH_TOKEN`, used by the customer desk and the bot as `WMS_READ_TOKEN`) can never approve or reject**, even though it otherwise has every permission. It is the synthetic user id `1`; `approvalDecision` refuses it. An admin has to sign in.
- The desk and bot say who asked with `requested_by`; the PO history then reads "Name (via the desk)".

## Suppliers

`suppliers` has `name` (what we call them), `email`, `legal_name` and `address` (the supplier's official company name and address, printed on the PO).

- `GET /api/purchase-orders/suppliers`
- `POST /api/purchase-orders/suppliers` `{ name, email, legal_name?, address? }` (an existing email returns that supplier unchanged)
- `PATCH /api/purchase-orders/suppliers/:id` any of `name`, `email`, `legal_name`, `address` (empty string clears)
- `POST /api/purchase-orders` also accepts `supplier_legal_name` and `supplier_address`, saved on the supplier.

Bisley's official name is FC Brown. Set `legal_name` and `address` on the Bisley supplier before sending a PO. There are two supplier rows named "Bisley" (one is a test address): use the real one.

## API (`/api/purchase-orders`, all need a token)

| Method and path | What |
|---|---|
| `GET /` | List, optional `?status=` |
| `GET /:id` | One PO with lines, totals and history |
| `POST /` | Create (`supplier_id`, `lines`, `expected_date`, `delivery_address`, `notes`, `requested_by`) |
| `PATCH /:id` | Edit supplier, lines (whole list), dates, address, notes |
| `POST /:id/submit` | Send for approval |
| `POST /:id/approve` | Approve (signed-in approver only) |
| `POST /:id/reject` | Send back to draft with `reason` (signed-in approver only) |
| `POST /:id/sent` | Mark sent (also done when a workbook is recorded with the PO number) |
| `POST /:id/cancel` | Cancel (refused if part has arrived) |
| `POST /:id/close` | Close |
| `GET /:id/pdf` | PDF of an approved PO |
| `GET /on-order?skus=` | Open quantity per SKU on sent POs |
| `GET /sku/:sku` | Is this SKU in the catalogue |

Lines are real catalogue SKUs. An unknown SKU needs `new_item_title` and is created as a **hidden item**: a draft Medusa product with no sales channel (it can never show on the shop or be bought) plus a `wms_products` row. Postage is a line with SKU `POSTAGE` so it counts in the total.

## The PDF

`src/lib/po-pdf.ts` (pdfkit, one A4 page): supplier block (official name, address, email) on the left, purchaser (our full company name, registered address, company number, contact) on the right, PO number/date/approver, then item lines. Each item line shows the item description and `Delivery: <address>` underneath; the PO has no separate delivery block. `POSTAGE` lines do not repeat the address. Total includes postage.

Purchaser details can be overridden with environment variables on the warehouse backend:

| Variable | Default |
|---|---|
| `PO_BUYER_NAME` | `Ovara Products Ltd (trading as Bisley Shop)` |
| `PO_BUYER_ADDRESS` | `Unit 1, The Old Police Station, Baker St, Abergavenny, NP7 5BB` (lines split on `\|` or new lines). **Taken from the shop's Terms and Conditions; confirm it is the registered office.** |
| `PO_BUYER_COMPANY_NO` | `16708306` |
| `PO_ALLOW_SELF_APPROVAL` | off |

## Files

- `src/db/ensure-purchase-orders.ts`: tables `purchase_orders`, `purchase_order_lines`, `purchase_order_events`; supplier columns; sequence from 1001.
- `src/api/routes/purchase-orders.ts`: the routes above.
- `src/lib/purchase-orders.ts`: status moves, line checks, approval decision. `src/lib/po-sku.ts`: hidden items. `src/lib/po-pdf.ts`: the PDF. `src/lib/po-workbook.ts`: checks and marks a PO when a Bisley workbook is recorded.
- `src/api/routes/bisley-orders.ts`, `src/lib/bisley-orders.ts`: `po_number` on workbooks (`bisley_order_sheets.po_number`).
- Dashboard: `PurchaseOrdersView.vue`, `PurchaseOrderView.vue` (Download PDF).
- Customer desk: `apps/crm` (`po.*` bot ops, `/api/purchase-orders`). See its README.

## Known limits

- Recording a workbook with `po_number` checks the PO is approved; it does **not** check that the workbook's lines or quantities match the PO, and one PO can be attached to more than one workbook.
- A workbook can still be recorded without a `po_number`, and nothing technically stops an email going to Sue without one. Sending the PDF is a manual or bot step.
- No notification is sent when a PO is waiting for approval; an admin has to look at Needs approval.
- Postage and other costs must be lines (a hidden item); there is no separate delivery-cost field.

## Deploy order

Warehouse backend and dashboard first, then the customer desk (the desk's `po.*` tools call the new warehouse routes). The backend adds a dependency (`pdfkit`).
