import type { MiddlewareRoute } from "@medusajs/framework/http"
import {
  refuseForeignBatchLevels,
  refuseForeignItem,
  refuseForeignItemBatchLevels,
  refuseForeignLevel,
  refuseForeignLevelCreate,
} from "./_ownership"

/**
 * The store-ownership guard on Mercur's vendor inventory writes (levels, and
 * the item itself), spread into `src/api/middlewares.ts` (see `_ownership.ts`).
 *
 * The matchers and methods are Mercur's own route paths, so Express matches
 * these exactly where it matches Mercur's handlers, and runs them after the
 * root's `/vendor/**` gate (method-less middlewares are registered first) and
 * before the handler on the same path. On `/vendor/inventory-items/:id/location-levels/batch`
 * the `:location_id` entry below also matches, after Mercur's batch handler
 * has answered, so it is never reached there.
 */
export const vendorInventoryOwnershipMiddlewareRoutes: MiddlewareRoute[] = [
  {
    matcher: "/vendor/inventory-items/location-levels/batch",
    method: "POST",
    middlewares: [refuseForeignBatchLevels],
  },
  {
    matcher: "/vendor/inventory-items/:id/location-levels/batch",
    method: "POST",
    middlewares: [refuseForeignItemBatchLevels],
  },
  {
    matcher: "/vendor/inventory-items/:id/location-levels",
    method: "POST",
    middlewares: [refuseForeignLevelCreate],
  },
  {
    matcher: "/vendor/inventory-items/:id/location-levels/:location_id",
    method: ["POST", "DELETE"],
    middlewares: [refuseForeignLevel],
  },
  {
    // After Mercur's own check, which lets an item with no live seller link through.
    matcher: "/vendor/inventory-items/:id",
    method: ["POST", "DELETE"],
    middlewares: [refuseForeignItem],
  },
]
