import type { MedusaRequest } from "@medusajs/framework/http"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import {
  SELLER_INVENTORY_ITEM_ENTRY_POINT,
  SELLER_PRODUCT_ENTRY_POINT,
  linkedToStore,
  type QueryGraph,
} from "../../inventory-items/_ownership"

/**
 * A POS sale rings up only the store's own variants, and moves only the
 * store's own stock.
 *
 * `createPosOrderStep` looks each `variant_id` up by id alone, and
 * `adjustPosInventoryStep` decrements the variant's inventory item at that
 * item's first level's location. Measured on Postgres (FF_POS_V1 on, internal
 * plan): a store's POS order naming another store's variant answered 201 and
 * the other store's level went from 50 to 43; the review measured the same
 * for the store's own variant made to require another store's item.
 *
 * The rule, checked before the workflow writes anything: every variant named
 * exists, belongs to a product linked to the caller's store (Mercur's
 * `seller_product`), and every inventory item it requires is linked to the
 * caller's store (`seller_inventory_item`). A variant that does not exist is
 * refused like another store's. Lines with a title and no variant are not
 * looked at (they move no stock). The amounts and the order's own links are
 * not this check's business.
 */

const idsOf = (rows: Array<Record<string, unknown>>, field: string): string[] => [
  ...new Set(rows.map((row) => row[field]).filter((id): id is string => typeof id === "string" && id.length > 0)),
]

/** True when every variant is the store's, and so is every inventory item each requires. */
export async function storeOwnsVariants(req: MedusaRequest, sellerId: string, variantIds: string[]): Promise<boolean> {
  const wanted = [...new Set(variantIds)]
  if (!wanted.length) return true
  const query = req.scope.resolve<QueryGraph>(ContainerRegistrationKeys.QUERY)

  const { data: variants } = await query.graph({
    entity: "product_variant",
    fields: ["id", "product_id"],
    filters: { id: wanted },
  })
  const productOf = new Map<string, string>()
  for (const v of variants ?? []) {
    if (typeof v.id === "string" && typeof v.product_id === "string") productOf.set(v.id, v.product_id)
  }
  if (!wanted.every((id) => productOf.has(id))) return false

  const products = [...new Set(productOf.values())]
  const ownedProducts = await linkedToStore(query, SELLER_PRODUCT_ENTRY_POINT, "product_id", sellerId, products)
  if (!products.every((id) => ownedProducts.has(id))) return false

  const { data: requirements } = await query.graph({
    entity: "product_variant_inventory_item",
    fields: ["variant_id", "inventory_item_id"],
    filters: { variant_id: wanted },
  })
  const items = idsOf(requirements ?? [], "inventory_item_id")
  const ownedItems = await linkedToStore(query, SELLER_INVENTORY_ITEM_ENTRY_POINT, "inventory_item_id", sellerId, items)
  return items.every((id) => ownedItems.has(id))
}
