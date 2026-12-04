# Van routes

Our own deliveries on a hired Luton van: Essentials, Plan Files, tall Fern units, and anything else worth sending unpackaged. One **route** is one van on one date. Several vans can run on the same date. Staff use the Van Routes screen in the warehouse dashboard; the bot uses this API. Both can plan, rearrange and undo.

Code: `src/lib/van-planner.ts` (the rules, no database), `src/lib/drive-times.ts` (postcodes and drive times), `src/lib/van-routes.ts` (storage, undo, planning), `src/api/routes/van-routes.ts`.

## Rules the planner works to

- **The day**: 8 hours of driving and unloading (`shift_minutes`, 480), plus a 30 minute break (`break_minutes`) near the middle. A run under 4.5 hours has no break. The van leaves the warehouse at `start_time` (08:00) and the day ends at the last drop: the drive back is not counted, on a saved run or on the planning page.
- **Heavy items are not stacked**: anything 30 kg or more stands on the van floor and nothing heavy goes on top of anything. Lighter items may go on top. A van is full when the heavy items need more than 85% of the floor, the load is over the payload, or it fills more than 70% of the box.
- **The van**: a Luton, 4000 x 2000 x 2200 mm inside, 1000 kg payload. Each route keeps its own size, so a different van can be set.
- **Sizes** are the product's own weight and size (unpackaged), from the catalogue. An item with none on file is assumed heavy and the stop says so.
- **Time at the door**: 10 minutes a drop. Set `unload_minutes` on a stop to override it.
- **Zones**: each van is filled from one day-run zone (postcode areas in `src/lib/van-zones.ts`), oldest orders first. A van that already has stops keeps to their zone; an empty van takes the zone of the oldest order it can make. Vans are filled one at a time, earliest date first. The Highlands, islands, Northern Ireland and unreadable postcodes are never placed automatically. Adding by hand is not restricted.
- **A customer who has been told a date keeps it**: a replan never moves their stop. Moving it by hand is allowed and flags the stop `retell`.

## Drive times

Postcodes are looked up on postcodes.io. A postcode Royal Mail has retired is placed at its last known spot. Drive times are road times from Google Routes (`GOOGLE_MAPS_API_KEY`) or openrouteservice (`ORS_API_KEY`), kept in the database so each pair of places is asked for once. **With neither key set, times are estimated from the straight-line distance** and every answer says `driveSource: "estimate"`. `VAN_DRIVE_FACTOR` (default 1.1) scales every time, because a loaded Luton is slower than a car.

`POST /plan` groups a long list with estimates, then checks and orders each van with road times, so the cost of road lookups stays small.

## API (`/api/van-routes`, all need a token)

Send `requested_by` in the body to say who asked; the history then reads "Name (via the API)".

