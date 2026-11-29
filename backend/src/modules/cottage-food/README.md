# Cottage Food Module

Support for people selling food they make at home — bakers, canners, and
especially home cooks selling prepared meals.

## The problem this solves

A home producer's business is governed by a handful of numbers that FBM was
previously blind to:

- **How much of their annual sales cap they've used.** Exceeding it can void a
  permit. The cap year usually doesn't start in January.
- **How many meals they've already committed to today and this week.** Home
  kitchens selling cooked food are typically capped per day and per week on top
  of an annual limit — a completely different shape from shelf-stable cottage
  food.
- **When their permit and food handler card expire.**
- **What their label is required to say**, word for word.

Before this module those lived on a paper calendar. `food-distribution` had
`COTTAGE_FOOD` / `HOME_COOK` producer types and a free-text `cottage_food_state`
field, but nothing was attached to them, and the botanical compliance page
rendered a cottage-food meter hardcoded to zero.

## Two design decisions

**1. The seller declares everything; FBM ships no state-law table.**

Cottage food rules vary by state and frequently by county, they change, and
getting one wrong in a way a seller relies on would be worse than saying
nothing. So the seller enters their own caps, permit details, and the exact
disclosure sentence their jurisdiction requires, and this module tracks
faithfully against what they entered. That works everywhere on day one and
keeps FBM from asserting legal facts it can't stand behind.

Practical consequence: **an undeclared limit is not a limit of zero.** Meters
with a null cap render as nothing at all.

**2. It never blocks a sale.**

No cart validation, no checkout gating, no refusing an order at 100% of a cap.
The seller is the authority on their own compliance; this module counts
accurately and shows them the number. Advisories are prose for a human to read,
not flags for code to branch on.

This is enforced by tests, not just convention — see
`__tests__/non-blocking-contract.unit.spec.ts`, which fails if anything in the
module references a cart workflow, throws a `MedusaError`, exposes a
`can*`/`validate*`/`enforce*` method, or if the cart-validate hooks ever start
mentioning cottage food.

## Models

| Model | What it holds |
|---|---|
| `CottageFoodProfile` | One per seller. Operation type, jurisdiction, permit/cert, declared caps, channel rules, label lines. Every limit nullable. |
| `CottageFoodSalesEntry` | Append-only ledger. Refunds append a compensating negative entry rather than mutating history. Unique on `(source, source_id)` for platform orders. |
| `CottageFoodLabel` | Per-product label. Producer/disclosure lines are **snapshotted** at creation so an already-printed label keeps reading as printed. |

### `jurisdiction_code`: the seller's state, as a code

`state_code` is the seller's own text ("SC", "South Carolina", "s.c."), kept
as typed. `jurisdiction_code` is the same state as an ISO 3166-2 code
(`US-SC`), so a later Plates phase can look a state's rules up without reading
free text again (`docs/PLATES_SC_PILOT_PLAN.md`, Phase 4). It does not change
decision 1: it is a reading of what the seller declared, not a rule.

- **Derived, never declared.** The module service derives it on every profile
  write, in the generated `createCottageFoodProfiles` and
  `updateCottageFoodProfiles` themselves (`jurisdiction.ts`), so a route, a
  script or a spec that writes a profile cannot skip it. A write that names
  `state_code` carries the code with it; setting the state to null clears the
  code; a write that does not name the state leaves both. (The vendor routes
  turn a blank state into null before the service sees it; the service itself
  stores a blank as typed, with a null code.) A value a caller passes for the
  code is dropped, and the vendor routes' allowlist
  (`api/vendor/cottage-food/_helpers.ts`) never lets one through.
- **Two saves at once.** The ORM writes only the columns that differ from the
  row it read, so two saves of one profile in flight together could leave one
  save's state beside the other's code. An id-keyed update that names a state
  therefore takes the row's lock before the ORM reads it (measured on Postgres
  with the lock removed: `("South Carolina", US-NC)`). The `{ selector, data }`
  form of the generated update derives the code but is not serialised this
  way; nothing calls it for profiles.
- **Null is normal.** Text that does not read as one of the fifty states or DC
  (a county, a territory, another country, a misspelling, nothing) saves with a
  null code. Nothing fails, and the seller's text is kept.
- **Information only.** Nothing reads the column to allow or refuse anything,
  and in Phase 4 nothing reads it at all
  (`__tests__/jurisdiction-information-only.unit.spec.ts` holds the list).
- **Shown behind `FF_PLATES_V1`.** With the flag off the profile, onboarding
  and compliance answers leave the key out, so they are what they were before
  the column existed. The code is stored either way.
- **Older rows.** The migration adds the column and writes no row. A profile
  saved before it reads null until its seller next saves it with a state named
  (the panel's profile page names the state on every save; the launch wizard's later saves do not), or until an operator runs
  `src/scripts/backfill-cottage-food-jurisdiction.ts` (a dry run unless given
  `apply`), which sets `jurisdiction_code` and nothing else. The dry run lists
  each seller's text beside the code it would get; read it before `apply`.
