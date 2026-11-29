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

**1. Reviewed rules for covered states; seller declarations everywhere else.**

Cottage food rules vary by state and frequently by county, they change, and
getting one wrong in a way a seller relies on would be worse than saying
nothing. So the seller enters their own caps, permit details, and the exact
disclosure sentence their jurisdiction requires, and this module tracks
faithfully against what they entered. That works everywhere on day one and
keeps FBM from asserting legal facts it can't stand behind.

For a state whose sources FBM has archived, read and had a reviewer sign off
(South Carolina first, the Plates pilot), the rules live in the
jurisdiction-rules module, one sourced, dated, reviewed rule per row. This
module never reads that module: the vendor routes build a view of the rules
and pass it in (`rules.ts`, `api/vendor/cottage-food/_rules.ts`), only with
`FF_PLATES_V1` on. See "Rules, read in" below.

Practical consequence: **an undeclared limit is not a limit of zero.** Meters
with a null cap render as nothing at all.

**2. It never blocks a sale.**

No cart validation, no checkout gating, no refusing an order at 100% of a cap.
The seller is the authority on their own compliance; this module counts
accurately and shows them the number. Advisories are prose for a human to read,
not flags for code to branch on. A rule refuses nothing either: a food a
state's sources list as not allowed is an advisory, never a refusal of a
label, a save, a listing or a sale.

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
| `CottageFoodLabel` | Per-product label. Producer/disclosure lines, and with Phase 6 the rules it was made under, are **snapshotted** at creation so an already-printed label keeps reading as printed. `product_id` is one of the seller's own products or null. |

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
- **Information only.** Nothing reads the column to allow or refuse anything.
  In Phase 4 nothing read it at all; from Phase 6 one place does,
  `api/vendor/cottage-food/_rules.ts`, to pick the state whose rules are shown
  (`__tests__/jurisdiction-information-only.unit.spec.ts` holds the list and
  who imports that file).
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

### Rules, read in (Plates pilot, Phase 6)

With `FF_PLATES_V1` on, the vendor routes hand the service the seller's view
of their state's rules as an argument (`createLabelForSeller`, `renderLabel`,
`getComplianceSnapshot`, `labelSnapshotFields`). Without one (the flag off,
and every other caller: the botanical overview, the vendor-quest substrate)
each method answers what it did before Phase 6, field for field
(`__tests__/no-rule-view-unchanged.unit.spec.ts`, written before the change).

- **Who sees which rules.** What prints and what a buyer is shown follow
  reviewed rules only (`reviewedRuleFor`). A seller is shown drafts, marked
  `is_draft`, in the missing list, the checklist, the advisories and the
  statement offered beside a label. A draft statement is never printed; the
  seller may copy its wording into their own `label_disclosure_text`, and it
  then prints as theirs, once.
- **South Carolina's labels** print the reviewed statement verbatim
  (`CAROLINA’S`, U+2019), the name and address or, when the seller chose it,
  "SCDA Home-based Food ID number: …" in place of the address, the tree-nut
  species from `allergen_details`, and no "Permit #" line once the reviewed
  permit rule says none is required. The missing list follows the rules: the
  name and address or the ID, ingredients by weight, the statement, the
  species.
- **Snapshots.** A label records what it was made under in `rule_snapshot`
  (each rule's id, version and status, the statement it printed, whether a
  permit line prints, which identity prints), with `registration_id_snapshot`
  and `jurisdiction_code_snapshot`. Rendering composes from the label alone,
  never from the rules as they stand now, so a label keeps reading as printed
  through a new version, a withdrawal and the flag going off again. `drift`
  reports which rules have moved since (`changed`, `changes`) and whether a
  refresh would change the text (`printed_text_would_change`, which also
  counts a profile edit a refresh would copy: the name, the address, the ID
  or the choice to print it, the seller's own wording). Only the seller's
  `refresh_profile_snapshot` re-takes it; every other edit leaves the
  snapshot alone. A stored snapshot that is not the shape the service writes
  is read as none, never an error.
- **What FBM prints, and what a seller may.** FBM never prints a draft. A
  seller may copy draft wording into their own sentence
  (`label_disclosure_text`), which then prints as theirs and reaches buyers
  as `seller_wording`, labelled as the maker's words.
- **Compliance.** With the flag on, expiry is a date: calendar days from
  today in the seller's timezone to the date entered (0 on the day, expired
  the day after; a zone `Intl` cannot read is UTC). That is the
  `expiryAsDate` option, apart from the rule view, and every caller of
  `getComplianceSnapshot` passes the flag in it (this dashboard, the botanical
  compliance overview, the vendor-quest substrate behind the quest packet),
  so they all count one way. With a view, advisories add, as plain strings,
  what the sources say about cooked meals, the out-of-state toggle, fish or
  shellfish on a label and a permit number entered. `rule_notes` carries the
  annual cap and food-handler rows ("Not stated by FBM's South Carolina
  sources.") with their sources.
- **States not covered** keep today's behaviour, plus
  `jurisdiction: { coverage: "not_covered" }` and softer checklist copy ("if
  your state issues a permit…").
- **Buyers.** `GET /store/cottage-food/disclosures` (batched, at most 50
  product ids) and the producer disclosure read buyer views: reviewed rules
  only, the address and the ID only when published, no meter or ledger
  figure, a label counted for a product only when its seller owns it.

What changes whatever the flag says (measured against `aaecebf2`, all of them
requests no client sends: the panel never sends `product_id`, and no
storefront, mobile or portal code calls these routes):

- **Timezone.** A blank, whitespace-only or null timezone is dropped instead of
  failing the save with a 500 (the column is NOT NULL), on a first save and
  on an update; the rest of the edit saves.
- **A label's `product_id`** must be a product of the caller's store
  (`sellerOwnsProduct`). Another store's product, a product that does not
  exist, and a non-string (a number, `0`, `true`, `false`, an object, an
  array) answered 201 and are now 404 with nothing written. A whitespace-only
  id was stored as typed and is now no product (null); an own id sent with
  spaces around it was stored with them and is now trimmed.
- `GET /store/cottage-food/disclosures` was Express's HTML 404 and is now the
  flag's JSON 404.

With the flag on, a PATCH that sends back the label's current `product_id` is
no change and is not checked again (an editor sending the whole label back,
after the product left the store, is not refused for it); a different id is
checked.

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
  (usually a home address) unless they explicitly published it; with
  `FF_PLATES_V1` on, no permit lines for a state whose reviewed rule says no
  permit is required
- `GET` `/store/cottage-food/disclosures?product_ids=…` — buyer-facing,
  batched (at most 50), `FF_PLATES_V1` only; per product the allergens its
  seller's labels declare, per seller what they published and the reviewed
  statement for their state. Limited per IP like the public catalog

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
