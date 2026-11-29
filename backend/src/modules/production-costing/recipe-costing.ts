/**
 * A recipe's costing, assembled (Plates Phase 5, PL-5).
 *
 * Pure and I/O-free, like `costing.ts`, which does all the arithmetic; this
 * file only decides what is known, calls it, and lays the answer out. The
 * service reads the rows and the route resolves the fees, so the same
 * function is exercised by the unit specs with rows held in memory.
 *
 * What is not known stays unknown, each with its reason:
 *
 * - a recipe with no lines, or with a line that has no price, has no total
 *   (`cost.total_cents` null). The priced lines are still added up, under a
 *   name that says it is a partial sum;
 * - without a yield there is no unit cost and no price;
 * - without the fees (the route could not resolve them) there is no price,
 *   though the costs are still stated;
 * - a margin no price can meet has `price_cents` null and the reason.
 */

import { fromMinorUnits } from "../../shared/minor-units"
import {
  DEFAULT_PROCESSING_FIXED_CENTS,
  DEFAULT_PROCESSING_PERCENT,
} from "../payout-breakdown/fee-first"
import {
  feeCeilingMarginPercent,
  minimumPriceForMarginCents,
  pricingAtPrice,
  resolveCostPerSoldUnit,
  resolveIngredientOrder,
  rollupCosts,
  type IngredientOrderUnknownReason,
  type MarginUnreachableReason,
  type OrderedIngredient,
  type PricingAtPrice,
  type PricingFees,
  type SoldUnitCostUnknownReason,
} from "./costing"
import { CostCategory } from "./models/production-cost-entry"

/** Margins a vendor is offered as a starting point on a costing view. */
export const DEFAULT_TARGET_MARGINS = [20, 30, 40, 50] as const

/**
 * The fees a costing was worked out with, as a route resolves them
 * (`shared/platform-fee.ts` `resolveSellerFeeContext`). The four arithmetic
 * fields are `PricingFees`; the rest is provenance that is handed back with
 * the answer.
 */
export interface PricingFeeContext extends PricingFees {
  /** True when payout_config could not be read and the documented default processing estimate was used. */
  processing_config_fallback?: boolean
}

/** A recipe as the API answers it: every number a number, nothing else from the row. */
export interface RecipeDTO {
  id: string
  seller_id: string
  name: string
  product_id: string | null
  jurisdiction_code: string | null
  suggestion_key: string | null
  yield_qty: number | null
  yield_unit_label: string | null
  spoilage_percent: number
  fulfilment_cents_per_unit: number
  units_per_order: number
  target_margin_percent: number | null
  currency_code: string
  notes: string | null
  created_at: string | Date | null
  updated_at: string | Date | null
}

export interface RecipeLineDTO {
  id: string
  recipe_id: string
  position: number
  category: string
  source: string
  label: string
  quantity: number | null
  unit: string
  unit_amount_cents: number | null
  /** Null: the line has no price, so its cost (and the recipe's) is unknown. */
  amount_cents: number | null
  is_cash_outlay: boolean
  price_note: string | null
  on_label: boolean
  allergens: string[] | null
}

/** What a caller may change for one costing without saving it to the recipe. */
export interface RecipeCostingOverrides {
  target_margin_percent?: number
  spoilage_percent?: number
  fulfilment_cents_per_unit?: number
  units_per_order?: number
  /** A price to evaluate ("what would I keep at $6.50?"). */
  price_cents?: number
}

export const RECIPE_COSTING_OVERRIDE_KEYS = [
  "target_margin_percent",
  "spoilage_percent",
  "fulfilment_cents_per_unit",
  "units_per_order",
  "price_cents",
] as const

export type RecipeTotalUnknownReason =
  /** The recipe has no lines yet. */
  | "no_lines"
  /** At least one line has no price. A line with no price is not free. */
  | "unpriced_lines"

/** `cost.unit_cost_unknown_reason`: the total's reason, or the cost's own. */
export type RecipeUnitCostUnknownReason =
  | RecipeTotalUnknownReason
  | Exclude<SoldUnitCostUnknownReason, "total_unknown">

