import { authenticate } from "@medusajs/framework/http"
import type {
  AuthenticatedMedusaRequest,
  MedusaNextFunction,
  MedusaRequest,
  MedusaResponse,
  MiddlewareRoute,
} from "@medusajs/framework/http"
import { Modules } from "@medusajs/framework/utils"
import { requireFeatureFlagMiddleware } from "../../../shared/runtime-module-gates"
import { storePortalApplyRateLimiter, storePortalRateLimiter } from "../../../shared/rate-limiter"
import type { PortalLogin } from "../../../shared/portal-context"

/**
 * The unified member portal's routes (docs/contracts/unified-portal-v1.md §1),
 * spread into `src/api/middlewares.ts`: Medusa's MiddlewareFileLoader reads
 * only the root file, and `__tests__/nested-middlewares.unit.spec.ts` fails on
 * a nested file the root does not import.
 *
 * Order, all in ONE method-less entry so this array decides it, not the route
 * sorter, and so it runs before every verb-specific limiter (the sorter emits
 * method-less entries first):
 *
 * 1. FF_UNIFIED_PORTAL_V1. Off, anyone gets the same 404 `feature_disabled`,
 *    signed in or not, before anything is authenticated or counted.
 * 2. A customer bearer. Bearer only: the storefront calls these routes from
 *    its Next server with the `_medusa_jwt` value and never makes a session.
 *    Missing, invalid, expired, another actor type's, or an unregistered
 *    customer's token: Medusa's own 401 `{ message: "Unauthorized" }`.
 * 3. The live login (`requireLivePortalLogin`): the token's auth identity must
 *    still exist and still link this customer, or 401 `login_unlinked`.
 *    Medusa verifies only the JWT, which outlives an account deletion by up to
 *    a day; without this a deleted account's token could write a build row
 *    after the erasure removed it.
 *
 * Then the limiters, per actor and path: 120 a minute on the context and the
 * build, 10 a minute on apply. A request refused above spends none of them.
 * `__tests__/nested-middleware-auth.unit.spec.ts` pins all of it through
 * Medusa's own loader and sorter.
 */

/** What `requireLivePortalLogin` answers for a token whose login no longer links its customer. */
export const LOGIN_UNLINKED = {
  type: "unauthorized",
  code: "login_unlinked",
  message: "This sign-in no longer opens a shopper account. Sign in again.",
} as const

/** A portal request after the live-login check: the identity it read rides along. */
export type PortalRequest = AuthenticatedMedusaRequest & { portal_login?: PortalLogin }

/**
 * The token's auth identity, read live: it must exist and its
 * `app_metadata.customer_id` must be the token's actor. The identity is kept
 * on the request (`portal_login`) so the context route does not read it again,
 * and so it reads the link approval may have added after the token was minted
 * rather than the token's stale claims.
 */
export async function requireLivePortalLogin(
  req: MedusaRequest,
  res: MedusaResponse,
  next: MedusaNextFunction
) {
  const ctx = (req as AuthenticatedMedusaRequest).auth_context
  const actorId = ctx?.actor_id
  const authIdentityId = ctx?.auth_identity_id
  if (!actorId || !authIdentityId) {
    return res.status(401).json(LOGIN_UNLINKED)
  }
  const [identity] = await req.scope
    .resolve(Modules.AUTH)
    .listAuthIdentities({ id: [authIdentityId] }, { relations: ["provider_identities"] })
  const appMetadata = (identity?.app_metadata ?? null) as Record<string, unknown> | null
  if (!identity || appMetadata?.customer_id !== actorId) {
    return res.status(401).json(LOGIN_UNLINKED)
  }
  ;(req as PortalRequest).portal_login = {
    id: identity.id,
    app_metadata: appMetadata,
    provider_identity_ids: (identity.provider_identities ?? []).map((p: { id: string }) => p.id),
  }
  return next()
}

export const storePortalMiddlewareRoutes: MiddlewareRoute[] = [
  {
    // Method-less, so express mounts it with `app.use`: a prefix match over
    // /store/portal/context, /store/portal/build and /store/portal/build/apply.
    matcher: "/store/portal",
    middlewares: [
      requireFeatureFlagMiddleware("UNIFIED_PORTAL_V1"),
      authenticate("customer", "bearer"),
      requireLivePortalLogin,
    ],
  },
  { matcher: "/store/portal/context", method: "GET", middlewares: [storePortalRateLimiter] },
  { matcher: "/store/portal/build", method: "GET", middlewares: [storePortalRateLimiter] },
  { matcher: "/store/portal/build", method: "PUT", middlewares: [storePortalRateLimiter] },
  { matcher: "/store/portal/build/apply", method: "POST", middlewares: [storePortalApplyRateLimiter] },
]
