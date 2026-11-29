import { ContainerRegistrationKeys, MedusaError } from "@medusajs/framework/utils"
import { ENTITLEMENT_MODULE } from "../../../../modules/entitlement"
import { PAYOUT_BREAKDOWN_MODULE } from "../../../../modules/payout-breakdown"
import { makeBreakdownService } from "../../../../modules/payout-breakdown/__tests__/fee-first-harness"
import { computeFeeFirstSplit } from "../../../../modules/payout-breakdown/fee-first"
import { PRODUCTION_COSTING_MODULE } from "../../../../modules/production-costing"
import { pricingAssumptions } from "../../../../modules/production-costing/recipe-costing"
import ProductionCostingModuleService, { RECIPE_LOCK_TIMEOUT_MS } from "../../../../modules/production-costing/service"
import { TENANCY_MODULE } from "../../../../modules/tenancy"
import { VENDOR_PLAN_MODULE } from "../../../../modules/vendor-plan"
import { PHASE0_FEATURE_FLAGS } from "../../../../shared/feature-flags"
import { clearPlanFeatureCache } from "../../../../shared/plan-entitlement-cache"
import { GET as readCosting } from "../[id]/costing/route"
import { POST as replaceLines } from "../[id]/lines/route"
import { DELETE as deleteRecipe, GET as readRecipe, POST as updateRecipe } from "../[id]/route"
import { GET as listRecipes, POST as createRecipe } from "../route"

/**
 * The seven recipe handlers, with the real `getSellerId`, the real costing
 * service and its arithmetic, the real payout service behind the fee
 * context, and rows held in memory.
 *
 * The HTTP spec (`integration-tests/http/production-recipes-costing.spec.ts`)
 * holds the same ground on Postgres. This one is what runs without a
 * database, and it reads a row the way a migrated table hands it back: every
 * NUMERIC column as a string. If a handler answered a stored row as it is, or
 * the costing added one, these would show it.
 *
 * Every request carries a member actor and no `_seller_id`, as the vendor
 * gate hands it on (SD-145), and the store is found the way the routes find
 * it: the member's row.
 */

type Row = Record<string, unknown> & { id: string; seller_id: string }

const STORE_A = "sel_bakery"
const STORE_B = "sel_rival"
const MEMBERS: Record<string, string> = {
  mem_owner: STORE_A,
  mem_second: STORE_A,
  mem_rival: STORE_B,
}
/** product id → the store Mercur's seller-product link gives it to. */
const PRODUCTS: Record<string, string> = {
  prod_cookies: STORE_A,
  prod_rival_cake: STORE_B,
}

const FEE_FIRST_ENV = PHASE0_FEATURE_FLAGS.FEE_FIRST_SPLIT_V1

/** The NUMERIC columns of each table, as `information_schema` has them. */
const NUMERIC_RECIPE = ["yield_qty", "spoilage_percent", "fulfilment_cents_per_unit", "target_margin_percent"]
const NUMERIC_LINE = ["quantity", "unit_amount_cents", "amount_cents"]

/** A read of a migrated table: NUMERIC comes back as text, null stays null. */
const asRead = (row: Row, numeric: string[]): Row => {
  const out: Row = { ...row }
  for (const column of numeric) {
    if (out[column] !== null && out[column] !== undefined) out[column] = String(out[column])
  }
  return out
}

const matches = (row: Row, filter: Record<string, unknown>) =>
  Object.entries(filter).every(([k, v]) => row[k] === v)

function makeWorld(opts: Parameters<typeof makeBreakdownService>[0] & { planCode?: string } = {}) {
  const recipes: Row[] = []
  const lines: Row[] = []
  let n = 0
  const calls = {
    recipeFilters: [] as Record<string, unknown>[],
    locks: [] as { sql: string; params: unknown[] }[],
    settings: [] as string[],
  }
  /** Set to make the row lock time out, as Postgres does past lock_timeout. */
  const lockState = { timesOut: false }

  const costing = Object.create(ProductionCostingModuleService.prototype) as Record<string, unknown>
  // The transaction decorator asks the service's repository for one. Its
  // manager answers the one statement the service sends it directly, the
  // recipe row lock, from the same rows, by the parameters it is given.
  const manager = {
    execute: async (sql: string, params: unknown[]) => {
      if (/^SET LOCAL lock_timeout = '\d+ms'$/.test(sql)) {
        calls.settings.push(sql)
        return []
      }
      calls.locks.push({ sql, params })
      if (!/FROM "production_recipe"\s+WHERE "id" = \? AND "seller_id" = \? AND "deleted_at" IS NULL\s+FOR UPDATE/.test(sql)) {
        throw new Error(`unexpected statement: ${sql}`)
      }
      if (lockState.timesOut) {
        // What the driver hands on (MikroORM's DriverException copies pg's fields).
        throw Object.assign(new Error("SELECT ... FOR UPDATE - canceling statement due to lock timeout"), { code: "55P03" })
      }
      const [id, sellerId] = params
      return recipes.filter((r) => r.id === id && r.seller_id === sellerId).map((r) => ({ id: r.id, seller_id: r.seller_id }))
    },
  }
  costing.baseRepository_ = { transaction: async (run: (m: unknown) => unknown) => run(manager) }
  costing.listProductionRecipes = async (filter: Record<string, unknown> = {}) => {
    calls.recipeFilters.push(filter)
    return recipes.filter((r) => matches(r, filter)).map((r) => asRead(r, NUMERIC_RECIPE))
  }
  costing.createProductionRecipes = async (data: Record<string, unknown>) => {
    const now = new Date(Date.UTC(2026, 10, 29, 12, 0, ++n))
    const row = { id: `prec_${recipes.length + 1}`, created_at: now, updated_at: now, ...data } as unknown as Row
    recipes.push(row)
    return row
  }
  costing.updateProductionRecipes = async (data: Record<string, unknown>) => {
    const row = recipes.find((r) => r.id === data.id)
    if (!row) throw new Error(`ProductionRecipe with id: ${String(data.id)} was not found`)
    Object.assign(row, data)
    return row
  }
  costing.deleteProductionRecipes = async (id: string) => {
    recipes.splice(recipes.findIndex((r) => r.id === id), 1)
  }
  costing.listProductionRecipeLines = async (filter: Record<string, unknown> = {}) =>
    lines.filter((r) => matches(r, filter)).map((r) => asRead(r, NUMERIC_LINE))
  costing.createProductionRecipeLines = async (data: Record<string, unknown>[]) => {
    const made = data.map((d) => ({ id: `precl_${++n}`, ...d }) as unknown as Row)
    lines.push(...made)
    return made
  }
  costing.deleteProductionRecipeLines = async (ids: string[]) => {
    for (const id of ids) lines.splice(lines.findIndex((r) => r.id === id), 1)
  }

  const payouts = makeBreakdownService(opts)
  const pg = {
    // `liveSellerIdOfMember`: the store of a live member of a live store.
    raw: async (_sql: string, [memberId]: string[]) => ({
      rows: MEMBERS[memberId] ? [{ seller_id: MEMBERS[memberId] }] : [],
    }),
  }
  const query = {
    graph: async (args: { entity: string; filters: { product_id: string[] } }) => {
      if (args.entity !== "seller_product") throw new Error(`unexpected entity ${args.entity}`)
      return {
        data: args.filters.product_id
          .filter((id) => PRODUCTS[id])
          .map((id) => ({ product_id: id, seller_id: PRODUCTS[id] })),
      }
    },
  }

  const scope = {
    resolve: (key: string) => {
      if (key === PRODUCTION_COSTING_MODULE) return costing
      if (key === PAYOUT_BREAKDOWN_MODULE) return payouts.svc
      if (key === ContainerRegistrationKeys.PG_CONNECTION) return pg
      if (key === ContainerRegistrationKeys.QUERY) return query
      if (key === VENDOR_PLAN_MODULE) {
        return {
          ensureAssignment: async () => ({ plan_code: opts.planCode ?? "free" }),
          getEntitledFeatureKeys: async () => [],
        }
      }
      if (key === ENTITLEMENT_MODULE) return { listActiveFeatureKeysForSeller: async () => [] }
      if (key === TENANCY_MODULE) return { resolveSellerTier: async () => "tier0_public" }
      throw new Error(`unexpected resolve: ${key}`)
    },
  }

  /** Call a handler as a member, the way the vendor gate hands the request on. */
  const call = async (
    handler: (req: never, res: never) => Promise<unknown>,
    memberId: string | null,
    input: { body?: unknown; query?: Record<string, string>; params?: Record<string, string> } = {}
  ) => {
    const res = {
      statusCode: 200,
      body: undefined as unknown as Record<string, any>,
      status(code: number) {
        this.statusCode = code
        return this
      },
      json(body: Record<string, any>) {
        this.body = body
        return this
      },
    }
    await handler(
      {
        scope,
        auth_context: memberId ? { actor_id: memberId, auth_identity_id: `authid_${memberId}` } : undefined,
        body: input.body,
        query: input.query ?? {},
        params: input.params ?? {},
      } as never,
      res as never
    )
    return { status: res.statusCode, body: res.body }
  }

  return { call, recipes, lines, calls, manager, lockState, service: costing as unknown as ProductionCostingModuleService }
}

