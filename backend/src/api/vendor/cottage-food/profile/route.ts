import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { COTTAGE_FOOD_MODULE } from "../../../../modules/cottage-food"
import { statementForSeller } from "../../../../modules/cottage-food/rules"
import type CottageFoodModuleService from "../../../../modules/cottage-food/service"
import { getSellerId } from "../../quests/_helpers"
import { platesOn, profileForResponse, sanitizeProfileInput } from "../_helpers"
import { sellerRuleView } from "../_rules"

type Profile = Awaited<ReturnType<CottageFoodModuleService["getProfileForSeller"]>>

/**
 * The answer both methods send. With FF_PLATES_V1 off it is `{ profile }`,
 * as it always was. With it on it adds the seller's state as FBM reads it
 * (`jurisdiction`: code, name, coverage) and the statement on file for it, if
 * any (`statement`: reviewed, or a draft marked as one, which the seller may
 * copy into their own wording; a draft is never printed for them).
 */
async function answer(req: MedusaRequest, profile: Profile) {
  const rules = await sellerRuleView(req.scope, async () => profile)
  if (!rules) return { profile: profileForResponse(profile) }
  return {
    profile: profileForResponse(profile),
    jurisdiction: rules.jurisdiction,
    statement: statementForSeller(rules, null, profile?.label_disclosure_text ?? null),
  }
}

/**
 * GET /vendor/cottage-food/profile
 * The seller's self-declared cottage-food profile, or `{ profile: null }` if
 * they haven't set one up. Absence is a normal state, not an error — the
 * module is opt-in.
 */
export const GET = async (req: MedusaRequest, res: MedusaResponse) => {
  const sellerId = await getSellerId(req)
  if (!sellerId) return res.status(401).json({ message: "Unauthorized" })

  const service = req.scope.resolve<CottageFoodModuleService>(COTTAGE_FOOD_MODULE)
  const profile = await service.getProfileForSeller(sellerId)

  res.json(await answer(req, profile))
}

/**
 * POST /vendor/cottage-food/profile
 * Create or update the profile. Every field is optional: a seller can save a
 * profile with nothing declared and fill it in over time, and clearing a limit
 * (sending explicit null) is how they stop tracking it.
 *
 * Nothing here is validated against a legal standard: the seller's own
 * declarations are recorded as given, and no rule refuses a save (Plates
 * pilot: rules are information only).
 *
 * `jurisdiction_code` is not read from the body: the module service derives it
 * from `state_code` on the write, and a state that does not read as one saves
 * with a null code like any other profile. A blank timezone is dropped rather
 * than failing the save; with FF_PLATES_V1 on, so is one `Intl` cannot read,
 * and the Phase 6 fields (`registration_id`, `label_identity`,
 * `show_registration_id_publicly`) are read.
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

  res.json(await answer(req, profile))
}

/** PATCH behaves identically to POST — the route is an upsert either way. */
export const PATCH = POST
