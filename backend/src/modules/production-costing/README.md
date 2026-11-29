# production-costing module

Opt-in COGS for production batches — "what did this batch cost to make, and what
must a unit sell for to be sustainable." Since PL-5 (Plates Phase 5) it also
costs **recipes**: what a seller plans to make, and the least each unit can sell
for after FBM's fees, spoilage and fulfilment.

This is the money the [`production-ledger`](../production-ledger/README.md)
module deliberately refuses to carry ("no money is tracked here"). The ledger
answers *what was made*; this module answers *what it cost*. They stay separate
modules so either can be adopted alone.

## Tables

- `production_cost_entry` — one costed line against a `production_batch`, in
  integer cents.
- `production_recipe` — a recipe: its store, its yield, spoilage, fulfilment
  cost per unit, units per order and target margin (PL-5).
- `production_recipe_line` — one input of a recipe, with its quantity, unit and
  cost in integer cents (PL-5).

A recipe is a plan and a batch is what was made. They are separate tables on
purpose: a recipe kept as a batch would count towards production totals and
mix planned costs with recorded ones.

## Design rules

- **Cash and in-kind are both costs, and they are not the same number.**
  Donated flour and volunteer hours belong in COGS — if the donation stops, the
  cost is real and must be replaced. But no cash left the organisation to get
  them. Every entry carries `is_cash_outlay`, derived from `source` unless the
  caller states otherwise, so one set of books answers both "what did this
  actually cost?" (`total_cents`) and "how much cash did we need?"
  (`cash_outlay_cents`). This is the mutual-aid case the usual COGS model gets
  wrong.
- **No cross-module resolution.** The service never resolves the production
  ledger. `yield_qty` is passed in by the caller, so a vendor can run the ledger
  without costing, costing without the ledger, or source yields from anywhere.
- **Rounding lives in one file.** All arithmetic is in `costing.ts`, pure and
  I/O-free. Suggested prices round *up*, so rounding never lands a seller under
  their target margin.
- **Unknown yield returns null, never a guess.** A batch that has not reported
  yield has no unit cost; callers get `null` rather than `Infinity` or a zero
  that reads as "free".
- **A line with no price is not free.** A recipe line may be saved before its
  price is known (`amount_cents` null). A recipe holding one has no total, no
  unit cost and no suggested price until it is priced.
- **The fee arithmetic is the settlement's.** With fee-first on, what a sale
  pays out is worked out with `percentOfCents` and `processingEstimateCents`
  from `payout-breakdown/fee-first.ts`, the functions the order.placed
  settlement calls. Nothing here re-derives a fee.
  `__tests__/pricing.unit.spec.ts` compares the result with
  `computeFeeFirstSplit` over 20,000 random orders. With it off (absorbed),
  the ledger takes an unrounded fee, so the costing rounds that fee up and
  never shows more than the ledger credits (below).

## Margin convention

Gross margin is measured against revenue, the way a P&L reads it:
`price = cost / (1 - margin/100)`. A 50% margin on a $4.00 unit cost is $8.00,
not $6.00. Margins outside `[0, 100)` return null.

`priceAtMarginCents` is that formula and nothing else: no card-processing fee,
no platform commission, no spoilage and no outbound fulfilment is in it (found
in SD-152). It is what the batch rollup's `suggested_prices_before_fees`
holds. The prices a seller should read are the ones below.

## Prices after fees (PL-5)

`minimumPriceForMarginCents` answers "the least I can charge for one unit and
keep margin *m* after FBM's fees". With *C* the cost per sold unit, *u* the
units in a typical order and `net(S)` what the settlement pays the seller on an
order of *S* cents, it is the smallest whole-cent price *P* (from 1 cent) with

    100 x ( net(u x P) - u x C ) >= m x u x P

