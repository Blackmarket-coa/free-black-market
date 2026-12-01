import { StoreStatus } from "@mercurjs/framework"

type QueryLike = {
  graph: (args: { entity: string; fields: string[]; filters: Record<string, unknown> }) => Promise<{ data: unknown[] }>
}

/** A cart line whose product's seller is not active, as far as the buyer is told about it (`title` null when the line has none). */
export type InactiveSellerLine = { id: string; title: string | null }

/**
 * The cart's lines whose product belongs to a seller that is not active, by
 * the test Mercur's `split-and-complete-cart` makes before it creates
 * anything (`validateCartSellersStep`, `@mercurjs/b2c-core` 1.5.0): the
 * `seller_product` link of each line's product, and its seller's
 * `store_status` other than `ACTIVE`. Mercur refuses every such cart with 500
 * `unexpected_state` ("Some products in the cart belong to inactive
 * sellers"), so the main checkout's middleware refuses it first
 * (`api/middlewares/cart-completion-guards.ts`).
 *
 * A link whose seller cannot be read counts as not active: Mercur's own read
 * of it throws, so that cart could not complete either. A line whose product
 * has no seller link is not Mercur's to refuse and is not listed. Empty for a
 * cart that does not exist or has no lines. Throws when a read fails; the
 * caller fails closed.
 */
export async function inactiveSellerLinesOf(query: QueryLike, cartId: string): Promise<InactiveSellerLine[]> {
  const { data } = await query.graph({
    entity: "cart",
    fields: ["id", "items.id", "items.title", "items.product_id", "items.product_title"],
    filters: { id: cartId },
  })
  const items = ((data[0] as { items?: unknown[] | null } | undefined)?.items ?? []) as Array<{
    id?: unknown
    title?: unknown
    product_id?: unknown
    product_title?: unknown
  } | null>
  const productIds = [...new Set(items.map((item) => item?.product_id).filter((id): id is string => typeof id === "string" && id.length > 0))]
  if (!productIds.length) return []

  const { data: links } = await query.graph({
    entity: "seller_product",
    fields: ["product_id", "seller.id", "seller.store_status"],
    filters: { product_id: productIds },
  })
  const inactive = new Set(
    (links as Array<{ product_id?: unknown; seller?: { store_status?: unknown } | null } | null>)
      .filter((link) => typeof link?.product_id === "string" && link.seller?.store_status !== StoreStatus.ACTIVE)
      .map((link) => link?.product_id as string)
  )
  return items
    .filter((item): item is NonNullable<typeof item> => !!item && typeof item.product_id === "string" && inactive.has(item.product_id))
    .map((item) => ({
      id: typeof item.id === "string" ? item.id : "?",
      title: [item.product_title, item.title].find((t): t is string => typeof t === "string" && t.trim().length > 0)?.trim() ?? null,
    }))
}
