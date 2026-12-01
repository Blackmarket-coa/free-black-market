import type { MiddlewareRoute } from "@medusajs/framework/http"
import { refuseForeignLocation } from "../inventory-items/_ownership"

/**
 * `DELETE /vendor/stock-locations/:id` takes only the caller's store's
 * location, spread into `src/api/middlewares.ts`.
 *
 * Mercur's stock-location middlewares check the location on GET and POST
 * `/:id` and on the three POST sub-routes (fulfillment-sets, sales-channels,
 * fulfillment-providers; each measured 403 for another store's location), and
 * declare nothing for DELETE. Measured on Postgres: another store deleted a
 * location with 200; the location and its owner's seller link were
 * soft-deleted, the owner's level of 50 there was stranded, the owner's
 * location list came back empty and its own stock writes there were then
 * refused. A location id that names nothing also answered 200. Both now get
 * `forbidden()` (see `inventory-items/_ownership.ts`): the location must be
 * linked to the caller's store by `seller_stock_location`.
 */
export const vendorStockLocationOwnershipMiddlewareRoutes: MiddlewareRoute[] = [
  {
    matcher: "/vendor/stock-locations/:id",
    method: "DELETE",
    middlewares: [refuseForeignLocation],
  },
]
