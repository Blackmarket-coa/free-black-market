import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { COTTAGE_FOOD_MODULE } from "../../../../modules/cottage-food"
import type CottageFoodModuleService from "../../../../modules/cottage-food/service"
import { getSellerId } from "../../quests/_helpers"
import { platesOn, profileForResponse } from "../_helpers"
import { sellerRuleView } from "../_rules"

/**
 * GET /vendor/cottage-food/compliance
 *
 * The compliance snapshot behind the vendor dashboard: annual revenue against
 * the cap the seller declared, meals recorded today and this week against
 * their declared meal limits, permit and food-handler expiry, and
 * plain-language advisories.
 *
 * Meters whose limit the seller hasn't declared come back with `cap: null` and
 * are meant to render as nothing at all — an undeclared cap is not a cap of
 * zero.
 *
 * With FF_PLATES_V1 on the module is handed the seller's view of their
 * state's rules (`_rules.ts`) and asked for expiry as a date in the seller's
 * timezone (`expires_on`; the botanical overview and the vendor-quest
 * substrate ask for the same, so all three count one way), the advisories add what the rules say about the
 * seller's declarations, and `jurisdiction` and `rule_notes` (the annual cap
 * and food-handler rows, "not stated" by South Carolina's sources) are added.
 * With it off the answer is what it was before Plates phase 6.
 *
 * This endpoint reports; it does not adjudicate. There is no field in the
 * response that any caller should treat as permission to sell or not sell.
 */
export const GET = async (req: MedusaRequest, res: MedusaResponse) => {
  const sellerId = await getSellerId(req)
  if (!sellerId) return res.status(401).json({ message: "Unauthorized" })

  const service = req.scope.resolve<CottageFoodModuleService>(COTTAGE_FOOD_MODULE)
  const rules = await sellerRuleView(req.scope, () => service.getProfileForSeller(sellerId))
  const snapshot = await service.getComplianceSnapshot(sellerId, undefined, rules, { expiryAsDate: platesOn() })

  // The snapshot carries the whole profile row; it leaves as every other
  // vendor response sends it. Same key, same place.
  res.json({ ...snapshot, profile: profileForResponse(snapshot.profile) })
}
