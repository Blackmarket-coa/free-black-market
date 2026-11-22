import type { MedusaResponse } from "@medusajs/framework/http"
import { PORTAL_BUILD_MODULE } from "../../../../modules/portal-build"
import type PortalBuildModuleService from "../../../../modules/portal-build/service"
import { LOGIN_UNLINKED, type PortalRequest } from "../_middlewares"
import { portalBuildBody, portalBuildBodyFor } from "../_build-body"
import { parseSaveDraftBody } from "../validators"

/**
 * GET /store/portal/build and PUT /store/portal/build
 * (docs/contracts/unified-portal-v1.md §4, §5).
 *
 * The caller's own build only: the customer is the token's actor, and no id
 * is read from the path or the body. Behind FF_UNIFIED_PORTAL_V1, a customer
 * bearer and the live-login check (`../_middlewares.ts`).
 *
 * PUT replaces the whole draft if it is still at `base_revision`; once the
 * customer record carries the account deletion's marker the service refuses
 * it (`account_closed`) and this answers 401 `login_unlinked`. A refused
 * save is answered here, not thrown: Medusa's error handler rewrites the
 * message and code of every CONFLICT (`@medusajs/framework` error-handler.js),
 * which would erase which 409 this is. Nothing here logs a body.
 */

export const REVISION_CONFLICT_MESSAGE =
  "Your build changed since you last loaded it, perhaps on another device. Load it again."

const customerOf = (req: PortalRequest): string | undefined =>
  req.portal_login ? req.auth_context?.actor_id : undefined

export const GET = async (req: PortalRequest, res: MedusaResponse) => {
  const customerId = customerOf(req)
  if (!customerId) return res.status(401).json(LOGIN_UNLINKED)
  const service = req.scope.resolve<PortalBuildModuleService>(PORTAL_BUILD_MODULE)
  const { build, applied } = await service.retrieveForCustomer(customerId)
  return res.json({ build: portalBuildBody(build, applied) })
}

export const PUT = async (req: PortalRequest, res: MedusaResponse) => {
  const customerId = customerOf(req)
  if (!customerId) return res.status(401).json(LOGIN_UNLINKED)
  const parsed = parseSaveDraftBody(req.body)
  if (!parsed.ok) return res.status(400).json({ type: "invalid_data", message: parsed.message })

  const service = req.scope.resolve<PortalBuildModuleService>(PORTAL_BUILD_MODULE)
  const saved = await service.saveDraft(customerId, parsed.value)
  // The customer record carries the account deletion's marker: the account is
  // gone, whatever the login still says (contract §1, the deletion window).
  if (!saved.ok && saved.reason === "account_closed") return res.status(401).json(LOGIN_UNLINKED)
  if (!saved.ok) {
    return res.status(409).json({
      type: "revision_conflict",
      message: REVISION_CONFLICT_MESSAGE,
      current_revision: saved.current_revision,
    })
  }
  return res.json({ build: await portalBuildBodyFor(service, customerId, saved.build) })
}
