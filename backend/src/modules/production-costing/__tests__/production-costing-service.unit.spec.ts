import { computeFeeFirstSplit } from "../../payout-breakdown/fee-first"
import ProductionCostingService, { toCostEntryDTO } from "../service"
import type { PricingFeeContext } from "../recipe-costing"
import { CostCategory, CostSource } from "../models/production-cost-entry"

/**
 * Service-level cover using the `Object.create(Service.prototype)` +
 * patched-CRUD pattern used elsewhere in the codebase (see
 * `payout-breakdown/__tests__/platform-fee-service.unit.spec.ts`). The
 * arithmetic itself is covered in `costing.unit.spec.ts`; what matters here is
 * that the service derives the right row and assembles the right rollup.
 */

type EntryRow = {
  seller_id: string
  production_batch_id: string
  category: string
  amount_cents: number
  is_cash_outlay: boolean
  currency_code?: string
}

const makeService = (rows: EntryRow[] = []) => {
  const svc = Object.create(ProductionCostingService.prototype) as Record<
    string,
    unknown
  >
  const created: Record<string, unknown>[] = []

  svc.listProductionCostEntries = (async (filter: Record<string, unknown> = {}) =>
    rows.filter((r) =>
      Object.entries(filter).every(
        ([k, v]) => (r as Record<string, unknown>)[k] === v
      )
    )) as unknown

  svc.createProductionCostEntries = (async (data: Record<string, unknown>) => {
    created.push(data)
    return { id: `pce_${created.length}`, ...data }
  }) as unknown

  return {
    service: svc as unknown as ProductionCostingService,
    created,
  }
}

describe("recordCost", () => {
  it("computes the amount from quantity x unit cost when not given", () => {
    const { service, created } = makeService()

    return service
      .recordCost({
        seller_id: "sel_1",
        production_batch_id: "pb_1",
        category: CostCategory.MATERIAL,
        label: "Organic rye, 25kg",
        quantity: 3,
        unit_amount_cents: 1250,
      })
      .then(() => {
        expect(created[0].amount_cents).toBe(3750)
      })
  })

  it("prefers an explicit amount over quantity x unit cost", async () => {
    const { service, created } = makeService()

    await service.recordCost({
      seller_id: "sel_1",
      production_batch_id: "pb_1",
      category: CostCategory.MATERIAL,
      label: "Bulk discount applied",
      quantity: 3,
      unit_amount_cents: 1250,
      amount_cents: 3000,
    })

    expect(created[0].amount_cents).toBe(3000)
  })

  it("marks donated inputs as non-cash without being told", async () => {
    const { service, created } = makeService()

    await service.recordCost({
      seller_id: "sel_1",
      production_batch_id: "pb_1",
      category: CostCategory.MATERIAL,
      label: "Donated flour",
      source: CostSource.DONATED,
      amount_cents: 2000,
    })

    expect(created[0].is_cash_outlay).toBe(false)
    expect(created[0].source).toBe(CostSource.DONATED)
  })

  it("defaults an unstated source to purchased and cash", async () => {
    const { service, created } = makeService()

    await service.recordCost({
      seller_id: "sel_1",
      production_batch_id: "pb_1",
      category: CostCategory.PACKAGING,
      label: "Jars",
      amount_cents: 500,
    })

    expect(created[0].source).toBe(CostSource.PURCHASED)
    expect(created[0].is_cash_outlay).toBe(true)
  })
})

const FEE_FIRST: PricingFeeContext = {
  model: "fee_first",
  commission_percent: 3,
  processing_percent: 2.9,
  processing_fixed_cents: 30,
}
const ABSORBED: PricingFeeContext = { ...FEE_FIRST, model: "absorbed" }

/**
 * What the settlement pays on a one-unit order: fee-first, by its own split;
 * absorbed, the ledger's unrounded price x (1 - rate) with the fee rounded up
 * to a whole cent (rates of at most 4 decimals, in integers).
 */
const settledNet = (price: number, fees: PricingFeeContext) =>
  fees.model === "fee_first"
    ? computeFeeFirstSplit({
        sellers: [{ sellerId: "s", subtotalCents: price, feePercent: fees.commission_percent }],
        processingPercent: fees.processing_percent,
        processingFixedCents: fees.processing_fixed_cents,
      }).sellers[0].sellerNetCents
    : price - Math.floor((price * Math.round(fees.commission_percent * 10_000) + 999_999) / 1_000_000)

