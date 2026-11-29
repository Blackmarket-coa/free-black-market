import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { COTTAGE_FOOD_MODULE } from "../../../../modules/cottage-food"
import type CottageFoodModuleService from "../../../../modules/cottage-food/service"
import { getSellerId } from "../../quests/_helpers"
import type { LabelFields } from "../../../../modules/cottage-food/rules"
import { onboardingChecklist } from "../_checklist"
import { platesOn, profileForResponse, sanitizeProfileInput } from "../_helpers"
import { sellerRuleView } from "../_rules"

/**
 * GET /vendor/cottage-food/onboarding
 *
 * Setup status for the cottage-food surface: whether the seller has a profile
 * at all, and a checklist of what's still blank.
 *
 * The checklist is a prompt, not a gate. Every item is optional and a seller
 * can sell with none of them filled in — the point is that a person cooking
 * out of their kitchen usually *wants* these tracked and simply hasn't been
 * asked. Ordering runs cheapest-and-most-useful first.
 *
 * With FF_PLATES_V1 on the checklist follows the seller's state's rules where
 * FBM has them, and is worded for a state it has not read everywhere else
 * (`_checklist.ts`); the answer adds `jurisdiction`. With it off the answer
 * is what it was before Plates phase 6.
 */
export const GET = async (req: MedusaRequest, res: MedusaResponse) => {
  const sellerId = await getSellerId(req)
  if (!sellerId) return res.status(401).json({ message: "Unauthorized" })

  const service = req.scope.resolve<CottageFoodModuleService>(COTTAGE_FOOD_MODULE)
  const profile = await service.getProfileForSeller(sellerId)
  const rules = await sellerRuleView(req.scope, async () => profile)

  if (!profile) {
    return res.json({
      needs_setup: true,
      profile: null,
      checklist: [],
      ...(rules ? { jurisdiction: rules.jurisdiction } : {}),
    })
  }

  // The per-label items (ingredients by weight, the tree-nut species) read
  // the seller's labels, only when there are rules to read them against.
  const labels = rules?.rules.length
    ? ((await service.listCottageFoodLabels({ seller_id: sellerId })) as unknown as LabelFields[])
    : []
  const checklist = onboardingChecklist(profile, rules, labels)

  res.json({
    needs_setup: false,
    profile: profileForResponse(profile),
    checklist,
    remaining: checklist.filter((c) => !c.done).length,
    ...(rules ? { jurisdiction: rules.jurisdiction } : {}),
  })
}

/**
 * POST /vendor/cottage-food/onboarding
 *
 * Create the profile during registration. Accepts the same fields as the
 * profile route, and accepts an entirely empty body — a seller can opt into
 * the cottage-food surface now and fill in the details later, which is the
 * realistic path for someone who doesn't have their permit in hand yet.
 */
export const POST = async (
  req: MedusaRequest<Record<string, unknown>>,
  res: MedusaResponse
) => {
  const sellerId = await getSellerId(req)
  if (!sellerId) return res.status(401).json({ message: "Unauthorized" })

  const service = req.scope.resolve<CottageFoodModuleService>(COTTAGE_FOOD_MODULE)
  const patch = sanitizeProfileInput(req.body ?? {}, { plates: platesOn() })

  await service.upsertProfileForSeller(sellerId, patch)
  const profile = await service.getProfileForSeller(sellerId)

  res.status(201).json({ profile: profileForResponse(profile) })
}