const COOKIE_LINES = [
  { category: "material", label: "Flour", quantity: 1.25, unit: "lb", unit_amount_cents: 80, allergens: ["wheat"] },
  { category: "material", label: "Butter", quantity: 8, unit: "oz", amount_cents: 350, allergens: ["milk"] },
  { category: "material", label: "Sugar", quantity: 0.3, unit: "kg", unit_amount_cents: 250 },
  { category: "labor", label: "Baking", quantity: 1.5, unit: "hour", unit_amount_cents: 1500 },
  { category: "packaging", label: "Bags", quantity: 24, unit: "each", unit_amount_cents: 12 },
  { category: "labor", label: "Friend's help", source: "donated", amount_cents: 500 },
]
// 1.25 x 80 = 100; 350; 0.3 x 250 = 75; 1.5 x 1500 = 2250; 24 x 12 = 288; 500.
const COOKIE_TOTAL = 100 + 350 + 75 + 2250 + 288 + 500
const COOKIE_CASH = COOKIE_TOTAL - 500

/** Store A's cookie recipe: 24 cookies, six lines, made by the owner. */
async function bakery(opts: Parameters<typeof makeWorld>[0] = {}) {
  const world = makeWorld(opts)
  const created = await world.call(createRecipe, "mem_owner", {
    body: { name: "Oat cookies", yield_qty: 24, yield_unit_label: "cookie", target_margin_percent: 35 },
  })
  const id = created.body.production_recipe.id as string
  const withLines = await world.call(replaceLines, "mem_owner", { params: { id }, body: { lines: COOKIE_LINES } })
  return { ...world, created, withLines, id }
}

const withFeeFirst = async <T,>(on: boolean, run: () => Promise<T>): Promise<T> => {
  const before = process.env[FEE_FIRST_ENV]
  if (on) process.env[FEE_FIRST_ENV] = "true"
  else delete process.env[FEE_FIRST_ENV]
  try {
    return await run()
  } finally {
    if (before === undefined) delete process.env[FEE_FIRST_ENV]
    else process.env[FEE_FIRST_ENV] = before
  }
}

beforeEach(() => {
  clearPlanFeatureCache()
  delete process.env[FEE_FIRST_ENV]
})

describe("a recipe is written under the caller's store and answered in numbers", () => {
  it("POST creates it for the store of the member who called", async () => {
    const { created, recipes } = await bakery()
    expect(created.status).toBe(201)
    expect(created.body.production_recipe).toMatchObject({
      id: "prec_1",
      seller_id: STORE_A,
      name: "Oat cookies",
      product_id: null,
      yield_qty: 24,
      yield_unit_label: "cookie",
      spoilage_percent: 0,
      fulfilment_cents_per_unit: 0,
      units_per_order: 1,
      target_margin_percent: 35,
      currency_code: "usd",
      lines: [],
    })
    // Under the store, not under the member id the request carried.
    expect(recipes.map((r) => r.seller_id)).toEqual([STORE_A])
  })

  it("lines are stored in order with their cost worked out, and read back as numbers", async () => {
    const { withLines, lines, call, id } = await bakery()
    expect(withLines.status).toBe(200)
    expect(lines.map((l) => [l.seller_id, l.recipe_id])).toEqual(Array(6).fill([STORE_A, id]))

    const read = await call(readRecipe, "mem_owner", { params: { id } })
    expect(read.status).toBe(200)
    const got = read.body.production_recipe.lines as Record<string, unknown>[]
    expect(got.map((l) => [l.position, l.label, l.amount_cents])).toEqual([
      [0, "Flour", 100],
      [1, "Butter", 350],
      [2, "Sugar", 75],
      [3, "Baking", 2250],
      [4, "Bags", 288],
      [5, "Friend's help", 500],
    ])
    // The stored read is text for every NUMERIC column; the answer is not.
    for (const line of got) {
      expect([typeof line.amount_cents, typeof line.position]).toEqual(["number", "number"])
      expect(["number", "object"]).toContain(typeof line.quantity) // a number, or null
      expect(Object.keys(line).filter((k) => k.startsWith("raw_") || k === "seller_id")).toEqual([])
    }
    expect(got[0]).toEqual({
      id: expect.any(String),
      recipe_id: id,
      position: 0,
      category: "material",
      source: "purchased",
      label: "Flour",
      quantity: 1.25,
      unit: "lb",
      unit_amount_cents: 80,
      amount_cents: 100,
      is_cash_outlay: true,
      price_note: null,
      on_label: true, // a material goes on the label unless said otherwise
      allergens: ["wheat"],
    })
    // Donated labour: counted, not cash, not on the label, no quantity made up.
    expect(got[5]).toMatchObject({ source: "donated", is_cash_outlay: false, on_label: false, quantity: null, unit: "each", amount_cents: 500 })
    expect(typeof read.body.production_recipe.yield_qty).toBe("number")
  })

  it("the service's own read is text, as the migrated table's is", async () => {
    // Without this the two tests above could pass against a read that
    // already returned numbers, and prove nothing about the coercion.
    const { call, id, recipes, lines } = await bakery()
    const world = { recipes, lines }
    expect(world.recipes[0].yield_qty).toBe(24)
    const read = await call(readRecipe, "mem_owner", { params: { id } })
    expect(read.body.production_recipe.yield_qty).toBe(24)
    expect(read.body.production_recipe.spoilage_percent).toBe(0)
    expect(asRead(world.recipes[0], NUMERIC_RECIPE).yield_qty).toBe("24")
    expect(asRead(world.lines[0], NUMERIC_LINE).quantity).toBe("1.25")
  })

  it("quantity x unit price rounds up to the cent, and an amount given wins", async () => {
    const { call, id } = await bakery()
    const replaced = await call(replaceLines, "mem_owner", {
      params: { id },
      body: {
        lines: [
          { category: "material", label: "Vanilla", quantity: 0.125, unit: "oz", unit_amount_cents: 399 }, // 49.875
          { category: "material", label: "Salt", quantity: 1.1, unit: "g", unit_amount_cents: 100 }, // 110, not 111
          { category: "material", label: "Eggs", quantity: 2, unit: "each", unit_amount_cents: 40, amount_cents: 75 },
        ],
      },
    })
    expect(replaced.status).toBe(200)
    expect(replaced.body.production_recipe.lines.map((l: { amount_cents: number }) => l.amount_cents)).toEqual([50, 110, 75])
    // Replaced, not appended.
    expect(replaced.body.production_recipe.lines).toHaveLength(3)
  })

  it("the list is the store's own recipes, without lines, newest first", async () => {
    const { call } = await bakery()
    await call(createRecipe, "mem_owner", { body: { name: "Sourdough" } })
    await call(createRecipe, "mem_rival", { body: { name: "Rival cake" } })

    const mine = await call(listRecipes, "mem_owner")
    expect(mine.status).toBe(200)
    expect(mine.body.count).toBe(2)
    expect(mine.body.production_recipes.map((r: { name: string; seller_id: string }) => [r.name, r.seller_id])).toEqual(
      expect.arrayContaining([
        ["Oat cookies", STORE_A],
        ["Sourdough", STORE_A],
      ])
    )
    expect(mine.body.production_recipes.every((r: Record<string, unknown>) => !("lines" in r))).toBe(true)

    const theirs = await call(listRecipes, "mem_rival")
    expect(theirs.body.production_recipes.map((r: { name: string }) => r.name)).toEqual(["Rival cake"])
  })

  it("a second member of the store reads and changes the owner's recipe", async () => {
    const { call, id } = await bakery()
    const read = await call(readRecipe, "mem_second", { params: { id } })
    expect(read.status).toBe(200)
    const updated = await call(updateRecipe, "mem_second", { params: { id }, body: { spoilage_percent: 12.5 } })
    expect(updated.status).toBe(200)
    expect(updated.body.production_recipe).toMatchObject({ spoilage_percent: 12.5, name: "Oat cookies", yield_qty: 24 })
    expect((await call(readRecipe, "mem_owner", { params: { id } })).body.production_recipe.spoilage_percent).toBe(12.5)
  })

  it("an update changes the fields sent and nothing else, and null clears a nullable field", async () => {
    const { call, id, recipes } = await bakery()
    const updated = await call(updateRecipe, "mem_owner", {
      params: { id },
      body: { yield_qty: null, units_per_order: 6, notes: "double batch on Fridays" },
    })
    expect(updated.status).toBe(200)
    expect(updated.body.production_recipe).toMatchObject({
      yield_qty: null,
      units_per_order: 6,
      notes: "double batch on Fridays",
      name: "Oat cookies",
      target_margin_percent: 35,
      seller_id: STORE_A,
    })
    expect(updated.body.production_recipe.lines).toHaveLength(6)
    expect(recipes[0].seller_id).toBe(STORE_A)
  })

  it("no token: 401, and nothing is read or written", async () => {
    const { call, id, recipes } = await bakery()
    const before = JSON.stringify(recipes)
    for (const attempt of [
      call(listRecipes, null),
      call(createRecipe, null, { body: { name: "x" } }),
      call(readRecipe, null, { params: { id } }),
      call(updateRecipe, null, { params: { id }, body: { name: "x" } }),
      call(deleteRecipe, null, { params: { id } }),
      call(replaceLines, null, { params: { id }, body: { lines: [] } }),
      call(readCosting, null, { params: { id } }),
    ]) {
      expect(await attempt).toEqual({ status: 401, body: { message: "Unauthorized" } })
    }
    expect(JSON.stringify(recipes)).toBe(before)
  })

  it("a member of no live store is refused the same way", async () => {
    const { call } = await bakery()
    expect((await call(listRecipes, "mem_removed")).status).toBe(401)
    expect((await call(createRecipe, "mem_removed", { body: { name: "x" } })).status).toBe(401)
  })
})