describe("getBatchCosting", () => {
  const rows: EntryRow[] = [
    {
      seller_id: "sel_1",
      production_batch_id: "pb_1",
      category: CostCategory.MATERIAL,
      amount_cents: 3000,
      is_cash_outlay: true,
      currency_code: "usd",
    },
    {
      seller_id: "sel_1",
      production_batch_id: "pb_1",
      category: CostCategory.LABOR,
      amount_cents: 1000,
      is_cash_outlay: false,
      currency_code: "usd",
    },
    // Another seller's batch — must never leak into the rollup.
    {
      seller_id: "sel_2",
      production_batch_id: "pb_1",
      category: CostCategory.MATERIAL,
      amount_cents: 9999,
      is_cash_outlay: true,
    },
  ]

  it("rolls up only the seller's own entries", async () => {
    const { service } = makeService(rows)
    const costing = await service.getBatchCosting("sel_1", "pb_1", 10, FEE_FIRST)

    expect(costing.entry_count).toBe(2)
    expect(costing.total_cents).toBe(4000)
    expect(costing.cash_outlay_cents).toBe(3000)
    expect(costing.in_kind_cents).toBe(1000)
  })

  it("reports full and cash-only unit costs separately", async () => {
    const { service } = makeService(rows)
    const costing = await service.getBatchCosting("sel_1", "pb_1", 10, FEE_FIRST)

    // $40.00 of real cost over 10 units, of which $30.00 was cash.
    expect(costing.unit_cost_cents).toBe(400)
    expect(costing.unit_cash_cost_cents).toBe(300)
  })

  it("keeps the numbers suggested_prices held before PL-5, under suggested_prices_before_fees", async () => {
    const { service } = makeService(rows)
    for (const fees of [FEE_FIRST, ABSORBED, null]) {
      const costing = await service.getBatchCosting("sel_1", "pb_1", 10, fees)
      // cost / (1 - margin), rounded up, and no fee in it.
      expect(costing.suggested_prices_before_fees).toEqual([
        { margin_percent: 20, price_cents: 500 },
        { margin_percent: 30, price_cents: 572 },
        { margin_percent: 40, price_cents: 667 },
        { margin_percent: 50, price_cents: 800 },
      ])
    }
  })

  it.each([
    ["fee-first", FEE_FIRST, [579, 669, 792, 970]],
    // Absorbed: 702 at 40% while the fee was rounded to nearest. The ledger
    // credits 680.94 there, which keeps 40%, but the costing states the fee
    // rounded up (680) and so asks 704: the accepted price of never showing
    // more than the ledger credits.
    ["absorbed", ABSORBED, [520, 598, 704, 852]],
  ])("suggested_prices is after fees (%s): each keeps its margin by the settlement's split, and a cent less does not", async (_name, fees, expected) => {
    const { service } = makeService(rows)
    const costing = await service.getBatchCosting("sel_1", "pb_1", 10, fees)

    expect(costing.fee_context).toBe(fees)
    expect(costing.suggested_prices_unavailable_reason).toBeNull()
    expect(costing.suggested_prices.map((s) => s.margin_percent)).toEqual([20, 30, 40, 50])
    for (const s of costing.suggested_prices) {
      expect(s.unreachable_reason).toBeNull()
      const price = s.price_cents as number
      expect((settledNet(price, fees) - 400) * 100).toBeGreaterThanOrEqual(s.margin_percent * price)
      expect((settledNet(price - 1, fees) - 400) * 100).toBeLessThan(s.margin_percent * (price - 1))
    }
    expect(costing.suggested_prices.map((s) => s.price_cents)).toEqual(expected)
    // Every one is above the before-fees figure for the same margin: a seller
    // who charged the old number kept less than the margin it was given for.
    costing.suggested_prices.forEach((s, i) => {
      expect(s.price_cents as number).toBeGreaterThan(costing.suggested_prices_before_fees[i].price_cents)
    })
  })

  it("with no fees to work from it suggests no after-fees price, and never passes the before-fees numbers off as one", async () => {
    const { service } = makeService(rows)
    const costing = await service.getBatchCosting("sel_1", "pb_1", 10, null)

    expect(costing.fee_context).toBeNull()
    expect(costing.suggested_prices).toEqual([])
    expect(costing.suggested_prices_unavailable_reason).toBe("fee_context_unavailable")
    expect(costing.suggested_prices_before_fees).toHaveLength(4)
    expect(costing.unit_cost_cents).toBe(400)
  })

  it("builds the after-fees floor on the cost rounded up, not on the display figure", async () => {
    // 100 cents over 3 units: 33.33. The display figure is 33; three units at
    // 33 do not cover the batch, so the floor is worked out from 34.
    const { service } = makeService([
      { seller_id: "sel_1", production_batch_id: "pb_3", category: CostCategory.MATERIAL, amount_cents: 100, is_cash_outlay: true },
    ])
    const free: PricingFeeContext = { model: "absorbed", commission_percent: 0, processing_percent: 0, processing_fixed_cents: 0 }
    const costing = await service.getBatchCosting("sel_1", "pb_3", 3, free)

    expect(costing.unit_cost_cents).toBe(33)
    // No fees at all, so the only difference between the two lists is the cost.
    expect(costing.suggested_prices_before_fees[0]).toEqual({ margin_percent: 20, price_cents: 42 }) // 33 / 0.8 = 41.25
    expect(costing.suggested_prices[0]).toEqual({ margin_percent: 20, price_cents: 43, unreachable_reason: null }) // 34 / 0.8 = 42.5
  })

  it("a margin the fees put out of reach has no price and says why", async () => {
    const { service } = makeService(rows)
    const steep: PricingFeeContext = { ...ABSORBED, commission_percent: 60 }
    const costing = await service.getBatchCosting("sel_1", "pb_1", 10, steep)

    // 60% commission leaves 40% of a sale: 20% and 30% can be met, 40% and 50% cannot.
    expect(costing.suggested_prices.map((s) => [s.margin_percent, s.price_cents === null, s.unreachable_reason])).toEqual([
      [20, false, null],
      [30, false, null],
      [40, true, "margin_above_fee_ceiling"],
      [50, true, "margin_above_fee_ceiling"],
    ])
  })

  it("returns null unit costs and no price suggestions before yield is known", async () => {
    const { service } = makeService(rows)
    const costing = await service.getBatchCosting("sel_1", "pb_1", null, FEE_FIRST)

    expect(costing.total_cents).toBe(4000)
    expect(costing.unit_cost_cents).toBeNull()
    expect(costing.unit_cash_cost_cents).toBeNull()
    expect(costing.suggested_prices).toEqual([])
    expect(costing.suggested_prices_before_fees).toEqual([])
    expect(costing.suggested_prices_unavailable_reason).toBe("yield_unknown")
  })

  it("returns an empty rollup for a batch with no costs", async () => {
    const { service } = makeService(rows)
    const costing = await service.getBatchCosting("sel_1", "pb_unknown", 10, FEE_FIRST)

    expect(costing.entry_count).toBe(0)
    expect(costing.total_cents).toBe(0)
    expect(costing.currency_code).toBe("usd")
  })
})

