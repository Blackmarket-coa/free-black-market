import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import {
  BUSY,
  UpdateRecipeBody,
  costingService,
  parsed,
  productLinkAllowed,
  recipeNotFound,
  storeOf,
  unlessBusy,
} from "../_helpers"

/** GET /vendor/production-recipes/:id: one of the store's recipes, with its lines. */
export const GET = async (req: MedusaRequest, res: MedusaResponse) => {
  const sellerId = await storeOf(req, res)
  if (!sellerId) return

  const production_recipe = await costingService(req).retrieveRecipeForSeller(sellerId, req.params.id)
  if (!production_recipe) return recipeNotFound(res)
  res.json({ production_recipe })
}

/**
 * POST /vendor/production-recipes/:id: change the fields sent, and only
 * those. (POST and not PATCH: the panel's client sends GET, POST and DELETE.)
 */
export const POST = async (req: MedusaRequest, res: MedusaResponse) => {
  const sellerId = await storeOf(req, res)
  if (!sellerId) return

  const service = costingService(req)
  // Ownership first: another store's recipe is 404 whatever the body says,
  // so a bad body cannot be used to tell a real id from a made-up one.
  if (!(await service.retrieveRecipeForSeller(sellerId, req.params.id))) return recipeNotFound(res)

  const body = parsed(UpdateRecipeBody, req.body, res)
  if (!body) return
  if (!(await productLinkAllowed(req, res, sellerId, body.product_id))) return

  const production_recipe = await service.updateRecipeForSeller(sellerId, req.params.id, body)
  if (!production_recipe) return recipeNotFound(res)
  res.json({ production_recipe })
}

/**
 * DELETE /vendor/production-recipes/:id: remove the recipe and its lines.
 * 409 `conflict` when another write of it held it for longer than
 * `RECIPE_LOCK_TIMEOUT_MS`; nothing was removed.
 */
export const DELETE = async (req: MedusaRequest, res: MedusaResponse) => {
  const sellerId = await storeOf(req, res)
  if (!sellerId) return

  const deleted = await unlessBusy(res, () => costingService(req).deleteRecipeForSeller(sellerId, req.params.id))
  if (deleted === BUSY) return
  if (!deleted) return recipeNotFound(res)
  res.json({ id: req.params.id, deleted: true })
}