- **Cost per sold unit** is `ceil( total / (yield x (1 - spoilage)) ) +
  fulfilment`. Spoilage is the share of units made that are never sold; their
  cost is carried by the units that are, so it divides the cost and never
  touches the price. Fulfilment is paid per sold unit and is added after.
- **`net(S)`** (`orderNetCents`) follows the fee model in force
  (`shared/platform-fee.ts` `resolveSellerFeeContext`):
  - `fee_first` (`FF_FEE_FIRST_SPLIT_V1` on): processing =
    `min(processingEstimateCents(S, p, F), S)`, commission =
    `percentOfCents(S - processing, c)`, net = `S - processing - commission`.
    The `min` is the settlement's clamp (`computeFeeFirstSplit`): an order
    smaller than the fixed fee nets 0, not a negative.
  - `absorbed` (the flag off): commission = `ceil(S x c / 100)`, exactly
    (`ceilPercentOfCents`), net = `S - commission`; no processing is charged
    to the seller. Rounded UP because the ledger credits `S x (1 - c)`
    unrounded (see below).
- **The fixed fee is per order**, so it is spread over the *u* units of one
  order; a larger typical order lowers the floor per unit.
- **The search scans, it does not bisect.** Fees round to whole cents, so a
  price a cent higher can leave the net where it was while the target moves:
  the test can pass at 150 and fail at 151. The scan starts at a proven lower
  bound and returns the first price that passes; the bounds are in the
  function's comment. The spec checks it against a scan from 1 cent over 5,000
  random recipes and a grid of every cost from 0 to 150 cents.
- **When no price meets the margin** the answer is `price_cents: null` with a
  reason, never a number: `margin_out_of_range`, `margin_above_fee_ceiling`
  (proven: the percentage fees alone take more than is left),
  `price_above_maximum` (an order would pass $10,000,000) or
  `not_found_within_search_limit` (5,000 prices were tried; only a target
  within about 0.041 of a percentage point of the fee ceiling can run out,
  and its price, if there is one, is thousands of times the cost). The bound
  was 50,000 until the PL-5 review: measured over HTTP, the worst request a
  seller could compose took 89 ms against 27 for a normal one; at 5,000 it
  takes 40 against 31 (`PRICE_SEARCH_MAX_STEPS`).

### Which way each figure rounds

Every figure is whole cents. Where a fraction of a cent can arise, a cost
rounds up and what the seller keeps rounds down.

| Where the fraction arises | Rounds | Why |
|---|---|---|
| quantity x unit price (`recipeLineAmountCents`) | up | a cost is never understated |
| total / yield (`unitCostUpCents`) | up | units x unit cost always covers the batch |
| / (1 - spoilage) (`resolveCostPerSoldUnit`) | up, once | over the exact fraction, not on a figure already rounded |
| processing and commission, fee-first | as the settlement rounds them | half up, exactly |
| commission, absorbed | up, exactly | the ledger credits `S x (1 - c)` unrounded |
| the price that meets a margin | up | it is the smallest whole-cent price that does |
| per-unit share of an order's fees | up | a fee is never shown smaller than it is |
| per-unit share of an order's net and profit | down | income is never shown larger than it is |
| margin at a price, for display | down, to two decimals | towards the less flattering figure |

The batch rollup's own `unit_cost_cents` is older and rounds to the nearest
cent; it is a display figure. The after-fees floor is never built on it.

### What is not in the numbers

Returned with every recipe costing as `assumptions[]`: the fees on shipping,
tax and tips (`fees_on_shipping_and_tax_not_modelled`, in both fee models:
settlement takes processing on the order's total and the platform fee on its
subtotal, and Medusa's subtotal includes shipping; measured on Postgres, a
$3.50 order with $5.00 of shipping paid 55 cents of processing and 24 of
platform fee instead of 40 and 9 with fee-first, and 25.5 cents of platform
fee instead of 10.5 absorbed); the processing figure being FBM's estimate and
not the card network's fee; discounts, refunds, creator commission, a
consignor's share, an opted-in community contribution, taxes; labour only at
the rate entered. Recipes are USD only: the fixed processing fee is an amount
in US cents.

