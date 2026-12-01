import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { COTTAGE_FOOD_MODULE } from "../../../../../modules/cottage-food"
import type CottageFoodModuleService from "../../../../../modules/cottage-food/service"
import { getSellerId } from "../../../quests/_helpers"
import {
  ownedProductId,
  platesOn,
  renderedForResponse,
  sanitizeAllergenDetails,
  sanitizeAllergens,
  sanitizeIngredients,
} from "../../_helpers"
import { sellerRuleView } from "../../_rules"

/**
 * Fetch a label only if it belongs to this seller.
 *
 * Ownership is checked by filtering on `seller_id` rather than retrieving and
 * comparing, so a miss is indistinguishable from a nonexistent id — another
 * seller's label id shouldn't be confirmable by probing.
 */
async function loadOwnedLabel(
  service: CottageFoodModuleService,
  sellerId: string,
  labelId: string
) {
  const [label] = await service.listCottageFoodLabels({
    id: labelId,
    seller_id: sellerId,
  })
  return label ?? null
}

/**
 * Whether a PATCH's `product_id` is the one the label already has (a blank
 * string and null both being no product). An editor that sends the whole
 * label back sends its current product too; that is no change, so it is not
 * checked again, and an edit to a label whose product has since left the
 * seller's store is not refused for it. A different product is checked.
 */
function sameProduct(sent: unknown, current: string | null | undefined): boolean {
  const normalised = typeof sent === "string" ? sent.trim() || null : sent
  return normalised === (current ?? null)
}

/**
 * GET /vendor/cottage-food/labels/:id
 * The composed label — structured pieces, printable text, and a checklist of
 * what's still missing.
 *
 * The text reads as the label was printed: from what is stored on it, never
 * from the rules as they stand now. With FF_PLATES_V1 on the answer adds the
 * missing list built from the seller's state's rules, the statement on file
 * (a draft is offered for copying, never printed) and `drift`: what has
 * changed in the rules since the label was made.
 */
export const GET = async (req: MedusaRequest, res: MedusaResponse) => {
  const sellerId = await getSellerId(req)
  if (!sellerId) return res.status(401).json({ message: "Unauthorized" })

  const service = req.scope.resolve<CottageFoodModuleService>(COTTAGE_FOOD_MODULE)
  const owned = await loadOwnedLabel(service, sellerId, req.params.id)
  if (!owned) return res.status(404).json({ message: "Label not found" })

  const rules = await sellerRuleView(req.scope, () => service.getProfileForSeller(sellerId))
  res.json(renderedForResponse(await service.renderLabel(req.params.id, rules)))
}

interface UpdateLabelBody {
  product_name?: string
  net_weight_text?: string | null
  ingredients?: unknown
  allergens?: unknown
  allergen_cross_contact_note?: string | null
  /** Seller confirming they've read the composed label. */
  reviewed?: boolean
  /** Re-snapshot the producer/disclosure lines (and, with FF_PLATES_V1 on, the rules) from the current profile. */
  refresh_profile_snapshot?: boolean
  /** FF_PLATES_V1 on only: link the label to a product of this store, or `null` to unlink. */
  product_id?: unknown
  /** FF_PLATES_V1 on only: `{ tree_nuts: ["pecans"] }`, or `null` to clear. */
  allergen_details?: unknown
}

/**
 * PATCH /vendor/cottage-food/labels/:id
 *
 * Update label content, mark it reviewed, or re-pull the producer lines from
 * the profile.
 *
 * `reviewed` is the seller's own confirmation that the label says what their
 * jurisdiction requires. FBM never sets it on their behalf and never marks a
 * label "approved" — that isn't a judgment the platform is in a position to
 * make.
 *
 * With FF_PLATES_V1 on it also takes `product_id` (a product of this
 * seller's store, checked like the create: anything else is 404 "Product not
 * found" and nothing is written; `null` unlinks) and `allergen_details`, and a
 * refresh re-takes the rule snapshot too, which is the only way a label's
 * printed statement changes. With the flag off both fields are ignored, as
 * they always were.
 */
export const PATCH = async (
  req: MedusaRequest<UpdateLabelBody>,
  res: MedusaResponse
) => {
  const sellerId = await getSellerId(req)
  if (!sellerId) return res.status(401).json({ message: "Unauthorized" })

  const service = req.scope.resolve<CottageFoodModuleService>(COTTAGE_FOOD_MODULE)
  const owned = await loadOwnedLabel(service, sellerId, req.params.id)
  if (!owned) return res.status(404).json({ message: "Label not found" })

  const body = req.body ?? {}
  const patch: Record<string, unknown> = { id: req.params.id }
  const plates = platesOn()

  if (plates && "product_id" in body && !sameProduct(body.product_id, owned.product_id)) {
    const product = await ownedProductId(req.scope, sellerId, body.product_id)
    if (!product.ok) return res.status(404).json({ message: "Product not found" })
    patch.product_id = product.value
  }
  if (plates && "allergen_details" in body) {
    const details = sanitizeAllergenDetails(body.allergen_details)
    if (details !== undefined) patch.allergen_details = details
  }

  if (typeof body.product_name === "string" && body.product_name.trim()) {
    patch.product_name = body.product_name.trim().slice(0, 300)
  }
  if ("net_weight_text" in body) {
    patch.net_weight_text =
      typeof body.net_weight_text === "string"
        ? body.net_weight_text.trim().slice(0, 100) || null
        : null
  }
  if ("ingredients" in body) {
    patch.ingredients = sanitizeIngredients(body.ingredients) ?? null
  }
  if ("allergens" in body) {
    patch.allergens = sanitizeAllergens(body.allergens) ?? null
  }
  if ("allergen_cross_contact_note" in body) {
    patch.allergen_cross_contact_note =
      typeof body.allergen_cross_contact_note === "string"
        ? body.allergen_cross_contact_note.trim().slice(0, 500) || null
        : null
  }
  if (typeof body.reviewed === "boolean") {
    patch.seller_reviewed_at = body.reviewed ? new Date() : null
  }

  const rules = await sellerRuleView(req.scope, () => service.getProfileForSeller(sellerId))
  if (body.refresh_profile_snapshot) {
    Object.assign(patch, await service.labelSnapshotFields(sellerId, rules))
  }

  await service.updateCottageFoodLabels(patch)
  res.json(renderedForResponse(await service.renderLabel(req.params.id, rules)))
}

/**
 * DELETE /vendor/cottage-food/labels/:id
 */
export const DELETE = async (req: MedusaRequest, res: MedusaResponse) => {
  const sellerId = await getSellerId(req)
  if (!sellerId) return res.status(401).json({ message: "Unauthorized" })

  const service = req.scope.resolve<CottageFoodModuleService>(COTTAGE_FOOD_MODULE)
  const owned = await loadOwnedLabel(service, sellerId, req.params.id)
  if (!owned) return res.status(404).json({ message: "Label not found" })

  await service.deleteCottageFoodLabels(req.params.id)
  res.json({ id: req.params.id, deleted: true })
}
