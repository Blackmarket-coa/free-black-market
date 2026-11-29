/**
 * Costing arithmetic — pure, I/O-free, and the only place rounding happens.
 *
 * Kept out of the service so the money rules can be tested exhaustively without
 * a database, and reused by any caller that already holds cost lines in memory.
 * Every figure is integer cents; nothing here ever returns a fractional cent.
 */

import {
  percentOfCents,
  processingEstimateCents,
} from "../payout-breakdown/fee-first"
import { CostCategory, CostSource } from "./models/production-cost-entry"

/** The minimum shape the rollup needs. Real model rows satisfy it. */
export interface CostLine {
  category: CostCategory | string
  amount_cents: number | string | bigint
  is_cash_outlay?: boolean | null
}

export interface CostRollup {
  /** Full economic cost of the batch, donated inputs included. */
  total_cents: number
  /** The part that actually required cash. */
  cash_outlay_cents: number
  /** The part contributed in kind (donated / foraged / own / swapped). */
  in_kind_cents: number
  /** Totals per category; every category is present, zero when unused. */
  by_category: Record<CostCategory, number>
  entry_count: number
}

/** Sources that bring no cash outlay with them unless the caller says otherwise. */
const NON_CASH_SOURCES: ReadonlySet<string> = new Set<string>([
  CostSource.DONATED,
  CostSource.FORAGED,
  CostSource.OWN,
  CostSource.SWAP,
])

/**
 * Whether a line represents cash that left the organisation. An explicit
 * caller-supplied value always wins; otherwise it is derived from the source, so
 * "donated" never silently inflates the cash figure.
 */
export function resolveIsCashOutlay(
  source: CostSource | string | null | undefined,
  explicit?: boolean | null
): boolean {
  if (typeof explicit === "boolean") return explicit
  if (!source) return true
  return !NON_CASH_SOURCES.has(source)
}

/** Coerces a stored bigNumber/string/number amount to an integer cent count. */
function toCents(value: number | string | bigint | null | undefined): number {
  if (value === null || value === undefined) return 0
  const n = typeof value === "bigint" ? Number(value) : Number(value)
  return Number.isFinite(n) ? Math.round(n) : 0
}

/**
 * Line total from an entry's quantity and unit cost. Used when a caller supplies
 * quantity x unit price rather than a pre-computed total.
 */
export function lineAmountCents(
  quantity: number | null | undefined,
  unitAmountCents: number | null | undefined
): number {
  const q = Number(quantity ?? 0)
  const u = Number(unitAmountCents ?? 0)
  if (!Number.isFinite(q) || !Number.isFinite(u)) return 0
  return Math.round(q * u)
}

function emptyByCategory(): Record<CostCategory, number> {
  return {
    [CostCategory.MATERIAL]: 0,
    [CostCategory.LABOR]: 0,
    [CostCategory.PACKAGING]: 0,
    [CostCategory.FREIGHT_IN]: 0,
    [CostCategory.OVERHEAD]: 0,
  }
}

/**
 * Sums cost lines into a batch rollup. Unknown categories are counted in the
 * totals but not attributed to a category bucket, so a future category added by
 * a migration can never make the totals disagree with the sum of the buckets it
 * knows about.
 */
export function rollupCosts(lines: readonly CostLine[]): CostRollup {
  const by_category = emptyByCategory()
  let total_cents = 0
  let cash_outlay_cents = 0

  for (const line of lines) {
    const amount = toCents(line.amount_cents)
    total_cents += amount
    if (line.is_cash_outlay !== false) cash_outlay_cents += amount
    if (line.category in by_category) {
      by_category[line.category as CostCategory] += amount
    }
  }

  return {
    total_cents,
    cash_outlay_cents,
    in_kind_cents: total_cents - cash_outlay_cents,
    by_category,
    entry_count: lines.length,
  }
}

/**
 * Cost to produce one sellable unit. Null when yield is unknown or zero — a
 * batch that has not reported yield has no meaningful unit cost, and returning
 * null keeps callers from dividing by zero or quoting Infinity as a price.
 */
export function unitCostCents(
  totalCents: number,
  yieldQty: number | null | undefined
): number | null {
  const y = Number(yieldQty ?? 0)
  if (!Number.isFinite(y) || y <= 0) return null
  return Math.round(totalCents / y)
}

/**
 * Price that yields `marginPercent` gross margin on `unitCostCents`, where
 * margin is measured against revenue (price), the way a P&L reads it:
 *
 *   price = cost / (1 - margin/100)
 *
 * Rounds up, so rounding never quietly lands the seller under their target.
 * Null for a margin outside [0, 100) — 100% margin implies an infinite price,
 * and a negative target is a mistake worth surfacing rather than honouring.
 */
export function priceAtMarginCents(
  unitCostCents: number,
  marginPercent: number
): number | null {
  if (!Number.isFinite(unitCostCents) || unitCostCents < 0) return null
  if (!Number.isFinite(marginPercent)) return null
  if (marginPercent < 0 || marginPercent >= 100) return null
  return Math.ceil(unitCostCents / (1 - marginPercent / 100))
}

/**
 * Realized gross margin percent at a given price. Null when the price is zero
 * or negative (a giveaway has no margin to report). Can legitimately be
 * negative: selling below cost is a real, and worth-seeing, outcome.
 */