In `absorbed` mode the ledger's seller leg is posted with an unrounded platform
fee (`subtotal x rate`, a known defect kept as it is while the flag is off;
`subscribers/hawala-order-payment.ts`), and the stored breakdown rounds it to
the nearest cent (`legacyPlatformFeeCents`). Until the PL-5 review this module
rounded it to the nearest cent too, and half of the absorbed break-even prices
lost money on the ledger: measured on Postgres, the break-even price of a
100 cent cost was 103, which credited 99.91. It now rounds the fee up, exactly,
so the net shown is never above the ledger's `S x (1 - c)` and less than a cent
under it; it can be a cent under the stored breakdown, never above it. Some
floors rise: over costs of 0 to 5,000 cents at 3%, by 0, 1 or 2 cents (2 only
at one unit to an order and margins of 20% or more).

## Routes

All under `/vendor/production-costs`, for a signed-in vendor:

| Route | Does |
|---|---|
| `GET /` | The store's cost entries; `?production_batch_id=` for one batch. |
| `POST /` | Record a cost line against one of the store's batches. |
| `DELETE /:id` | Remove one of the store's cost entries. |
| `GET /rollup?production_batch_id=…[&price_cents=…]` | Totals by category, the cash and in-kind split, unit cost, suggested prices, and the margin a given price would realize. |