describe("another store's recipe is 404 on every verb, and stays as it was", () => {
  const NOT_FOUND = { status: 404, body: { type: "not_found", message: "Production recipe not found" } }

  it("read, update, delete, lines and costing", async () => {
    const { call, id, recipes, lines } = await bakery()
    const before = JSON.stringify({ recipes, lines })

    expect(await call(readRecipe, "mem_rival", { params: { id } })).toEqual(NOT_FOUND)
    expect(await call(updateRecipe, "mem_rival", { params: { id }, body: { name: "Mine now" } })).toEqual(NOT_FOUND)
    expect(await call(deleteRecipe, "mem_rival", { params: { id } })).toEqual(NOT_FOUND)
    expect(
      await call(replaceLines, "mem_rival", { params: { id }, body: { lines: [{ category: "material", label: "x", amount_cents: 1 }] } })
    ).toEqual(NOT_FOUND)
    expect(await call(replaceLines, "mem_rival", { params: { id }, body: { lines: [] } })).toEqual(NOT_FOUND)
    expect(await call(readCosting, "mem_rival", { params: { id } })).toEqual(NOT_FOUND)
    expect(await call(readCosting, "mem_rival", { params: { id }, query: { price_cents: "500" } })).toEqual(NOT_FOUND)

    // Nothing of store A's changed, and nothing of it was answered.
    expect(JSON.stringify({ recipes, lines })).toBe(before)
    const owner = await call(readRecipe, "mem_owner", { params: { id } })
    expect(owner.body.production_recipe).toMatchObject({ name: "Oat cookies", seller_id: STORE_A })
    expect(owner.body.production_recipe.lines).toHaveLength(6)
  })

  it("reads the same as a recipe that does not exist, even with a body that would be refused", async () => {
    const { call, id } = await bakery()
    for (const who of ["mem_rival", "mem_owner"]) {
      const target = who === "mem_rival" ? id : "prec_nope"
      expect(await call(readRecipe, who, { params: { id: target } })).toEqual(NOT_FOUND)
      // A bad body does not turn the 404 into a 400 that would confirm the id.
      expect(await call(updateRecipe, who, { params: { id: target }, body: { spoilage_percent: 500 } })).toEqual(NOT_FOUND)
      expect(await call(replaceLines, who, { params: { id: target }, body: { nonsense: true } })).toEqual(NOT_FOUND)
      expect(await call(readCosting, who, { params: { id: target }, query: { nonsense: "1" } })).toEqual(NOT_FOUND)
      expect(await call(deleteRecipe, who, { params: { id: target } })).toEqual(NOT_FOUND)
    }
  })

  it("every lookup of a recipe by id names the store as well", async () => {
    const { call, id, calls, service } = await bakery()
    calls.recipeFilters.length = 0
    calls.locks.length = 0
    await call(readRecipe, "mem_rival", { params: { id } })
    await call(updateRecipe, "mem_rival", { params: { id }, body: { name: "x" } })
    await call(deleteRecipe, "mem_rival", { params: { id } })
    await call(replaceLines, "mem_rival", { params: { id }, body: { lines: [] } })
    await call(readCosting, "mem_rival", { params: { id } })
    // Read, update, lines and costing look the recipe up with a query; the
    // delete goes straight to the row lock. Each names the store.
    expect(calls.recipeFilters).toHaveLength(4)
    for (const filter of calls.recipeFilters) {
      expect(filter).toEqual({ id, seller_id: STORE_B })
    }
    expect(calls.locks.map((l) => l.params)).toEqual([[id, STORE_B]])
    // The lines handler stops at its own lookup, so the two writes that lock
    // the row are called here directly: the lock names the store too.
    calls.locks.length = 0
    await service.deleteRecipeForSeller(STORE_B, id)
    await service.replaceRecipeLinesForSeller(STORE_B, id, [])
    // An update writes under the same lock (PL-5 review: a delete slipping
    // between its check and its write answered Medusa's own not-found).
    expect(await service.updateRecipeForSeller(STORE_B, id, { name: "x" })).toBeNull()
    expect(calls.locks.map((l) => l.params)).toEqual([
      [id, STORE_B],
      [id, STORE_B],
      [id, STORE_B],
    ])
    for (const lock of calls.locks) {
      expect(lock.sql).toContain('WHERE "id" = ? AND "seller_id" = ? AND "deleted_at" IS NULL')
      expect(lock.sql).toContain("FOR UPDATE")
    }
  })

  it("an empty or missing id is not the store's first recipe", async () => {
    const { call } = await bakery()
    for (const params of [{ id: "" }, {}]) {
      expect((await call(readRecipe, "mem_owner", { params: params as Record<string, string> })).status).toBe(404)
      expect((await call(deleteRecipe, "mem_owner", { params: params as Record<string, string> })).status).toBe(404)
      expect((await call(readCosting, "mem_owner", { params: params as Record<string, string> })).status).toBe(404)
    }
  })
})