export function marginPercentAtPrice(
  unitCostCents: number,
  priceCents: number
): number | null {
  if (!Number.isFinite(priceCents) || priceCents <= 0) return null
  if (!Number.isFinite(unitCostCents)) return null
  return ((priceCents - unitCostCents) / priceCents) * 100
}

/* -------------------------------------------------------------------------- */
/* Recipe costing with fees, spoilage and fulfilment (Plates Phase 5, PL-5)   */
/* -------------------------------------------------------------------------- */

/**
 * Everything below answers one question for a seller: "what is the least I can
 * charge for one unit and still keep the margin I asked for, after FBM's fees?"
 * A wrong answer costs a small seller real income, so three rules hold
 * throughout.
 *
 * 1. **The fee arithmetic is settlement's.** With fee-first on, what a sale
 *    pays out is worked out by `percentOfCents` and
 *    `processingEstimateCents` from `payout-breakdown/fee-first.ts`, the
 *    functions the order.placed settlement calls, with the clamps
 *    `computeFeeFirstSplit` applies. Nothing here re-derives a fee.
 *    `__tests__/pricing.unit.spec.ts` compares `orderNetCents` with
 *    `computeFeeFirstSplit(...).sellers[0].sellerNetCents` over thousands of
 *    inputs. With it off (absorbed) the ledger posts an unrounded commission,
 *    so the costing rounds that one UP (see `orderNetCents`) and never shows
 *    a net above what the ledger credits.
 * 2. **Rounding goes against the price, never against the seller.** Every
 *    figure is whole cents. Where a fraction of a cent can arise, a cost
 *    rounds up and what the seller keeps rounds down:
 *
 *    | Where the fraction arises                       | Rounds | Why                                             |
 *    |-------------------------------------------------|--------|-------------------------------------------------|
 *    | quantity x unit price (`recipeLineAmountCents`) | up     | a cost is never understated                     |
 *    | total / yield (`unitCostUpCents`)               | up     | units x unit cost always covers the batch       |
 *    | / (1 - spoilage) (`resolveCostPerSoldUnit`)     | up     | once, over the exact fraction, not twice        |
 *    | processing and commission, fee-first            | as settlement rounds them (half up, exactly) |
 *    | commission, absorbed                            | up     | the ledger credits total x (1 - rate) unrounded |
 *    | the price that meets a margin                   | up     | it is the smallest whole-cent price that does   |
 *    | per-unit share of an order's fees               | up     | a fee is never shown smaller than it is         |
 *    | per-unit share of an order's net and profit     | down   | income is never shown larger than it is         |
 *    | margin at a price, for display                  | down   | to two decimals, towards the less flattering    |
 *
 * 3. **No made-up numbers.** An unknown yield, a line with no price, total
 *    spoilage: each gives null and a reason, never 0 and never a division by
 *    zero. A margin no price can meet gives a reason, never a number.
 */

/** The largest order total the pricing arithmetic states exactly: $10,000,000.00. */
export const MAX_PRICING_ORDER_CENTS = 1_000_000_000

/** The most units one order is costed over. */
export const MAX_UNITS_PER_ORDER = 10_000

/**
 * The most one recipe line may cost: the `amount_cents` limit, $10,000,000.00,
 * for a line given as an amount or worked out from quantity x unit price
 * alike. With at most 200 lines a recipe's total stays under 2 x 10^11 cents,
 * far inside what a double states exactly (2^53).
 */
export const MAX_RECIPE_LINE_CENTS = MAX_PRICING_ORDER_CENTS

/**
 * How many prices the search will try before it stops and says so.
 *
 * Chosen by time (PL-5 review round, measured over HTTP on Postgres in the
 * test runner): at 50,000 the worst costing request a seller can compose,
 * a target 0.0001 of a point under the fee ceiling, took 89 ms (median; up
 * to 149) against 27 for a normal one. At 5,000 it took 36 (up to 50)
 * against 32; at 10,000, 61 (up to 65). The routes are rate limited per
 * store as well (`vendorProductionRecipesRateLimiter`).
 *
 * What it costs: the scan's window is about 2 x slack / (d x u) prices (see
 * `minimumPriceForMarginCents`), so it can run out only for a target within
 * 2 x 1.01 / 4,998, about 0.041 of a percentage point, of what the fees
 * leave (94.187% at the default fees, 97% absorbed at 3%), one unit to an
 * order; less with more units. Such a target answers
 * `not_found_within_search_limit` where a price may exist, and that price
 * is thousands of times the cost (a 100 cent cost at 94.18% floors at
 * $18,350.86). Every target further from the ceiling gets its price, or a
 * proof that there is none. A real recipe is found within a few dozen tries.
 */
export const PRICE_SEARCH_MAX_STEPS = 5000

/** One ten-thousandth of a percent, the precision `fee-first.ts` keeps rates to. */
const RATE_SCALE = 10_000
/** 100% in ten-thousandths of a percent. */
const WHOLE = 100 * RATE_SCALE

/** Quantities and yields are honoured to six decimal places (`scaledQuantity`). */
const QUANTITY_SCALE = 1_000_000

function finiteNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null
  if (typeof value !== "number" && typeof value !== "string" && typeof value !== "bigint") return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

