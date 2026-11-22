import type { MedusaRequest } from "@medusajs/framework/http"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import {
  SELLER_INVENTORY_ITEM_ENTRY_POINT,
  SELLER_PRODUCT_ENTRY_POINT,
  linkedToStore,
  type QueryGraph,
} from "../../inventory-items/_ownership"

/**
 * A POS sale rings up only the store's own products and variants, and moves
 * only the store's own stock.
 *
 * `createPosOrderStep` looks each `variant_id` up by id alone, and
 * `adjustPosInventoryStep` decrements the variant's inventory item at that
 * item's first level's location. Measured on Postgres (FF_POS_V1 on, internal
 * plan): a store's POS order naming another store's variant answered 201 and
 * the other store's level went from 50 to 43; the review measured the same
 * for the store's own variant made to require another store's item.
 *
 * A line's `product_id` is the client's too, on a title line and on a
 * variant line alike (the step keeps `item.product_id ?? variant.product_id`),
 * and the `order.placed` subscribers act on it. Measured (review): a title
 * line naming another store's one-of-a-kind product answered 201 and
 * `unique-inventory-sold` retired that product (draft,
 * `unique_inventory_sold: true`); a title line naming another store's product
 * with an entitlement rule, and a customer the caller chose, gave that
 * customer an active entitlement to it; the store's own variant line carrying
 * another store's `product_id` was stored with that product. By reading, the
 * same line also counts against the other store's cottage-food sales meter
 * and earns its grower karma, both keyed by the line's product.
 *
 * The rule, checked before the workflow writes anything:
 *   - every variant named exists, belongs to a product linked to the caller's
 *     store (Mercur's `seller_product`), and every inventory item it requires
 *     is linked to the caller's store (`seller_inventory_item`);
 *   - every `product_id` named, on any line, is linked to the caller's store;
 *   - on a variant line the client's `product_id` is then dropped, so the line
 *     takes its variant's product ({@link linesForWorkflow}): a variant line
 *     never names a product other than its own.
 * A variant or product that does not exist is refused like another store's.
 * The amounts, the customer the caller names, and the order's own links are
 * not this check's business (see the row's open items).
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

/** The products the lines name by `product_id`, on title and variant lines alike. */
export function productsNamed(lines: Array<{ product_id?: string | null }>): string[] {
  return [...new Set(lines.map((l) => l.product_id).filter((id): id is string => typeof id === "string" && id.length > 0))]
}

/** True when every product is linked to the store. */
export async function storeOwnsProducts(req: MedusaRequest, sellerId: string, productIds: string[]): Promise<boolean> {
  const wanted = [...new Set(productIds)]
  if (!wanted.length) return true
  const query = req.scope.resolve<QueryGraph>(ContainerRegistrationKeys.QUERY)
  const owned = await linkedToStore(query, SELLER_PRODUCT_ENTRY_POINT, "product_id", sellerId, wanted)
  return wanted.every((id) => owned.has(id))
}

/**
 * The lines as the workflow gets them: a variant line without the client's
 * `product_id`, so the step takes the variant's own product.
 */
export function linesForWorkflow<T extends { variant_id?: string; product_id?: string }>(lines: T[]): T[] {
  return lines.map((line) => {
    if (!line.variant_id) return line
    const { product_id, ...rest } = line
    void product_id
    return rest as T
  })
}