describe("the service refuses another store by itself, whatever a route did first", () => {
  // The handlers look the recipe up before they do anything, and the service
  // methods they then call look it up again. These call the service alone, so
  // a method that stopped checking is seen here even while the handler in
  // front of it still does.
  const FEES = { model: "absorbed" as const, commission_percent: 3, processing_percent: 0, processing_fixed_cents: 0 }

  it("read, update, delete, replace lines and costing each answer nothing for a store that does not own the recipe", async () => {
    const { service, id, recipes, lines } = await bakery()
    const before = JSON.stringify({ recipes, lines })

    expect(await service.retrieveRecipeForSeller(STORE_B, id)).toBeNull()
    expect(await service.updateRecipeForSeller(STORE_B, id, { name: "Mine now" })).toBeNull()
    expect(await service.deleteRecipeForSeller(STORE_B, id)).toBe(false)
    expect(await service.replaceRecipeLinesForSeller(STORE_B, id, [])).toBeNull()
    expect(
      await service.replaceRecipeLinesForSeller(STORE_B, id, [{ category: "material" as never, label: "x", amount_cents: 1 }])
    ).toBeNull()
    expect(await service.getRecipeCosting(STORE_B, id, FEES)).toBeNull()
    expect(await service.listRecipesForSeller(STORE_B)).toEqual([])
    expect(JSON.stringify({ recipes, lines })).toBe(before)

    // The owner gets every one of them.
    expect(await service.retrieveRecipeForSeller(STORE_A, id)).toMatchObject({ id, seller_id: STORE_A })
    expect(await service.getRecipeCosting(STORE_A, id, FEES)).toMatchObject({ recipe_id: id })
    expect((await service.listRecipesForSeller(STORE_A)).map((r) => r.id)).toEqual([id])
  })

  it("no store and no id are nobody's recipe, not the first one found", async () => {
    const { service, id } = await bakery()
    for (const [store, recipe] of [
      ["", id],
      [STORE_A, ""],
      [undefined as unknown as string, id],
      [STORE_A, undefined as unknown as string],
    ]) {
      expect(await service.retrieveRecipeForSeller(store, recipe)).toBeNull()
      expect(await service.updateRecipeForSeller(store, recipe, { name: "x" })).toBeNull()
      expect(await service.deleteRecipeForSeller(store, recipe)).toBe(false)
      expect(await service.replaceRecipeLinesForSeller(store, recipe, [])).toBeNull()
      expect(await service.getRecipeCosting(store, recipe, FEES)).toBeNull()
    }
    expect(await service.listRecipesForSeller("")).toEqual([])
    await expect(service.createRecipe("", { name: "x" })).rejects.toThrow("a store id is required")
  })

  it("a row of another store handed back by a read that ignored the filter is still refused", async () => {
    // The store is checked on the row as well as in the query.
    const { service, id } = await bakery()
    const leaky = service as unknown as { listProductionRecipes: (filter: Record<string, unknown>) => Promise<unknown[]> }
    const real = leaky.listProductionRecipes
    leaky.listProductionRecipes = (filter) => real({ id: filter.id })
    expect(await service.retrieveRecipeForSeller(STORE_B, id)).toBeNull()
    expect(await service.deleteRecipeForSeller(STORE_B, id)).toBe(false)
    expect(await service.retrieveRecipeForSeller(STORE_A, id)).not.toBeNull()
  })

  it("a write that gives up waiting for the recipe's lock answers 409 and saves nothing; the wait is bounded in its own transaction", async () => {
    const { call, id, recipes, lines, lockState, calls } = await bakery()
    const before = JSON.stringify({ recipes, lines })
    calls.settings.length = 0
    lockState.timesOut = true
    const conflict = { type: "conflict", message: "Production recipe is being changed by another request. Nothing was saved; try again." }
    expect(await call(replaceLines, "mem_owner", { params: { id }, body: { lines: [] } })).toEqual({ status: 409, body: conflict })
    expect(await call(deleteRecipe, "mem_owner", { params: { id } })).toEqual({ status: 409, body: conflict })
    expect(JSON.stringify({ recipes, lines })).toBe(before)
    // Each write set the bound in its own transaction before it asked for the lock.
    expect(calls.settings).toEqual([`SET LOCAL lock_timeout = '${RECIPE_LOCK_TIMEOUT_MS}ms'`, `SET LOCAL lock_timeout = '${RECIPE_LOCK_TIMEOUT_MS}ms'`])
    expect(RECIPE_LOCK_TIMEOUT_MS).toBe(1000)
    // Any other failure is not a conflict.
    lockState.timesOut = false
    expect((await call(replaceLines, "mem_owner", { params: { id }, body: { lines: [] } })).status).toBe(200)
  })

  it("a lock that came back with another store's row is refused too", async () => {
    // The two writes that lock the recipe row check the row they are handed,
    // as the lookups do.
    const { service, id, manager, recipes, lines } = await bakery()
    const before = JSON.stringify({ recipes, lines })
    manager.execute = async () => [{ id, seller_id: STORE_A }]
    expect(await service.deleteRecipeForSeller(STORE_B, id)).toBe(false)
    expect(await service.replaceRecipeLinesForSeller(STORE_B, id, [])).toBeNull()
    expect(JSON.stringify({ recipes, lines })).toBe(before)
    // And two rows for one id are nobody's.
    manager.execute = async () => [
      { id, seller_id: STORE_A },
      { id, seller_id: STORE_A },
    ]
    expect(await service.deleteRecipeForSeller(STORE_A, id)).toBe(false)
    expect(JSON.stringify({ recipes, lines })).toBe(before)
  })

  it("a recipe is created under the store given, whatever the input carries", async () => {
    const { service, recipes } = await bakery()
    const made = await service.createRecipe(STORE_A, { name: "Smuggled", ...({ seller_id: STORE_B, id: "prec_chosen" } as object) })
    expect(made.seller_id).toBe(STORE_A)
    expect(recipes.map((r) => r.seller_id)).toEqual([STORE_A, STORE_A])
    expect(recipes.map((r) => r.id)).not.toContain("prec_chosen")
  })

  it("lines are written under the recipe's store and id, whatever a line carries", async () => {
    const { service, id, lines } = await bakery()
    await service.replaceRecipeLinesForSeller(STORE_A, id, [
      { category: "material" as never, label: "Smuggled", amount_cents: 1, ...({ seller_id: STORE_B, recipe_id: "prec_other" } as object) },
    ])
    expect(lines.map((l) => [l.seller_id, l.recipe_id, l.label])).toEqual([[STORE_A, id, "Smuggled"]])
  })
})

describe("the store id never comes from the request", () => {
  it("a body that names a store is refused, and nothing is written for either store", async () => {
    const { call, recipes } = await bakery()
    const count = recipes.length
    const created = await call(createRecipe, "mem_rival", { body: { name: "Planted", seller_id: STORE_A } })
    expect(created.status).toBe(400)
    expect(created.body.type).toBe("invalid_data")
    expect(recipes).toHaveLength(count)
  })

  it("an update or a line that names a store is refused", async () => {
    const { call, id, recipes, lines } = await bakery()
    expect((await call(updateRecipe, "mem_owner", { params: { id }, body: { seller_id: STORE_B } })).status).toBe(400)
    expect(
      (
        await call(replaceLines, "mem_owner", {
          params: { id },
          body: { lines: [{ category: "material", label: "x", amount_cents: 1, seller_id: STORE_B, recipe_id: "prec_9" }] },
        })
      ).status
    ).toBe(400)
    expect((await call(replaceLines, "mem_owner", { params: { id }, body: { lines: [], seller_id: STORE_B } })).status).toBe(400)
    expect(recipes.map((r) => r.seller_id)).toEqual([STORE_A])
    expect(new Set(lines.map((l) => l.seller_id))).toEqual(new Set([STORE_A]))
    expect(lines).toHaveLength(6)
  })

  it("a query that names a store changes nothing: the list and the read are the caller's own", async () => {
    const { call, id } = await bakery()
    await call(createRecipe, "mem_rival", { body: { name: "Rival cake" } })

    const list = await call(listRecipes, "mem_rival", { query: { seller_id: STORE_A } })
    expect(list.body.production_recipes.map((r: { name: string }) => r.name)).toEqual(["Rival cake"])
    expect((await call(readRecipe, "mem_rival", { params: { id }, query: { seller_id: STORE_A } })).status).toBe(404)
    // The costing's query is strict: an unknown name is refused outright.
    expect((await call(readCosting, "mem_owner", { params: { id }, query: { seller_id: STORE_B } })).status).toBe(400)
    expect((await call(readCosting, "mem_rival", { params: { id }, query: { seller_id: STORE_A } })).status).toBe(404)
  })
})