const DECIMAL_TEXT = /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i

/**
 * A number as the decimal it is written as, exactly: `digits / 10^scale`.
 *
 * A number is read in its shortest round-trip form (`String(2.9)` is "2.9"),
 * which is the decimal a seller or an admin typed; a string (a NUMERIC
 * column read back) is read as written. So 0.0157 is 157 / 10^4, where the
 * float product 0.0157 x 10^6 is 15699.999999999998, and arithmetic on it
 * stays in integers. Null for anything that is not a finite decimal.
 */
export function exactDecimal(value: unknown): { digits: bigint; scale: number } | null {
  let text: string
  if (typeof value === "bigint") text = value.toString()
  else if (typeof value === "number") {
    if (!Number.isFinite(value)) return null
    text = String(value)
  } else if (typeof value === "string") text = value.trim()
  else return null
  const match = DECIMAL_TEXT.exec(text)
  if (!match) return null
  const [, sign, whole, fraction = "", exponentText] = match
  const exponent = exponentText === undefined ? 0 : Number(exponentText)
  if (!Number.isSafeInteger(exponent) || Math.abs(exponent) > 400) return null
  let digits = BigInt(whole + fraction)
  let scale = fraction.length - exponent
  if (scale < 0) {
    digits *= BigInt(10) ** BigInt(-scale)
    scale = 0
  }
  return { digits: sign === "-" ? -digits : digits, scale }
}

/**
 * ceil(amount x percent / 100), exactly, for a non-negative whole number of
 * cents and a percentage in 0..100: the percentage is taken as the decimal it
 * is written as (`exactDecimal`), so 3% of 350 is 11 (10.5 up) and 7% of 100
 * is 7, where a float ceil of 100 x 0.07 = 7.000000000000001 gives 8.
 */
export function ceilPercentOfCents(amountCents: number, percent: number): number {
  const rate = percentFraction(percent)
  if (!Number.isSafeInteger(amountCents) || amountCents < 0 || rate === null) {
    throw new RangeError(`costing: cannot take ${percent}% of ${amountCents} cents`)
  }
  // In plain integers while every figure is exact (a rate of up to 4
  // decimals on an order up to the maximum); in BigInt beyond that.
  if (rate.numerator !== null && rate.denominator !== null) {
    const numerator = amountCents * rate.numerator
    if (Number.isSafeInteger(numerator + rate.denominator)) {
      return floorDiv(numerator + rate.denominator - 1, rate.denominator)
    }
  }
  const numerator = BigInt(amountCents) * rate.big.numerator
  return Number((numerator + rate.big.denominator - BigInt(1)) / rate.big.denominator)
}

type PercentFraction = {
  /** percent / 100 as numerator / denominator, in BigInt. */
  big: { numerator: bigint; denominator: bigint }
  /** The same as plain numbers, or null when they are not exact. */
  numerator: number | null
  denominator: number | null
}

/** The last rate read: a price search applies one rate tens of thousands of times. */
let lastPercent: number | null = null
let lastFraction: PercentFraction | null = null

/** `percent` / 100 as an exact fraction, or null when it is not a percentage in 0..100. */
function percentFraction(percent: number): PercentFraction | null {
  if (percent === lastPercent && lastFraction !== null) return lastFraction
  const rate = exactDecimal(percent)
  if (rate === null || rate.digits < BigInt(0) || percent > 100) return null
  const numerator = rate.digits
  const denominator = BigInt(100) * BigInt(10) ** BigInt(rate.scale)
  const fraction: PercentFraction = {
    big: { numerator, denominator },
    numerator: numerator <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(numerator) : null,
    denominator: denominator <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(denominator) : null,
  }
  lastPercent = percent
  lastFraction = fraction
  return fraction
}

/**
 * `value` x 10^6 as an integer, or null when it is not a usable positive
 * quantity. Worked on the decimal as written (`exactDecimal`), so 0.0157 is
 * 15 700 and not the float's 15 699.999999999998. A value with more than six
 * decimals is rounded towards the higher cost: a line's quantity UP (more
 * used, more cost), a recipe's yield DOWN (fewer units, more cost each), so
 * no rounding can make a unit look cheaper than it is. The routes take at
 * most four decimals, so for anything they let in this is exact.
 */
function scaledQuantity(value: unknown, round: "up" | "down"): bigint | null {
  const decimal = exactDecimal(value)
  if (decimal === null || decimal.digits <= BigInt(0)) return null
  const SCALE_DIGITS = 6
  let scaled: bigint
  if (decimal.scale <= SCALE_DIGITS) {
    scaled = decimal.digits * BigInt(10) ** BigInt(SCALE_DIGITS - decimal.scale)
  } else {
    const divisor = BigInt(10) ** BigInt(decimal.scale - SCALE_DIGITS)
    const whole = decimal.digits / divisor
    scaled = round === "up" && whole * divisor !== decimal.digits ? whole + BigInt(1) : whole
  }
  return scaled > BigInt(0) ? scaled : null
}

/** ceil(numerator / denominator) for non-negative numerator and positive denominator. */
function ceilDivBig(numerator: bigint, denominator: bigint): bigint {
  return (numerator + denominator - BigInt(1)) / denominator
}