- **What it reads as a state.** One of the fifty states or DC, by ISO code,
  postal code or name, and nothing looser: no county, address or misspelling.
  Readings a person could dispute are pinned in
  `__tests__/jurisdiction.unit.spec.ts` so that changing one is deliberate:
  any two letters that are a postal code read as that state in any case (so
  the words "ok", "in", "me", "hi", "la", "or" do, and so do the codes that are
  also a country's, such as `CA`, `DE`, `IN`); "Georgia" is the state;
  "Washington" is the state, never DC. The field is labelled "State". Later
  phases should show the state's name beside its rules, so a seller sees what
  their text was read as.
- **Events.** A profile update emits
  `cottageFoodModuleService.cottage-food-profile.updated` after its commit,
  once per row, as the generated update did before the override; the override
  carries the generated method's own decorators for that (`@InjectManager`,
  `@EmitEvents`). Pinned on Postgres beside the generated method itself, shape
  by shape. Nothing subscribes yet.
- **The one way this can block a profile save.** The new code against a table
  the migration never reached (measured): reads still answer 200, but a first
  save, and any later save that names `state_code`, is answered 400 for the
  missing column and writes nothing. The panel's profile page names `state_code`
  on every save, so every profile-page save and every first save fails; the
  launch wizard's later save of an existing profile names no state and still
  answers 201 (measured in review).
  `scripts/railway-start.js` starts the server even when `db:migrate` fails, so
  after a deploy confirm the column is there
  (`SELECT 1 FROM information_schema.columns WHERE table_name = 'cottage_food_profile' AND column_name = 'jurisdiction_code';`).
  The migration itself holds ACCESS EXCLUSIVE on this table from its
  `ADD COLUMN` through its index build, so reads wait as well as writes for
  that long (measured by the review on 200,000 rows: 0.7 ms for the column,
  53 ms for the index).

### Why manual sales entry matters

A cottage food seller's farmers-market and cash sales count toward the same cap
their online orders do. A meter fed only by platform orders understates the
number they'd actually report — and an understated compliance meter is worse
than no meter, because it invites someone to sail past a limit believing they
have room. Hence `source: "manual"` and the entry form in the vendor panel, and
hence the snapshot reporting on-platform and self-reported totals separately.

## Period boundaries

`utils/time.ts` computes day, week, and permit-year boundaries in the seller's
timezone via `Intl` (no date library in the backend). This is load-bearing:

- A daily meal counter rolling over at UTC midnight would reset mid-dinner
  service for a cook on the US west coast.
- An annual window anchored to the calendar year would be wrong for most
  sellers, whose permit year starts whenever they registered.

Weeks start Sunday, the convention US food permits use for "meals per week".

## Surfaces

- `GET`/`POST`/`PATCH` `/vendor/cottage-food/profile`
- `GET` `/vendor/cottage-food/compliance` — the snapshot behind every meter
- `GET`/`POST` `/vendor/cottage-food/sales` — ledger + off-platform entry
- `GET`/`POST` `/vendor/cottage-food/labels`, `GET`/`PATCH`/`DELETE` `/labels/[id]`
- `GET`/`POST` `/vendor/cottage-food/onboarding` — setup status + checklist,
  and the endpoint the onboarding wizard's home-kitchen step posts to
- `GET` `/store/cottage-food/producers/[handle]/disclosure` — buyer-facing;
  returns nothing unless the seller opted in, and withholds the street address
  (usually a home address) unless they explicitly published it

Sales are recorded by `subscribers/cottage-food-record-sale.ts` on
`order.placed` and backed out by `cottage-food-reverse-sale.ts` on
`order.canceled` / `order.refund_created`. Both are wrapped so a counting
failure can never affect order handling. Per-seller attribution lives in
`utils/order-lines.ts` — on a multi-vendor order, each seller's cap counts only
their own line items.

The botanical compliance center
(`/vendor/botanical/compliance/overview`) reads its cottage-food figures from
this module.

## Registration

A seller ticks "I make it in my home kitchen" under Physical goods in step 1
of the launch wizard
(`vendor-panel/src/components/onboarding/launch-wizard.tsx`). That inserts a
`cottage_food` step before Publish, collecting operation type, jurisdiction,
permit number, and the label disclosure sentence — all skippable, since
someone without their permit in hand should still be able to finish
onboarding.

**The existence of a profile is the home-kitchen flag.** There's no extra
column on onboarding state, and the wizard stays correct for a seller who set
things up from the dashboard instead. `cottage_food` is a conditional branch:
sellers who don't tick the box go step_3 → step_4 exactly as before and never
see it, so `wizardFunnel()` counts for that step should be read against the
home-kitchen cohort rather than total signups.