**The rollup's `suggested_prices` changed meaning in PL-5.** It is now the
least each unit can sell for and keep the margin *after* fees (one unit to an
order, the batch's total over its yield rounded up), each entry
`{ margin_percent, price_cents, unreachable_reason }`. The numbers it held
before (`cost / (1 - margin)`, no fee in them) are
`suggested_prices_before_fees`. `fee_context` says which fees were used; when
they cannot be read it is null, `suggested_prices` is empty and
`suggested_prices_unavailable_reason` is `fee_context_unavailable`.
`margin_percent_at_price` is unchanged (before fees);
`margin_percent_at_price_after_fees` is new. `getBatchCosting` takes the fee
context as a required fourth argument for the same reason: a caller with no
fees to give passes null and gets no after-fees price.

And under `/vendor/production-recipes` (PL-5), behind the same flag and plan
key:

| Route | Does |
|---|---|
| `GET /` | The store's recipes, newest first, without lines. |
| `POST /` | Start a recipe. |
| `GET /:id` | One recipe with its lines. |
| `POST /:id` | Change the fields sent (POST, not PATCH: the panel's client sends GET, POST and DELETE). |
| `DELETE /:id` | Remove the recipe and its lines. |
| `POST /:id/lines` | Replace every line with the list sent, in one transaction. |
| `GET /:id/costing[?target_margin_percent=&spoilage_percent=&fulfilment_cents_per_unit=&units_per_order=&price_cents=]` | Costs, break-even prices, the price at the target margin and at 20/30/40/50%, what each pays per order and per unit, `amount_major` for creating a product, `fee_context` and `assumptions[]`. The query tries other inputs for one answer and saves nothing. |

- **Limited per store.** 60 requests a minute per store, over every route and
  verb under `/vendor/production-recipes`, keyed by the store the request acts
  for (every member of a store shares it), never by IP
  (`vendorProductionRecipesRateLimiter`); past it, 429
  `rate_limit_exceeded` with `Retry-After`. Measured on Postgres: 50 of the
  worst costing requests from one store at once took 2.0 s (5.2 s before the
  search was bounded); another store's request waited up to 1.7 s behind
  them, on the connection pool (10 of 10 in use, 15 waiting), not on the
  event loop (its delay peaked at 44 ms).
- **Private to the store.** A recipe holds a seller's costs. One that is not
  the caller's store's is 404 on every verb, the same as one that does not
  exist, and no route answers one store's recipe or anything worked out from
  it to another.
- **The store comes from the caller**, never from the body or the query. The
  bodies and the costing query are strict: an unknown field, `seller_id`
  included, is refused (400), so a misspelt `spoilage_precent` is not silently
  ignored into a floor that is too low.
- **A product is linked only if the store owns it** (`sellerOwnsProduct`);
  another store's product and one that does not exist are both 403.
- **Numbers are numbers.** Recipes and lines are answered through
  `toRecipeDTO` / `toRecipeLineDTO` (`service.ts`): named fields only, every
  numeric one through `Number()`, a null left null.
- **Only what the store gives back is taken.** A `bigNumber` column hands back
  0 for anything at or below MEDUSA_EPSILON (0.0001 by default;
  `BIGNUMBER_ZERO_AT_OR_BELOW` in `models/production-recipe.ts`), and above it
  every value comes back exactly as written (measured on Postgres, 11 and 16
  decimals included). So a quantity, yield, spoilage or margin, saved or tried
  in the costing query, has at most 4 decimal places counted on the decimal as
  written, and is 0 or more than 0.0001; anything else is 400. The bounds:
  `yield_qty` 0.0002 to 1,000,000,000; a line's `quantity` 0.0002 to
  1,000,000; `spoilage_percent` and `target_margin_percent` 0, or 0.0002 to
  99.9999. In the arithmetic a yield is rounded down and a quantity up at the
  sixth decimal (`scaledQuantity`), on the decimal as written, so no rounding
  makes a unit cheaper.
- **A line costs at most $10,000,000.00** (`MAX_RECIPE_LINE_CENTS`), whether
  it is sent as `amount_cents` or worked out from `quantity` x
  `unit_amount_cents`; a product above it is 400 (unless an `amount_cents`
  is sent, which wins). Before the PL-5 review a computed line could reach
  10^14 cents and 200 of them passed 2^53, which showed an inexact total and
  a `unit_cost_unknown_reason` of `total_unknown`. With the cap a recipe's
  total is at most 2 x 10^11 cents, and `cost.unit_cost_unknown_reason` is
  one of `no_lines`, `unpriced_lines`, `yield_unknown`,
  `spoilage_out_of_range`, `fulfilment_out_of_range` and
  `cost_out_of_range`; never `total_unknown`.
- **Two saves at once leave one list.** Replacing lines is "delete what is
  there, insert the new list" in one transaction, and the transaction first
  locks the recipe's row (`lockOwnedRecipe_`, `SELECT ... FOR UPDATE` by id
  and store). Without the lock two replacements in flight each inserted their
  list and the recipe kept both, with twice the cost (measured on Postgres in
  the module integration spec). Deleting a recipe, and changing it, take the
  same lock, so an update racing a delete answers 200 or the contract's 404,
  never Medusa's own `ProductionRecipe with id "…" not found` (4 of 12 races
  did before the PL-5 review).
- **A write waits at most a second for another.** The lock is taken with
  `SET LOCAL lock_timeout = '1000ms'` (`RECIPE_LOCK_TIMEOUT_MS`); past it the
  write changes nothing and answers 409 `conflict`. Measured on Postgres: a
  save of 200 lines takes 150 to 180 ms, so a second save in flight goes
  through. It does not keep a burst of one store's saves from holding up
  another store: 40 at once still made another store's costing wait 4.9 s,
  on the connection pool (full, 31 waiting), not on the lock or the event
  loop (delay under 100 ms); see the constant's comment.

- **Keyed by the store.** `seller_id` on a row is the store's id, read with
  `getSellerId` (`api/vendor/quests/_helpers.ts`, SD-145), so every member of
  a store sees and edits the same entries. A batch or an entry of another
  store answers 404, never 403.