describe("a product is linked only when the store owns it", () => {
  const REFUSED = { status: 403, body: { type: "not_allowed", message: "product_id is not a product of your store" } }

  it("the store's own product links, on create and on update", async () => {
    const { call, id } = await bakery()
    const created = await call(createRecipe, "mem_owner", { body: { name: "With product", product_id: "prod_cookies" } })
    expect(created.status).toBe(201)
    expect(created.body.production_recipe.product_id).toBe("prod_cookies")
    const updated = await call(updateRecipe, "mem_second", { params: { id }, body: { product_id: "prod_cookies" } })
    expect(updated.body.production_recipe.product_id).toBe("prod_cookies")
  })

  it("another store's product, and one that does not exist, are refused alike and nothing is written", async () => {
    const { call, id, recipes } = await bakery()
    const count = recipes.length
    for (const product_id of ["prod_rival_cake", "prod_nope"]) {
      expect(await call(createRecipe, "mem_owner", { body: { name: "Borrowed", product_id } })).toEqual(REFUSED)
      expect(await call(updateRecipe, "mem_owner", { params: { id }, body: { product_id, name: "Changed" } })).toEqual(REFUSED)
    }
    expect(recipes).toHaveLength(count)
    expect(recipes[0]).toMatchObject({ name: "Oat cookies", product_id: null })
  })

  it("null unlinks, and an update that does not mention the product leaves it", async () => {
    const { call, id } = await bakery()
    await call(updateRecipe, "mem_owner", { params: { id }, body: { product_id: "prod_cookies" } })
    const kept = await call(updateRecipe, "mem_owner", { params: { id }, body: { notes: "n" } })
    expect(kept.body.production_recipe.product_id).toBe("prod_cookies")
    const cleared = await call(updateRecipe, "mem_owner", { params: { id }, body: { product_id: null } })
    expect(cleared.status).toBe(200)
    expect(cleared.body.production_recipe.product_id).toBeNull()
  })
})

describe("bodies and queries are checked before anything is stored", () => {
  it.each([
    ["no name", {}],
    ["an empty name", { name: "  " }],
    ["a negative yield", { name: "x", yield_qty: -1 }],
    ["a zero yield", { name: "x", yield_qty: 0 }],
    ["spoilage of everything", { name: "x", spoilage_percent: 100 }],
    ["negative spoilage", { name: "x", spoilage_percent: -1 }],
    ["a margin of 100", { name: "x", target_margin_percent: 100 }],
    ["fractional cents", { name: "x", fulfilment_cents_per_unit: 12.5 }],
    ["no units in an order", { name: "x", units_per_order: 0 }],
    ["half a unit in an order", { name: "x", units_per_order: 1.5 }],
    ["a currency other than usd", { name: "x", currency_code: "jpy" }],
    ["a jurisdiction that is not ISO 3166-2", { name: "x", jurisdiction_code: "South Carolina" }],
    ["a misspelt field", { name: "x", spoilage_precent: 5 }],
    ["a number sent as text", { name: "x", yield_qty: "24" }],
    // What the store would hand back as 0 (measured on Postgres): a yield of
    // 0.0001 was a 500, a spoilage or margin of 0.0001 was saved as 0.
    ["a yield the store keeps as 0", { name: "x", yield_qty: 0.0001 }],
    ["a spoilage the store keeps as 0", { name: "x", spoilage_percent: 0.0001 }],
    ["a margin the store keeps as 0", { name: "x", target_margin_percent: 0.0001 }],
    ["a yield of 11 decimals, which a float test let through", { name: "x", yield_qty: 0.99999999995 }],
    ["a spoilage of 11 decimals", { name: "x", spoilage_percent: 99.99999999995 }],
    ["a yield written with an exponent below the store's size", { name: "x", yield_qty: 1e-7 }],
    // Postgres refuses a NUL in text; it was a 500 (PL-5 review).
    ["a NUL in the name", { name: "Oat\u0000cookies" }],
    ["a NUL in the notes", { name: "x", notes: "half\u0000batch" }],
    ["a NUL in the unit label", { name: "x", yield_unit_label: "cookie\u0000" }],
    ["a NUL in the suggestion key", { name: "x", suggestion_key: "\u0000" }],
    ["a NUL in the product id", { name: "x", product_id: "prod_\u0000" }],
  ])("create: %s", async (_name, body) => {
    const { call, recipes } = makeWorld()
    const res = await call(createRecipe, "mem_owner", { body })
    expect(res.status).toBe(400)
    expect(res.body.type).toBe("invalid_data")
    expect(recipes).toHaveLength(0)
  })

  it.each([
    ["an unknown category", { category: "ingredients", label: "x", amount_cents: 1 }],
    ["an unknown source", { category: "material", source: "stolen", label: "x", amount_cents: 1 }],
    ["an unknown unit", { category: "material", label: "x", quantity: 1, unit: "pinch", amount_cents: 1 }],
    ["no label", { category: "material", amount_cents: 1 }],
    ["a negative amount", { category: "material", label: "x", amount_cents: -1 }],
    ["fractional cents", { category: "material", label: "x", amount_cents: 1.5 }],
    ["a zero quantity", { category: "material", label: "x", quantity: 0, unit: "g", amount_cents: 1 }],
    ["a unit price with no quantity", { category: "material", label: "x", unit_amount_cents: 100 }],
    ["allergens that are not a list", { category: "material", label: "x", amount_cents: 1, allergens: "milk" }],
    ["a quantity the store keeps as 0", { category: "material", label: "x", quantity: 0.0001, unit: "kg", amount_cents: 1 }],
    ["a quantity of 11 decimals", { category: "material", label: "x", quantity: 2.99999999996, unit: "kg", unit_amount_cents: 100 }],
    // 10^6 x 10^8 = 10^14 cents: past the 10^9 an amount_cents may be (PL-5 review).
    ["a quantity x unit price above what a line may cost", { category: "material", label: "x", quantity: 1_000_000, unit: "kg", unit_amount_cents: 100_000_000 }],
    ["one cent of it above", { category: "material", label: "x", quantity: 1_000_000, unit: "kg", unit_amount_cents: 1001 }],
    ["a NUL in a label", { category: "material", label: "Flour\u0000", amount_cents: 1 }],
    ["a NUL in a price note", { category: "material", label: "x", amount_cents: 1, price_note: "\u0000" }],
    ["a NUL in an allergen", { category: "material", label: "x", amount_cents: 1, allergens: ["milk\u0000"] }],
  ])("lines: %s", async (_name, line) => {
    const { call, id, lines } = await bakery()
    const res = await call(replaceLines, "mem_owner", { params: { id }, body: { lines: [line] } })
    expect(res.status).toBe(400)
    // The lines that were there are still there.
    expect(lines).toHaveLength(6)
  })

  it("lines must be sent as a list", async () => {
    const { call, id, lines } = await bakery()
    for (const body of [{}, { lines: "none" }, undefined]) {
      expect((await call(replaceLines, "mem_owner", { params: { id }, body })).status).toBe(400)
    }
    expect(lines).toHaveLength(6)
  })

  it("the smallest values the store gives back are taken, and come back as sent", async () => {
    const { call, lines } = await bakery()
    const made = await call(createRecipe, "mem_owner", {
      body: { name: "Tiny", yield_qty: 0.0002, spoilage_percent: 0.0002, target_margin_percent: 99.9999 },
    })
    expect(made.status).toBe(201)
    expect(made.body.production_recipe).toMatchObject({ yield_qty: 0.0002, spoilage_percent: 0.0002, target_margin_percent: 99.9999 })
    const id = made.body.production_recipe.id as string
    const lined = await call(replaceLines, "mem_owner", {
      params: { id },
      body: { lines: [{ category: "material", label: "Saffron", quantity: 0.0002, unit: "kg", unit_amount_cents: 100_000_000 }] },
    })
    expect(lined.status).toBe(200)
    // 0.0002 kg at $1,000,000 a kg is exactly 20,000 cents.
    expect(lined.body.production_recipe.lines[0]).toMatchObject({ quantity: 0.0002, amount_cents: 20_000 })
    expect(lines.filter((l) => l.recipe_id === id)).toHaveLength(1)
    const costing = await call(readCosting, "mem_owner", { params: { id }, query: { spoilage_percent: "0.0002" } })
    expect(costing.status).toBe(200)
    expect(costing.body.costing.inputs.spoilage_percent).toBe(0.0002)
  })

  it("a line worked out to exactly the cap is taken, and one given as an amount wins over a product above it", async () => {
    const { call, id } = await bakery()
    const res = await call(replaceLines, "mem_owner", {
      params: { id },
      body: {
        lines: [
          { category: "material", label: "At the cap", quantity: 1_000_000, unit: "kg", unit_amount_cents: 1000 },
          { category: "material", label: "Priced as a whole", quantity: 1_000_000, unit: "kg", unit_amount_cents: 100_000_000, amount_cents: 5000 },
        ],
      },
    })
    expect(res.status).toBe(200)
    expect(res.body.production_recipe.lines.map((l: { amount_cents: number }) => l.amount_cents)).toEqual([1_000_000_000, 5000])
  })

  it("an update with a NUL in it is refused, and an id with a NUL in it is no recipe: 404, not a 500", async () => {
    const { call, id, recipes, calls } = await bakery()
    const res = await call(updateRecipe, "mem_owner", { params: { id }, body: { name: "x\u0000" } })
    expect([res.status, res.body.type]).toEqual([400, "invalid_data"])
    expect(recipes[0].name).toBe("Oat cookies")
    calls.recipeFilters.length = 0
    calls.locks.length = 0
    const NOT_FOUND = { status: 404, body: { type: "not_found", message: "Production recipe not found" } }
    for (const handler of [readRecipe, readCosting, deleteRecipe]) {
      expect(await call(handler, "mem_owner", { params: { id: `${id}\u0000` } })).toEqual(NOT_FOUND)
    }
    expect(await call(updateRecipe, "mem_owner", { params: { id: `${id}\u0000` }, body: { name: "y" } })).toEqual(NOT_FOUND)
    expect(await call(replaceLines, "mem_owner", { params: { id: `${id}\u0000` }, body: { lines: [] } })).toEqual(NOT_FOUND)
    // Never sent to the database at all.
    expect(calls.recipeFilters).toEqual([])
    expect(calls.locks).toEqual([])
  })

  it("an update whose recipe is deleted under it answers the contract's 404, never Medusa's own message", async () => {
    const { call, id, service } = await bakery()
    // What Medusa's generated update throws for a row that is gone.
    ;(service as unknown as Record<string, unknown>).updateProductionRecipes = async () => {
      throw new MedusaError(MedusaError.Types.NOT_FOUND, `ProductionRecipe with id "${id}" not found`)
    }
    expect(await call(updateRecipe, "mem_owner", { params: { id }, body: { name: "renamed" } })).toEqual({
      status: 404,
      body: { type: "not_found", message: "Production recipe not found" },
    })
  })

  it("an update with a value the store cannot hold is refused and changes nothing", async () => {
    const { call, id, recipes } = await bakery()
    for (const body of [{ yield_qty: 0.0001 }, { spoilage_percent: 0.00005 }, { target_margin_percent: 0.0001 }, { yield_qty: 0.99999999995 }]) {
      const res = await call(updateRecipe, "mem_owner", { params: { id }, body })
      expect(res.status).toBe(400)
      expect(res.body.type).toBe("invalid_data")
    }
    expect(recipes[0]).toMatchObject({ yield_qty: 24, spoilage_percent: 0, target_margin_percent: 35 })
  })

  it("an empty update is refused", async () => {
    const { call, id } = await bakery()
    expect((await call(updateRecipe, "mem_owner", { params: { id }, body: {} })).status).toBe(400)
  })

  it.each([
    ["a misspelt override", { spoilage_precent: "5" }],
    ["a negative margin", { target_margin_percent: "-5" }],
    ["a margin of 100", { target_margin_percent: "100" }],
    ["spoilage of everything", { spoilage_percent: "100" }],
    ["a price of nothing", { price_cents: "0" }],
    ["a fractional price", { price_cents: "4.5" }],
    ["text for a number", { units_per_order: "six" }],
    ["no units", { units_per_order: "0" }],
    ["an exponent", { price_cents: "1e3" }],
    ["a spoilage of 5 decimals", { spoilage_percent: "12.12345" }],
    ["a margin of 8 decimals", { target_margin_percent: "35.00000001" }],
    ["a spoilage a saved recipe could not hold", { spoilage_percent: "0.0001" }],
  ])("costing query: %s", async (_name, query) => {
    const { call, id } = await bakery()
    const res = await call(readCosting, "mem_owner", { params: { id }, query: query as Record<string, string> })
    expect(res.status).toBe(400)
    expect(res.body.type).toBe("invalid_data")
  })

  it("delete removes the recipe and its lines, and only those", async () => {
    const { call, id, recipes, lines } = await bakery()
    const other = await call(createRecipe, "mem_owner", { body: { name: "Sourdough" } })
    const otherId = other.body.production_recipe.id as string
    await call(replaceLines, "mem_owner", { params: { id: otherId }, body: { lines: [{ category: "material", label: "Rye", amount_cents: 300 }] } })

    expect(await call(deleteRecipe, "mem_owner", { params: { id } })).toEqual({ status: 200, body: { id, deleted: true } })
    expect(recipes.map((r) => r.id)).toEqual([otherId])
    expect(lines.map((l) => l.recipe_id)).toEqual([otherId])
    expect((await call(readRecipe, "mem_owner", { params: { id } })).status).toBe(404)
    expect((await call(deleteRecipe, "mem_owner", { params: { id } })).status).toBe(404)
  })
})