/** floor(a / b) for safe integers and b > 0, exactly (also for negative a). */
function floorDiv(a: number, b: number): number {
  let q = Math.floor(a / b)
  while (q * b > a) q--
  while ((q + 1) * b <= a) q++
  return q
}

/** ceil(a / b) for safe integers, a >= 0 and b > 0, exactly. */
function ceilDiv(a: number, b: number): number {
  return -floorDiv(-a, b)
}

/**
 * A recipe line's cost from its quantity and the price of one unit, in whole
 * cents, rounded UP: 0.125 lb at 399 cents a lb is 49.875 cents and costs 50.
 * The product is taken exactly (the quantity to six decimals), so 1.1 x 100 is
 * 110 and not the 111 a float product rounds up to.
 *
 * Null when either figure is missing or unusable: a line with no price has no
 * known cost. It is not free. Null too above `MAX_RECIPE_LINE_CENTS`: the
 * routes refuse such a line (400) before it is costed, so no stored line, and
 * no total, is ever beyond it. (A quantity of 1,000,000 at 100,000,000 cents a
 * unit is 10^14 cents, and 200 of them passed 2^53 before the PL-5 review.)
 */
export function recipeLineAmountCents(
  quantity: number | string | null | undefined,
  unitAmountCents: number | string | null | undefined
): number | null {
  const q = scaledQuantity(quantity, "up")
  const unit = finiteNumber(unitAmountCents)
  if (q === null || unit === null) return null
  if (!Number.isSafeInteger(unit) || unit < 0) return null
  const cents = ceilDivBig(q * BigInt(unit), BigInt(QUANTITY_SCALE))
  return cents > BigInt(MAX_RECIPE_LINE_CENTS) ? null : Number(cents)
}

/**
 * What one unit costs to make, rounded UP to a whole cent: 100 cents over 3
 * units is 34, so three units at the unit cost always cover the batch. (The
 * batch rollup's `unitCostCents` rounds to the nearest cent and is left as it
 * is; it is a display figure there. A price floor must not be built on a cost
 * that was rounded down.)
 *
 * Null when the total or the yield is unknown, or the yield is not positive.
 */
export function unitCostUpCents(
  totalCents: number | null | undefined,
  yieldQty: number | string | null | undefined
): number | null {
  const resolved = resolveCostPerSoldUnit({ total_cents: totalCents ?? null, yield_qty: yieldQty })
  return resolved.cents
}

export type SoldUnitCostUnknownReason =
  /**
   * The total given is not a known, whole, non-negative number of cents.
   * The recipe costing never answers it: it passes a total only once it is
   * known, and says why it is not (`no_lines`, `unpriced_lines`) otherwise.
   */
  | "total_unknown"
  /** The recipe does not say how many units it makes. */
  | "yield_unknown"
  /** Spoilage is not a number from 0 up to, but not including, 100. */
  | "spoilage_out_of_range"
  /** Fulfilment is not a whole, non-negative number of cents. */
  | "fulfilment_out_of_range"
  /** The cost is too large to state exactly. */
  | "cost_out_of_range"

export type SoldUnitCost =
  | { cents: number; reason: null }
  | { cents: null; reason: SoldUnitCostUnknownReason }

/**
 * What one SOLD unit costs the seller, in whole cents:
 *
 *   ceil( total / (yield x (1 - spoilage)) ) + fulfilment
 *
 * Spoilage is the share of the units made that are never sold. Their cost
 * does not disappear: it is carried by the units that are sold, which is why
 * it divides the COST and never touches the price. Fulfilment is paid per
 * unit that is sold, so it is added after.
 *
 * The division is done once, exactly, and rounded up once. Taking the rounded
 * unit cost and dividing that again would round twice (and, with a unit cost
 * rounded to nearest, could land below the true cost).
 *
 * Unknown inputs give null and the reason; nothing is assumed in their place.
 */
export function resolveCostPerSoldUnit(input: {
  total_cents: number | null | undefined
  yield_qty: number | string | null | undefined
  spoilage_percent?: number | string | null
  fulfilment_cents_per_unit?: number | string | null
}): SoldUnitCost {
  const total = input.total_cents
  if (total === null || total === undefined || !Number.isInteger(total) || total < 0) {
    return { cents: null, reason: "total_unknown" }
  }
  // A whole number of cents too large to state exactly.
  if (!Number.isSafeInteger(total)) return { cents: null, reason: "cost_out_of_range" }
  const yieldScaled = scaledQuantity(input.yield_qty, "down")
  if (yieldScaled === null) return { cents: null, reason: "yield_unknown" }

  const spoilage = finiteNumber(input.spoilage_percent ?? 0)
  if (spoilage === null || spoilage < 0 || spoilage >= 100) {
    return { cents: null, reason: "spoilage_out_of_range" }
  }
  // Rounded UP to the rate precision: a spoilage of 12.34567% is costed as
  // 12.3457%, never as less than was entered.
  const spoiledScaled = Math.min(WHOLE, Math.ceil(spoilage * RATE_SCALE - 1e-7))
  const keptScaled = WHOLE - spoiledScaled
  if (keptScaled <= 0) return { cents: null, reason: "spoilage_out_of_range" }

  const fulfilment = finiteNumber(input.fulfilment_cents_per_unit ?? 0)
  if (fulfilment === null || !Number.isSafeInteger(fulfilment) || fulfilment < 0) {
    return { cents: null, reason: "fulfilment_out_of_range" }
  }

  // total / (yield x kept), with yield scaled by 10^6 and kept by 10^6.
  const made = ceilDivBig(
    BigInt(total) * BigInt(QUANTITY_SCALE) * BigInt(WHOLE),
    yieldScaled * BigInt(keptScaled)
  )
  const cents = made + BigInt(fulfilment)
  if (cents > BigInt(Number.MAX_SAFE_INTEGER)) return { cents: null, reason: "cost_out_of_range" }
  return { cents: Number(cents), reason: null }
}