| Method and path | What |
|---|---|
| `GET /settings` | The rules above and which drive time source is in use |
| `GET /candidates` | Orders that could go on a van: not shipped, not booked with a carrier, not on a van. Only Essentials, Plan Files and tall Fern unless `?all=1` |
| `GET /?from=&to=` | Every van in the range (default: from today) with stops, arrival times, load, spare minutes and warnings |
| `GET /:id` | One van |
| `GET /map?from=&to=&all=1` | Positions of the warehouse, each van's drops and line, and waiting orders. Road lines need `ORS_API_KEY`; without it (or with only a Google key) the lines join the stops directly |
| `POST /` | Add a van: `date` (YYYY-MM-DD), optional `name`, `driver_name`, `driver_phone`, `start_time`, `shift_minutes`, `break_minutes`, `load_length_mm`, `load_width_mm`, `load_height_mm`, `payload_kg`, `notes` |
| `PATCH /:id` | Change any of those. Changing the date moves every stop to the new day |
| `DELETE /:id` | Remove the van. Its orders go back to the candidates |
| `POST /quote` | What adding `pick_list_ids` or a `custom` load would do to each van (`route_ids`, or `from`/`to`): fits or not and why, added minutes, spare minutes. Best first. **Changes nothing** |
| `POST /plan` | Fill the unlocked vans (`route_ids`, or `from`/`to`). `pick_list_ids` limits what is placed (default: every suggested candidate that is ready to pick; `include_waiting: true` for the rest too). `replan: true` also lifts the stops already on those vans and places them afresh. `dry_run: true` shows the result without saving |
| `POST /:id/stops` | Add `pick_list_ids` and/or a `custom` load. Each goes where it adds the least driving, or at `position` (0 is first) |
| `POST /:id/order` | `stop_ids` sets the order; with no body the shortest order is worked out |
| `POST /stops/:id/move` | To another van (`route_id`) and/or place (`position`) |
| `PATCH /stops/:id` | `unload_minutes` (null to work it out), `notes`, `unpackaged` |
| `DELETE /stops/:id` | Take it off the van |
| `POST /:id/lock`, `/unlock` | A locked van cannot have its stops, day, hours or size changed, and the planner leaves it alone |
| `POST /:id/depart` | The van has left: its orders ship. `force` ships unpicked orders too. Cannot be undone |
| `POST /stops/:id/outcome` | `delivered`, `failed` or `clear`, with a `note`, once the van has left |
| `GET /orders`, `GET /count` | Which van an order is on; how many customers still need telling |
| `GET /changes` | What has been done to the plan, newest first, with `canUndo` |
| `POST /undo` | Undo the latest change |
| `POST /changes/:id/undo` | Undo that change |
| `GET /to-tell` | Stops whose customer has no date, or has the wrong one |
| `POST /stops/:id/contact` | Record a call or email: `method` (`call`, `email`), `outcome` (`told`, `confirmed`, `no_answer`, `cannot_do`), `note` |
| `POST /stops/:id/refused` | The customer refused: `note`. Recorded as `cannot_do`, taken off the van (a confirmed van too, until it leaves) and emailed to Mark (`VAN_REFUSED_TO` to change who). Answers `removed`, `emailed`, `emailError` |
| `GET /stops/:id/email` | The email that would be sent |
| `POST /stops/:id/email` | Email the customer the date (optional `subject`, `text`) and record it as told |

A `custom` load is a drop that is not a shop order, for example unpackaged stock for a showroom:

```json
{ "name": "Showroom Bristol", "postcode": "BS1 4DJ", "address": "1 Quay Street, Bristol", "phone": "", "email": "",
  "items": [{ "title": "Fern locker, unboxed", "qty": 6, "weight_kg": 40, "width_mm": 380, "depth_mm": 510, "height_mm": 1800 }] }
```

## Undo

Every change (add a van, plan, add, move, remove, reorder, lock, change the date) is recorded in `van_plan_changes` with a copy of the vans it touched as they were. Undoing puts those vans back. A change can be undone when no later change to the same vans is still standing; undo those first (`POST /undo` repeatedly walks back in order). Calls and emails to customers are kept separately (`van_stop_contacts`) and are never undone.

## Telling the customer

Each stop has `contact.status`: `not_told`, `told`, `confirmed`, or `retell` (they were given a date and the stop has since moved to another day). `told` and `confirmed` record the van's date at that moment. The date email is sent through Resend from `VAN_EMAIL_FROM` (else `RESEND_FROM_CONTACT`), reply-to `VAN_EMAIL_REPLY_TO`. Staging never emails a customer: it sends to `VAN_EMAIL_TEST_TO` or refuses.

## How it joins the rest of the warehouse

