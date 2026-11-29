import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import {
  ReplaceLinesBody,
  costingService,
  parsed,
  recipeNotFound,
  storeOf,
} from "../../_helpers"

/**
 * POST /vendor/production-recipes/:id/lines: replace every line of the
 * recipe with the list sent, in the order sent. An empty list clears them.
 *
 * A line's cost is its `amount_cents`, or `quantity` x `unit_amount_cents`
 * rounded up to a cent; with neither it has no price, is stored that way,
 * and the recipe's cost is unknown until it has one.
 */
export const POST = async (req: MedusaRequest, res: MedusaResponse) => {
  const sellerId = await storeOf(req, res)
  if (!sellerId) return

  const service = costingService(req)
  if (!(await service.retrieveRecipeForSeller(sellerId, req.params.id))) return recipeNotFound(res)

  const body = parsed(ReplaceLinesBody, req.body, res)
  if (!body) return

  const production_recipe = await service.replaceRecipeLinesForSeller(sellerId, req.params.id, body.lines)
  if (!production_recipe) return recipeNotFound(res)
  res.json({ production_recipe })
}
