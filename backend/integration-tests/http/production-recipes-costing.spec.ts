import type { Configuration } from "@mikro-orm/core"
import type { AbstractSqlDriver } from "@mikro-orm/knex"
import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { SELLER_MODULE } from "@mercurjs/b2c-core/modules/seller"
import { PAYOUT_BREAKDOWN_MODULE } from "../../src/modules/payout-breakdown"
import { computeFeeFirstSplit } from "../../src/modules/payout-breakdown/fee-first"
import { PRODUCTION_COSTING_MODULE } from "../../src/modules/production-costing"
import { Migration20261129CreateProductionRecipes } from "../../src/modules/production-costing/migrations/Migration20261129CreateProductionRecipes"
import { VENDOR_PLAN_MODULE } from "../../src/modules/vendor-plan"
import {
  authHeader,
  createAuthenticatedSeller,
  safe,
  type AuthenticatedSeller,
} from "./helpers/seller-auth"

jest.setTimeout(300 * 1000)

/**
 * Recipe costing (Plates Phase 5, PL-5) on the real server and a database
 * built from the migrations.
 *
 * What only this can show: the two new tables take what the models write (a
 * missing `raw_` twin fails every insert here and nowhere else, SD-63);
 * NUMERIC quantities come back from Postgres as numbers; another store's
 * recipe is 404 through the real vendor gate, where the actor is a member id;
 * the seller's own platform-fee rate and the fee model in force reach the
 * price; the flag off answers as the neighbouring costing routes do.
 *
 * Every seller is on the free plan (a 3% platform fee) and every actor is a
 * real member id: each store is made by Mercur's createSellerWorkflow and its
 * owner signs in through Medusa's own route (`createAuthenticatedSeller`).
 *
 * Two flag states in one runner: the gates and `feeFirstSplitEnabled()` read
 * `process.env` on every request (`shared/feature-flags.ts`) and nothing
 * reads these flags at boot, so setting or unsetting them in this process is
 * the state of a server started that way. `production-costing-every-plan`
 * runs its flags-off cases the same way.
 *
 * The runner truncates the database after each test, so each test makes its
 * own stores.
 *
 * Budget: every POST under /auth spends the auth limiter's 20 a minute per
 * address (`shared/rate-limiter.ts`), and a store made with
 * `createAuthenticatedSeller` spends two (register, sign in). This file makes
 * nine stores: 18. A tenth would make the last test fail to sign in, so the
 * first test does the work of two, and the fee tests share one store.
 */

const COSTING_FLAG = "FF_PRODUCTION_COSTING_V1"
const LEDGER_FLAG = "FF_PRODUCTION_LEDGER_V1"
const FEE_FIRST_FLAG = "FF_FEE_FIRST_SPLIT_V1"

