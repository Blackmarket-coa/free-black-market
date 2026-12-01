import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import {
  CostingQuery,
  costingService,
  feeContextOrNull,
  parsed,
  recipeNotFound,
  storeOf,
} from "../../_helpers"

/**
 * GET /vendor/production-recipes/:id/costing
 *   [?target_margin_percent=&spoilage_percent=&fulfilment_cents_per_unit=
 *     &units_per_order=&price_cents=]
 *
 * What one of the store's recipes costs, and the least it can sell for: the
 * break-even prices, the price at the recipe's target margin and at the
 * offered margins, each after FBM's fees as the settlement takes them, and
 * what a given `price_cents` would pay. The query parameters try other
 * inputs for this one answer; nothing is saved.
 *
 * What is not known is null with its reason (`cost.total_unknown_reason`,
 * `cost.unit_cost_unknown_reason`, `prices.unavailable_reason`, a price's
 * `unreachable_reason`), never 0. The suggested prices are floors from the
 * seller's own costs, not market prices.
 */
export const GET = async (req: MedusaRequest, res: MedusaResponse) => {
  const sellerId = await storeOf(req, res)
  if (!sellerId) return

  const service = costingService(req)
  if (!(await service.retrieveRecipeForSeller(sellerId, req.params.id))) return recipeNotFound(res)

  const overrides = parsed(CostingQuery, req.query, res)
  if (!overrides) return

  const feeContext = await feeContextOrNull(req, sellerId)
  const costing = await service.getRecipeCosting(sellerId, req.params.id, feeContext, overrides)
  if (!costing) return recipeNotFound(res)
  res.json({ costing })
}
