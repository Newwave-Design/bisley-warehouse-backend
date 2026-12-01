# Van routes

Our own deliveries on a hired Luton van: Essentials, Plan Files, tall Fern units, and anything else worth sending unpackaged. One **route** is one van on one date. Several vans can run on the same date. Staff use the Van Routes screen in the warehouse dashboard; the bot uses this API. Both can plan, rearrange and undo.

Code: `src/lib/van-planner.ts` (the rules, no database), `src/lib/drive-times.ts` (postcodes and drive times), `src/lib/van-routes.ts` (storage, undo, planning), `src/api/routes/van-routes.ts`.

## Rules the planner works to

- **The day**: 8 hours of driving and unloading (`shift_minutes`, 480), plus a 30 minute break (`break_minutes`) near the middle. A run under 4.5 hours has no break. The van leaves the warehouse at `start_time` (08:00) and the drive back counts.
- **Heavy items are not stacked**: anything 30 kg or more stands on the van floor and nothing heavy goes on top of anything. Lighter items may go on top. A van is full when the heavy items need more than 85% of the floor, the load is over the payload, or it fills more than 70% of the box.
- **The van**: a Luton, 4000 x 2000 x 2200 mm inside, 1000 kg payload. Each route keeps its own size, so a different van can be set.
- **Sizes** are the product's own weight and size (unpackaged), from the catalogue. An item with none on file is assumed heavy and the stop says so.
- **Time at the door**: 10 minutes, plus 2 per piece, plus 4 per heavy piece, plus 10 for room of choice. Set `unload_minutes` on a stop to override it.
- **Clustering**: an empty van starts with the drop furthest from the warehouse, then takes whichever drop adds the least time. That pulls in the drops along the same road. Vans are filled one at a time, earliest date first, so each day carries as much as it can.
- **A customer who has been told a date keeps it**: a replan never moves their stop. Moving it by hand is allowed and flags the stop `retell`.

## Drive times

Postcodes are looked up on postcodes.io. Drive times are road times from Google Routes (`GOOGLE_MAPS_API_KEY`) or openrouteservice (`ORS_API_KEY`), kept in the database so each pair of places is asked for once. **With neither key set, times are estimated from the straight-line distance** and every answer says `driveSource: "estimate"`. `VAN_DRIVE_FACTOR` (default 1.1) scales every time, because a loaded Luton is slower than a car.

`POST /plan` groups a long list with estimates, then checks and orders each van with road times, so the cost of road lookups stays small.

## API (`/api/van-routes`, all need a token)

Send `requested_by` in the body to say who asked; the history then reads "Name (via the API)".

| Method and path | What |
|---|---|
| `GET /settings` | The rules above and which drive time source is in use |
| `GET /candidates` | Orders that could go on a van: not shipped, not booked with a carrier, not on a van. Only Essentials, Plan Files and tall Fern unless `?all=1` |
| `GET /?from=&to=` | Every van in the range (default: from today) with stops, arrival times, load, spare minutes and warnings |
| `GET /:id` | One van |
| `POST /` | Add a van: `date` (YYYY-MM-DD), optional `name`, `driver_name`, `driver_phone`, `start_time`, `shift_minutes`, `break_minutes`, `load_length_mm`, `load_width_mm`, `load_height_mm`, `payload_kg`, `notes` |
| `PATCH /:id` | Change any of those. Changing the date moves every stop to the new day |
| `DELETE /:id` | Remove the van. Its orders go back to the candidates |
| `POST /quote` | What adding `pick_list_ids` or a `custom` load would do to each van (`route_ids`, or `from`/`to`): fits or not and why, added minutes, spare minutes. Best first. **Changes nothing** |
| `POST /plan` | Fill the unlocked vans (`route_ids`, or `from`/`to`). `pick_list_ids` limits what is placed (default: every suggested candidate). `replan: true` also lifts the stops already on those vans and places them afresh. `dry_run: true` shows the result without saving |
| `POST /:id/stops` | Add `pick_list_ids` and/or a `custom` load. Each goes where it adds the least driving, or at `position` (0 is first) |
| `POST /:id/order` | `stop_ids` sets the order; with no body the shortest order is worked out |
| `POST /stops/:id/move` | To another van (`route_id`) and/or place (`position`) |
| `PATCH /stops/:id` | `unload_minutes` (null to work it out), `notes` |
| `DELETE /stops/:id` | Take it off the van |
| `POST /:id/lock`, `/unlock`, `/done` | A locked van cannot have its stops, day, hours or size changed, and the planner leaves it alone |
| `GET /changes` | What has been done to the plan, newest first, with `canUndo` |
| `POST /undo` | Undo the latest change |
| `POST /changes/:id/undo` | Undo that change |
| `GET /to-tell` | Stops whose customer has no date, or has the wrong one |
| `POST /stops/:id/contact` | Record a call or email: `method` (`call`, `email`), `outcome` (`told`, `confirmed`, `no_answer`, `cannot_do`), `note` |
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

## What this does not do yet

- Putting an order on a van does not book or ship it. The order stays in its pick status, and a stop warns if the order is later booked with a carrier, shipped or cancelled. Marking a van done does not mark its orders shipped.
- Stock is not set aside by the van plan.
- No time windows per customer: arrival times are where the stop falls in the run.