- **What can go on a van**: `GET /candidates` lists open, paid-or-not orders that are not booked with a carrier and not on a van, each with `ready` (paid, not on hold, stock assigned), `waitingOn` (why not), `stage`, `noBox` and `namedDelivery`. `POST /plan` only places `ready` orders unless `include_waiting` is set. Samples never go on a van.
- **No carton**: a van stop is `unpackaged` by default. Its order is flagged `pick_lists.ships_unpackaged`, so it is not held up waiting for a box, no box is held for it, and none is taken off box stock when it ships. An order whose stock is in but whose box is not (`noBox`) is therefore offered for the van. Set `unpackaged: false` on the stop (`PATCH /stops/:id`) for one that is boxed.
- **Delivery day**: while an order is on a van, its named delivery day (`pick_lists.named_delivery_on`) is the van's date. Plan picks, the scanner and the desks already hold an order for its named day and call it for picking on the working day before, so van orders are picked the day before the van with no other change. The day the order had before is kept and put back when it comes off the van. An order that already had a day of its own is only planned onto a van running that day; adding it to another day by hand is allowed and the stop warns.
- **Order status for the desk and the bot**: `POST /api/pick-lists/holdup` returns `van: { date, name }` for an order on a van and its headline says so.
- **Carriers**: `POST /api/apc/book` refuses an order that is on a van. An order booked with a carrier is not a candidate.
- **The day**: `POST /:id/depart` when the van leaves. Every order on it moves to Shipped, its picked stock leaves the warehouse and the shop order is fulfilled, the same as a collected SGK order. It is refused for a van dated later than today, or with an order that is cancelled, gone or waiting for stock (`departBlock` on the route says why). It is also refused while an order is not picked (`force: true` ships anyway) and it cannot be undone; nor can earlier changes to that van. Then `POST /stops/:id/outcome` with `delivered` or `failed` (and a `note`) per drop. The van is `DONE` when every drop has an outcome.
- **Other screens**: `GET /orders?ids=` (or `POST /orders` with `ids`) says which van an order is on, its place in the run, and whether the customer has been told. `GET /count` is the number of customers still to tell.

Route `status`: `PLANNED` (can be changed), `LOCKED` (fixed until unlocked), `OUT` (left the warehouse), `DONE`.

## Labels

Our own labels, so a van piece is never mistaken for a carrier's parcel. One 102 x 76 mm label per piece on the medium printer (`src/lib/van-label.ts`):

- a black **OUR VAN** band with the order number and "NOT FOR A COURIER",
- the delivery day and the van in large type, and the piece count (2/5),
- customer, address, postcode, phone, and the order number as a QR code,
- what the piece is, its weight, NO CARTON or BOXED, and a black **HEAVY: FLOOR ONLY, DO NOT STACK** band on a heavy piece.

The drop number is not on the label, because the order of a run changes on the day. The day and van are; when either changes after printing, or the number of pieces does, the stop has `label.stale` and a warning to print again.

- `GET /stops/:id/labels` and `GET /:id/labels` (whole van, in loading order; `?needed=1` for only the stops that need printing) return `stops: [{ stopId, labels, jobs }]`: `labels` are the fields, `jobs` the ZPL.
- `POST /labels/printed` `{ stop_ids }` records what was printed.

## Changing things on the day

- **Before the van leaves**: everything can be changed and undone. A locked van has to be unlocked first.
- **Once it is out**: the order of its drops can still be changed (`POST /stops/:id/move` with `position`, or `POST /:id/order`). The shortest order keeps the drops already made and orders the rest from the last one. Arrival times run from when the van really left.
- **A drop that was not delivered**, or never reached, can be carried over to a van that has not left (`POST /stops/:id/move` with `route_id`). Its order is already shipped, so the next van does not ship it again; its customer shows as needing to be told the new day, and its labels as needing a reprint.
- A delivered drop stays on its van. Nothing can be added to, or taken off, a van that is out.

## The customer desk and the bot

The customer desk has its own screen for the customer side (Van deliveries: who to tell, calls logged, the day emailed from the orders mailbox, moving a drop when the day does not suit). The Grok bot reaches all of this through the desk's `POST /api/bot` (`van.*`), which calls the API above with the shared internal token. `GET /to-tell` and `GET /count` only cover vans that have not left.

## What this does not do yet

