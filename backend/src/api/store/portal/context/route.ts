import type { MedusaResponse } from "@medusajs/framework/http"
import { buildPortalContext } from "../../../../shared/portal-context"
import { LOGIN_UNLINKED, type PortalRequest } from "../_middlewares"

/**
 * GET /store/portal/context (docs/contracts/unified-portal-v1.md §3)
 *
 * Facts about the signed-in login, read live: its email-and-password address,
 * the store it acts for and how (SD-144's rule, `shared/linked-store.ts`), its
 * newest seller application, and its build summary. Behind
 * FF_UNIFIED_PORTAL_V1, a customer bearer and the live-login check
 * (`../_middlewares.ts`), which hands this route the identity it read.
 */
export const GET = async (req: PortalRequest, res: MedusaResponse) => {
  const login = req.portal_login
  const customerId = req.auth_context?.actor_id
  // The live-login check sets both; without it this route is not reachable as
  // registered, and answers as that check would rather than guess.
  if (!login || !customerId) {
    return res.status(401).json(LOGIN_UNLINKED)
  }
  return res.json(await buildPortalContext(req.scope, { customerId, login }))
}
