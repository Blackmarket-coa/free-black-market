import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import {
  CreateRecipeBody,
  costingService,
  parsed,
  productLinkAllowed,
  storeOf,
} from "./_helpers"

/**
 * GET /vendor/production-recipes: the caller's store's recipes, newest
 * first, without their lines. The query string is not read.
 */
export const GET = async (req: MedusaRequest, res: MedusaResponse) => {
  const sellerId = await storeOf(req, res)
  if (!sellerId) return

  const production_recipes = await costingService(req).listRecipesForSeller(sellerId)
  res.json({ production_recipes, count: production_recipes.length })
}

/**
 * POST /vendor/production-recipes: start a recipe for the caller's store.
 * Lines are added with `POST /vendor/production-recipes/:id/lines`.
 */
export const POST = async (req: MedusaRequest, res: MedusaResponse) => {
  const sellerId = await storeOf(req, res)
  if (!sellerId) return

  const body = parsed(CreateRecipeBody, req.body, res)
  if (!body) return
  if (!(await productLinkAllowed(req, res, sellerId, body.product_id))) return

  const production_recipe = await costingService(req).createRecipe(sellerId, body)
  res.status(201).json({ production_recipe })
}
