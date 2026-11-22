import fs from "fs"
import path from "path"
import type { MedusaNextFunction, MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { vendorInventoryOwnershipMiddlewareRoutes } from "../_middlewares"
import { vendorStockLocationOwnershipMiddlewareRoutes } from "../../stock-locations/_middlewares"
import {
  SELLER_INVENTORY_ITEM_ENTRY_POINT,
  SELLER_STOCK_LOCATION_ENTRY_POINT,
  namedByBatch,
  namedByItem,
  namedByItemBatch,
  namedByLevel,
  namedByLevelCreate,
  namedByLocation,
  refuseForeignBatchLevels,
  refuseForeignItem,
  refuseForeignItemBatchLevels,
  refuseForeignLevel,
  refuseForeignLevelCreate,
  refuseForeignLocation,
} from "../_ownership"

/**
 * The guard on Mercur's vendor inventory-level writes, against an in-memory
 * query that answers only under Medusa's real QUERY key (a lookup under any
 * other key throws, so no case can pass by exercising a fallback). The
 * Postgres proof is integration-tests/http/vendor-inventory-ownership.spec.ts;
 * this pins the parsing and the decision, including the 400 for an id that is
 * not one string, which on the live routes Mercur's own validator answers
 * first.
 */

type Row = Record<string, unknown>

const STORE = "sel_P"
const OTHER = "sel_F"

const links: Record<string, Row[]> = {
  [SELLER_INVENTORY_ITEM_ENTRY_POINT]: [
    { seller_id: STORE, inventory_item_id: "iitem_p" },
    { seller_id: STORE, inventory_item_id: "iitem_p2" },
    { seller_id: OTHER, inventory_item_id: "iitem_f" },
  ],
  [SELLER_STOCK_LOCATION_ENTRY_POINT]: [
    { seller_id: STORE, stock_location_id: "sloc_p" },
    { seller_id: OTHER, stock_location_id: "sloc_f" },
  ],
  inventory_level: [
    { id: "ilev_p", inventory_item_id: "iitem_p", location_id: "sloc_p" },
    { id: "ilev_f", inventory_item_id: "iitem_f", location_id: "sloc_f" },
    // The store's item at the other store's location.
    { id: "ilev_mixed", inventory_item_id: "iitem_p", location_id: "sloc_f" },
  ],
}

function matches(row: Row, filters: Record<string, unknown>): boolean {
  return Object.entries(filters).every(([field, wanted]) =>
    Array.isArray(wanted) ? wanted.includes(row[field]) : row[field] === wanted
  )
}

function harness(body: unknown, params: Record<string, string> = {}, sellerId: string | null = STORE) {
  const graph = jest.fn(async ({ entity, filters }: { entity: string; fields: string[]; filters: Record<string, unknown> }) => {
    const table = links[entity]
    if (!table) throw new Error(`unknown entity ${entity}`)
    return { data: table.filter((row) => matches(row, filters)) }
  })
  const resolve = jest.fn((key: string) => {
    if (key !== ContainerRegistrationKeys.QUERY) throw new Error(`unexpected resolve(${key})`)
    return { graph }
  })
  const req = {
    scope: { resolve },
    body,
    params,
    _seller_id: sellerId ?? undefined,
    _sellerContextResolved: true,
    auth_context: { actor_id: sellerId ?? undefined },
  } as unknown as MedusaRequest
  const json = jest.fn()
  const status = jest.fn(() => ({ json }))
  const res = { status } as unknown as MedusaResponse
  const next = jest.fn() as unknown as MedusaNextFunction
  return { req, res, next, status, json, graph }
}

const FORBIDDEN = { message: "You do not have access to this record.", type: "not_allowed" }

describe("what each route's request names", () => {
  it("the top-level batch: create and update entries' items and locations, delete entries as levels", () => {
    expect(
      namedByBatch({
        create: [{ inventory_item_id: "iitem_a", location_id: "sloc_a", stocked_quantity: 1 }],
        update: [{ inventory_item_id: "iitem_b", location_id: "sloc_b" }],
        delete: ["ilev_c", "sloc_d"],
        force: true,
      })
    ).toEqual({ inventoryItemIds: ["iitem_a", "iitem_b"], locationIds: ["sloc_a", "sloc_b"], levelIds: ["ilev_c", "sloc_d"] })
    expect(namedByBatch({ create: [], update: [], delete: [] })).toEqual({ inventoryItemIds: [], locationIds: [], levelIds: [] })
  })

  it("the per-item batch: the path's item and each update's, sloc_ deletes as locations and the rest as levels", () => {
    expect(
      namedByItemBatch(
        { id: "iitem_path" },
        {
          create: [{ location_id: "sloc_a" }],
          update: [{ inventory_item_id: "iitem_body", location_id: "sloc_b" }],
          delete: ["sloc_c", "ilev_d", "other"],
        }
      )
    ).toEqual({ inventoryItemIds: ["iitem_path", "iitem_body"], locationIds: ["sloc_a", "sloc_b", "sloc_c"], levelIds: ["ilev_d", "other"] })
  })

  it("the single routes: the path's item, and the body's or the path's location", () => {
    expect(namedByLevelCreate({ id: "iitem_a" }, { location_id: "sloc_a", stocked_quantity: 2 })).toEqual({
      inventoryItemIds: ["iitem_a"],
      locationIds: ["sloc_a"],
      levelIds: [],
    })
    expect(namedByLevel({ id: "iitem_a", location_id: "sloc_a" })).toEqual({ inventoryItemIds: ["iitem_a"], locationIds: ["sloc_a"], levelIds: [] })
    expect(namedByItem({ id: "iitem_a" })).toEqual({ inventoryItemIds: ["iitem_a"], locationIds: [], levelIds: [] })
    expect(namedByLocation({ id: "sloc_a" })).toEqual({ inventoryItemIds: [], locationIds: ["sloc_a"], levelIds: [] })
  })

  it.each([
    ["an array item id", () => namedByBatch({ create: [{ inventory_item_id: ["iitem_a", "iitem_b"], location_id: "sloc_a" }] })],
    ["an operator object as a location", () => namedByBatch({ update: [{ inventory_item_id: "iitem_a", location_id: { $ne: null } }] })],
    ["an array delete entry", () => namedByBatch({ delete: [["ilev_a"]] })],
    ["an empty id", () => namedByBatch({ create: [{ inventory_item_id: "", location_id: "sloc_a" }] })],
    ["no body", () => namedByBatch(undefined)],
    ["null create", () => namedByBatch({ create: null })],
    ["an array location in a per-item create", () => namedByItemBatch({ id: "iitem_a" }, { create: [{ location_id: ["sloc_a", "sloc_b"] }] })],
    ["an object delete entry in a per-item batch", () => namedByItemBatch({ id: "iitem_a" }, { delete: [{ id: "ilev_a" }] })],
    ["an array location in a single create", () => namedByLevelCreate({ id: "iitem_a" }, { location_id: ["sloc_a"] })],
    ["a missing path location", () => namedByLevel({ id: "iitem_a" })],
    ["a missing item id", () => namedByItem({})],
    ["a missing location id", () => namedByLocation({})],
  ])("%s is not one id each", (_label, named) => {
    expect(named()).toBeNull()
  })
})

describe("the guard", () => {
  it("lets the store's own records through, with no answer of its own", async () => {
    const h = harness({
      create: [{ inventory_item_id: "iitem_p2", location_id: "sloc_p" }],
      update: [{ inventory_item_id: "iitem_p", location_id: "sloc_p" }],
      delete: ["ilev_p"],
    })
    await refuseForeignBatchLevels(h.req, h.res, h.next)
    expect(h.next).toHaveBeenCalledTimes(1)
    expect(h.status).not.toHaveBeenCalled()
  })

  it("lets an empty batch through without a lookup", async () => {
    const h = harness({ create: [], update: [], delete: [], force: true })
    await refuseForeignBatchLevels(h.req, h.res, h.next)
    expect(h.next).toHaveBeenCalledTimes(1)
    expect(h.graph).not.toHaveBeenCalled()
  })

  it.each([
    ["another store's item", { create: [{ inventory_item_id: "iitem_f", location_id: "sloc_p" }] }],
    ["another store's location", { create: [{ inventory_item_id: "iitem_p", location_id: "sloc_f" }] }],
    ["another store's level", { delete: ["ilev_f"] }],
    ["the store's item at another store's location, as a level", { delete: ["ilev_mixed"] }],
    ["a level that does not exist", { delete: ["ilev_none"] }],
    ["an item that does not exist", { update: [{ inventory_item_id: "iitem_none", location_id: "sloc_p" }] }],
    ["an own entry, then a foreign one", { create: [{ inventory_item_id: "iitem_p", location_id: "sloc_p" }, { inventory_item_id: "iitem_f", location_id: "sloc_p" }] }],
  ])("refuses %s with forbidden()", async (_label, body) => {
    const h = harness(body)
    await refuseForeignBatchLevels(h.req, h.res, h.next)
    expect(h.status).toHaveBeenCalledWith(403)
    expect(h.json).toHaveBeenCalledWith(FORBIDDEN)
    expect(h.next).not.toHaveBeenCalled()
  })

  it("refuses the per-item batch for another store's path item, or a delete of another store's location", async () => {
    for (const [params, body] of [
      [{ id: "iitem_f" }, { create: [{ location_id: "sloc_p" }] }],
      [{ id: "iitem_p" }, { delete: ["sloc_f"] }],
      [{ id: "iitem_p" }, { update: [{ inventory_item_id: "iitem_f", location_id: "sloc_p" }] }],
    ] as const) {
      const h = harness(body, params)
      await refuseForeignItemBatchLevels(h.req, h.res, h.next)
      expect({ params, status: h.status.mock.calls[0] }).toEqual({ params, status: [403] })
      expect(h.next).not.toHaveBeenCalled()
    }
    const own = harness({ create: [{ location_id: "sloc_p" }], delete: ["sloc_p", "ilev_p"] }, { id: "iitem_p" })
    await refuseForeignItemBatchLevels(own.req, own.res, own.next)
    expect(own.next).toHaveBeenCalledTimes(1)
  })

  it("refuses the single routes for another store's location or item", async () => {
    const create = harness({ location_id: "sloc_f" }, { id: "iitem_p" })
    await refuseForeignLevelCreate(create.req, create.res, create.next)
    expect(create.status).toHaveBeenCalledWith(403)
    const level = harness(undefined, { id: "iitem_f", location_id: "sloc_f" })
    await refuseForeignLevel(level.req, level.res, level.next)
    expect(level.status).toHaveBeenCalledWith(403)
    const own = harness(undefined, { id: "iitem_p", location_id: "sloc_p" })
    await refuseForeignLevel(own.req, own.res, own.next)
    expect(own.next).toHaveBeenCalledTimes(1)
  })

  it("refuses an item or a location write unless it is the store's, and lets the store's own through", async () => {
    for (const [guard, params, status] of [
      [refuseForeignItem, { id: "iitem_f" }, 403],
      // No live seller link: an unlinked item, or one whose link was dismissed (Query leaves the row out).
      [refuseForeignItem, { id: "iitem_unlinked" }, 403],
      [refuseForeignLocation, { id: "sloc_f" }, 403],
      [refuseForeignLocation, { id: "sloc_none" }, 403],
    ] as const) {
      const h = harness(undefined, params)
      await guard(h.req, h.res, h.next)
      expect({ params, status: h.status.mock.calls[0] }).toEqual({ params, status: [status] })
      expect(h.next).not.toHaveBeenCalled()
    }
    for (const [guard, params] of [
      [refuseForeignItem, { id: "iitem_p" }],
      [refuseForeignLocation, { id: "sloc_p" }],
    ] as const) {
      const h = harness(undefined, params)
      await guard(h.req, h.res, h.next)
      expect(h.next).toHaveBeenCalledTimes(1)
    }
  })

  it("answers 400 for an id that is not one string, before any lookup", async () => {
    const h = harness({ create: [{ inventory_item_id: ["iitem_p", "iitem_f"], location_id: "sloc_p" }] })
    await refuseForeignBatchLevels(h.req, h.res, h.next)
    expect(h.status).toHaveBeenCalledWith(400)
    expect(h.json).toHaveBeenCalledWith({
      message: "Each inventory item, stock location and inventory level must be given as one id",
      type: "invalid_data",
    })
    expect(h.graph).not.toHaveBeenCalled()
    expect(h.next).not.toHaveBeenCalled()
  })

  it("answers 401 when the request has no store", async () => {
    const h = harness({ create: [] }, {}, null)
    await refuseForeignBatchLevels(h.req, h.res, h.next)
    expect(h.status).toHaveBeenCalledWith(401)
    expect(h.next).not.toHaveBeenCalled()
  })
})

describe("the matchers are Mercur's own routes", () => {
  // `@mercurjs/b2c-core` exports its package.json; its compiled routes sit
  // under .medusa/server/src/api, `[param]` directories for `:param`.
  const apiDir = path.join(path.dirname(require.resolve("@mercurjs/b2c-core/package.json")), ".medusa", "server", "src", "api")

  it("guards every Mercur inventory-level write", () => {
    const guarded = vendorInventoryOwnershipMiddlewareRoutes
      .flatMap((route) => (Array.isArray(route.method) ? route.method : [route.method]).map((method) => `${String(method)} ${String(route.matcher)}`))
      .sort()
    expect(guarded).toEqual([
      "DELETE /vendor/inventory-items/:id",
      "DELETE /vendor/inventory-items/:id/location-levels/:location_id",
      "POST /vendor/inventory-items/:id",
      "POST /vendor/inventory-items/:id/location-levels",
      "POST /vendor/inventory-items/:id/location-levels/:location_id",
      "POST /vendor/inventory-items/:id/location-levels/batch",
      "POST /vendor/inventory-items/location-levels/batch",
    ])
    expect(vendorStockLocationOwnershipMiddlewareRoutes.map((r) => `${String(r.method)} ${r.matcher}`)).toEqual(["DELETE /vendor/stock-locations/:id"])
  })

  it.each(
    [...vendorInventoryOwnershipMiddlewareRoutes, ...vendorStockLocationOwnershipMiddlewareRoutes].flatMap((route) =>
      (Array.isArray(route.method) ? route.method : [route.method]).map((method) => [String(method), String(route.matcher)] as const)
    )
  )("%s %s is served by a Mercur route file", (method, matcher) => {
    const segments = matcher
      .split("/")
      .filter(Boolean)
      .map((segment) => (segment.startsWith(":") ? `[${segment.slice(1)}]` : segment))
    const routeFile = path.join(apiDir, ...segments, "route.js")
    expect(fs.existsSync(routeFile)).toBe(true)
    expect(fs.readFileSync(routeFile, "utf8")).toContain(`exports.${method} = ${method};`)
  })
})