- **Numbers are numbers.** Every answer that carries a cost entry goes through
  `toCostEntryDTO` (`service.ts`), which gives `quantity`, `unit_amount_cents`
  and `amount_cents` as JSON numbers. `quantity` is `model.number()` over a
  NUMERIC column, and a read of a database built from the migrations returns
  it as a string (`"2.5"`); the column is left NUMERIC because a quantity can
  be fractional. A new route that answers a cost entry must use the same
  function (`api/vendor/production-costs/__tests__/production-routes.unit.spec.ts`
  lists the routes that do).

### Errors the recipe routes answer

What a client of `/vendor/production-recipes*` must handle. The first six
come from gates before any handler runs (Mercur's vendor gate, then the
matcher's flag, plan and rate limit); the order between Mercur's
store-status 403 and the matcher's gates was not measured. Match on the
status and `type` (or `code`), never on `message`.

| Status | When | Body |
|---|---|---|
| 401 | No seller token, or the member's store is not live | `{ message: "Unauthorized" }` (Mercur's gate, or the handler's) |
| 404 | `FF_PRODUCTION_COSTING_V1` is not `true` | `{ type: "feature_disabled", message }` |
| 402 | The store's plan lacks `vendor.production_ledger` (every plan has it today; an unknown plan code does not) | `{ type: "plan_upgrade_required", code: "plan_upgrade_required", message, required_feature, current_plan, upgrade_url }` |
| 503 | The plan could not be read | `{ type: "plan_check_unavailable", code: "plan_check_unavailable", message }` |
| 403 | A write (POST, DELETE) by a store that is not `ACTIVE` (suspended or inactive); reads still answer | `{ message: "Operation not allowed for current store status" }` (Mercur's `storeActiveGuard`); `{ message: "Seller not found for current user" }` when the store cannot be found |
| 429 | More than 60 requests in a minute from one store | `{ message, type: "rate_limit_exceeded", retry_after }`, and `Retry-After` |
| 404 | The recipe is not the caller's store's, does not exist, or was deleted while the request ran | `{ type: "not_found", message: "Production recipe not found" }` |
| 400 | A body or costing query the schemas refuse (an unknown field, `seller_id` included; a value out of its bounds; a NUL character in any text) | `{ type: "invalid_data", message, issues: [{ path, message }] }` |
| 403 | `product_id` is not a product of the store (or does not exist) | `{ type: "not_allowed", message: "product_id is not a product of your store" }` |
| 409 | A write waited `RECIPE_LOCK_TIMEOUT_MS` (1 s) for another write of the same recipe; nothing was saved | `{ type: "conflict", message }` |

## Access

In every vendor plan, the free plan included (PL-1; owner decision of
2026-11-17). Two gates stay registered on `/vendor/production-costs*` and on
`/vendor/production-recipes*`, in this order (`api/middlewares.ts`):

1. **`FF_PRODUCTION_COSTING_V1`, the kill switch.** Off, which is the default,
   every route answers 404 `feature_disabled`. Only the literal `true` turns
   it on. The flag is read from the environment on each request.
2. **`requirePlanFeature("vendor.production_ledger")`.** The key is in
   `UNIVERSAL_FEATURE_KEYS` (`modules/vendor-plan/catalog.ts`), which every
   plan carries, so it lets every seller through. It is kept so that emptying
   that list puts the paywall back without touching a route, and so that a
   failed plan lookup still answers 503 instead of opening the route.

A cost line needs a production batch, so `FF_PRODUCTION_LEDGER_V1` has to be
on as well for a vendor to make one (see the
[`production-ledger`](../production-ledger/README.md) README).

No add-on pack sells this any more: the Grower Tools pack carried the key
until PL-1 and is now nursery management only. A seller who bought it before
keeps the rows it wrote until they expire, and keeps costing after that
through their plan (`shared/__tests__/grower-pack-holder.unit.spec.ts`).

Proof on Postgres: `integration-tests/http/production-costing-every-plan.spec.ts`
and, for recipes, `integration-tests/http/production-recipes-costing.spec.ts`.
