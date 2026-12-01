import type { MiddlewareRoute } from "@medusajs/framework/http"
import { refuseForeignReservationLineItem } from "./_ownership"

/**
 * `POST /vendor/reservations` names only the caller's store's order line
 * item, spread into `src/api/middlewares.ts` (see `_ownership.ts`). Runs after
 * Mercur's own middlewares on the route, which check the item and location.
 */
export const vendorReservationOwnershipMiddlewareRoutes: MiddlewareRoute[] = [
  {
    matcher: "/vendor/reservations",
    method: "POST",
    middlewares: [refuseForeignReservationLineItem],
  },
]
