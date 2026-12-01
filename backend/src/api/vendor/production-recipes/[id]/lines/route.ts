import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import {
  BUSY,
  ReplaceLinesBody,
  costingService,
  parsed,
  recipeNotFound,
  storeOf,
  unlessBusy,
} from "../../_helpers"

/**
 * POST /vendor/production-recipes/:id/lines: replace every line of the
 * recipe with the list sent, in the order sent. An empty list clears them.
 *
 * A line's cost is its `amount_cents`, or `quantity` x `unit_amount_cents`
 * rounded up to a cent; with neither it has no price, is stored that way,
 * and the recipe's cost is unknown until it has one.
 *
 * 409 `conflict` when another write of the same recipe held it for longer
 * than `RECIPE_LOCK_TIMEOUT_MS`; nothing was saved.
 */
export const POST = async (req: MedusaRequest, res: MedusaResponse) => {
  const sellerId = await storeOf(req, res)
  if (!sellerId) return

  const service = costingService(req)
  if (!(await service.retrieveRecipeForSeller(sellerId, req.params.id))) return recipeNotFound(res)

  const body = parsed(ReplaceLinesBody, req.body, res)
  if (!body) return

  const production_recipe = await unlessBusy(res, () =>
    service.replaceRecipeLinesForSeller(sellerId, req.params.id, body.lines)
  )
  if (production_recipe === BUSY) return
  if (!production_recipe) return recipeNotFound(res)
  res.json({ production_recipe })
}
