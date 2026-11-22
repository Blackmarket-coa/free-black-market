import fs from "fs"
import path from "path"
import type { MedusaNextFunction, MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import {
  SELLER_INVENTORY_ITEM_ENTRY_POINT,
  SELLER_PRODUCT_ENTRY_POINT,
} from "../inventory-items/_ownership"
import { linesForWorkflow, productsNamed, storeOwnsProducts, storeOwnsVariants } from "../pos/orders/_ownership"
import { POST as posOrder } from "../pos/orders/route"
import { vendorReservationOwnershipMiddlewareRoutes } from "../reservations/_middlewares"
import {
  SELLER_ORDER_ENTRY_POINT,
  lineItemNamed,
  refuseForeignReservationLineItem,
} from "../reservations/_ownership"

/**
 * The POS variant check and the reservation line-item guard, against an
 * in-memory query that answers only under Medusa's real QUERY key. The
 * Postgres proof is integration-tests/http/vendor-inventory-ownership.spec.ts.
 */

type Row = Record<string, unknown>
const STORE = "sel_P"
const OTHER = "sel_F"

const tables: Record<string, Row[]> = {
  product_variant: [
    { id: "variant_p", product_id: "prod_p" },
    { id: "variant_p_foreign_item", product_id: "prod_p" },
    { id: "variant_f", product_id: "prod_f" },
    { id: "variant_f_untracked", product_id: "prod_f" },
  ],
  [SELLER_PRODUCT_ENTRY_POINT]: [
    { seller_id: STORE, product_id: "prod_p" },
    { seller_id: OTHER, product_id: "prod_f" },
  ],
  product_variant_inventory_item: [
    { variant_id: "variant_p", inventory_item_id: "iitem_p" },
    { variant_id: "variant_p_foreign_item", inventory_item_id: "iitem_f" },
    { variant_id: "variant_f", inventory_item_id: "iitem_f" },
  ],
  [SELLER_INVENTORY_ITEM_ENTRY_POINT]: [
    { seller_id: STORE, inventory_item_id: "iitem_p" },
    { seller_id: OTHER, inventory_item_id: "iitem_f" },
  ],
  order_item: [
    { order_id: "order_p", item_id: "ordli_p" },
    { order_id: "order_f", item_id: "ordli_f" },
  ],
  [SELLER_ORDER_ENTRY_POINT]: [
    { seller_id: STORE, order_id: "order_p" },
    { seller_id: OTHER, order_id: "order_f" },
  ],
}

function scope() {
  const graph = jest.fn(async ({ entity, filters }: { entity: string; fields: string[]; filters: Record<string, unknown> }) => {
    const table = tables[entity]
    if (!table) throw new Error(`unknown entity ${entity}`)
    return {
      data: table.filter((row) =>
        Object.entries(filters).every(([field, wanted]) => (Array.isArray(wanted) ? wanted.includes(row[field]) : row[field] === wanted))
      ),
    }
  })
  const resolve = jest.fn((key: string) => {
    if (key !== ContainerRegistrationKeys.QUERY) throw new Error(`unexpected resolve(${key})`)
    return { graph }
  })
  return { graph, resolve }
}

function request(body: unknown) {
  const s = scope()
  const req = { scope: { resolve: s.resolve }, body, params: {}, _seller_id: STORE, _sellerContextResolved: true, auth_context: { actor_id: STORE } } as unknown as MedusaRequest
  const json = jest.fn()
  const status = jest.fn(() => ({ json }))
  const res = { status } as unknown as MedusaResponse
  const next = jest.fn() as unknown as MedusaNextFunction
  return { req, res, next, status, json, graph: s.graph }
}

describe("a POS sale's variants", () => {
  it.each([
    ["the store's own variant and item", ["variant_p"], true],
    ["no variant at all (title lines)", [], true],
    ["another store's variant", ["variant_f"], false],
    ["another store's variant that requires no item", ["variant_f_untracked"], false],
    ["the store's variant made to require another store's item", ["variant_p_foreign_item"], false],
    ["a variant that does not exist", ["variant_none"], false],
    ["the store's own and another's together", ["variant_p", "variant_f"], false],
  ] as const)("%s", async (_label, variants, owned) => {
    const h = request(undefined)
    expect(await storeOwnsVariants(h.req, STORE, [...variants])).toBe(owned)
  })
})

describe("a POS sale's product ids", () => {
  it("names the product_id of every line, title and variant alike", () => {
    expect(productsNamed([{ product_id: "prod_a" }, {}, { product_id: "prod_a" }, { product_id: null }, { product_id: "prod_b" }])).toEqual(["prod_a", "prod_b"])
  })

  it.each([
    ["the store's own product", ["prod_p"], true],
    ["none", [], true],
    ["another store's product", ["prod_f"], false],
    ["a product that does not exist", ["prod_none"], false],
    ["the store's own and another's together", ["prod_p", "prod_f"], false],
  ] as const)("%s", async (_label, products, owned) => {
    const h = request(undefined)
    expect(await storeOwnsProducts(h.req, STORE, [...products])).toBe(owned)
  })

  it("drops a variant line's product_id, so the step takes its variant's, and keeps a title line's", () => {
    expect(
      linesForWorkflow([
        { variant_id: "variant_p", product_id: "prod_other", quantity: 1, unit_price: 3 },
        { title: "Jam", product_id: "prod_p", quantity: 1, unit_price: 2 },
      ])
    ).toEqual([
      { variant_id: "variant_p", quantity: 1, unit_price: 3 },
      { title: "Jam", product_id: "prod_p", quantity: 1, unit_price: 2 },
    ])
  })
})

describe("the POS route", () => {
  it("answers forbidden() for another store's variant, before the workflow", async () => {
    const h = request({ items: [{ variant_id: "variant_f_untracked", quantity: 1, unit_price: 1 }] })
    let statusCode = 0
    let body: unknown
    const res = {
      status: (code: number) => {
        statusCode = code
        return { json: (payload: unknown) => (body = payload) }
      },
    } as unknown as MedusaResponse
    await posOrder(h.req, res)
    expect({ statusCode, body }).toEqual({ statusCode: 403, body: { message: "You do not have access to this record.", type: "not_allowed" } })
  })

  it.each([
    ["a title line naming another store's product", { title: "Gift", product_id: "prod_f", quantity: 1, unit_price: 0 }],
    ["the store's own variant line carrying another store's product_id", { variant_id: "variant_p", product_id: "prod_f", quantity: 1, unit_price: 3 }],
  ])("answers forbidden() for %s, before the workflow", async (_label, line) => {
    const h = request({ items: [line] })
    let statusCode = 0
    const res = {
      status: (code: number) => {
        statusCode = code
        return { json: () => undefined }
      },
    } as unknown as MedusaResponse
    await posOrder(h.req, res)
    expect(statusCode).toBe(403)
  })
})

describe("a reservation's line item", () => {
  it("reads one id, or none", () => {
    expect(lineItemNamed({ line_item_id: "ordli_p", location_id: "sloc_p" })).toBe("ordli_p")
    expect(lineItemNamed({ line_item_id: null })).toBeNull()
    expect(lineItemNamed({})).toBeNull()
    expect(lineItemNamed({ line_item_id: ["ordli_p", "ordli_f"] })).toBeUndefined()
    expect(lineItemNamed({ line_item_id: "" })).toBeUndefined()
  })

  it("lets a reservation with no line item through without a lookup, and the store's own line item", async () => {
    const none = request({ inventory_item_id: "iitem_p", location_id: "sloc_p", quantity: 1 })
    await refuseForeignReservationLineItem(none.req, none.res, none.next)
    expect(none.next).toHaveBeenCalledTimes(1)
    expect(none.graph).not.toHaveBeenCalled()
    const own = request({ line_item_id: "ordli_p" })
    await refuseForeignReservationLineItem(own.req, own.res, own.next)
    expect(own.next).toHaveBeenCalledTimes(1)
  })

  it.each([
    ["another store's line item", "ordli_f"],
    ["a line item that does not exist", "ordli_none"],
  ])("refuses %s with forbidden()", async (_label, lineItemId) => {
    const h = request({ line_item_id: lineItemId })
    await refuseForeignReservationLineItem(h.req, h.res, h.next)
    expect(h.status).toHaveBeenCalledWith(403)
    expect(h.json).toHaveBeenCalledWith({ message: "You do not have access to this record.", type: "not_allowed" })
    expect(h.next).not.toHaveBeenCalled()
  })

  it("answers 400 for a line item that is not one id", async () => {
    const h = request({ line_item_id: ["ordli_p"] })
    await refuseForeignReservationLineItem(h.req, h.res, h.next)
    expect(h.status).toHaveBeenCalledWith(400)
    expect(h.graph).not.toHaveBeenCalled()
  })

  it("is registered on Mercur's own reservation create route", () => {
    expect(vendorReservationOwnershipMiddlewareRoutes.map((r) => `${String(r.method)} ${r.matcher}`)).toEqual(["POST /vendor/reservations"])
    const routeFile = path.join(path.dirname(require.resolve("@mercurjs/b2c-core/package.json")), ".medusa", "server", "src", "api", "vendor", "reservations", "route.js")
    expect(fs.readFileSync(routeFile, "utf8")).toContain("exports.POST = POST;")
  })
})