/** `resolveCostPerSoldUnit` without the reason: the cents, or null. */
export function costPerSoldUnitCents(
  totalCents: number | null | undefined,
  yieldQty: number | string | null | undefined,
  spoilagePercent?: number | string | null,
  fulfilmentCentsPerUnit?: number | string | null
): number | null {
  return resolveCostPerSoldUnit({
    total_cents: totalCents,
    yield_qty: yieldQty,
    spoilage_percent: spoilagePercent,
    fulfilment_cents_per_unit: fulfilmentCentsPerUnit,
  }).cents
}

/**
 * How FBM's fees fall on a seller's sale.
 *
 * - `fee_first` (`FF_FEE_FIRST_SPLIT_V1` on): the card-processing estimate
 *   comes off the order first and the commission is taken on what is left.
 * - `absorbed` (the flag off): FBM absorbs card processing and the commission
 *   is taken on the whole order. The two processing figures are not read.
 */
export type FeeModel = "fee_first" | "absorbed"

export interface PricingFees {
  model: FeeModel
  /** The platform fee rate that applies to this seller's sales, 0..100. */
  commission_percent: number
  /** `fee_first` only: payout_config's processing estimate, percent part. */
  processing_percent: number
  /** `fee_first` only: the fixed part, in cents, charged once per order. */
  processing_fixed_cents: number
}

function assertFees(fees: PricingFees): void {
  if (fees.model !== "fee_first" && fees.model !== "absorbed") {
    throw new RangeError(`costing: unknown fee model ${String(fees.model)}`)
  }
  const rate = (name: string, value: number) => {
    if (!Number.isFinite(value) || value < 0 || value > 100) {
      throw new RangeError(`costing: ${name} must be a finite percentage in 0..100 (got ${value})`)
    }
  }
  rate("commission_percent", fees.commission_percent)
  if (fees.model === "fee_first") {
    rate("processing_percent", fees.processing_percent)
    if (!Number.isFinite(fees.processing_fixed_cents) || fees.processing_fixed_cents < 0) {
      throw new RangeError(
        `costing: processing_fixed_cents must be a non-negative number (got ${fees.processing_fixed_cents})`
      )
    }
  }
}

function assertOrderShape(costPerSoldUnitCents: number | null, unitsPerOrder: number): void {
  if (costPerSoldUnitCents !== null && (!Number.isSafeInteger(costPerSoldUnitCents) || costPerSoldUnitCents < 0)) {
    throw new RangeError(
      `costing: cost per sold unit must be a non-negative whole number of cents (got ${costPerSoldUnitCents})`
    )
  }
  if (!Number.isSafeInteger(unitsPerOrder) || unitsPerOrder < 1 || unitsPerOrder > MAX_UNITS_PER_ORDER) {
    throw new RangeError(
      `costing: units per order must be a whole number from 1 to ${MAX_UNITS_PER_ORDER} (got ${unitsPerOrder})`
    )
  }
}

export interface OrderNet {
  order_total_cents: number
  /** The seller's share of the card-processing estimate. 0 when absorbed. */
  processing_cents: number
  /** The platform fee. */
  commission_cents: number
  /** What the seller's leg keeps: total - processing - commission. Never negative. */
  net_cents: number
}

/**
 * What an order of `orderTotalCents` pays the seller, by settlement's own
 * arithmetic for a single-seller order whose whole charge is goods (no
 * shipping, tax or tip in it).
 *
 * `fee_first` follows `computeFeeFirstSplit` step for step, clamps included:
 *
 *   processing = min( processingEstimateCents(total, p, F), total )
 *   commission = min( percentOfCents(max(0, total - processing), c), total - processing )
 *   net        = total - processing - commission
 *
 * The first clamp is settlement's and is NOT in the Phase 5 plan's formula:
 * a 20 cent order with a 30 cent fixed fee nets 0 at settlement, not -10.
 * Commission is taken AFTER processing; taking it on the whole total would
 * overstate the fee and understate the net.
 *
 * `absorbed` (the flag off) rounds the commission UP, exactly:
 *
 *   commission = ceil(total x c / 100)        (`ceilPercentOfCents`)
 *   net        = total - commission
 *
 * because that is the side of the ledger. With the flag off the settlement
 * posts the seller leg as total - total x c, unrounded
 * (`subscribers/hawala-order-payment.ts`, the pre-F6 dollar expression), so
 * a commission rounded to the nearest cent (`legacyPlatformFeeCents`, what
 * the stored breakdown uses) can show a seller up to half a cent more than
 * the ledger credits: measured on Postgres, the break-even price for a 100
 * cent cost credited 99.91 cents. Rounded up, the net shown is never above
 * total x (1 - c), and at most a cent below it. It can sit one cent under
 * the stored breakdown's figure (never more, never above it).
 *
 * Throws RangeError on a total that is not a whole number of cents from 0 to
 * `MAX_PRICING_ORDER_CENTS`, or on fees outside their ranges.
 */