describe("the costing", () => {
  /**
   * What settlement would pay on an order: fee-first, by the settlement's own
   * split; absorbed, the ledger's unrounded total x (1 - rate) with the fee
   * rounded up to a whole cent (rates of at most 4 decimals, in integers).
   */
  const settledNet = (total: number, model: "fee_first" | "absorbed", rate = 3) =>
    model === "fee_first"
      ? computeFeeFirstSplit({
          sellers: [{ sellerId: "s", subtotalCents: total, feePercent: rate }],
          processingPercent: 2.9,
          processingFixedCents: 30,
        }).sellers[0].sellerNetCents
      : total - Math.floor((total * Math.round(rate * 10_000) + 999_999) / 1_000_000)

  it("fee-first: costs, break-even and suggested prices, each checked against settlement's split", async () => {
    const { call, id } = await bakery()
    const res = await withFeeFirst(true, () => call(readCosting, "mem_owner", { params: { id } }))
    expect(res.status).toBe(200)
    const c = res.body.costing

    expect(c.recipe_id).toBe(id)
    expect(c.currency_code).toBe("usd")
    expect(c.inputs).toEqual({
      yield_qty: 24,
      yield_unit_label: "cookie",
      spoilage_percent: 0,
      fulfilment_cents_per_unit: 0,
      units_per_order: 1,
      target_margin_percent: 35,
      price_cents: null,
      overridden: [],
    })
    expect(c.cost).toEqual({
      line_count: 6,
      priced_line_count: 6,
      unpriced_lines: [],
      priced_lines_total_cents: COOKIE_TOTAL,
      total_cents: COOKIE_TOTAL, // 3563
      total_unknown_reason: null,
      cash_outlay_cents: COOKIE_CASH, // 3063
      in_kind_cents: 500,
      by_category: { material: 525, labor: 2750, packaging: 288, freight_in: 0, overhead: 0 },
      unit_cost_cents: 149, // 3563 / 24 = 148.46, up
      unit_cash_cost_cents: 128, // 3063 / 24 = 127.63, up
      cost_per_sold_unit_cents: 149,
      cash_cost_per_sold_unit_cents: 128,
      unit_cost_unknown_reason: null,
    })
    expect(c.fee_context).toEqual({
      model: "fee_first",
      commission_percent: 3,
      commission_source: "plan",
      plan_code: "free",
      commission_override_expired: false,
      processing_percent: 2.9,
      processing_fixed_cents: 30,
      processing_borne_by: "seller",
      processing_source: "payout_config",
      processing_config_fallback: false,
    })

    expect(c.prices.available).toBe(true)
    expect(c.prices.unavailable_reason).toBeNull()
    expect(c.prices.margin_ceiling_percent).toBe(94.187)
    expect(c.prices.at_price).toBeNull()

    // Each price is the least that keeps its margin: it passes, and one cent
    // less does not, by settlement's own split.
    const keeps = (price: number, unitCost: number, margin: number) =>
      (settledNet(price, "fee_first") - unitCost) * 100 >= margin * price
    const all = [
      [c.prices.break_even.full_cost, 149, 0],
      [c.prices.break_even.cash_only, 128, 0],
      [c.prices.target, 149, 35],
      ...c.prices.suggested.map((s: { margin_percent: number }) => [s, 149, s.margin_percent]),
    ] as Array<[{ price_cents: number; margin_percent: number; amount_major: number; unreachable_reason: null; pricing: { order: { net_cents: number } } }, number, number]>
    for (const [suggestion, unitCost, margin] of all) {
      expect(suggestion.margin_percent).toBe(margin)
      expect(suggestion.unreachable_reason).toBeNull()
      expect(keeps(suggestion.price_cents, unitCost, margin)).toBe(true)
      expect(keeps(suggestion.price_cents - 1, unitCost, margin)).toBe(false)
      expect(suggestion.pricing.order.net_cents).toBe(settledNet(suggestion.price_cents, "fee_first"))
      expect(suggestion.amount_major).toBe(suggestion.price_cents / 100)
    }
    expect(c.prices.suggested.map((s: { margin_percent: number }) => s.margin_percent)).toEqual([20, 30, 40, 50])
    expect({
      full_cost: c.prices.break_even.full_cost.price_cents,
      cash_only: c.prices.break_even.cash_only.price_cents,
      target: c.prices.target.price_cents,
      suggested: c.prices.suggested.map((s: { price_cents: number }) => s.price_cents),
    }).toEqual({ full_cost: 189, cash_only: 167, target: 302, suggested: [240, 278, 330, 404] })
    expect(c.prices.break_even.full_cost).toMatchObject({ amount_major: 1.89 })
  })

  it("absorbed (the flag off): the same costs, lower floors, and no processing in any of them", async () => {
    const { call, id } = await bakery()
    const res = await withFeeFirst(false, () => call(readCosting, "mem_owner", { params: { id } }))
    const c = res.body.costing
    expect(c.fee_context).toMatchObject({
      model: "absorbed",
      commission_percent: 3,
      processing_percent: 0,
      processing_fixed_cents: 0,
      processing_borne_by: "platform",
      processing_source: "not_charged_to_seller",
    })
    expect(c.cost.cost_per_sold_unit_cents).toBe(149)
    expect(c.prices.margin_ceiling_percent).toBe(97)
    expect({
      full_cost: c.prices.break_even.full_cost.price_cents,
      cash_only: c.prices.break_even.cash_only.price_cents,
      target: c.prices.target.price_cents,
      suggested: c.prices.suggested.map((s: { price_cents: number }) => s.price_cents),
      // target 240 and 50% at 316 while the fee was rounded to nearest: the
      // ledger credits 232.80 and 306.52 there, under the margin.
    }).toEqual({ full_cost: 154, cash_only: 132, target: 242, suggested: [194, 223, 262, 318] })
    for (const s of [c.prices.break_even.full_cost, c.prices.target, ...c.prices.suggested]) {
      expect(s.pricing.order.processing_cents).toBe(0)
      expect(s.pricing.order.net_cents).toBe(settledNet(s.price_cents, "absorbed"))
      expect((settledNet(s.price_cents, "absorbed") - 149) * 100 >= s.margin_percent * s.price_cents).toBe(true)
      expect((settledNet(s.price_cents - 1, "absorbed") - 149) * 100 >= s.margin_percent * (s.price_cents - 1)).toBe(false)
    }
  })

  it("a seller's own rate is used, not the plan's", async () => {
    const { call, id } = await bakery({
      settings: [{ id: "sps_1", seller_id: STORE_A, custom_platform_fee_percent: 10 }],
    })
    const res = await withFeeFirst(true, () => call(readCosting, "mem_owner", { params: { id } }))
    const c = res.body.costing
    expect(c.fee_context).toMatchObject({ commission_percent: 10, commission_source: "seller_override", plan_code: "free" })
    const breakEven = c.prices.break_even.full_cost
    expect(breakEven.price_cents).toBe(202)
    expect(breakEven.pricing.order).toMatchObject({ total_cents: 202, net_cents: settledNet(202, "fee_first", 10) })
    expect(settledNet(202, "fee_first", 10)).toBeGreaterThanOrEqual(149)
    expect(settledNet(201, "fee_first", 10)).toBeLessThan(149)
  })

  it("spoilage, fulfilment and order size change the cost per sold unit and the floor, from the query without being saved", async () => {
    const { call, id, recipes } = await bakery()
    const res = await withFeeFirst(true, () =>
      call(readCosting, "mem_owner", {
        params: { id },
        query: { spoilage_percent: "12.5", fulfilment_cents_per_unit: "25", units_per_order: "6", target_margin_percent: "40", price_cents: "350" },
      })
    )
    expect(res.status).toBe(200)
    const c = res.body.costing
    expect(c.inputs).toEqual({
      yield_qty: 24,
      yield_unit_label: "cookie",
      spoilage_percent: 12.5,
      fulfilment_cents_per_unit: 25,
      units_per_order: 6,
      target_margin_percent: 40,
      price_cents: 350,
      overridden: ["target_margin_percent", "spoilage_percent", "fulfilment_cents_per_unit", "units_per_order", "price_cents"],
    })
    // 3563 / (24 x 0.875) = 169.67 -> 170, + 25. The unit cost to make is unchanged.
    expect(c.cost.unit_cost_cents).toBe(149)
    expect(c.cost.cost_per_sold_unit_cents).toBe(195)
    expect(c.cost.cash_cost_per_sold_unit_cents).toBe(171) // 3063 / 21 = 145.86 -> 146, + 25
    // Six to an order: the order is settled as one charge, one fixed fee.
    const target = c.prices.target
    expect(target.pricing.units_per_order).toBe(6)
    expect(target.pricing.order.total_cents).toBe(6 * target.price_cents)
    expect(target.pricing.order.net_cents).toBe(settledNet(6 * target.price_cents, "fee_first"))
    expect((settledNet(6 * target.price_cents, "fee_first") - 6 * 195) * 100 >= 40 * 6 * target.price_cents).toBe(true)
    expect((settledNet(6 * (target.price_cents - 1), "fee_first") - 6 * 195) * 100 >= 40 * 6 * (target.price_cents - 1)).toBe(false)
    // The price asked about.
    expect(c.prices.at_price).toMatchObject({
      price_cents: 350,
      units_per_order: 6,
      order: { total_cents: 2100, net_cents: settledNet(2100, "fee_first"), cost_cents: 1170 },
    })
    // Nothing was saved.
    expect(recipes[0]).toMatchObject({ spoilage_percent: 0, fulfilment_cents_per_unit: 0, units_per_order: 1, target_margin_percent: 35 })
  })

  it("an unknown yield is unknown: no unit cost, no price, and never a zero", async () => {
    const { call, id } = await bakery()
    await call(updateRecipe, "mem_owner", { params: { id }, body: { yield_qty: null } })
    const res = await withFeeFirst(true, () => call(readCosting, "mem_owner", { params: { id }, query: { price_cents: "300" } }))
    const c = res.body.costing
    expect(c.cost).toMatchObject({
      total_cents: COOKIE_TOTAL,
      total_unknown_reason: null,
      unit_cost_cents: null,
      unit_cash_cost_cents: null,
      cost_per_sold_unit_cents: null,
      cash_cost_per_sold_unit_cents: null,
      unit_cost_unknown_reason: "yield_unknown",
    })
    expect(c.prices).toMatchObject({
      available: false,
      unavailable_reason: "cost_unknown",
      break_even: null,
      target: null,
      suggested: [],
    })
    // What a price pays in fees is still known; what it leaves is not.
    expect(c.prices.at_price).toMatchObject({
      price_cents: 300,
      order: { total_cents: 300, net_cents: settledNet(300, "fee_first"), cost_cents: null, profit_cents: null },
      margin_percent: null,
    })
    expect(JSON.stringify(c.prices)).not.toContain('"price_cents":0')
  })

  it("a line with no price is not free: the total is unknown and no price is quoted", async () => {
    const { call, id } = await bakery()
    await call(replaceLines, "mem_owner", {
      params: { id },
      body: {
        lines: [
          { category: "material", label: "Flour", quantity: 1.25, unit: "lb", unit_amount_cents: 80 },
          { category: "material", label: "Honey", quantity: 200, unit: "g" }, // no price yet
          { category: "packaging", label: "Bags" }, // nothing but a name
        ],
      },
    })
    const res = await withFeeFirst(true, () => call(readCosting, "mem_owner", { params: { id } }))
    const c = res.body.costing
    expect(c.cost).toMatchObject({
      line_count: 3,
      priced_line_count: 1,
      unpriced_lines: [
        { id: expect.any(String), position: 1, label: "Honey" },
        { id: expect.any(String), position: 2, label: "Bags" },
      ],
      priced_lines_total_cents: 100,
      total_cents: null,
      total_unknown_reason: "unpriced_lines",
      cash_outlay_cents: null,
      in_kind_cents: null,
      by_category: null,
      unit_cost_cents: null,
      cost_per_sold_unit_cents: null,
      unit_cost_unknown_reason: "unpriced_lines",
    })
    expect(c.prices).toMatchObject({ available: false, unavailable_reason: "cost_unknown", suggested: [], break_even: null })
  })

  it("a recipe with no lines has no cost, which is not a cost of zero", async () => {
    const { call } = makeWorld()
    const created = await call(createRecipe, "mem_owner", { body: { name: "Empty", yield_qty: 10 } })
    const res = await withFeeFirst(true, () => call(readCosting, "mem_owner", { params: { id: created.body.production_recipe.id } }))
    expect(res.body.costing.cost).toMatchObject({
      line_count: 0,
      total_cents: null,
      total_unknown_reason: "no_lines",
      unit_cost_cents: null,
      unit_cost_unknown_reason: "no_lines",
    })
    expect(res.body.costing.prices).toMatchObject({ available: false, unavailable_reason: "cost_unknown" })
  })

  it("a margin the fees put out of reach has no price, and says why", async () => {
    const { call, id } = await bakery()
    const res = await withFeeFirst(true, () =>
      call(readCosting, "mem_owner", { params: { id }, query: { target_margin_percent: "95" } })
    )
    expect(res.body.costing.prices.target).toEqual({
      margin_percent: 95,
      price_cents: null,
      unreachable_reason: "margin_above_fee_ceiling",
      amount_major: null,
      pricing: null,
    })
    // The others are unaffected.
    expect(res.body.costing.prices.suggested.map((s: { price_cents: number }) => s.price_cents)).toEqual([240, 278, 330, 404])
  })

  it("a processing rate that cannot be read: the documented default is used, and the answer says so", async () => {
    // The commission's read succeeds, the processing read fails.
    const { call, id } = await bakery({ configThrowsFrom: 2 })
    const res = await withFeeFirst(true, () => call(readCosting, "mem_owner", { params: { id } }))
    expect(res.status).toBe(200)
    const c = res.body.costing
    expect(c.fee_context).toMatchObject({
      model: "fee_first",
      processing_percent: 2.9,
      processing_fixed_cents: 30,
      processing_source: "documented_default",
      processing_config_fallback: true,
    })
    expect(c.assumptions.map((a: { key: string }) => a.key)).toContain("processing_default_used")
    expect(c.prices.break_even.full_cost.price_cents).toBe(189)
  })

  it("fees that cannot be read at all: the costs are stated and no price is quoted", async () => {
    const { call, id } = await bakery({ configThrowsFrom: 1 })
    const res = await withFeeFirst(true, () => call(readCosting, "mem_owner", { params: { id }, query: { price_cents: "300" } }))
    expect(res.status).toBe(200)
    const c = res.body.costing
    expect(c.fee_context).toBeNull()
    expect(c.cost).toMatchObject({ total_cents: COOKIE_TOTAL, cost_per_sold_unit_cents: 149 })
    expect(c.prices).toEqual({
      available: false,
      unavailable_reason: "fee_context_unavailable",
      margin_ceiling_percent: null,
      break_even: null,
      target: null,
      suggested: [],
      at_price: null,
    })
    expect(c.assumptions.map((a: { key: string }) => a.key)).toContain("fees_unavailable")
  })

  it("orders the label ingredients by weight, or says which line stops it", async () => {
    const { call, id } = await bakery()
    const res = await call(readCosting, "mem_owner", { params: { id } })
    expect(res.body.costing.label).toEqual({
      ingredients_by_weight: [
        { label: "Flour", weight_grams: 1.25 * 453.59237, position: 0 },
        { label: "Sugar", weight_grams: 300, position: 2 },
        { label: "Butter", weight_grams: 8 * 28.349523125, position: 1 },
      ],
      ingredients_by_weight_unknown_reason: null,
      ingredients_by_weight_blocking_lines: [],
      declared_allergens: ["milk", "wheat"],
    })

    await call(replaceLines, "mem_owner", {
      params: { id },
      body: {
        lines: [
          { category: "material", label: "Flour", quantity: 500, unit: "g", amount_cents: 100 },
          { category: "material", label: "Milk", quantity: 1, unit: "cup", amount_cents: 60 },
        ],
      },
    })
    const blocked = await call(readCosting, "mem_owner", { params: { id } })
    expect(blocked.body.costing.label).toMatchObject({
      ingredients_by_weight: null,
      ingredients_by_weight_unknown_reason: "non_weight_unit",
      ingredients_by_weight_blocking_lines: ["Milk"],
    })
  })

  it("says what the numbers assume, by fee model", async () => {
    const { call, id } = await bakery()
    const keysOf = (res: { body: Record<string, any> }) =>
      (res.body.costing.assumptions as { key: string; text: string }[]).map((a) => a.key)
    const feeFirst = await withFeeFirst(true, () => call(readCosting, "mem_owner", { params: { id }, query: { units_per_order: "6" } }))
    expect(keysOf(feeFirst)).toEqual([
      "floor_from_your_costs",
      "rounding",
      "spoilage",
      "labour_at_your_rate",
      "in_kind_inputs_count",
      "fee_model_fee_first",
      "fixed_fee_spread_over_order",
      "processing_is_an_estimate",
      "fees_on_shipping_and_tax_not_modelled",
      "not_modelled",
    ])
    const textOf = (res: { body: Record<string, any> }, key: string) =>
      res.body.costing.assumptions.find((a: { key: string }) => a.key === key).text as string
    const text = (key: string) => textOf(feeFirst, key)
    expect(text("fixed_fee_spread_over_order")).toContain("over 6 unit(s) per order")
    expect(text("fee_model_fee_first")).toContain("2.9% + 30 cents per order")
    expect(text("floor_from_your_costs")).toContain("not market prices")
    // Both fees are taken on shipping (measured on Postgres, PL-5 review).
    expect(text("fees_on_shipping_and_tax_not_modelled")).toMatch(/Card processing is charged on the whole payment.*platform fee is charged on .*subtotal, which includes shipping/)
    expect(text("rounding")).toContain("exactly as FBM pays it out")
    expect(text("spoilage")).toContain("plus fulfilment per unit (0 cents here)")

    const absorbed = await withFeeFirst(false, () => call(readCosting, "mem_owner", { params: { id } }))
    expect(keysOf(absorbed)).toEqual([
      "floor_from_your_costs",
      "rounding",
      "spoilage",
      "labour_at_your_rate",
      "in_kind_inputs_count",
      "fee_model_absorbed",
      "fees_on_shipping_and_tax_not_modelled",
      "not_modelled",
    ])
    expect(textOf(absorbed, "fees_on_shipping_and_tax_not_modelled")).toMatch(/platform fee is charged on the order's subtotal, which includes any shipping/)
    expect(textOf(absorbed, "rounding")).toContain("platform fee is rounded up")
    // No fees, no price: the rounding sentence speaks only of costs.
    const none = pricingAssumptions(null, { spoilage_percent: 0, units_per_order: 1 })
    expect(none.find((a) => a.key === "rounding")?.text).toBe("Costs are rounded up to the next cent.")
    expect(none.map((a) => a.key)).not.toContain("fees_on_shipping_and_tax_not_modelled")
  })
})