- A failed drop stays marked shipped. It can be carried over to another van; bringing it back into stock instead is done by hand.
- Nothing can be added to a van once it is out.
- The labels have not been printed on a real printer yet: check the layout on the medium printer before relying on it.
- No time windows per customer: arrival times are where the stop falls in the run.
- Returns are not collected by the van.

## Collection date, delivery date and driver

`POST /api/van-routes` and `PATCH /api/van-routes/:id` take:

- `date`: the van day, when the goods are collected.
- `delivery_date`: when the drops are made, if later. Empty means the van day. It cannot be before `date`.
- `driver_name` and `driver_phone`: shown to the customer on the tracking page. When either is empty the page shows `MP_DRIVER_NAME` and `MP_DRIVER_PHONE` (defaults Mike, 07872319767).

A route reads back with `date`, `deliveryDate` (null when the same day), `driverName` and `driverPhone`.
An order given its own delivery date when booked with MP keeps it over the route's.

The tracking link is added to the order when the van is marked as left. Its window is 1.5 hours either side of the planned arrival.

## Pending runs and asking MP for dates

A run can be created without `date`. It is named "Pending N", listed first, and takes a normal run name when it first gets a date. Setting `date` to an empty string makes a run pending again.

While a run is pending its orders keep their own delivery day and are not on the scanner's Pick MP list: they appear there once the run has a collection date. On the scanner a van-run order is picked and then queued for collection, with no courier or dates to choose; it stays on its run. It cannot be booked with MP, marked as left, or have labels marked printed, and its customers cannot be told a date. Quotes and planning skip it unless it is named.

Every email to MP (dates, reminder, run sheet) is copied to `MP_COPY_EMAILS` (commas between addresses; default matt@ovara.co.uk and mark@ovara.co.uk). MP's replies go to `MP_REPLY_TO` (default mark@ovara.co.uk). Customer emails are not copied and their replies still go to the orders mailbox. No email or linked page shows an order value.

`POST /api/van-routes/:id/request-dates` emails MP (`MP_BOOKING_EMAIL`, default Mpservicesltd2020@gmail.com) the postcodes, pieces and weights with a link to `/schedule/<token>`. It needs a PLANNED run with stops, `RESEND_API_KEY` and a web address (`MP_TRACKING_BASE_URL` or the Railway domain). Staging sends only to `VAN_EMAIL_TEST_TO`. If MP has not chosen dates two days later, one reminder is sent (on a working day, 09:00 to 16:00).

The link needs no sign-in and works for 14 days while the run is PLANNED, so MP can come back and change the dates. A newer email replaces it. Collection must be a working day from tomorrow on (no weekend or bank holiday); delivery cannot be before collection or on a Sunday. The dates MP chooses apply straight away and raise a desk notification, which says to tell customers again when a told date has moved. Only a hash of the token is stored.

A route reads back with `datesAsked` (`at`, `to`, `answeredAt`, `expired`), `mpLoadChanged` (drops were added or removed since MP was last sent the load) and `runSheetAt`.

## Run sheet and the driver's link

`POST /api/van-routes/:id/run-sheet` emails MP every drop in order: name, address, phone, items, pieces and notes, with the driver's link `/run/<token>`. It needs a collection date and at least one drop. It is also sent when MP chooses dates.

The driver's page and the dates page both show the run on a map to look at only (`van-page-map.ts`): the warehouse, the road out and a numbered pin for each drop. Pins on the dates page say the postcode only. Both give the run's miles and time in a line, and for each drop the drive from the one before it and every product with its picture and title. Neither page shows an order's value. On the dates page MP can tick a drop to ask for it to come off (the stop then reads back with `removalAsked` and a warning; the desk removes it, or keeps it with `PATCH /stops/:id { keep: true }`), and can tick any of up to five ready orders within 10 miles of the run's road to add them to the run. Only orders worth over £100 ex VAT are offered (the value is not shown), late ones first, then the nearest. Only an order on offer at that moment is added, and the desk is told of both. The driver's page needs no sign-in. It lists every drop with a Directions button (Google Maps) and a Take photo button that opens the phone's camera, and once the run is marked as left it has Delivered, Not delivered (with a reason) and Undo for each. Not delivered raises a desk warning. Delivered takes who received it and a photo (kept in `van_stop_proof`; a stop reads back with `proof`, and `GET /api/van-routes/stops/:id/proof` returns the photo). The link for a run never changes and stops working three days after the run is done.