export function orderNetCents(orderTotalCents: number, fees: PricingFees): OrderNet {
  if (!Number.isSafeInteger(orderTotalCents) || orderTotalCents < 0 || orderTotalCents > MAX_PRICING_ORDER_CENTS) {
    throw new RangeError(
      `costing: order total must be a whole number of cents from 0 to ${MAX_PRICING_ORDER_CENTS} (got ${orderTotalCents})`
    )
  }
  assertFees(fees)
  return splitOrder(orderTotalCents, fees)
}

/** `orderNetCents` for an order and fees the caller has already checked. */
function splitOrder(orderTotalCents: number, fees: PricingFees): OrderNet {
  if (fees.model === "fee_first") {
    const processing = Math.min(
      processingEstimateCents(orderTotalCents, fees.processing_percent, fees.processing_fixed_cents),
      orderTotalCents
    )
    const left = orderTotalCents - processing
    const commission = Math.min(
      percentOfCents(Math.max(0, orderTotalCents - processing), fees.commission_percent),
      left
    )
    return {
      order_total_cents: orderTotalCents,
      processing_cents: processing,
      commission_cents: commission,
      net_cents: left - commission,
    }
  }

  const commission = ceilPercentOfCents(orderTotalCents, fees.commission_percent)
  return {
    order_total_cents: orderTotalCents,
    processing_cents: 0,
    commission_cents: commission,
    net_cents: orderTotalCents - commission,
  }
}

/**
 * The rates as the fee functions apply them, for bounding the price search
 * (never for computing a fee). `fee_first` rounds a percentage to 1/10 000 of
 * a percent (`fee-first.ts` `scaledPercent`); the absorbed commission is
 * taken as written, which the float here is within a hair of.
 */
function appliedRates(fees: PricingFees): { processing: number; commission: number; fixedCents: number } {
  if (fees.model === "fee_first") {
    return {
      processing: Math.round(fees.processing_percent * RATE_SCALE) / WHOLE,
      commission: Math.round(fees.commission_percent * RATE_SCALE) / WHOLE,
      fixedCents: Math.round(fees.processing_fixed_cents),
    }
  }
  return { processing: 0, commission: fees.commission_percent / 100, fixedCents: 0 }
}

/**
 * The margin fees alone put out of reach, as a percentage of the price: what
 * is left of a sale after the percentage fees, before any cost. A target at
 * or above it cannot be met by any real recipe. Rounded down to four decimals.
 */
export function feeCeilingMarginPercent(fees: PricingFees): number {
  assertFees(fees)
  const rates = appliedRates(fees)
  const kept = (1 - rates.processing) * (1 - rates.commission)
  return Math.max(0, Math.floor(kept * WHOLE + 1e-6) / RATE_SCALE)
}

/** `marginPercent` in ten-thousandths of a percent, rounded UP: a target is never eased. */
function scaledMargin(marginPercent: number): number {
  return Math.min(WHOLE, Math.ceil(marginPercent * RATE_SCALE - 1e-7))
}

/**
 * The margin test, in integers: `(net - cost) / total >= margin`.
 * `>=`, not `>`: a price that lands exactly on the target meets it.
 */
function meetsMargin(netCents: number, orderCostCents: number, orderTotalCents: number, marginScaled: number): boolean {
  return (netCents - orderCostCents) * WHOLE >= marginScaled * orderTotalCents
}

export type MarginUnreachableReason =
  /** The margin is not a number from 0 up to, but not including, 100. */
  | "margin_out_of_range"
  /** Proven: no price meets it. The fees alone take more than is left. */
  | "margin_above_fee_ceiling"
  /** The lowest price that could meet it puts an order above `MAX_PRICING_ORDER_CENTS`. */
  | "price_above_maximum"
  /** `PRICE_SEARCH_MAX_STEPS` prices were tried and none met it. Not a proof that none does. */
  | "not_found_within_search_limit"

export type MinimumPriceResult =
  | { price_cents: number; reason: null }
  | { price_cents: null; reason: MarginUnreachableReason }

/**
 * How far, in cents, an order's integer net can sit from its real-number
 * estimate `S x k - F(1 - b)` (see `minimumPriceForMarginCents`).
 *
 * `fee_first` rounds twice, each time by at most half a cent: the processing
 * percentage, whose half cent reaches the net scaled by (1 - b), and the
 * commission on what is left. So the distance is at most (1 - b)/2 + 1/2.
 * `absorbed` rounds once, up (`ceilPercentOfCents`): the net is at the
 * estimate or below it by less than a cent, so at most 1.
 *
 * The extra hundredth of a cent covers the float arithmetic of the bounds
 * themselves, which is good to about a millionth of a cent at the largest
 * order allowed.
 */
function netEstimateSlackCents(fees: PricingFees, commissionRate: number): number {
  const rounding = fees.model === "fee_first" ? (1 - commissionRate) / 2 + 0.5 : 1
  return rounding + 0.01
}