/**
 * The cost's own reason, as the recipe costing answers it. The costing passes
 * a total only once it is known, as a sum of whole cents, so a
 * `total_unknown` here could only be a sum past what is stated exactly, which
 * the line cap rules out; it would be answered as what it is,
 * `cost_out_of_range`.
 */
function recipeUnitCostReason(reason: SoldUnitCostUnknownReason): Exclude<SoldUnitCostUnknownReason, "total_unknown"> {
  return reason === "total_unknown" ? "cost_out_of_range" : reason
}

export interface SuggestedPrice {
  margin_percent: number
  /** The smallest whole-cent price that keeps the margin after fees; null when none does. */
  price_cents: number | null
  unreachable_reason: MarginUnreachableReason | null
  /** `price_cents` in major units (4.70 for 470 USD cents), for creating a product. */
  amount_major: number | null
  /** What that price pays, per order and per unit. */
  pricing: PricingAtPrice | null
}

export interface CostingAssumption {
  key: string
  text: string
}

export interface RecipeCosting<F extends PricingFeeContext = PricingFeeContext> {
  recipe_id: string
  currency_code: string
  /** The inputs this answer used: the recipe's, with any override applied. */
  inputs: {
    yield_qty: number | null
    yield_unit_label: string | null
    spoilage_percent: number
    fulfilment_cents_per_unit: number
    units_per_order: number
    target_margin_percent: number | null
    price_cents: number | null
    /** Which of the inputs above came from the request and not from the recipe. */
    overridden: string[]
  }
  cost: {
    line_count: number
    priced_line_count: number
    /** The lines that have no price yet. */
    unpriced_lines: Array<{ id: string; position: number; label: string }>
    /** What the priced lines add up to. The recipe's cost only when no line is unpriced. */
    priced_lines_total_cents: number
    /** Full cost of one run, donated and own inputs included. Null while unknown. */
    total_cents: number | null
    total_unknown_reason: RecipeTotalUnknownReason | null
    /** The part that takes cash. */
    cash_outlay_cents: number | null
    /** The part contributed in kind (donated, foraged, own, swapped). */
    in_kind_cents: number | null
    by_category: Record<CostCategory, number> | null
    /** Cost to make one unit, rounded up. */
    unit_cost_cents: number | null
    unit_cash_cost_cents: number | null
    /** Cost of one SOLD unit: after spoilage, plus fulfilment. Rounded up. */
    cost_per_sold_unit_cents: number | null
    cash_cost_per_sold_unit_cents: number | null
    /**
     * Why there is no unit cost: `no_lines`, `unpriced_lines`,
     * `yield_unknown`, `spoilage_out_of_range`, `fulfilment_out_of_range` or
     * `cost_out_of_range`. Never `total_unknown` (PL-5 review): a total that
     * is not known is one of the first two.
     */
    unit_cost_unknown_reason: RecipeUnitCostUnknownReason | null
  }
  /** The fees used, as resolved for this seller; null when they could not be. */
  fee_context: F | null
  prices: {
    available: boolean
    unavailable_reason: "cost_unknown" | "fee_context_unavailable" | null
    /** The margin the percentage fees alone put out of reach. */
    margin_ceiling_percent: number | null
    /** The least that loses no money: cash costs only, and every cost. */
    break_even: { cash_only: SuggestedPrice; full_cost: SuggestedPrice } | null
    /** At the recipe's (or the request's) target margin; null when there is none. */
    target: SuggestedPrice | null
    /** At `DEFAULT_TARGET_MARGINS`. */
    suggested: SuggestedPrice[]
    /** What `inputs.price_cents` pays; null when no price was asked about. */
    at_price: PricingAtPrice | null
  }
  label: {
    /** Label ingredients, heaviest first; null when the order is not known. */
    ingredients_by_weight: OrderedIngredient[] | null
    ingredients_by_weight_unknown_reason: IngredientOrderUnknownReason | null
    /** The lines that stop the ordering. */
    ingredients_by_weight_blocking_lines: string[]
    /** Every allergen the seller declared on a line, once each. */
    declared_allergens: string[]
  }
  assumptions: CostingAssumption[]
}

