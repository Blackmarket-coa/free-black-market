import { moduleIntegrationTestRunner } from "@medusajs/test-utils"
import { PRODUCTION_COSTING_MODULE } from ".."
import ProductionCostingModuleService from "../service"
import { ProductionCostEntry, ProductionRecipe, ProductionRecipeLine } from "../models"
import { CostCategory, CostSource } from "../models/production-cost-entry"
import { buildRecipeCosting } from "../recipe-costing"

/**
 * Real-Postgres roundtrip for the costing module.
 *
 * The unit specs stub the generated CRUD, so they cannot show that a cost line
 * survives the trip through MikroORM — in particular that the two
 * `model.bigNumber()` fields come back as the integer cents that went in, and
 * that a rollup over persisted rows matches a rollup over the in-memory lines.
 * That is what this proves.
 *
 * Requires a database — run with:
 *   TEST_TYPE=integration:modules yarn test:integration:modules \
 *     src/modules/production-costing/__tests__/production-costing.integration.spec.ts
 *
 * Intentionally NOT a *.unit.spec.ts so the DB-less unit suite skips it.
 */
moduleIntegrationTestRunner<ProductionCostingModuleService>({
  moduleName: PRODUCTION_COSTING_MODULE,
  resolve: "./src/modules/production-costing",
  moduleModels: [ProductionCostEntry, ProductionRecipe, ProductionRecipeLine],
  testSuite: ({ service }) => {
    const seller = () => `sel_${Math.random().toString(36).slice(2)}`

    describe("production-costing on a real database", () => {
      it("persists integer cents through bigNumber and reads them back", async () => {
        const sellerId = seller()

        await service.recordCost({
          seller_id: sellerId,
          production_batch_id: "pb_1",
          category: CostCategory.MATERIAL,
          label: "Organic rye, 25kg",
          quantity: 3,
          unit_amount_cents: 1250,
        })

        const [row] = await service.listForBatch(sellerId, "pb_1")
        expect(row).toBeDefined()
        // NUMERIC + raw_ companion, and the number that comes back is the one
        // that went in — not a string, not a float drift.
        expect(Number(row.amount_cents)).toBe(3750)
        expect(Number(row.unit_amount_cents)).toBe(1250)
        expect(row.is_cash_outlay).toBe(true)
      })

      it("keeps cash and in-kind apart across persisted rows", async () => {
        const sellerId = seller()

        await service.recordCost({
          seller_id: sellerId,
          production_batch_id: "pb_2",
          category: CostCategory.MATERIAL,
          label: "Flour, purchased",
          amount_cents: 3000,
        })
        await service.recordCost({
          seller_id: sellerId,
          production_batch_id: "pb_2",
          category: CostCategory.LABOR,
          label: "Volunteer hours",
          source: CostSource.DONATED,
          amount_cents: 1000,
        })

        const fees = {
          model: "fee_first" as const,
          commission_percent: 3,
          processing_percent: 2.9,
          processing_fixed_cents: 30,
        }
        const costing = await service.getBatchCosting(sellerId, "pb_2", 10, fees)
        expect(costing.entry_count).toBe(2)
        expect(costing.total_cents).toBe(4000)
        expect(costing.cash_outlay_cents).toBe(3000)
        expect(costing.in_kind_cents).toBe(1000)
        expect(costing.unit_cost_cents).toBe(400)
        expect(costing.unit_cash_cost_cents).toBe(300)
        // What `suggested_prices` held before PL-5: no fee in it.
        expect(costing.suggested_prices_before_fees).toEqual([
          { margin_percent: 20, price_cents: 500 },
          { margin_percent: 30, price_cents: 572 },
          { margin_percent: 40, price_cents: 667 },
          { margin_percent: 50, price_cents: 800 },
        ])
        // After 2.9% + 30c processing and a 3% platform fee (the unit specs
        // prove each is the least price that keeps its margin).
        expect(costing.suggested_prices).toEqual([
          { margin_percent: 20, price_cents: 579, unreachable_reason: null },
          { margin_percent: 30, price_cents: 669, unreachable_reason: null },
          { margin_percent: 40, price_cents: 792, unreachable_reason: null },
          { margin_percent: 50, price_cents: 970, unreachable_reason: null },
        ])
        expect(costing.fee_context).toEqual(fees)
      })

      it("scopes reads by seller so one vendor never sees another's costs", async () => {
        const a = seller()
        const b = seller()
        await service.recordCost({
          seller_id: a,
          production_batch_id: "pb_shared",
          category: CostCategory.OVERHEAD,
          label: "Kitchen hours",
          amount_cents: 9999,
        })

        const forB = await service.getBatchCosting(b, "pb_shared", 1, null)
        expect(forB.entry_count).toBe(0)
        expect(forB.total_cents).toBe(0)
      })
    })

    /**
     * Recipes (PL-5). The unit specs hold rows in memory and fake the
     * transaction; what only a database shows is that fractional quantities,
     * nulls and whole cents survive `bigNumber`, that a replace is one
     * transaction, and that a read scoped by store returns that store's rows.
     */
    describe("recipes on a real database", () => {
      const fees = {
        model: "fee_first" as const,
        commission_percent: 3,
        processing_percent: 2.9,
        processing_fixed_cents: 30,
      }
      const LINES = [
        { category: CostCategory.MATERIAL, label: "Flour", quantity: 1.25, unit: "lb" as const, unit_amount_cents: 80, allergens: ["wheat"] },
        { category: CostCategory.MATERIAL, label: "Vanilla", quantity: 0.125, unit: "oz" as const, unit_amount_cents: 399 },
        { category: CostCategory.LABOR, label: "Baking", quantity: 1.5, unit: "hour" as const, unit_amount_cents: 1500 },
        { category: CostCategory.LABOR, label: "Friend's help", source: CostSource.DONATED, amount_cents: 500 },
        { category: CostCategory.PACKAGING, label: "Bags, not priced yet" },
      ]

      it("lines persist in order, and NUMERIC quantities, cents and nulls come back as numbers and nulls", async () => {
        const sellerId = seller()
        const made = await service.createRecipe(sellerId, {
          name: "Oat cookies",
          yield_qty: 2.5,
          spoilage_percent: 12.5,
          fulfilment_cents_per_unit: 25,
          units_per_order: 6,
          target_margin_percent: 33.33,
        })
        expect(made).toMatchObject({
          seller_id: sellerId,
          yield_qty: 2.5,
          spoilage_percent: 12.5,
          fulfilment_cents_per_unit: 25,
          units_per_order: 6,
          target_margin_percent: 33.33,
          lines: [],
        })

        const recipe = await service.replaceRecipeLinesForSeller(sellerId, made.id, LINES)
        expect(recipe).not.toBeNull()
        expect(recipe!.lines.map((l) => [l.position, l.label, l.quantity, l.unit, l.unit_amount_cents, l.amount_cents])).toEqual([
          [0, "Flour", 1.25, "lb", 80, 100],
          [1, "Vanilla", 0.125, "oz", 399, 50], // 49.875, up
          [2, "Baking", 1.5, "hour", 1500, 2250],
          [3, "Friend's help", null, "each", null, 500],
          [4, "Bags, not priced yet", null, "each", null, null],
        ])
        expect(recipe!.lines.map((l) => [l.is_cash_outlay, l.on_label])).toEqual([
          [true, true],
          [true, true],
          [true, false],
          [false, false],
          [true, false],
        ])
        expect(recipe!.lines[0].allergens).toEqual(["wheat"])

        // A fresh read, not the object the write returned.
        const read = await service.retrieveRecipeForSeller(sellerId, made.id)
        expect(read).toEqual(recipe)
        for (const line of read!.lines) {
          for (const field of ["quantity", "unit_amount_cents", "amount_cents"] as const) {
            expect(["number", "object"]).toContain(typeof line[field])
            if (typeof line[field] === "object") expect(line[field]).toBeNull()
          }
          expect(typeof line.position).toBe("number")
        }
        expect([typeof read!.yield_qty, typeof read!.spoilage_percent, typeof read!.target_margin_percent]).toEqual([
          "number",
          "number",
          "number",
        ])

        // The stored rows themselves: the store on every one, the amount of
        // the unpriced line NULL (not 0), and the raw twin beside each number.
        const rows = (await service.listProductionRecipeLines({ recipe_id: made.id }, { order: { position: "ASC" } })) as Array<Record<string, unknown>>
        expect(rows.map((r) => r.seller_id)).toEqual(Array(5).fill(sellerId))
        expect(rows[4].amount_cents).toBeNull()
        expect(rows[4].raw_amount_cents).toBeNull()
        expect(Number(rows[1].quantity)).toBe(0.125)
        expect(rows[1].raw_quantity).toMatchObject({ value: "0.125" })
        expect(Number(rows[1].amount_cents)).toBe(50)
      })

      it("the costing over persisted rows is the costing over the same rows in memory", async () => {
        const sellerId = seller()
        const made = await service.createRecipe(sellerId, { name: "Granola", yield_qty: 24, target_margin_percent: 35 })
        const priced = LINES.slice(0, 4)
        await service.replaceRecipeLinesForSeller(sellerId, made.id, priced)

        const costing = await service.getRecipeCosting(sellerId, made.id, fees, { spoilage_percent: 10 })
        const recipe = await service.retrieveRecipeForSeller(sellerId, made.id)
        const { lines, ...row } = recipe!
        expect(costing).toEqual(buildRecipeCosting(row, lines, fees, { spoilage_percent: 10 }))
        expect(costing!.cost).toMatchObject({
          total_cents: 2900,
          cash_outlay_cents: 2400,
          in_kind_cents: 500,
          unit_cost_cents: 121, // 2900 / 24 = 120.83, up
          cost_per_sold_unit_cents: 135, // 2900 / 21.6 = 134.26, up
        })
        expect(costing!.prices.available).toBe(true)
        expect(typeof costing!.prices.break_even!.full_cost.price_cents).toBe("number")

        // One unpriced line and the cost is unknown again.
        await service.replaceRecipeLinesForSeller(sellerId, made.id, LINES)
        const unknown = await service.getRecipeCosting(sellerId, made.id, fees)
        expect(unknown!.cost).toMatchObject({ total_cents: null, total_unknown_reason: "unpriced_lines", priced_lines_total_cents: 2900 })
        expect(unknown!.prices).toMatchObject({ available: false, unavailable_reason: "cost_unknown", suggested: [] })
      })

      it("replacing lines is one transaction: a line the table refuses leaves the old lines in place", async () => {
        const sellerId = seller()
        const made = await service.createRecipe(sellerId, { name: "Sourdough" })
        await service.replaceRecipeLinesForSeller(sellerId, made.id, LINES.slice(0, 2))

        await expect(
          service.replaceRecipeLinesForSeller(sellerId, made.id, [
            { category: CostCategory.MATERIAL, label: "Good line", amount_cents: 100 },
            // Refused by the table's own CHECK (the routes refuse it earlier).
            { category: CostCategory.MATERIAL, label: "Bad line", amount_cents: -1 },
          ])
        ).rejects.toThrow()

        const after = await service.retrieveRecipeForSeller(sellerId, made.id)
        expect(after!.lines.map((l) => l.label)).toEqual(["Flour", "Vanilla"])
      })

      it("two replacements at once leave one of the two lists, never both", async () => {
        // A form that saves as you type can have two saves in flight. Each
        // replace deletes what it found and inserts its own list; unless the
        // second waits for the first, both lists stay and every cost doubles.
        const sellerId = seller()
        const made = await service.createRecipe(sellerId, { name: "Saved twice" })
        const first = ["A1", "A2", "A3"].map((label) => ({ category: CostCategory.MATERIAL, label, amount_cents: 100 }))
        const second = ["B1", "B2"].map((label) => ({ category: CostCategory.MATERIAL, label, amount_cents: 250 }))
        await service.replaceRecipeLinesForSeller(sellerId, made.id, LINES.slice(0, 2))

        for (let round = 0; round < 8; round++) {
          const results = await Promise.all([
            service.replaceRecipeLinesForSeller(sellerId, made.id, first),
            service.replaceRecipeLinesForSeller(sellerId, made.id, second),
          ])
          expect(results.every((r) => r !== null)).toBe(true)
          const labels = (await service.retrieveRecipeForSeller(sellerId, made.id))!.lines.map((l) => l.label)
          expect([JSON.stringify(["A1", "A2", "A3"]), JSON.stringify(["B1", "B2"])]).toContain(JSON.stringify(labels))
        }

        // A delete racing a replace leaves no lines behind for a recipe that is gone.
        for (let round = 0; round < 4; round++) {
          const doomed = await service.createRecipe(sellerId, { name: `Doomed ${round}` })
          await service.replaceRecipeLinesForSeller(sellerId, doomed.id, second)
          await Promise.all([
            service.deleteRecipeForSeller(sellerId, doomed.id),
            service.replaceRecipeLinesForSeller(sellerId, doomed.id, first),
          ])
          expect(await service.retrieveRecipeForSeller(sellerId, doomed.id)).toBeNull()
          expect(await service.listProductionRecipeLines({ recipe_id: doomed.id })).toEqual([])
        }
      })

      it("another store reads, changes and removes nothing of a store's recipe", async () => {
        const a = seller()
        const b = seller()
        const made = await service.createRecipe(a, { name: "Family recipe", yield_qty: 12 })
        await service.replaceRecipeLinesForSeller(a, made.id, LINES.slice(0, 3))
        const before = await service.retrieveRecipeForSeller(a, made.id)

        expect(await service.retrieveRecipeForSeller(b, made.id)).toBeNull()
        expect(await service.updateRecipeForSeller(b, made.id, { name: "Stolen" })).toBeNull()
        expect(await service.replaceRecipeLinesForSeller(b, made.id, [])).toBeNull()
        expect(await service.getRecipeCosting(b, made.id, fees)).toBeNull()
        expect(await service.deleteRecipeForSeller(b, made.id)).toBe(false)
        expect(await service.listRecipesForSeller(b)).toEqual([])
        // An empty store or recipe id is nobody's.
        expect(await service.retrieveRecipeForSeller("", made.id)).toBeNull()
        expect(await service.retrieveRecipeForSeller(a, "")).toBeNull()
        expect(await service.listRecipesForSeller("")).toEqual([])

        expect(await service.retrieveRecipeForSeller(a, made.id)).toEqual(before)
        expect((await service.listRecipesForSeller(a)).map((r) => r.id)).toEqual([made.id])

        // The owner's delete takes the lines with it.
        expect(await service.deleteRecipeForSeller(a, made.id)).toBe(true)
        expect(await service.retrieveRecipeForSeller(a, made.id)).toBeNull()
        expect(await service.listProductionRecipeLines({ recipe_id: made.id })).toEqual([])
      })

      it("an update changes what it is given and cannot move a recipe to another store", async () => {
        const a = seller()
        const made = await service.createRecipe(a, { name: "Shortbread", yield_qty: 10, target_margin_percent: 40 })
        const updated = await service.updateRecipeForSeller(a, made.id, {
          yield_qty: null,
          notes: "half batch",
          // Not a field a seller may set; the service does not copy it.
          ...({ seller_id: "sel_someone_else" } as object),
        })
        expect(updated).toMatchObject({ seller_id: a, name: "Shortbread", yield_qty: null, target_margin_percent: 40, notes: "half batch" })
        const [row] = (await service.listProductionRecipes({ id: made.id })) as Array<Record<string, unknown>>
        expect(row.seller_id).toBe(a)
        expect(row.yield_qty).toBeNull()
        expect(row.raw_yield_qty).toBeNull()
      })
    })
  },
})