## What the customer gets

- The tracking page (`/track/<token>`) asks "Will someone be in?" until the day passes or the drop is made. The answer goes on the stop's contact log (method `link`) and raises a desk notification, a warning when the day does not suit. A customer who cannot do the day has contact status `cannot`, counts as still to tell, and puts a warning on the run until the drop is moved or another day is recorded. An answer is dropped when the day changes.
- The driver's name and mobile show on the tracking page on the delivery day only, and not once the drop has an outcome.
- Emails, each sent once (table `van_customer_updates`): the delivery day changed after they were told; the driver's previous drop is done, on the delivery day; delivered. The last two are sent however the drop is marked: the driver's link, the desk or the bot.

## Emails

All van emails (to customers and to MP) go through Resend with the shop's `RESEND_API_KEY`, from `Bisley Shop <deliveries@bisleydirect.co.uk>`. `VAN_EMAIL_FROM` overrides the sender. If Resend refuses a sender (403 or 422) the next is tried, ending with an address the service already sends from (`RESEND_FROM_CONTACT`, `SGK_EMAIL_FROM`). Replies go to orders@bisleydirect.co.uk (`VAN_EMAIL_REPLY_TO`).

## Part loads

`POST /api/van-routes/:id/depart` takes `left_behind`, a list of stop ids the driver could not take. They come off the run and go back to waiting before the rest ship. It is refused when it names every drop.

## When the shop is told

An order our driver takes (a van run, or an MP booking) goes to the shop as shipped, with its tracking link, only once a delivery date is saved. `delivery_date` on the run may be the same day as `date`; empty means not agreed yet.

- Date saved before the van leaves or MP collects: the shop is told at that moment.
- No date then: the order ships in the warehouse and its stock leaves, and the shop is told when the date is saved (`PATCH /api/van-routes/:id` with `delivery_date`, or `PATCH /api/mp/orders` with `deliveryDate`), or when the drop is marked delivered.
- A run that has left without a delivery date stays on the Van routes list until then.

## The map

`GET /map` and `POST /along` only return orders whose items are all in stock (`inStock` on a candidate), including a part split off a larger order. Orders waiting for stock are left off the map; `GET /candidates` still lists them.

`POST /along` takes `destinations` (up to 6 postcodes or towns) or one `destination`. The road runs from the warehouse through them nearest first; each order's `milesFromDestination` is to the nearest one. The reply has `destinations` in that order, and `destination` is the furthest, where a planned trip ends.

## Planning, picking, confirmed

A run is only a plan until its booking is confirmed (`POST /:id/lock`, status `LOCKED`; `POST /:id/unlock` reopens it).

- Planning (`PLANNED`): drops, dates and van can change freely. Nothing goes to customers or the shop.
- Once the run has a collection date its orders can be picked on the scanner and queued for collection.
- Confirmed (`LOCKED`): needs a collection date and at least one drop. Only now can customers be emailed their day and the van be marked as left, which ships the orders and tells the shop. A planned run answers `depart` with "Confirm the booking first."

## Order values

`POST /api/van-routes/values` `{ pick_list_ids }` returns what each order is worth ex VAT (less refunds), with the shop order it belongs to so split parts count once. It answers a signed-in warehouse user only and refuses the shared internal token, so the customer desk and the bot never see it. The desk totals it on each run and on Plan route. It is not in any email, CSV, label, driver page or tracking page.