medusaIntegrationTestRunner({
  inApp: true,
  env: {
    [COSTING_FLAG]: "true",
    [LEDGER_FLAG]: "true",
  },
  testSuite: ({ api, getContainer }) => {
    /* eslint-disable @typescript-eslint/no-explicit-any */
    const container = () => getContainer() as any
    let n = 0
    const uid = () => `${Date.now().toString(36)}${(++n).toString(36)}`

    const freeStore = (name: string) =>
      createAuthenticatedSeller({ api, getContainer, storeName: `${name} ${uid()}`, planCode: "free" })

    /** A product linked to a store through Mercur's seller-product link. */
    async function makeProduct(sellerId: string) {
      const id = uid()
      const [product] = await container()
        .resolve(Modules.PRODUCT)
        .createProducts([{ title: `Cookies ${id}`, handle: `cookies-${id}`, status: "published" }])
      await container()
        .resolve(ContainerRegistrationKeys.LINK)
        .create({ [SELLER_MODULE]: { seller_id: sellerId }, [Modules.PRODUCT]: { product_id: product.id } })
      return product.id as string
    }

    /** Set or unset env names for the length of `run`, then put them back. */
    const withEnv = async (values: Record<string, string | undefined>, run: () => Promise<void>) => {
      const kept = Object.keys(values).map((name) => [name, process.env[name]] as const)
      for (const [name, value] of Object.entries(values)) {
        if (value === undefined) delete process.env[name]
        else process.env[name] = value
      }
      try {
        await run()
      } finally {
        for (const [name, value] of kept) {
          if (value === undefined) delete process.env[name]
          else process.env[name] = value
        }
      }
    }
    const feeFirst = (run: () => Promise<void>) => withEnv({ [FEE_FIRST_FLAG]: "true" }, run)
    const absorbed = (run: () => Promise<void>) => withEnv({ [FEE_FIRST_FLAG]: undefined }, run)

    const BASE = "/vendor/production-recipes"
    const create = (who: { token: string }, body: Record<string, unknown>) =>
      safe(api.post(BASE, body, authHeader(who.token)))
    const read = (who: { token: string }, id: string) => safe(api.get(`${BASE}/${id}`, authHeader(who.token)))
    const update = (who: { token: string }, id: string, body: Record<string, unknown>) =>
      safe(api.post(`${BASE}/${id}`, body, authHeader(who.token)))
    const remove = (who: { token: string }, id: string) => safe(api.delete(`${BASE}/${id}`, authHeader(who.token)))
    const setLines = (who: { token: string }, id: string, lines: Record<string, unknown>[]) =>
      safe(api.post(`${BASE}/${id}/lines`, { lines }, authHeader(who.token)))
    const costingOf = (who: { token: string }, id: string, query = "") =>
      safe(api.get(`${BASE}/${id}/costing${query}`, authHeader(who.token)))

    const COOKIE_LINES = [
      { category: "material", label: "Flour", quantity: 1.25, unit: "lb", unit_amount_cents: 80, allergens: ["wheat"], price_note: "5 lb bag, $4.00" },
      { category: "material", label: "Butter", quantity: 8, unit: "oz", amount_cents: 350, allergens: ["milk"] },
      { category: "material", label: "Sugar", quantity: 0.3, unit: "kg", unit_amount_cents: 250 },
      { category: "labor", label: "Baking", quantity: 1.5, unit: "hour", unit_amount_cents: 1500 },
      { category: "packaging", label: "Bags", quantity: 24, unit: "each", unit_amount_cents: 12 },
      { category: "labor", label: "Friend's help", source: "donated", amount_cents: 500 },
    ]
    // 100 + 350 + 75 + 2250 + 288 + 500
    const COOKIE_TOTAL = 3563

    /** A 24-cookie recipe with six lines, for `who`'s store. */
    async function cookieRecipe(who: AuthenticatedSeller, extra: Record<string, unknown> = {}) {
      const made = await create(who, { name: "Oat cookies", yield_qty: 24, yield_unit_label: "cookie", target_margin_percent: 35, ...extra })
      expect(made.status).toBe(201)
      const id: string = made.data.production_recipe.id
      const lined = await setLines(who, id, COOKIE_LINES)
      expect(lined.status).toBe(200)
      return { id, made, lined }
    }

    /**
     * What the settlement pays the seller on an order: fee-first, by its own
     * split; absorbed, the ledger's unrounded total x (1 - rate) with the fee
     * rounded up to a whole cent, as the costing states it (rates of at most
     * 4 decimals, in integers).
     */
    const settledNet = (total: number, model: "fee_first" | "absorbed", rate = 3) =>
      model === "fee_first"
        ? computeFeeFirstSplit({
            sellers: [{ sellerId: "s", subtotalCents: total, feePercent: rate }],
            processingPercent: 2.9,
            processingFixedCents: 30,
          }).sellers[0].sellerNetCents
        : total - Math.floor((total * Math.round(rate * 10_000) + 999_999) / 1_000_000)
    /** `price` keeps `margin` on `unitCost`, and one cent less does not. */
    const isTheFloor = (price: number, unitCost: number, margin: number, model: "fee_first" | "absorbed", rate = 3) =>
      (settledNet(price, model, rate) - unitCost) * 100 >= margin * price &&
      !((settledNet(price - 1, model, rate) - unitCost) * 100 >= margin * (price - 1))

    describe("a seller on the free plan", () => {
      it("builds a recipe on the migrated tables, reads it back with numbers for numbers, and reads its costing", async () => {
        const seller = await freeStore("Recipe Bakery")
        const [assignment] = await container().resolve(VENDOR_PLAN_MODULE).listVendorPlanAssignments({ seller_id: seller.seller.id })
        expect(assignment.plan_code).toBe("free")
        expect(seller.actorId.startsWith("mem_")).toBe(true)

        const { id, made } = await cookieRecipe(seller)
        expect(made.data.production_recipe).toMatchObject({
          seller_id: seller.seller.id,
          name: "Oat cookies",
          product_id: null,
          yield_qty: 24,
          spoilage_percent: 0,
          fulfilment_cents_per_unit: 0,
          units_per_order: 1,
          target_margin_percent: 35,
          currency_code: "usd",
          lines: [],
        })

        // Read back from Postgres, where each of these is a NUMERIC column.
        const got = await read(seller, id)
        expect(got.status).toBe(200)
        const recipe = got.data.production_recipe
        expect({
          yield_qty: typeof recipe.yield_qty,
          spoilage_percent: typeof recipe.spoilage_percent,
          fulfilment_cents_per_unit: typeof recipe.fulfilment_cents_per_unit,
          units_per_order: typeof recipe.units_per_order,
          target_margin_percent: typeof recipe.target_margin_percent,
        }).toEqual({
          yield_qty: "number",
          spoilage_percent: "number",
          fulfilment_cents_per_unit: "number",
          units_per_order: "number",
          target_margin_percent: "number",
        })
        expect(recipe.lines.map((l: any) => [l.position, l.label, l.quantity, l.unit, l.unit_amount_cents, l.amount_cents])).toEqual([
          [0, "Flour", 1.25, "lb", 80, 100],
          [1, "Butter", 8, "oz", null, 350],
          [2, "Sugar", 0.3, "kg", 250, 75],
          [3, "Baking", 1.5, "hour", 1500, 2250],
          [4, "Bags", 24, "each", 12, 288],
          [5, "Friend's help", null, "each", null, 500],
        ])
        for (const line of recipe.lines) {
          expect(typeof line.amount_cents).toBe("number")
          expect(Object.keys(line).filter((k) => k.startsWith("raw_") || k === "seller_id")).toEqual([])
        }
        expect(recipe.lines[0]).toMatchObject({ on_label: true, is_cash_outlay: true, allergens: ["wheat"], price_note: "5 lb bag, $4.00" })
        expect(recipe.lines[5]).toMatchObject({ source: "donated", on_label: false, is_cash_outlay: false })
        expect(Object.keys(recipe).filter((k) => k.startsWith("raw_"))).toEqual([])

        // What the tables hold: every row under the store, never the member.
        const service = container().resolve(PRODUCTION_COSTING_MODULE)
        const recipeRows = await service.listProductionRecipes({})
        const lineRows = await service.listProductionRecipeLines({})
        expect(recipeRows.map((r: any) => r.seller_id)).toEqual([seller.seller.id])
        expect(new Set(lineRows.map((r: any) => r.seller_id))).toEqual(new Set([seller.seller.id]))
        expect(lineRows).toHaveLength(6)
        // Recorded, not assumed: what a read of the NUMERIC columns hands the
        // service (the DTO coerces either way).
        const flour = lineRows.find((r: any) => r.label === "Flour")
        console.log(
          "PL5_STORED_READ_TYPES " +
            JSON.stringify({
              "production_recipe.yield_qty": typeof recipeRows[0].yield_qty,
              "production_recipe.spoilage_percent": typeof recipeRows[0].spoilage_percent,
              "production_recipe.units_per_order": typeof recipeRows[0].units_per_order,
              "production_recipe_line.quantity": typeof flour.quantity,
              "production_recipe_line.amount_cents": typeof flour.amount_cents,
              "production_recipe_line.raw_quantity": flour.raw_quantity,
            })
        )
        expect(Number(flour.quantity)).toBe(1.25)
        expect(flour.raw_quantity).toMatchObject({ value: "1.25" })

        // The list: the store's recipes, without lines.
        const listed = await safe(api.get(BASE, authHeader(seller.token)))
        expect(listed.status).toBe(200)
        expect(listed.data.count).toBe(1)
        expect(listed.data.production_recipes[0]).toMatchObject({ id, name: "Oat cookies", yield_qty: 24 })
        expect("lines" in listed.data.production_recipes[0]).toBe(false)

        // The costing, fee-first: costs, floors and what each price pays, to
        // the cent of the settlement's split.
        await feeFirst(async () => {
          const res = await costingOf(seller, id, "?price_cents=350")
          expect(res.status).toBe(200)
          const c = res.data.costing
          // For the hand-back: a real answer from this route.
          console.log("PL5_COSTING_EXAMPLE " + JSON.stringify(res.data))

          expect(c.cost).toEqual({
            line_count: 6,
            priced_line_count: 6,
            unpriced_lines: [],
            priced_lines_total_cents: COOKIE_TOTAL,
            total_cents: COOKIE_TOTAL,
            total_unknown_reason: null,
            cash_outlay_cents: 3063,
            in_kind_cents: 500,
            by_category: { material: 525, labor: 2750, packaging: 288, freight_in: 0, overhead: 0 },
            unit_cost_cents: 149,
            unit_cash_cost_cents: 128,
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
          expect(c.prices.margin_ceiling_percent).toBe(94.187)

          const priced = {
            full_cost: c.prices.break_even.full_cost.price_cents,
            cash_only: c.prices.break_even.cash_only.price_cents,
            target: c.prices.target.price_cents,
            suggested: c.prices.suggested.map((s: any) => s.price_cents),
          }
          expect(priced).toEqual({ full_cost: 189, cash_only: 167, target: 302, suggested: [240, 278, 330, 404] })
          // Each is the least price that keeps its margin, by the functions
          // the settlement runs.
          expect(isTheFloor(189, 149, 0, "fee_first")).toBe(true)
          expect(isTheFloor(167, 128, 0, "fee_first")).toBe(true)
          expect(isTheFloor(302, 149, 35, "fee_first")).toBe(true)
          c.prices.suggested.forEach((s: any) => {
            expect(isTheFloor(s.price_cents, 149, s.margin_percent, "fee_first")).toBe(true)
            expect(s.pricing.order.net_cents).toBe(settledNet(s.price_cents, "fee_first"))
            expect(s.amount_major).toBe(s.price_cents / 100)
          })
          expect(c.prices.at_price).toMatchObject({
            price_cents: 350,
            order: { total_cents: 350, net_cents: settledNet(350, "fee_first"), cost_cents: 149 },
          })
          expect(c.label.ingredients_by_weight.map((x: any) => x.label)).toEqual(["Flour", "Sugar", "Butter"])
          expect(c.label.declared_allergens).toEqual(["milk", "wheat"])
        })
      })

      it("an unknown yield and an unpriced line are unknown on Postgres too (null with a reason, never 0), and the tables refuse what the routes refuse", async () => {
        const seller = await freeStore("Unknowns Bakery")
        const made = await create(seller, { name: "Jam" })
        const id: string = made.data.production_recipe.id
        expect(made.data.production_recipe.yield_qty).toBeNull()
        await setLines(seller, id, [
          { category: "material", label: "Berries", quantity: 2, unit: "lb", unit_amount_cents: 450 },
          { category: "material", label: "Pectin", quantity: 30, unit: "g" },
        ])
        // Stored as null, not as 0.
        const lineRows = await container().resolve(PRODUCTION_COSTING_MODULE).listProductionRecipeLines({ recipe_id: id })
        const pectin = lineRows.find((r: any) => r.label === "Pectin")
        expect([pectin.amount_cents, pectin.unit_amount_cents, pectin.raw_amount_cents]).toEqual([null, null, null])

        await feeFirst(async () => {
          const c = (await costingOf(seller, id)).data.costing
          expect(c.cost).toMatchObject({
            priced_lines_total_cents: 900,
            total_cents: null,
            total_unknown_reason: "unpriced_lines",
            unit_cost_cents: null,
            cost_per_sold_unit_cents: null,
            unit_cost_unknown_reason: "unpriced_lines",
          })
          expect(c.cost.unpriced_lines.map((l: any) => l.label)).toEqual(["Pectin"])
          expect(c.prices).toMatchObject({ available: false, unavailable_reason: "cost_unknown", suggested: [], break_even: null, target: null })

          // Price the line: the total is known, the yield still is not.
          await setLines(seller, id, [
            { category: "material", label: "Berries", quantity: 2, unit: "lb", unit_amount_cents: 450 },
            { category: "material", label: "Pectin", quantity: 30, unit: "g", amount_cents: 120 },
          ])
          const priced = (await costingOf(seller, id)).data.costing
          expect(priced.cost).toMatchObject({ total_cents: 1020, unit_cost_cents: null, unit_cost_unknown_reason: "yield_unknown" })
          expect(priced.prices).toMatchObject({ available: false, unavailable_reason: "cost_unknown", suggested: [] })

          // Give the yield: now there is a price.
          expect((await update(seller, id, { yield_qty: 6 })).status).toBe(200)
          const known = (await costingOf(seller, id)).data.costing
          expect(known.cost).toMatchObject({ total_cents: 1020, unit_cost_cents: 170, unit_cost_unknown_reason: null })
          expect(known.prices.available).toBe(true)
          expect(isTheFloor(known.prices.break_even.full_cost.price_cents, 170, 0, "fee_first")).toBe(true)
        })

        // The tables refuse what the routes refuse, and a fractional yield is
        // stored exactly.
        const service = container().resolve(PRODUCTION_COSTING_MODULE)
        const countBefore = (await service.listProductionRecipes({})).length
        const base = { seller_id: seller.seller.id, name: "Direct write" }
        for (const bad of [
          { spoilage_percent: 100 },
          { spoilage_percent: -1 },
          { yield_qty: 0 },
          { units_per_order: 0 },
          { target_margin_percent: 100 },
          { fulfilment_cents_per_unit: -1 },
        ]) {
          await expect(service.createProductionRecipes({ ...base, ...bad })).rejects.toThrow()
        }
        expect(await service.listProductionRecipes({})).toHaveLength(countBefore)

        const granola = await create(seller, { name: "Granola", yield_qty: 2.5, spoilage_percent: 12.5, target_margin_percent: 33.33 })
        expect(granola.status).toBe(201)
        const got = (await read(seller, granola.data.production_recipe.id)).data.production_recipe
        expect([got.yield_qty, got.spoilage_percent, got.target_margin_percent]).toEqual([2.5, 12.5, 33.33])

        // What the store would hand back as 0 is refused (PL-5 review). A
        // bigNumber column reads anything at or below MEDUSA_EPSILON (0.0001)
        // as 0 and writes that 0 to the NUMERIC column: a yield or quantity of
        // 0.0001 then failed its `> 0` CHECK (a 500), and a spoilage or margin
        // of 0.0001 was saved as 0. An 11-decimal yield got past a float test.
        for (const body of [{ yield_qty: 0.0001 }, { spoilage_percent: 0.0001 }, { target_margin_percent: 0.0001 }, { yield_qty: 0.99999999995 }]) {
          const refused = await create(seller, { name: "Too fine", ...body })
          expect([refused.status, refused.data.type]).toEqual([400, "invalid_data"])
        }
        // The smallest size above it is held exactly, in the column and the answer.
        const fine = await create(seller, { name: "Saffron", yield_qty: 0.0002, spoilage_percent: 0.0002, target_margin_percent: 99.9999 })
        expect(fine.status).toBe(201)
        const fineId: string = fine.data.production_recipe.id
        expect((await setLines(seller, fineId, [{ category: "material", label: "Saffron", quantity: 0.0001, unit: "kg", amount_cents: 1 }])).status).toBe(400)
        const fineLines = await setLines(seller, fineId, [{ category: "material", label: "Saffron", quantity: 0.0002, unit: "kg", unit_amount_cents: 100_000_000 }])
        expect(fineLines.status).toBe(200)
        expect(fineLines.data.production_recipe.lines[0]).toMatchObject({ quantity: 0.0002, amount_cents: 20_000 })
        const pg = container().resolve(ContainerRegistrationKeys.PG_CONNECTION)
        const stored = (await pg.raw(`SELECT yield_qty::text AS y, spoilage_percent::text AS s, target_margin_percent::text AS m FROM production_recipe WHERE id = ?`, [fineId])).rows[0]
        expect(stored).toEqual({ y: "0.0002", s: "0.0002", m: "99.9999" })
        const storedLine = (await pg.raw(`SELECT quantity::text AS q FROM production_recipe_line WHERE recipe_id = ?`, [fineId])).rows[0]
        expect(storedLine).toEqual({ q: "0.0002" })
        const fineBack = (await read(seller, fineId)).data.production_recipe
        expect([fineBack.yield_qty, fineBack.spoilage_percent, fineBack.target_margin_percent, fineBack.lines[0].quantity]).toEqual([0.0002, 0.0002, 99.9999, 0.0002])

        // A write that waits for another write of the same recipe gives up
        // after RECIPE_LOCK_TIMEOUT_MS with a 409 and saves nothing (PL-5
        // review, finding 8): here another transaction holds the row lock.
        const held = await pg.transaction()
        try {
          await held.raw(`SELECT id FROM production_recipe WHERE id = ? FOR UPDATE`, [fineId])
          const started = Date.now()
          const blocked = await setLines(seller, fineId, [{ category: "material", label: "While held", amount_cents: 1 }])
          const waited = Date.now() - started
          expect([blocked.status, blocked.data]).toEqual([409, { type: "conflict", message: "Production recipe is being changed by another request. Nothing was saved; try again." }])
          expect(waited).toBeGreaterThanOrEqual(900)
          expect(waited).toBeLessThan(5000)
          expect((await remove(seller, fineId)).status).toBe(409)
          // A read takes no lock and is not held up.
          expect((await costingOf(seller, fineId)).status).toBe(200)
        } finally {
          await held.commit()
        }
        expect((await read(seller, fineId)).data.production_recipe.lines.map((l: any) => l.label)).toEqual(["Saffron"])
        expect((await setLines(seller, fineId, [{ category: "material", label: "After", amount_cents: 1 }])).status).toBe(200)
      })
    })

    describe("another store's recipe", () => {
      it("is 404 on every verb, is in no list, and stays exactly as it was; the store never comes from the request", async () => {
        const a = await freeStore("Owner Bakery")
        const b = await freeStore("Other Bakery")
        // Both actors are members, and neither is its store's id.
        expect([a.actorId.startsWith("mem_"), b.actorId.startsWith("mem_")]).toEqual([true, true])
        const { id } = await cookieRecipe(a)
        const before = JSON.stringify((await read(a, id)).data)
        const NOT_FOUND = { status: 404, data: { type: "not_found", message: "Production recipe not found" } }
        const answer = (res: any) => ({ status: res.status, data: res.data })

        expect(answer(await read(b, id))).toEqual(NOT_FOUND)
        expect(answer(await update(b, id, { name: "Mine now" }))).toEqual(NOT_FOUND)
        expect(answer(await setLines(b, id, [{ category: "material", label: "x", amount_cents: 1 }]))).toEqual(NOT_FOUND)
        expect(answer(await setLines(b, id, []))).toEqual(NOT_FOUND)
        expect(answer(await costingOf(b, id))).toEqual(NOT_FOUND)
        expect(answer(await costingOf(b, id, "?price_cents=500"))).toEqual(NOT_FOUND)
        expect(answer(await remove(b, id))).toEqual(NOT_FOUND)
        // The same answer as for an id that names nothing, bad body or not.
        expect(answer(await read(b, "prec_does_not_exist"))).toEqual(NOT_FOUND)
        expect(answer(await update(b, id, { spoilage_percent: 500 }))).toEqual(NOT_FOUND)
        expect(answer(await update(b, "prec_does_not_exist", { spoilage_percent: 500 }))).toEqual(NOT_FOUND)

        const bList = await safe(api.get(BASE, authHeader(b.token)))
        expect({ status: bList.status, count: bList.data.count, recipes: bList.data.production_recipes }).toEqual({
          status: 200,
          count: 0,
          recipes: [],
        })
        // A query that names store A changes nothing.
        const bListA = await safe(api.get(`${BASE}?seller_id=${a.seller.id}`, authHeader(b.token)))
        expect(bListA.data.count).toBe(0)
        expect((await safe(api.get(`${BASE}/${id}?seller_id=${a.seller.id}`, authHeader(b.token)))).status).toBe(404)

        // Untouched, and still six lines.
        expect(JSON.stringify((await read(a, id)).data)).toBe(before)
        expect(await container().resolve(PRODUCTION_COSTING_MODULE).listProductionRecipeLines({ recipe_id: id })).toHaveLength(6)

        // A body that names a store is refused, and nothing is written for
        // anyone: the store is the caller's, and only the caller's.
        const planted = await create(b, { name: "Planted", seller_id: a.seller.id })
        expect(planted.status).toBe(400)
        expect(planted.data.type).toBe("invalid_data")
        expect((await update(a, id, { seller_id: b.seller.id })).status).toBe(400)
        expect((await safe(api.post(`${BASE}/${id}/lines`, { lines: [], seller_id: b.seller.id }, authHeader(a.token)))).status).toBe(400)
        expect((await costingOf(a, id, `?seller_id=${b.seller.id}`)).status).toBe(400)
        const rows = await container().resolve(PRODUCTION_COSTING_MODULE).listProductionRecipes({})
        expect(rows.map((r: any) => r.seller_id)).toEqual([a.seller.id])
        expect(JSON.stringify((await read(a, id)).data)).toBe(before)

        // No token: 401 on every route.
        const none = { headers: {} }
        const statuses = [
          (await safe(api.get(BASE, none))).status,
          (await safe(api.post(BASE, { name: "x" }, none))).status,
          (await safe(api.get(`${BASE}/${id}`, none))).status,
          (await safe(api.post(`${BASE}/${id}`, { name: "x" }, none))).status,
          (await safe(api.delete(`${BASE}/${id}`, none))).status,
          (await safe(api.post(`${BASE}/${id}/lines`, { lines: [] }, none))).status,
          (await safe(api.get(`${BASE}/${id}/costing`, none))).status,
        ]
        expect(statuses).toEqual([401, 401, 401, 401, 401, 401, 401])
        expect(JSON.stringify((await read(a, id)).data)).toBe(before)

        // And the owner can still remove it; the lines go with it.
        expect((await remove(a, id)).data).toEqual({ id, deleted: true })
        expect((await read(a, id)).status).toBe(404)
        expect(await container().resolve(PRODUCTION_COSTING_MODULE).listProductionRecipeLines({ recipe_id: id })).toEqual([])
      })
    })

    describe("linking a product", () => {
      it("the store's own product links; another store's, and one that does not exist, are refused alike", async () => {
        const a = await freeStore("Product Bakery")
        const b = await freeStore("Rival Bakery")
        const mine = await makeProduct(a.seller.id)
        const theirs = await makeProduct(b.seller.id)
        const REFUSED = { status: 403, data: { type: "not_allowed", message: "product_id is not a product of your store" } }
        const answer = (res: any) => ({ status: res.status, data: res.data })

        const linked = await create(a, { name: "Linked", product_id: mine })
        expect(linked.status).toBe(201)
        expect(linked.data.production_recipe.product_id).toBe(mine)

        expect(answer(await create(a, { name: "Borrowed", product_id: theirs }))).toEqual(REFUSED)
        expect(answer(await create(a, { name: "Made up", product_id: "prod_does_not_exist" }))).toEqual(REFUSED)
        const id: string = linked.data.production_recipe.id
        expect(answer(await update(a, id, { product_id: theirs, name: "Changed" }))).toEqual(REFUSED)
        // Refused whole: the name did not change either.
        expect((await read(a, id)).data.production_recipe).toMatchObject({ name: "Linked", product_id: mine })
        const rows = await container().resolve(PRODUCTION_COSTING_MODULE).listProductionRecipes({})
        expect(rows.map((r: any) => [r.name, r.product_id])).toEqual([["Linked", mine]])

        // Store B may link its own, and A's product is refused to B.
        expect((await create(b, { name: "Theirs", product_id: theirs })).status).toBe(201)
        expect(answer(await create(b, { name: "Borrowed back", product_id: mine }))).toEqual(REFUSED)

        // null unlinks.
        const cleared = await update(a, id, { product_id: null })
        expect(cleared.status).toBe(200)
        expect(cleared.data.production_recipe.product_id).toBeNull()

        // Contract bodies only (PL-5 review, finding 9), on Store B's budget.
        // A NUL, which Postgres refuses in text and JSONB, was a 500.
        const NOT_FOUND = { status: 404, data: { type: "not_found", message: "Production recipe not found" } }
        const nul = await create(b, { name: "Nul\u0000cake" })
        expect([nul.status, nul.data.type]).toEqual([400, "invalid_data"])
        const plain = await create(b, { name: "Plain cake" })
        const plainId: string = plain.data.production_recipe.id
        const nulLine = await setLines(b, plainId, [{ category: "material", label: "Flour\u0000", amount_cents: 1, allergens: ["wheat\u0000"] }])
        expect([nulLine.status, nulLine.data.type]).toEqual([400, "invalid_data"])
        expect(answer(await read(b, `${plainId}%00`))).toEqual(NOT_FOUND)

        // An update racing a delete: 4 of 12 answered Medusa's own
        // `ProductionRecipe with id "…" not found`. Every answer is now 200,
        // or the contract's 404 word for word, and nothing is left half done.
        const raced: string[] = []
        for (let round = 0; round < 12; round++) {
          const made = await create(b, { name: `Race ${round}` })
          const rid: string = made.data.production_recipe.id
          const [u, d] = await Promise.all([update(b, rid, { name: "renamed", yield_qty: 12 }), remove(b, rid)])
          raced.push(`${u.status}/${d.status}`)
          if (u.status === 200) expect(u.data.production_recipe).toMatchObject({ id: rid, name: "renamed", yield_qty: 12 })
          else expect(answer(u)).toEqual(NOT_FOUND)
          expect(d.status).toBe(200)
          expect(answer(await read(b, rid))).toEqual(NOT_FOUND)
        }
        expect(raced.every((r) => r === "200/200" || r === "404/200")).toBe(true)
      })
    })

    describe("the fees in the price are the seller's own, in the model in force", () => {
      it("the fee model changes with FF_FEE_FIRST_SPLIT_V1, for the recipe and for the batch rollup, and a seller's custom_platform_fee_percent is used", async () => {
        const seller = await freeStore("Two Models Bakery")
        const { id } = await cookieRecipe(seller)
        const pricesOf = (c: any) => ({
          full_cost: c.prices.break_even.full_cost.price_cents,
          target: c.prices.target.price_cents,
          suggested: c.prices.suggested.map((s: any) => s.price_cents),
        })
        const checkAll = (c: any, model: "fee_first" | "absorbed") => {
          expect(isTheFloor(c.prices.break_even.full_cost.price_cents, 149, 0, model)).toBe(true)
          expect(isTheFloor(c.prices.target.price_cents, 149, 35, model)).toBe(true)
          for (const s of c.prices.suggested) {
            expect(isTheFloor(s.price_cents, 149, s.margin_percent, model)).toBe(true)
            expect(s.pricing.order.net_cents).toBe(settledNet(s.price_cents, model))
          }
        }

        // A batch with the same cost and yield, for the rollup.
        const h = authHeader(seller.token)
        const batch = await safe(api.post("/vendor/production-batches", { item_label: "Oat cookies", qty_started: 24, yield_qty: 24 }, h))
        expect(batch.status).toBe(201)
        const batchId: string = batch.data.production_batch.id
        const cost = await safe(api.post("/vendor/production-costs", { production_batch_id: batchId, category: "material", label: "Everything", amount_cents: COOKIE_TOTAL }, h))
        expect(cost.status).toBe(201)
        const rollupOf = async () =>
          (await safe(api.get(`/vendor/production-costs/rollup?production_batch_id=${batchId}&price_cents=300`, h))).data.costing

        let on: any, off: any, rollupOn: any, rollupOff: any
        await feeFirst(async () => {
          on = (await costingOf(seller, id)).data.costing
          rollupOn = await rollupOf()
        })
        await absorbed(async () => {
          off = (await costingOf(seller, id)).data.costing
          rollupOff = await rollupOf()
        })

        expect(on.fee_context).toMatchObject({ model: "fee_first", processing_percent: 2.9, processing_fixed_cents: 30, processing_borne_by: "seller" })
        expect(off.fee_context).toMatchObject({ model: "absorbed", processing_percent: 0, processing_fixed_cents: 0, processing_borne_by: "platform", processing_source: "not_charged_to_seller" })
        expect(pricesOf(on)).toEqual({ full_cost: 189, target: 302, suggested: [240, 278, 330, 404] })
        // Absorbed, the fee rounded up (PL-5 review): 240 and 316 while it was
        // rounded to nearest, which the ledger credited under their margin.
        expect(pricesOf(off)).toEqual({ full_cost: 154, target: 242, suggested: [194, 223, 262, 318] })
        checkAll(on, "fee_first")
        checkAll(off, "absorbed")
        // The costs do not depend on the fee model.
        expect(on.cost).toEqual(off.cost)
        for (const s of off.prices.suggested) expect(s.pricing.order.processing_cents).toBe(0)

        // The batch rollup: `suggested_prices` is after fees and follows the
        // model; the numbers it held before PL-5 sit beside it, unchanged.
        // 3563 / 24 = 148.46: 148 to the nearest cent (the display figure),
        // 149 rounded up (what the floor is built on).
        expect(rollupOn.unit_cost_cents).toBe(148)
        expect(rollupOff.unit_cost_cents).toBe(148)
        // 148 / (1 - margin), rounded up: no fee in it.
        const beforeFees = [
          { margin_percent: 20, price_cents: 185 },
          { margin_percent: 30, price_cents: 212 },
          { margin_percent: 40, price_cents: 247 },
          { margin_percent: 50, price_cents: 296 },
        ]
        expect(rollupOn.suggested_prices_before_fees).toEqual(beforeFees)
        expect(rollupOff.suggested_prices_before_fees).toEqual(beforeFees)
        expect(rollupOn.fee_context).toMatchObject({ model: "fee_first", commission_percent: 3 })
        expect(rollupOff.fee_context).toMatchObject({ model: "absorbed", commission_percent: 3 })
        // Same cost, same yield, one unit to an order: the recipe's floors.
        expect(rollupOn.suggested_prices).toEqual(on.prices.suggested.map((s: any) => ({ margin_percent: s.margin_percent, price_cents: s.price_cents, unreachable_reason: null })))
        expect(rollupOff.suggested_prices).toEqual(off.prices.suggested.map((s: any) => ({ margin_percent: s.margin_percent, price_cents: s.price_cents, unreachable_reason: null })))
        expect(rollupOn.suggested_prices_unavailable_reason).toBeNull()
        // `margin_percent_at_price` is still before fees; the new field is after.
        expect(rollupOn.margin_percent_at_price).toBeCloseTo(((300 - 148) / 300) * 100, 6)
        expect(rollupOn.margin_percent_at_price_after_fees).toBe(Math.floor(((settledNet(300, "fee_first") - 149) * 10_000) / 300) / 100)
        expect(rollupOff.margin_percent_at_price_after_fees).toBe(Math.floor(((settledNet(300, "absorbed") - 149) * 10_000) / 300) / 100)

        // A seller's own rate (`custom_platform_fee_percent`) replaces the
        // plan's 3%, in the recipe's costing and in the rollup, in both models.
        await container()
          .resolve(PAYOUT_BREAKDOWN_MODULE)
          .upsertSellerSettings(seller.seller.id, { custom_platform_fee_percent: 10, fee_reduction_reason: "test" })
        await feeFirst(async () => {
          const c = (await costingOf(seller, id)).data.costing
          expect(c.fee_context).toMatchObject({
            model: "fee_first",
            commission_percent: 10,
            commission_source: "seller_override",
            plan_code: "free",
          })
          const floor = c.prices.break_even.full_cost
          expect(floor.price_cents).toBe(202)
          expect(isTheFloor(202, 149, 0, "fee_first", 10)).toBe(true)
          expect(floor.pricing.order).toMatchObject({ total_cents: 202, net_cents: settledNet(202, "fee_first", 10) })
          c.prices.suggested.forEach((s: any) => {
            expect(isTheFloor(s.price_cents, 149, s.margin_percent, "fee_first", 10)).toBe(true)
          })
          // Higher than at the plan's 3%, margin for margin.
          c.prices.suggested.forEach((s: any, i: number) => {
            expect(s.price_cents).toBeGreaterThan(on.prices.suggested[i].price_cents)
          })
          const r = await rollupOf()
          expect(r.fee_context).toMatchObject({ commission_percent: 10, commission_source: "seller_override" })
          expect(r.suggested_prices.map((s: any) => s.price_cents)).toEqual(c.prices.suggested.map((s: any) => s.price_cents))
        })
        await absorbed(async () => {
          const c = (await costingOf(seller, id)).data.costing
          expect(c.fee_context).toMatchObject({ model: "absorbed", commission_percent: 10, commission_source: "seller_override" })
          expect(isTheFloor(c.prices.break_even.full_cost.price_cents, 149, 0, "absorbed", 10)).toBe(true)
          c.prices.suggested.forEach((s: any) => {
            expect(isTheFloor(s.price_cents, 149, s.margin_percent, "absorbed", 10)).toBe(true)
          })
        })
      })
    })

    describe("with FF_PRODUCTION_COSTING_V1 unset", () => {
      it("every recipe route answers what the neighbouring costing routes answer, and the recipe is there when the flag is back", async () => {
        const seller = await freeStore("Flagged Bakery")
        const h = authHeader(seller.token)
        const { id } = await cookieRecipe(seller)
        const answer = (res: any) => ({ status: res.status, type: res.data?.type, message: res.data?.message })

        await withEnv({ [COSTING_FLAG]: undefined }, async () => {
          const neighbour = answer(await safe(api.get("/vendor/production-costs", h)))
          expect(neighbour).toEqual({ status: 404, type: "feature_disabled", message: `Feature flag ${COSTING_FLAG} is disabled` })
          const answers = [
            await safe(api.get(BASE, h)),
            await create(seller, { name: "x" }),
            await read(seller, id),
            await update(seller, id, { name: "x" }),
            await setLines(seller, id, []),
            await costingOf(seller, id),
            await remove(seller, id),
          ].map(answer)
          expect(answers).toEqual(Array(7).fill(neighbour))
          // Signed out, the gate answers before the flag, as it does next door.
          expect((await safe(api.get(BASE, { headers: {} }))).status).toBe((await safe(api.get("/vendor/production-costs", { headers: {} }))).status)
        })

        // The ledger's flag is not this family's.
        await withEnv({ [LEDGER_FLAG]: undefined }, async () => {
          expect((await read(seller, id)).status).toBe(200)
        })

        // Back on: nothing was written or removed while it was off.
        const back = await read(seller, id)
        expect(back.status).toBe(200)
        expect(back.data.production_recipe).toMatchObject({ name: "Oat cookies" })
        expect(back.data.production_recipe.lines).toHaveLength(6)
        expect((await safe(api.get(BASE, h))).data.count).toBe(1)
      })
    })

    describe("the migration", () => {
      it("made both tables with every bigNumber's raw_ twin, and running its statements again changes nothing", async () => {
        const seller = await freeStore("Migrated Bakery")
        const h = authHeader(seller.token)
        const pg = container().resolve(ContainerRegistrationKeys.PG_CONNECTION)
        const columnsOf = async (table: string) =>
          (
            await pg.raw(
              `SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns WHERE table_name = ? ORDER BY column_name`,
              [table]
            )
          ).rows as Array<{ column_name: string; data_type: string; is_nullable: string; column_default: string | null }>

        const recipeColumns = await columnsOf("production_recipe")
        const lineColumns = await columnsOf("production_recipe_line")
        const typeOf = (columns: typeof recipeColumns, name: string) => {
          const column = columns.find((c) => c.column_name === name)
          return column ? `${column.data_type} ${column.is_nullable === "YES" ? "null" : "not null"}` : "missing"
        }
        expect({
          yield_qty: typeOf(recipeColumns, "yield_qty"),
          raw_yield_qty: typeOf(recipeColumns, "raw_yield_qty"),
          spoilage_percent: typeOf(recipeColumns, "spoilage_percent"),
          raw_spoilage_percent: typeOf(recipeColumns, "raw_spoilage_percent"),
          fulfilment_cents_per_unit: typeOf(recipeColumns, "fulfilment_cents_per_unit"),
          raw_fulfilment_cents_per_unit: typeOf(recipeColumns, "raw_fulfilment_cents_per_unit"),
          target_margin_percent: typeOf(recipeColumns, "target_margin_percent"),
          raw_target_margin_percent: typeOf(recipeColumns, "raw_target_margin_percent"),
          units_per_order: typeOf(recipeColumns, "units_per_order"),
        }).toEqual({
          yield_qty: "numeric null",
          raw_yield_qty: "jsonb null",
          spoilage_percent: "numeric not null",
          raw_spoilage_percent: "jsonb not null",
          fulfilment_cents_per_unit: "numeric not null",
          raw_fulfilment_cents_per_unit: "jsonb not null",
          target_margin_percent: "numeric null",
          raw_target_margin_percent: "jsonb null",
          units_per_order: "integer not null",
        })
        expect({
          quantity: typeOf(lineColumns, "quantity"),
          raw_quantity: typeOf(lineColumns, "raw_quantity"),
          unit_amount_cents: typeOf(lineColumns, "unit_amount_cents"),
          raw_unit_amount_cents: typeOf(lineColumns, "raw_unit_amount_cents"),
          amount_cents: typeOf(lineColumns, "amount_cents"),
          raw_amount_cents: typeOf(lineColumns, "raw_amount_cents"),
          allergens: typeOf(lineColumns, "allergens"),
          position: typeOf(lineColumns, "position"),
        }).toEqual({
          quantity: "numeric null",
          raw_quantity: "jsonb null",
          unit_amount_cents: "numeric null",
          raw_unit_amount_cents: "jsonb null",
          amount_cents: "numeric null",
          raw_amount_cents: "jsonb null",
          allergens: "jsonb null",
          position: "integer not null",
        })
        console.log("PL5_MIGRATED_COLUMNS " + JSON.stringify({ production_recipe: recipeColumns, production_recipe_line: lineColumns }))

        // Rows in both the new tables and the existing costing table.
        const { id } = await cookieRecipe(seller)
        const batch = await safe(api.post("/vendor/production-batches", { item_label: "Sourdough", qty_started: 12, yield_qty: 10 }, h))
        const entry = await safe(api.post("/vendor/production-costs", { production_batch_id: batch.data.production_batch.id, category: "material", label: "Rye", quantity: 2.5, unit_amount_cents: 1250 }, h))
        expect(entry.status).toBe(201)
        const snapshot = async () =>
          JSON.stringify({
            recipe: (await read(seller, id)).data,
            entries: (await pg.raw(`SELECT * FROM production_cost_entry ORDER BY id`)).rows,
            recipes: (await pg.raw(`SELECT * FROM production_recipe ORDER BY id`)).rows,
            lines: (await pg.raw(`SELECT * FROM production_recipe_line ORDER BY id`)).rows,
            recipeColumns: await columnsOf("production_recipe"),
            lineColumns: await columnsOf("production_recipe_line"),
            entryColumns: await columnsOf("production_cost_entry"),
          })
        const before = await snapshot()

        // The migration's own statements, again, on a database that has run it
        // and holds rows.
        const migration = new Migration20261129CreateProductionRecipes(
          undefined as unknown as AbstractSqlDriver,
          undefined as unknown as Configuration
        )
        await migration.up()
        const statements = migration.getQueries().map((q) => String(q))
        expect(statements).toHaveLength(8)
        for (const statement of statements) {
          await pg.raw(statement)
        }
        expect(await snapshot()).toBe(before)
      })
    })
  },
})