/**
 * The smallest whole-cent price P (P >= 1) for one unit at which an order of
 * `units_per_order` units keeps at least `margin_percent` of its total after
 * fees and cost:
 *
 *   100 x ( orderNetCents(u x P).net_cents - u x C ) >= m x u x P
 *
 * with C the cost per sold unit and the margin measured on the price, as
 * `priceAtMarginCents` measures it. m = 0 is the break-even price.
 *
 * **Why it scans, and from where.** Fees round to whole cents, so raising the
 * price by a cent can leave the net where it was while the target moves up:
 * the test can pass at P and fail at P + 1. A bisection would step over the
 * answer. So every price from a proven lower bound is tried in turn, and the
 * first that passes is returned; it is the smallest because nothing below the
 * bound can pass.
 *
 * **The bounds.** Write a, b for the processing and commission rates as
 * applied, F for the fixed fee, k = (1 - a)(1 - b), and S = u x P. A positive
 * net is within `slack` (about a cent; `netEstimateSlackCents`) of the
 * estimate S x k - F(1 - b), and no net is below the estimate less `slack` (a
 * clamped net is 0, and the estimate is then under `slack`). So with
 * d = k - m/100 and bias = F(1 - b) + u x C:
 *
 * - a price that passes has  S x d >= bias - slack   (necessary)
 * - a price with             S x d >= bias + slack   passes (sufficient)
 *
 * (The one case that passes on a zero net, a zero cost at a zero margin, is
 * answered directly: settlement never pays a negative net, so P = 1.)
 *
 * d > 0: the scan runs from just under (bias - slack) / (d x u) and must
 * succeed by (bias + slack) / (d x u): a window of about 2 / (d x u) prices.
 * d <= 0, the target at or above what the fees leave: no price passes once
 * bias > slack, which is every recipe whose order costs two cents or more
 * to make, or carries a fixed fee, and that is answered
 * `margin_above_fee_ceiling` without a scan. Only a cost of (next to)
 * nothing can still pass, at a few cents where the fees round to nothing,
 * and those prices are scanned for.
 *
 * **When there is no answer** the result carries a reason and `price_cents`
 * is null. It never returns a number it did not check, and it never runs
 * past `PRICE_SEARCH_MAX_STEPS`.
 *
 * Throws RangeError on a cost, order size or fees outside their ranges; an
 * out-of-range margin is an answer (`margin_out_of_range`), not an error.
 */
export function minimumPriceForMarginCents(input: {
  cost_per_sold_unit_cents: number
  units_per_order: number
  margin_percent: number
  fees: PricingFees
}): MinimumPriceResult {
  const { cost_per_sold_unit_cents: unitCost, units_per_order: units, margin_percent: margin, fees } = input
  assertOrderShape(unitCost, units)
  assertFees(fees)

  if (!Number.isFinite(margin) || margin < 0 || margin >= 100) {
    return { price_cents: null, reason: "margin_out_of_range" }
  }
  const marginScaled = scaledMargin(margin)

  const orderCost = units * unitCost
  if (orderCost > MAX_PRICING_ORDER_CENTS) return { price_cents: null, reason: "price_above_maximum" }
  const maxPrice = Math.floor(MAX_PRICING_ORDER_CENTS / units)

  // Settlement never pays a negative net, so costing nothing and asking for
  // nothing is met by the smallest price there is.
  if (orderCost === 0 && marginScaled === 0) return { price_cents: 1, reason: null }

  const rates = appliedRates(fees)
  const d = (1 - rates.processing) * (1 - rates.commission) - marginScaled / WHOLE
  const bias = rates.fixedCents * (1 - rates.commission) + orderCost
  const slack = netEstimateSlackCents(fees, rates.commission)

  let from = 1
  /** The last price worth trying: at it the test provably passes (d > 0), or beyond it provably fails (d < 0). */
  let until = Number.POSITIVE_INFINITY
  if (d > 0) {
    // One below the bound, and one above, against the float division.
    from = Math.max(1, Math.ceil((bias - slack) / (d * units)) - 1)
    until = Math.ceil((bias + slack) / (d * units)) + 1
  } else {
    if (bias > slack) return { price_cents: null, reason: "margin_above_fee_ceiling" }
    if (d < 0) until = Math.floor((slack - bias) / (-d * units)) + 1
  }
  if (from > maxPrice) return { price_cents: null, reason: "price_above_maximum" }

  const last = Math.min(until, maxPrice, from + PRICE_SEARCH_MAX_STEPS)
  for (let price = from; price <= last; price++) {
    const total = units * price
    if (meetsMargin(splitOrder(total, fees).net_cents, orderCost, total, marginScaled)) {
      return { price_cents: price, reason: null }
    }
  }

  if (d <= 0 && last === until) return { price_cents: null, reason: "margin_above_fee_ceiling" }
  if (last === maxPrice) return { price_cents: null, reason: "price_above_maximum" }
  return { price_cents: null, reason: "not_found_within_search_limit" }
}

