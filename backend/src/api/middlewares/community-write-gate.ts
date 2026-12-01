import type { authenticate, MedusaNextFunction, MedusaRequest, MedusaResponse } from "@medusajs/framework/http"

/**
 * Requests under a community-write prefix (`COMMUNITY_WRITE_PREFIXES` in
 * `api/middlewares.ts`) that are reads in POST's clothing, and so are not
 * held to the gate's login. Each is matched by method and by its whole path,
 * as Express routes it: case-insensitively, with or without a trailing slash,
 * and nothing under it.
 *
 * `POST /store/delivery-zones/check`: the delivery step's eligibility check.
 * The storefront calls it from the buyer's browser, signed in or not, while
 * the buyer picks between delivery and pickup
 * (`CartShippingMethodsSection.tsx`), so behind the gate every guest got 401
 * and was told delivery could not be verified (measured on Postgres: 401 with
 * the publishable key and no login). It writes nothing: the handler parses
 * the coordinates, lists the active zones (`listDeliveryZones`, the service
 * factory's read) and answers what matched. POST only because it takes a
 * body. Its other gate, Medusa's publishable key on every `/store` route,
 * stays. The writes beside it under the same prefix (`POST
 * /store/delivery-zones`, `PUT` and `DELETE /store/delivery-zones/:id`) are
 * not exempt; and `/store/delivery-zones/check` is a route of its own, which
 * Medusa's sorter puts ahead of `/store/delivery-zones/:id` (static before
 * params), so the path never reaches the `:id` handlers.
 */
export const COMMUNITY_WRITE_GATE_EXEMPT_READS: ReadonlyArray<{ method: string; path: RegExp }> = [
  { method: "POST", path: /^\/store\/delivery-zones\/check\/?$/i },
]

/**
 * The full path the request was routed on. The gate is registered on the
 * application with `app[method](matcher)` (method-scoped matchers), where
 * `req.path` is already the whole path; `baseUrl` keeps it whole should the
 * stack ever be mounted under a prefix.
 */
const routedPath = (req: MedusaRequest): string => `${req.baseUrl ?? ""}${req.path ?? ""}`

export function isCommunityWriteGateExemptRead(req: MedusaRequest): boolean {
  const method = String(req.method ?? "").toUpperCase()
  const path = routedPath(req)
  return COMMUNITY_WRITE_GATE_EXEMPT_READS.some((read) => read.method === method && read.path.test(path))
}

/**
 * The community-write gate (`authenticate` for the community-write actors),
 * except for the reads above, which go on with whatever auth context the
 * framework's own optional `/store` customer authentication gave them.
 */
export function exceptCommunityReads(gate: ReturnType<typeof authenticate>) {
  return function communityWriteGate(req: MedusaRequest, res: MedusaResponse, next: MedusaNextFunction) {
    if (isCommunityWriteGateExemptRead(req)) return next()
    return gate(req, res, next)
  }
}
