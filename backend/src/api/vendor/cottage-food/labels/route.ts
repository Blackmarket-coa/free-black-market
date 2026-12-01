import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { COTTAGE_FOOD_MODULE } from "../../../../modules/cottage-food"
import type CottageFoodModuleService from "../../../../modules/cottage-food/service"
import { getSellerId } from "../../quests/_helpers"
import {
  labelForResponse,
  ownedProductId,
  platesOn,
  renderedForResponse,
  sanitizeAllergenDetails,
  sanitizeAllergens,
  sanitizeIngredients,
} from "../_helpers"
import { sellerRuleView } from "../_rules"

/**
 * GET /vendor/cottage-food/labels
 * This seller's labels, newest first.
 */
export const GET = async (req: MedusaRequest, res: MedusaResponse) => {
  const sellerId = await getSellerId(req)
  if (!sellerId) return res.status(401).json({ message: "Unauthorized" })

  const service = req.scope.resolve<CottageFoodModuleService>(COTTAGE_FOOD_MODULE)
  const labels = await service.listCottageFoodLabels(
    { seller_id: sellerId },
    { order: { created_at: "DESC" } }
  )

  res.json({ labels: labels.map(labelForResponse) })
}

interface CreateLabelBody {
  product_name?: string
  product_id?: unknown
  botanical_formula_id?: string
  net_weight_text?: string
  ingredients?: unknown
  allergens?: unknown
  allergen_details?: unknown
  allergen_cross_contact_note?: string
}

/**
 * POST /vendor/cottage-food/labels
 *
 * Create a label. Only `product_name` is required — a seller can start a label
 * and come back to it, and a half-finished label is more useful than a blocked
 * form. The composed output omits whatever isn't filled in rather than
 * inventing a disclosure sentence or permit number.
 *
 * Producer and disclosure lines are snapshotted off the profile at creation
 * time so a label already printed and stuck on a jar keeps reading the way it
 * read when it was printed.
 *
 * `product_id`, when given, must be a product of this seller's store (Mercur's
 * seller–product link); anything else, another store's product included, is
 * 404 "Product not found" and nothing is written (`ownedProductId`). The
 * store is the caller's, from the session, never the body.
 *
 * With FF_PLATES_V1 on the label also takes `allergen_details` (for example
 * `{ tree_nuts: ["pecans"] }`) and snapshots the rules it is made under: the
 * reviewed statement is printed verbatim; a draft never is. No rule refuses a
 * label.
 */
export const POST = async (
  req: MedusaRequest<CreateLabelBody>,
  res: MedusaResponse
) => {
  const sellerId = await getSellerId(req)
  if (!sellerId) return res.status(401).json({ message: "Unauthorized" })

  const body = req.body ?? {}
  const productName =
    typeof body.product_name === "string" ? body.product_name.trim() : ""
  if (!productName) {
    return res.status(400).json({ message: "product_name is required" })
  }

  const product = await ownedProductId(req.scope, sellerId, body.product_id)
  if (!product.ok) return res.status(404).json({ message: "Product not found" })

  const service = req.scope.resolve<CottageFoodModuleService>(COTTAGE_FOOD_MODULE)
  const rules = await sellerRuleView(req.scope, () => service.getProfileForSeller(sellerId))
  const data: Record<string, unknown> = {
    product_name: productName.slice(0, 300),
    product_id: product.value,
    botanical_formula_id: body.botanical_formula_id ?? null,
    net_weight_text:
      typeof body.net_weight_text === "string"
        ? body.net_weight_text.trim().slice(0, 100) || null
        : null,
    ingredients: sanitizeIngredients(body.ingredients) ?? null,
    allergens: sanitizeAllergens(body.allergens) ?? null,
    allergen_cross_contact_note:
      typeof body.allergen_cross_contact_note === "string"
        ? body.allergen_cross_contact_note.trim().slice(0, 500) || null
        : null,
  }
  if (platesOn()) data.allergen_details = sanitizeAllergenDetails(body.allergen_details) ?? null

  const label = await service.createLabelForSeller(sellerId, data, rules)

  const rendered = await service.renderLabel((label as { id: string }).id, rules)
  res.status(201).json(renderedForResponse(rendered))
}