export interface PricingAtPrice {
  price_cents: number
  units_per_order: number
  /** The whole order, exactly as settlement would split it. */
  order: {
    total_cents: number
    processing_cents: number
    commission_cents: number
    net_cents: number
    /** units x cost per sold unit; null when the cost is unknown. */
    cost_cents: number | null
    /** net - cost; negative when the price is below cost. Null when the cost is unknown. */
    profit_cents: number | null
  }
  /**
   * The order's figures per unit. An order's cents do not always divide by
   * its units, so fees round up and income rounds down; the order figures
   * above are the exact ones.
   */
  per_unit: {
    processing_cents: number
    commission_cents: number
    net_cents: number
    cost_cents: number | null
    profit_cents: number | null
  }
  /**
   * profit / total, as a percentage rounded DOWN to two decimals. Null when
   * the cost is unknown.
   */
  margin_percent: number | null
}

/**
 * What a given price pays: the order as settlement would split it, the same
 * per unit, and the margin it leaves. Pass a null cost to see fees and net
 * alone; cost, profit and margin are then null, not 0.
 *
 * Null when the price is not a whole number of cents from 1 up to what keeps
 * the order within `MAX_PRICING_ORDER_CENTS`.
 */
export function pricingAtPrice(input: {
  price_cents: number
  cost_per_sold_unit_cents: number | null
  units_per_order: number
  fees: PricingFees
}): PricingAtPrice | null {
  const { price_cents: price, cost_per_sold_unit_cents: unitCost, units_per_order: units, fees } = input
  assertOrderShape(unitCost, units)
  assertFees(fees)
  if (!Number.isSafeInteger(price) || price < 1) return null
  const total = units * price
  if (total > MAX_PRICING_ORDER_CENTS) return null

  const net = splitOrder(total, fees)
  const orderCost = unitCost === null ? null : units * unitCost
  const profit = orderCost === null ? null : net.net_cents - orderCost

  return {
    price_cents: price,
    units_per_order: units,
    order: {
      total_cents: total,
      processing_cents: net.processing_cents,
      commission_cents: net.commission_cents,
      net_cents: net.net_cents,
      cost_cents: orderCost,
      profit_cents: profit,
    },
    per_unit: {
      processing_cents: ceilDiv(net.processing_cents, units),
      commission_cents: ceilDiv(net.commission_cents, units),
      net_cents: floorDiv(net.net_cents, units),
      cost_cents: unitCost,
      profit_cents: profit === null ? null : floorDiv(profit, units),
    },
    margin_percent: profit === null ? null : floorDiv(profit * 10_000, total) / 100,
  }
}

/** Grams in one of each weight unit. The pound and the ounce are exact by definition. */
const GRAMS_PER_UNIT: Readonly<Record<string, number>> = {
  g: 1,
  kg: 1000,
  oz: 28.349523125,
  lb: 453.59237,
}

export interface IngredientLine {
  label: string
  quantity: number | string | null | undefined
  unit: string | null | undefined
  on_label?: boolean | null
  position?: number | null
}

export interface OrderedIngredient {
  label: string
  /** The line's weight in grams, from its own quantity and unit. */
  weight_grams: number
  position: number
}

export type IngredientOrderUnknownReason =
  /** An ingredient is measured in something other than g, kg, oz or lb. */
  | "non_weight_unit"
  /** An ingredient has no usable quantity. */
  | "quantity_missing"

export type IngredientOrder =
  | { ordered: OrderedIngredient[]; reason: null; lines: [] }
  | { ordered: null; reason: IngredientOrderUnknownReason; lines: string[] }

/**
 * The label ingredients (`on_label` lines) heaviest first, with the reason
 * when they cannot be ordered and the labels of the lines that stop it.
 *
 * Only g, kg, oz and lb are weights. A cup of flour and a cup of honey do not
 * weigh the same, and no density is assumed here, so one line in any other
 * unit (or with no quantity) means the order is not known: null, never a
 * partial list that leaves that ingredient out or puts it last.
 *
 * Lines of equal weight keep the order the seller entered them in.
 */
export function resolveIngredientOrder(lines: readonly IngredientLine[]): IngredientOrder {
  const onLabel = lines
    .map((line, index) => ({ line, position: Number.isSafeInteger(line.position) ? (line.position as number) : index }))
    .filter(({ line }) => line.on_label === true)

  const nonWeight = onLabel.filter(({ line }) => !(String(line.unit ?? "") in GRAMS_PER_UNIT))
  if (nonWeight.length > 0) {
    return { ordered: null, reason: "non_weight_unit", lines: nonWeight.map(({ line }) => line.label) }
  }
  const noQuantity = onLabel.filter(({ line }) => {
    const q = finiteNumber(line.quantity)
    return q === null || q <= 0
  })
  if (noQuantity.length > 0) {
    return { ordered: null, reason: "quantity_missing", lines: noQuantity.map(({ line }) => line.label) }
  }

  const ordered = onLabel
    .map(({ line, position }, index) => ({
      label: line.label,
      weight_grams: Number(line.quantity) * GRAMS_PER_UNIT[String(line.unit)],
      position,
      index,
    }))
    .sort((x, y) => y.weight_grams - x.weight_grams || x.position - y.position || x.index - y.index)
    .map(({ label, weight_grams, position }) => ({ label, weight_grams, position }))
  return { ordered, reason: null, lines: [] }
}

/** `resolveIngredientOrder` without the reason: the ordered list, or null. */
export function orderIngredientsByWeight(lines: readonly IngredientLine[]): OrderedIngredient[] | null {
  return resolveIngredientOrder(lines).ordered
}
