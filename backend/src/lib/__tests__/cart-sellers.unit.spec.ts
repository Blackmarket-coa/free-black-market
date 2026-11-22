import { inactiveSellerLinesOf } from "../cart-sellers"

/**
 * SD-149 (6): which lines of a cart Mercur's `split-and-complete-cart` would
 * refuse for their seller (`validateCartSellersStep`: the `seller_product`
 * link of each line's product, and its seller's `store_status` other than
 * `ACTIVE`). The main checkout's middleware refuses those carts first and
 * releases the card hold (`api/middlewares/cart-completion-guards.ts`);
 * `integration-tests/http/storefront-checkout.spec.ts` runs it on Postgres.
 */

type Graph = { entity: string; fields: string[]; filters: Record<string, unknown> }

function queryWith(items: unknown[] | null, links: unknown[], opts: { cartThrows?: boolean; linksThrow?: boolean } = {}) {
  const reads: Graph[] = []
  const graph = jest.fn(async (q: Graph) => {
    reads.push(q)
    if (q.entity === "cart") {
      if (opts.cartThrows) throw new Error("cart read failed")
      return { data: items === null ? [] : [{ id: q.filters.id, items }] }
    }
    if (q.entity === "seller_product") {
      if (opts.linksThrow) throw new Error("link read failed")
      return { data: links }
    }
    throw new Error(`unexpected entity ${q.entity}`)
  })
  return { query: { graph }, reads }
}

const line = (id: string, productId: string | null, title: string | null = `Title ${id}`) => ({ id, title, product_title: title, product_id: productId })
const link = (productId: string, storeStatus: string | null) => ({ product_id: productId, seller: storeStatus === null ? null : { id: `sel_${productId}`, store_status: storeStatus } })

describe("inactiveSellerLinesOf", () => {
  it("reads the cart's lines, then the seller link of their products, as Mercur does", async () => {
    const t = queryWith([line("cali_1", "prod_a"), line("cali_2", "prod_a"), line("cali_3", "prod_b")], [link("prod_a", "ACTIVE"), link("prod_b", "ACTIVE")])
    expect(await inactiveSellerLinesOf(t.query, "cart_1")).toEqual([])
    expect(t.reads).toEqual([
      { entity: "cart", fields: ["id", "items.id", "items.title", "items.product_id", "items.product_title"], filters: { id: "cart_1" } },
      { entity: "seller_product", fields: ["product_id", "seller.id", "seller.store_status"], filters: { product_id: ["prod_a", "prod_b"] } },
    ])
  })

  it.each(["INACTIVE", "SUSPENDED"])("names every line whose product's seller is %s", async (status) => {
    const t = queryWith([line("cali_1", "prod_a"), line("cali_2", "prod_b"), line("cali_3", "prod_a")], [link("prod_a", status), link("prod_b", "ACTIVE")])
    expect(await inactiveSellerLinesOf(t.query, "cart_1")).toEqual([
      { id: "cali_1", title: "Title cali_1" },
      { id: "cali_3", title: "Title cali_3" },
    ])
  })

  it("a link whose seller cannot be read counts as not active: Mercur's own read of it throws", async () => {
    const t = queryWith([line("cali_1", "prod_a")], [link("prod_a", null)])
    expect(await inactiveSellerLinesOf(t.query, "cart_1")).toEqual([{ id: "cali_1", title: "Title cali_1" }])
  })

  it("a product with no seller link is not Mercur's to refuse", async () => {
    const t = queryWith([line("cali_1", "prod_a")], [])
    expect(await inactiveSellerLinesOf(t.query, "cart_1")).toEqual([])
  })

  it("reads no links for a cart that does not exist, has no lines, or whose lines name no product", async () => {
    for (const items of [null, [], [line("cali_1", null)]]) {
      const t = queryWith(items, [link("prod_a", "INACTIVE")])
      expect(await inactiveSellerLinesOf(t.query, "cart_1")).toEqual([])
      expect(t.reads.map((r) => r.entity)).toEqual(["cart"])
    }
  })

  it("a line with no title is named with none", async () => {
    const t = queryWith([line("cali_1", "prod_a", null)], [link("prod_a", "INACTIVE")])
    expect(await inactiveSellerLinesOf(t.query, "cart_1")).toEqual([{ id: "cali_1", title: null }])
  })

  it("throws when either read fails, for the caller to fail closed", async () => {
    await expect(inactiveSellerLinesOf(queryWith([], [], { cartThrows: true }).query, "cart_1")).rejects.toThrow("cart read failed")
    await expect(inactiveSellerLinesOf(queryWith([line("cali_1", "prod_a")], [], { linksThrow: true }).query, "cart_1")).rejects.toThrow("link read failed")
  })
})
