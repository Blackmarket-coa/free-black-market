import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { PRODUCTION_COSTING_MODULE } from "../../../../modules/production-costing"
import type ProductionCostingModuleService from "../../../../modules/production-costing/service"
import {
  marginPercentAtPrice,
  pricingAtPrice,
  unitCostUpCents,
} from "../../../../modules/production-costing/costing"
import { sellerFeeContextOrNull } from "../../../../shared/platform-fee"
import { getSellerId } from "../../quests/_helpers"
import { resolveOwnedBatch } from "../_helpers"

/**
 * GET /vendor/production-costs/rollup?production_batch_id=...[&price_cents=]
 *
 * The costing view for one batch: totals by category, the cash/in-kind split,
 * unit cost, and suggested prices. Pass `price_cents` to also get the margin a
 * given sale price would realize.
 *
 * **`suggested_prices` is after fees since PL-5.** It is the least each unit
 * can sell for and keep the margin once FBM's fees are taken, by the
 * settlement's own arithmetic (`fee_context` says which fees). The numbers it
 * used to hold (cost / (1 - margin), no fee in them) are
 * `suggested_prices_before_fees`. With the fees unreadable `fee_context` is
 * null and `suggested_prices` is empty: no price is quoted without them.
 *
 * `margin_percent_at_price` is unchanged and is BEFORE fees: (price - unit
 * cost) / price. `margin_percent_at_price_after_fees` is what the same price
 * leaves once the fees are taken, rounded down to two decimals; it is null
 * when the yield is unknown, the fees could not be read, or the price is not
 * a whole number of cents from 1.
 */
export const GET = async (req: MedusaRequest, res: MedusaResponse) => {
  const sellerId = await getSellerId(req)
  if (!sellerId) return res.status(401).json({ message: "Unauthorized" })

  const batchId = req.query.production_batch_id
  if (typeof batchId !== "string" || !batchId) {
    return res
      .status(400)
      .json({ message: "production_batch_id is required" })
  }

  const batch = await resolveOwnedBatch(req, sellerId, batchId)
  if (!batch) return res.status(404).json({ message: "Production batch not found" })

  const service = req.scope.resolve<ProductionCostingModuleService>(
    PRODUCTION_COSTING_MODULE
  )
  // The store's fees, read as the settlement reads them; null when they
  // cannot be read, and then no after-fees figure is given.
  const feeContext = await sellerFeeContextOrNull(req.scope, sellerId)
  const costing = await service.getBatchCosting(sellerId, batch.id, batch.yield_qty, feeContext)

  // Optional "what would this price earn me?" check, evaluated against the
  // full unit cost (donated inputs included) rather than the cash-only figure.
  let margin_percent_at_price: number | null = null
  let margin_percent_at_price_after_fees: number | null = null
  const priceRaw = req.query.price_cents
  if (typeof priceRaw === "string" && priceRaw !== "") {
    const priceCents = Number(priceRaw)
    if (!Number.isFinite(priceCents)) {
      return res
        .status(400)
        .json({ message: "price_cents must be a number" })
    }
    margin_percent_at_price =
      costing.unit_cost_cents === null
        ? null
        : marginPercentAtPrice(costing.unit_cost_cents, priceCents)

    const costUp = unitCostUpCents(costing.total_cents, batch.yield_qty)
    margin_percent_at_price_after_fees =
      costUp === null || !feeContext
        ? null
        : pricingAtPrice({
            price_cents: priceCents,
            cost_per_sold_unit_cents: costUp,
            units_per_order: 1,
            fees: feeContext,
          })?.margin_percent ?? null
  }

  res.json({ costing: { ...costing, margin_percent_at_price, margin_percent_at_price_after_fees } })
}
