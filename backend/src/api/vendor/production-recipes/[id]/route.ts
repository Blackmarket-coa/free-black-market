import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { MedusaError } from "@medusajs/framework/utils"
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
 *
 * A recipe deleted while this runs is the contract's 404, never Medusa's own
 * not-found message; another write of it that holds it past
 * `RECIPE_LOCK_TIMEOUT_MS` is 409, and nothing is changed.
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

  let production_recipe
  try {
    production_recipe = await unlessBusy(res, () => service.updateRecipeForSeller(sellerId, req.params.id, body))
  } catch (error) {
    // The service takes the recipe's lock before it writes, so a delete can
    // no longer slip between the check and the write; should Medusa's own
    // not-found still reach here, it is answered in the contract's words.
    if (MedusaError.isMedusaError(error) && (error as MedusaError).type === MedusaError.Types.NOT_FOUND) {
      return recipeNotFound(res)
    }
    throw error
  }
  if (production_recipe === BUSY) return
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