/**
 * The rounding sentence, by fee model. Each claim in it is what settlement
 * does with that model, measured on Postgres (PL-5 review round):
 *
 * - `fee_first`: the order's net is the settlement's own split
 *   (`computeFeeFirstSplit`), to the cent, so the ledger credits exactly
 *   what is shown.
 * - `absorbed`: the ledger credits the order less an unrounded platform fee,
 *   and the costing takes that fee rounded UP, so what is shown is never
 *   more than the ledger credits; the stored breakdown rounds the fee to the
 *   nearest cent and can show a cent more.
 * - no fees: no price is suggested, so the sentence is only about costs.
 */
function roundingText(fees: PricingFeeContext | null): string {
  if (!fees) return "Costs are rounded up to the next cent."
  if (fees.model === "fee_first") {
    return "Costs are rounded up to the next cent, and what you keep from an order is worked out exactly as FBM pays it out, so a suggested price never falls short of the margin it is given for."
  }
  return "Costs are rounded up to the next cent, and FBM's platform fee is rounded up too (FBM takes it to a fraction of a cent), so a suggested price never falls short of the margin it is given for. Your payout can be up to a cent more than shown."
}

/**
 * What the numbers do and do not include, in sentences a seller can read.
 * `key` is stable for a screen to hang its own wording on; `text` is the
 * English.
 */
export function pricingAssumptions(
  fees: PricingFeeContext | null,
  inputs: { spoilage_percent: number; units_per_order: number; fulfilment_cents_per_unit?: number }
): CostingAssumption[] {
  const out: CostingAssumption[] = [
    {
      key: "floor_from_your_costs",
      text:
        "These prices are floors worked out from the costs you entered and FBM's fees. They are not market prices, and they say nothing about what anyone else charges.",
    },
    {
      key: "rounding",
      text: roundingText(fees),
    },
    {
      key: "spoilage",
      text:
        `Spoilage is the share of the units you make that you never sell (spoiled, sampled, given away), ${inputs.spoilage_percent}% here. Their cost is carried by the units you do sell: cost per sold unit = total cost / (yield x (1 - spoilage)), rounded up, plus fulfilment per unit (${inputs.fulfilment_cents_per_unit ?? 0} cents here).`,
    },
    {
      key: "labour_at_your_rate",
      text:
        "Labour counts at the rate you entered for it. Time you did not enter is not counted.",
    },
    {
      key: "in_kind_inputs_count",
      text:
        "Donated, foraged, own and swapped inputs count in the full cost and not in the cash-only figures.",
    },
  ]

  if (!fees) {
    out.push({
      key: "fees_unavailable",
      text: "FBM's fees could not be read just now, so no price is suggested. The costs above do not depend on them.",
    })
    return out
  }

  if (fees.model === "fee_first") {
    out.push(
      {
        key: "fee_model_fee_first",
        text:
          `Card processing (estimated at ${fees.processing_percent}% + ${Math.round(fees.processing_fixed_cents)} cents per order) comes off each order first, and FBM's ${fees.commission_percent}% platform fee is taken on what is left.`,
      },
      {
        key: "fixed_fee_spread_over_order",
        text:
          `The fixed part of card processing is charged once per order. It is spread here over ${inputs.units_per_order} unit(s) per order; an order of fewer units keeps less per unit.`,
      },
      {
        key: "processing_is_an_estimate",
        text:
          "The processing figure is the estimate FBM deducts when an order is placed, not the card network's actual fee for that payment.",
      },
      {
        // Measured on Postgres (PL-5 review): a $3.50 order with $5.00 of
        // shipping paid 55 cents of processing and 24 of platform fee, not
        // 40 and 9. The settlement takes processing on the order's total
        // and the platform fee on its subtotal, and Medusa's subtotal
        // includes shipping.
        key: "fees_on_shipping_and_tax_not_modelled",
        text:
          "Card processing is charged on the whole payment, including any shipping, tax or tip, and FBM's platform fee is charged on what is left of the order's subtotal, which includes shipping. What both fees take on those amounts also comes out of your payout and is not counted here.",
      }
    )
    if (fees.processing_config_fallback) {
      out.push({
        key: "processing_default_used",
        text:
          `FBM's processing rate could not be read, so the documented default (${DEFAULT_PROCESSING_PERCENT}% + ${DEFAULT_PROCESSING_FIXED_CENTS} cents) was used, as it is when an order is placed in that state.`,
      })
    }
  } else {
    out.push(
      {
        key: "fee_model_absorbed",
        text:
          `FBM absorbs card processing on your sales, so your payout is the order less FBM's ${fees.commission_percent}% platform fee.`,
      },
      {
        // Measured on Postgres (PL-5 review): with $5.00 of shipping on a
        // $3.50 order the platform fee was 25.5 cents, not 10.5.
        key: "fees_on_shipping_and_tax_not_modelled",
        text:
          "FBM's platform fee is charged on the order's subtotal, which includes any shipping. The fee on shipping also comes out of your payout and is not counted here.",
      }
    )
  }

  out.push({
    key: "not_modelled",
    text:
      "Not counted: discounts and promotions, refunds, any creator or affiliate commission on an order, the consignor's share of a consignment sale, any community contribution you have opted into, and taxes.",
  })
  return out
}