describe("getMarginAtPrice", () => {
  const rows: EntryRow[] = [
    {
      seller_id: "sel_1",
      production_batch_id: "pb_1",
      category: CostCategory.MATERIAL,
      amount_cents: 4000,
      is_cash_outlay: true,
    },
  ]

  it("reports the margin a price would realize", async () => {
    const { service } = makeService(rows)
    // $40.00 over 10 units = $4.00 unit cost; selling at $8.00 is 50%.
    await expect(service.getMarginAtPrice("sel_1", "pb_1", 10, 800)).resolves.toBe(50)
  })

  it("returns null when the batch has no yield to cost against", async () => {
    const { service } = makeService(rows)
    await expect(
      service.getMarginAtPrice("sel_1", "pb_1", null, 800)
    ).resolves.toBeNull()
  })
})

describe("toCostEntryDTO", () => {
  // The row a read of a migrated database returns: `quantity` (NUMERIC behind
  // `model.number()`) as a string, the two bigNumber amounts as numbers with
  // their `raw_` companions. Measured on Postgres by
  // integration-tests/http/production-costing-every-plan.spec.ts.
  const stored = {
    id: "pce_1",
    seller_id: "sel_1",
    production_batch_id: "pb_1",
    category: CostCategory.MATERIAL,
    source: CostSource.PURCHASED,
    label: "Rye flour, 25kg sack",
    quantity: "2.5" as unknown as number,
    unit_amount_cents: 1250,
    raw_unit_amount_cents: { value: "1250", precision: 20 },
    amount_cents: 3125,
    raw_amount_cents: { value: "3125", precision: 20 },
    currency_code: "usd",
    is_cash_outlay: true,
    notes: null,
    metadata: { supplier: "mill" },
  }

  it("answers quantity and both amounts as numbers", () => {
    const dto = toCostEntryDTO(stored)

    expect(dto.quantity).toBe(2.5)
    expect(dto.unit_amount_cents).toBe(1250)
    expect(dto.amount_cents).toBe(3125)
    expect([typeof dto.quantity, typeof dto.unit_amount_cents, typeof dto.amount_cents]).toEqual([
      "number",
      "number",
      "number",
    ])
  })

  it("coerces an amount whichever way a read hydrated it", () => {
    const dto = toCostEntryDTO({
      ...stored,
      quantity: "3",
      unit_amount_cents: "1250",
      amount_cents: { valueOf: () => 3750 },
    })

    expect(dto).toMatchObject({ quantity: 3, unit_amount_cents: 1250, amount_cents: 3750 })
  })

  it("keeps a fractional quantity fractional", () => {
    expect(toCostEntryDTO({ ...stored, quantity: "0.125" }).quantity).toBe(0.125)
  })

  it("passes every other field through as stored, and does not change the row", () => {
    const before = JSON.parse(JSON.stringify(stored))
    const dto = toCostEntryDTO(stored)
    const { quantity, unit_amount_cents, amount_cents, ...rest } = dto
    const { quantity: q, unit_amount_cents: u, amount_cents: a, ...storedRest } = stored

    expect(rest).toEqual(storedRest)
    expect([quantity, unit_amount_cents, amount_cents]).toEqual([2.5, 1250, 3125])
    expect([q, u, a]).toEqual(["2.5", 1250, 3125])
    expect(JSON.parse(JSON.stringify(stored))).toEqual(before)
  })
})