function suggest(
  marginPercent: number,
  costPerSoldUnitCents: number,
  unitsPerOrder: number,
  fees: PricingFees,
  currencyCode: string
): SuggestedPrice {
  const found = minimumPriceForMarginCents({
    cost_per_sold_unit_cents: costPerSoldUnitCents,
    units_per_order: unitsPerOrder,
    margin_percent: marginPercent,
    fees,
  })
  if (found.price_cents === null) {
    return {
      margin_percent: marginPercent,
      price_cents: null,
      unreachable_reason: found.reason,
      amount_major: null,
      pricing: null,
    }
  }
  const major = fromMinorUnits(found.price_cents, currencyCode)
  return {
    margin_percent: marginPercent,
    price_cents: found.price_cents,
    unreachable_reason: null,
    amount_major: Number.isFinite(major) ? major : null,
    pricing: pricingAtPrice({
      price_cents: found.price_cents,
      cost_per_sold_unit_cents: costPerSoldUnitCents,
      units_per_order: unitsPerOrder,
      fees,
    }),
  }
}

/**
 * The fee-aware suggestions for a known cost per sold unit, at each of
 * `margins`. Shared by the recipe costing and the batch rollup.
 */
export function suggestedPricesFor(
  costPerSoldUnitCents: number,
  unitsPerOrder: number,
  fees: PricingFees,
  currencyCode: string,
  margins: readonly number[] = DEFAULT_TARGET_MARGINS
): SuggestedPrice[] {
  return margins.map((margin) => suggest(margin, costPerSoldUnitCents, unitsPerOrder, fees, currencyCode))
}

export function buildRecipeCosting<F extends PricingFeeContext>(
  recipe: RecipeDTO,
  lines: readonly RecipeLineDTO[],
  feeContext: F | null,
  overrides: RecipeCostingOverrides = {}
): RecipeCosting<F> {
  const overridden = RECIPE_COSTING_OVERRIDE_KEYS.filter((key) => overrides[key] !== undefined)
  const inputs = {
    yield_qty: recipe.yield_qty,
    yield_unit_label: recipe.yield_unit_label,
    spoilage_percent: overrides.spoilage_percent ?? recipe.spoilage_percent,
    fulfilment_cents_per_unit: overrides.fulfilment_cents_per_unit ?? recipe.fulfilment_cents_per_unit,
    units_per_order: overrides.units_per_order ?? recipe.units_per_order,
    target_margin_percent: overrides.target_margin_percent ?? recipe.target_margin_percent,
    price_cents: overrides.price_cents ?? null,
    overridden: [...overridden],
  }

  // A line with no price is not free: it is left out of the sums and makes
  // the total unknown.
  const priced: Array<RecipeLineDTO & { amount_cents: number }> = []
  const unpriced: RecipeLineDTO[] = []
  for (const line of lines) {
    if (typeof line.amount_cents === "number" && Number.isFinite(line.amount_cents)) {
      priced.push({ ...line, amount_cents: line.amount_cents })
    } else {
      unpriced.push(line)
    }
  }
  const rollup = rollupCosts(priced)
  const totalUnknownReason: RecipeTotalUnknownReason | null =
    lines.length === 0 ? "no_lines" : unpriced.length > 0 ? "unpriced_lines" : null
  const totalKnown = totalUnknownReason === null

  const costOf = (totalCents: number, withSpoilageAndFulfilment: boolean) =>
    resolveCostPerSoldUnit({
      total_cents: totalCents,
      yield_qty: inputs.yield_qty,
      spoilage_percent: withSpoilageAndFulfilment ? inputs.spoilage_percent : 0,
      fulfilment_cents_per_unit: withSpoilageAndFulfilment ? inputs.fulfilment_cents_per_unit : 0,
    })
  const unit = totalKnown ? costOf(rollup.total_cents, false) : null
  const unitCash = totalKnown ? costOf(rollup.cash_outlay_cents, false) : null
  const sold = totalKnown ? costOf(rollup.total_cents, true) : null
  const soldCash = totalKnown ? costOf(rollup.cash_outlay_cents, true) : null

  const cost: RecipeCosting<F>["cost"] = {
    line_count: lines.length,
    priced_line_count: priced.length,
    unpriced_lines: unpriced.map((line) => ({ id: line.id, position: line.position, label: line.label })),
    priced_lines_total_cents: rollup.total_cents,
    total_cents: totalKnown ? rollup.total_cents : null,
    total_unknown_reason: totalUnknownReason,
    cash_outlay_cents: totalKnown ? rollup.cash_outlay_cents : null,
    in_kind_cents: totalKnown ? rollup.in_kind_cents : null,
    by_category: totalKnown ? rollup.by_category : null,
    unit_cost_cents: unit?.cents ?? null,
    unit_cash_cost_cents: unitCash?.cents ?? null,
    cost_per_sold_unit_cents: sold?.cents ?? null,
    cash_cost_per_sold_unit_cents: soldCash?.cents ?? null,
    unit_cost_unknown_reason: totalUnknownReason ?? (sold?.reason ? recipeUnitCostReason(sold.reason) : null),
  }

  const units = inputs.units_per_order
  const currency = recipe.currency_code
  const soldCents = sold?.cents ?? null
  const soldCashCents = soldCash?.cents ?? null

  let prices: RecipeCosting<F>["prices"]
  if (!feeContext) {
    prices = {
      available: false,
      unavailable_reason: "fee_context_unavailable",
      margin_ceiling_percent: null,
      break_even: null,
      target: null,
      suggested: [],
      at_price: null,
    }
  } else {
    // What a price pays in fees does not depend on the cost, so it is stated
    // even when the cost is unknown (cost, profit and margin are then null).
    const atPrice =
      inputs.price_cents === null
        ? null
        : pricingAtPrice({
            price_cents: inputs.price_cents,
            cost_per_sold_unit_cents: soldCents,
            units_per_order: units,
            fees: feeContext,
          })
    if (soldCents === null || soldCashCents === null) {
      prices = {
        available: false,
        unavailable_reason: "cost_unknown",
        margin_ceiling_percent: feeCeilingMarginPercent(feeContext),
        break_even: null,
        target: null,
        suggested: [],
        at_price: atPrice,
      }
    } else {
      prices = {
        available: true,
        unavailable_reason: null,
        margin_ceiling_percent: feeCeilingMarginPercent(feeContext),
        break_even: {
          cash_only: suggest(0, soldCashCents, units, feeContext, currency),
          full_cost: suggest(0, soldCents, units, feeContext, currency),
        },
        target:
          inputs.target_margin_percent === null
            ? null
            : suggest(inputs.target_margin_percent, soldCents, units, feeContext, currency),
        suggested: suggestedPricesFor(soldCents, units, feeContext, currency),
        at_price: atPrice,
      }
    }
  }

  const order = resolveIngredientOrder(lines)
  const allergens = new Set<string>()
  for (const line of lines) {
    for (const allergen of line.allergens ?? []) {
      if (typeof allergen === "string" && allergen.trim()) allergens.add(allergen.trim())
    }
  }

  return {
    recipe_id: recipe.id,
    currency_code: currency,
    inputs,
    cost,
    fee_context: feeContext,
    prices,
    label: {
      ingredients_by_weight: order.ordered,
      ingredients_by_weight_unknown_reason: order.reason,
      ingredients_by_weight_blocking_lines: [...order.lines],
      declared_allergens: [...allergens].sort(),
    },
    assumptions: pricingAssumptions(feeContext, inputs),
  }
}
