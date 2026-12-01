import {
  computeFeeFirstSplit,
  legacyPlatformFeeCents,
} from "../../payout-breakdown/fee-first"
import {
  MAX_PRICING_ORDER_CENTS,
  MAX_RECIPE_LINE_CENTS,
  PRICE_SEARCH_MAX_STEPS,
  costPerSoldUnitCents,
  feeCeilingMarginPercent,
  minimumPriceForMarginCents,
  orderIngredientsByWeight,
  orderNetCents,
  pricingAtPrice,
  recipeLineAmountCents,
  resolveCostPerSoldUnit,
  resolveIngredientOrder,
  unitCostUpCents,
  type PricingFees,
} from "../costing"
import { buildRecipeCosting, type RecipeDTO, type RecipeLineDTO } from "../recipe-costing"

/**
 * The recipe pricing arithmetic (Plates Phase 5, PL-5), without a database.
 *
 * A seller reads the output as "the least I can charge without losing money",
 * so two things are proven here rather than argued:
 *
 * 1. **Parity with settlement.** In fee-first mode `orderNetCents` is
 *    compared, cent for cent, with `computeFeeFirstSplit(...).sellers[0]`
 *    (the function the settlement and the stored breakdown both call). In
 *    absorbed mode the ledger credits total x (1 - rate) unrounded, so the
 *    net is checked never to be above that, exactly, and to sit 0 or 1 cent
 *    under the stored breakdown's `total - legacyPlatformFeeCents(total, rate)`.
 * 2. **Minimality.** `minimumPriceForMarginCents` is compared with a scan of
 *    every price from 1 cent, whose own net comes from the settlement
 *    functions (fee-first) or a separately written exact ceil (absorbed) and
 *    whose margin test is written separately, in BigInt. If the two ever
 *    disagree, the search is wrong.
 *
 * The random inputs come from a fixed seed, so a failure reproduces.
 */

/** mulberry32: a small seeded generator, so every run draws the same cases. */
function seeded(seed: number) {
  let a = seed >>> 0
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
  const int = (lo: number, hi: number) => lo + Math.floor(next() * (hi - lo + 1))
  const pick = <T,>(items: readonly T[]): T => items[int(0, items.length - 1)]
  return { next, int, pick }
}

const FEE_FIRST: PricingFees = {
  model: "fee_first",
  commission_percent: 3,
  processing_percent: 2.9,
  processing_fixed_cents: 30,
}
const ABSORBED: PricingFees = { ...FEE_FIRST, model: "absorbed" }

/**
 * A rate as the exact fraction it is written as, parsed here apart from the
 * module's `exactDecimal`: "2.9" is 29/10, "1e-7" is 1/10^7.
 */
function rateFraction(rate: number): { num: bigint; den: bigint } {
  const [mantissa, exponent = "0"] = String(rate).split("e")
  const [whole, fraction = ""] = mantissa.split(".")
  let num = BigInt(whole + fraction)
  let den = BigInt(10) ** BigInt(fraction.length)
  const e = Number(exponent)
  if (e > 0) num *= BigInt(10) ** BigInt(e)
  if (e < 0) den *= BigInt(10) ** BigInt(-e)
  return { num, den }
}

/** The absorbed commission the costing must take: ceil(total x rate / 100), in BigInt. */
function absorbedCommissionUp(orderTotalCents: number, rate: number): number {
  const { num, den } = rateFraction(rate)
  const n = BigInt(orderTotalCents) * num
  const d = den * BigInt(100)
  const q = n / d
  return Number(q * d === n ? q : q + BigInt(1))
}

/**
 * What settlement pays the seller on an order whose whole charge is goods:
 * fee-first, the split the settlement calls; absorbed, the least the ledger's
 * unrounded total x (1 - rate) can be shown as in whole cents.
 */
function settlementNet(orderTotalCents: number, fees: PricingFees): number {
  if (fees.model === "fee_first") {
    return computeFeeFirstSplit({
      sellers: [{ sellerId: "sel", subtotalCents: orderTotalCents, feePercent: fees.commission_percent }],
      processingPercent: fees.processing_percent,
      processingFixedCents: fees.processing_fixed_cents,
    }).sellers[0].sellerNetCents
  }
  return orderTotalCents - absorbedCommissionUp(orderTotalCents, fees.commission_percent)
}

/** The margin test, written apart from the module's: BigInt, margin in 1/10 000 %. */
function referenceMeets(
  price: number,
  unitCost: number,
  units: number,
  marginTenThousandths: number,
  fees: PricingFees
): boolean {
  const total = units * price
  const profit = BigInt(settlementNet(total, fees)) - BigInt(units * unitCost)
  return profit * BigInt(1_000_000) >= BigInt(marginTenThousandths) * BigInt(total)
}

/** The smallest price from 1 to `limit` that meets the margin, or null. */
function bruteForceMinimum(
  unitCost: number,
  units: number,
  marginTenThousandths: number,
  fees: PricingFees,
  limit: number
): number | null {
  for (let price = 1; price <= limit; price++) {
    if (referenceMeets(price, unitCost, units, marginTenThousandths, fees)) return price
  }
  return null
}

const search = (unitCost: number, margin: number, fees: PricingFees = FEE_FIRST, units = 1) =>
  minimumPriceForMarginCents({
    cost_per_sold_unit_cents: unitCost,
    units_per_order: units,
    margin_percent: margin,
    fees,
  })

describe("orderNetCents is settlement's arithmetic", () => {
  it("fee-first: equals computeFeeFirstSplit's seller leg over 20,000 random orders", () => {
    const rng = seeded(0x51a7e5)
    const percents = [0, 0.5, 2.5, 2.9, 3, 12.5, 33.3333, 50, 99.9, 100]
    const mismatches: unknown[] = []
    let clamped = 0
    for (let i = 0; i < 20_000; i++) {
      const total = rng.pick([0, 1, rng.int(1, 60), rng.int(1, 5000), rng.int(1, 5_000_000)])
      const fees: PricingFees = {
        model: "fee_first",
        commission_percent: rng.pick([...percents, rng.int(0, 1_000_000) / 10_000, rng.next() * 100]),
        processing_percent: rng.pick([0, 2.9, 2.9, 3.5, rng.int(0, 100_000) / 10_000, rng.next() * 100]),
        // Larger than many of the totals above, so the clamp is exercised.
        processing_fixed_cents: rng.pick([0, 30, 30, 49, rng.int(0, 400)]),
      }
      const split = computeFeeFirstSplit({
        sellers: [{ sellerId: "sel", subtotalCents: total, feePercent: fees.commission_percent }],
        processingPercent: fees.processing_percent,
        processingFixedCents: fees.processing_fixed_cents,
      })
      const seller = split.sellers[0]
      const ours = orderNetCents(total, fees)
      if (
        ours.order_total_cents !== total ||
        ours.processing_cents !== seller.processingCents ||
        ours.commission_cents !== seller.commissionCents ||
        ours.net_cents !== seller.sellerNetCents ||
        ours.net_cents < 0 ||
        ours.processing_cents + ours.commission_cents + ours.net_cents !== total
      ) {
        mismatches.push({ i, total, fees, ours, seller })
      }
      // One seller, the whole charge in their leg: nothing is platform-borne
      // unless the clamp took it off them.
      if (split.platformBorneProcessingCents > 0) clamped++
    }
    expect(mismatches).toEqual([])
    // The comparison would prove less if no drawn order were ever clamped.
    expect(clamped).toBeGreaterThan(500)
  })

  it("absorbed: never above the ledger's unrounded total x (1 - rate), at most a cent under it, and 0 or 1 cent under the stored breakdown, over 20,000 random orders; reads no processing figure", () => {
    const rng = seeded(0xab50)
    const mismatches: unknown[] = []
    const tally = { underBreakdownByOne: 0, equalToBreakdown: 0, exactOnLedger: 0 }
    for (let i = 0; i < 20_000; i++) {
      const total = rng.pick([0, 1, rng.int(1, 60), rng.int(1, 5000), rng.int(1, 5_000_000)])
      const rate = rng.pick([0, 2.5, 2.9, 3, 7, 7.5, 12.5, 100, rng.int(0, 1_000_000) / 10_000, rng.next() * 100])
      const fees: PricingFees = {
        model: "absorbed",
        commission_percent: rate,
        // Whatever these say, an absorbed sale is not charged them.
        processing_percent: rng.pick([0, 2.9, 77]),
        processing_fixed_cents: rng.pick([0, 30, 9999]),
      }
      const ours = orderNetCents(total, fees)
      // The ledger credits total - total x rate / 100, exactly, in cents:
      // ledger = (total x den x 100 - total x num) / (den x 100).
      const { num, den } = rateFraction(rate)
      const scale = den * BigInt(100)
      const ledgerScaled = BigInt(total) * scale - BigInt(total) * num
      const netScaled = BigInt(ours.net_cents) * scale
      const breakdownNet = total - legacyPlatformFeeCents(total, rate)
      if (
        ours.order_total_cents !== total ||
        ours.processing_cents !== 0 ||
        ours.commission_cents + ours.net_cents !== total ||
        // Never above what the ledger credits...
        netScaled > ledgerScaled ||
        // ...and never a whole cent or more under it.
        netScaled + scale <= ledgerScaled ||
        ![0, 1].includes(breakdownNet - ours.net_cents)
      ) {
        mismatches.push({ i, total, rate, ours, breakdownNet })
      }
      if (breakdownNet - ours.net_cents === 1) tally.underBreakdownByOne++
      if (breakdownNet === ours.net_cents) tally.equalToBreakdown++
      if (netScaled === ledgerScaled) tally.exactOnLedger++
    }
    expect(mismatches).toEqual([])
    // Each relation has to have been reached for the check to say anything.
    expect(tally.underBreakdownByOne).toBeGreaterThan(5000)
    expect(tally.equalToBreakdown).toBeGreaterThan(5000)
    expect(tally.exactOnLedger).toBeGreaterThan(1000)
  })

  it("absorbed: the commission rounds up, exactly, where the float product would not", () => {
    // 3% of 350 is 10.5: up to 11. The ledger keeps 339.5; the breakdown,
    // half up, 339 as well.
    expect(orderNetCents(350, ABSORBED)).toEqual({ order_total_cents: 350, processing_cents: 0, commission_cents: 11, net_cents: 339 })
    expect(350 - legacyPlatformFeeCents(350, 3)).toBe(339)
    // 3% of 103 is 3.09: up to 4, net 99. The ledger credits 99.91 (the
    // review's break-even case, measured on Postgres); rounded to nearest the
    // costing showed 100, the breakdown's figure, which the ledger never paid.
    expect(orderNetCents(103, ABSORBED).net_cents).toBe(99)
    expect(103 - legacyPlatformFeeCents(103, 3)).toBe(100)
    // 7% of 100 is 7 exactly; the float 100 x 0.07 is 7.000000000000001,
    // whose ceil would take a cent the ledger never does.
    expect(100 * (7 / 100)).toBeGreaterThan(7)
    expect(orderNetCents(100, { ...ABSORBED, commission_percent: 7 }).net_cents).toBe(93)
    // 2.9% of 1000 is 29 exactly; the float 1000 x 0.029 is 28.999999999999996.
    expect(orderNetCents(1000, { ...ABSORBED, commission_percent: 2.9 }).net_cents).toBe(971)
    // 0.1% of 1 cent is a thousandth of a cent, and still a cent of fee.
    expect(orderNetCents(1, { ...ABSORBED, commission_percent: 0.1 }).net_cents).toBe(0)
    expect(orderNetCents(0, ABSORBED).net_cents).toBe(0)
  })

  it("takes the commission on what is left after processing, not on the whole order", () => {
    // $100.00 at 2.9% + 30c, then 3%: processing 320, commission 3% of 9680
    // = 290.4 -> 290. On the whole order it would be 300.
    expect(orderNetCents(10_000, FEE_FIRST)).toEqual({
      order_total_cents: 10_000,
      processing_cents: 320,
      commission_cents: 290,
      net_cents: 9390,
    })
    // Absorbed: 3% of the whole order, and no processing.
    expect(orderNetCents(10_000, ABSORBED)).toEqual({
      order_total_cents: 10_000,
      processing_cents: 0,
      commission_cents: 300,
      net_cents: 9700,
    })
  })

  it("clamps as settlement does: an order smaller than the fixed fee nets 0, not a negative", () => {
    // The plan's formula gives 20 - 31 = -11 here. Settlement gives 0.
    expect(orderNetCents(20, FEE_FIRST)).toEqual({
      order_total_cents: 20,
      processing_cents: 20,
      commission_cents: 0,
      net_cents: 0,
    })
    expect(settlementNet(20, FEE_FIRST)).toBe(0)
    expect(orderNetCents(0, FEE_FIRST).net_cents).toBe(0)
  })

  it("refuses an order or fees outside their ranges instead of pricing them", () => {
    expect(() => orderNetCents(-1, FEE_FIRST)).toThrow(RangeError)
    expect(() => orderNetCents(10.5, FEE_FIRST)).toThrow(RangeError)
    expect(() => orderNetCents(MAX_PRICING_ORDER_CENTS + 1, FEE_FIRST)).toThrow(RangeError)
    expect(() => orderNetCents(Number.NaN, ABSORBED)).toThrow(RangeError)
    for (const bad of [-1, 100.01, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => orderNetCents(1000, { ...FEE_FIRST, commission_percent: bad })).toThrow(RangeError)
      expect(() => orderNetCents(1000, { ...ABSORBED, commission_percent: bad })).toThrow(RangeError)
      expect(() => orderNetCents(1000, { ...FEE_FIRST, processing_percent: bad })).toThrow(RangeError)
    }
    expect(() => orderNetCents(1000, { ...FEE_FIRST, processing_fixed_cents: -1 })).toThrow(RangeError)
    expect(() => orderNetCents(1000, { ...FEE_FIRST, model: "other" as never })).toThrow(RangeError)
  })
})

describe("minimumPriceForMarginCents is the true minimum", () => {
  type Case = { unitCost: number; units: number; marginScaled: number; fees: PricingFees }

  /**
   * Inputs weighted towards the awkward ones: no commission and nearly all
   * of it, no margin and a margin near what the fees leave, several units to
   * an order, a fixed fee larger than the price, and costs of a few cents.
   * Costs are kept small so that the scan from 1 cent stays short.
   */
  function drawCase(rng: ReturnType<typeof seeded>): Case {
    const model = rng.pick(["fee_first", "fee_first", "absorbed"] as const)
    const fees: PricingFees = {
      model,
      commission_percent: rng.pick([0, 0, 1.5, 2.5, 3, 3, 12.5, 100, 99.9, rng.int(0, 400_000) / 10_000, rng.next() * 100]),
      processing_percent: rng.pick([0, 2.9, 2.9, 2.9, 3.5, rng.int(0, 100_000) / 10_000]),
      // Often more than the price of the item itself.
      processing_fixed_cents: rng.pick([0, 30, 30, 30, 49, rng.int(0, 90)]),
    }
    const units = rng.pick([1, 1, 1, 2, 3, 6, 12, rng.int(1, 40)])
    const unitCost = rng.pick([0, 1, 2, 3, rng.int(1, 20), rng.int(1, 60), rng.int(1, 60)])
    const ceiling = Math.floor(feeCeilingMarginPercent(fees) * 10_000)
    const marginScaled = Math.max(
      0,
      Math.min(
        999_999,
        rng.pick([
          0,
          0,
          200_000,
          300_000,
          500_000,
          rng.int(0, 700_000),
          rng.int(0, 700_000),
          rng.int(0, 700_000),
          rng.int(0, 700_000),
          // Around what the fees leave: under it, on it, just over, far over.
          ceiling - rng.int(500, 150_000),
          ceiling - rng.int(500, 150_000),
          rng.pick([ceiling, ceiling + rng.int(1, 300)]),
          rng.pick([ceiling + rng.int(1, 300), 999_999]),
        ])
      )
    )
    return { unitCost, units, marginScaled, fees }
  }

  it("matches a scan of every price from 1 cent, over 5,000 random recipes", () => {
    const rng = seeded(0xf10042)
    // An answer above SCAN_LIMIT is checked to pass but not scanned up to;
    // such draws are counted, not trusted. Where the search says there is no
    // price, the scan looks through the first NONE_LIMIT prices for one (the
    // ceiling tests below look further, on chosen cases).
    const SCAN_LIMIT = 1500
    const NONE_LIMIT = 500
    const mismatches: unknown[] = []
    const tally = {
      found: 0,
      unreachable: 0,
      tooLargeToScan: 0,
      equalityAtAnswer: 0,
      dipAfterAnswer: 0,
      orderBelowFixedFee: 0,
      severalUnits: 0,
      noCommission: 0,
    }
    for (let i = 0; i < 5000; i++) {
      const c = drawCase(rng)
      const got = minimumPriceForMarginCents({
        cost_per_sold_unit_cents: c.unitCost,
        units_per_order: c.units,
        margin_percent: c.marginScaled / 10_000,
        fees: c.fees,
      })

      if (got.price_cents !== null && got.price_cents > SCAN_LIMIT) {
        if (!referenceMeets(got.price_cents, c.unitCost, c.units, c.marginScaled, c.fees)) {
          mismatches.push({ i, ...c, got, problem: "the price returned does not pass" })
        }
        tally.tooLargeToScan++
        continue
      }

      const expected = bruteForceMinimum(c.unitCost, c.units, c.marginScaled, c.fees, got.price_cents ?? NONE_LIMIT)
      if (expected !== got.price_cents || (got.price_cents === null) !== (got.reason !== null)) {
        mismatches.push({ i, ...c, got, expected })
        continue
      }
      if (got.price_cents === null) {
        tally.unreachable++
        continue
      }
      tally.found++
      const total = c.units * got.price_cents
      const profit = settlementNet(total, c.fees) - c.units * c.unitCost
      if (profit * 1_000_000 === c.marginScaled * total) tally.equalityAtAnswer++
      if (!referenceMeets(got.price_cents + 1, c.unitCost, c.units, c.marginScaled, c.fees)) tally.dipAfterAnswer++
      if (c.fees.model === "fee_first" && total < c.fees.processing_fixed_cents) tally.orderBelowFixedFee++
      if (c.units > 1) tally.severalUnits++
      if (c.fees.commission_percent === 0) tally.noCommission++
    }
    expect(mismatches).toEqual([])
    // The draw has to have reached each kind of case, or the comparison
    // above says less than it seems to.
    // (Measured with this seed: 3451 found, 1387 with no price, 162 too
    // large to scan, 686 landing exactly on the target, 157 where the next
    // cent fails, 76 whose whole order is under the fixed fee.)
    expect(tally.found).toBeGreaterThan(3000)
    expect(tally.unreachable).toBeGreaterThan(1000)
    expect(tally.equalityAtAnswer).toBeGreaterThan(300)
    expect(tally.dipAfterAnswer).toBeGreaterThan(100)
    expect(tally.orderBelowFixedFee).toBeGreaterThan(40)
    expect(tally.severalUnits).toBeGreaterThan(1500)
    expect(tally.noCommission).toBeGreaterThan(500)
    expect(tally.tooLargeToScan).toBeLessThan(400)
  })

  it("matches the scan for every cost from 0 to 150 cents at the offered margins, both fee models, 1 and 6 units", () => {
    const mismatches: unknown[] = []
    for (const fees of [FEE_FIRST, ABSORBED]) {
      for (const units of [1, 6]) {
        for (const margin of [0, 20, 30, 40, 50]) {
          for (let unitCost = 0; unitCost <= 150; unitCost++) {
            const got = search(unitCost, margin, fees, units)
            const expected = bruteForceMinimum(unitCost, units, margin * 10_000, fees, 1000)
            if (got.price_cents !== expected || expected === null) {
              mismatches.push({ model: fees.model, units, margin, unitCost, got, expected })
            }
          }
        }
      }
    }
    expect(mismatches).toEqual([])
  })

  it("matches the scan close under the ceiling and on it, where the window is widest", () => {
    // Fees that leave 94.187%, 97%, 87.5% and everything; targets from 3
    // points under the ceiling to a hair under it, and the ceiling itself.
    const feeSets: PricingFees[] = [
      FEE_FIRST,
      ABSORBED,
      { model: "fee_first", commission_percent: 12.5, processing_percent: 0, processing_fixed_cents: 0 },
      { model: "absorbed", commission_percent: 0, processing_percent: 0, processing_fixed_cents: 0 },
    ]
    const mismatches: unknown[] = []
    let scanned = 0
    for (const fees of feeSets) {
      const ceiling = Math.floor(feeCeilingMarginPercent(fees) * 10_000)
      for (const under of [30_000, 5000, 1000, 300, 100, 0]) {
        for (const unitCost of [0, 1, 2, 7]) {
          const marginScaled = Math.min(999_999, ceiling - under)
          const got = search(unitCost, marginScaled / 10_000, fees)
          if (got.price_cents !== null && got.price_cents > 60_000) {
            if (!referenceMeets(got.price_cents, unitCost, 1, marginScaled, fees)) mismatches.push({ fees, under, unitCost, got })
            continue
          }
          const expected = bruteForceMinimum(unitCost, 1, marginScaled, fees, got.price_cents ?? 3000)
          if (expected !== got.price_cents) mismatches.push({ fees, under, unitCost, got, expected })
          scanned++
        }
      }
    }
    expect(mismatches).toEqual([])
    expect(scanned).toBeGreaterThan(60)
  })

  it("a price that lands exactly on the target meets it (>=, not >)", () => {
    const free: PricingFees = { model: "absorbed", commission_percent: 0, processing_percent: 0, processing_fixed_cents: 0 }
    // No fees: 100 cents of cost at a 50% margin is exactly 200.
    expect(search(100, 50, free)).toEqual({ price_cents: 200, reason: null })
    expect(search(100, 0, free)).toEqual({ price_cents: 100, reason: null })
    // Break-even with fees, exactly: 137 - (4 + 30) - 3 = 100.
    expect(orderNetCents(137, FEE_FIRST).net_cents).toBe(100)
    expect(search(100, 0, FEE_FIRST)).toEqual({ price_cents: 137, reason: null })
    expect(orderNetCents(136, FEE_FIRST).net_cents).toBeLessThan(100)
  })

  it("a target is never eased by float noise: 0.57% is 0.57%, not 0.5699%", () => {
    const free: PricingFees = { model: "absorbed", commission_percent: 0, processing_percent: 0, processing_fixed_cents: 0 }
    // 0.57 x 10,000 is 5699.999999999999 in floating point. Read as 5699 the
    // target would be met at 1,000,000; at 0.57% it takes 1,000,002.
    expect(0.57 * 10_000).toBeLessThan(5700)
    expect(search(994_301, 0.57, free)).toEqual({ price_cents: 1_000_002, reason: null })
    expect(referenceMeets(1_000_002, 994_301, 1, 5700, free)).toBe(true)
    expect(referenceMeets(1_000_001, 994_301, 1, 5700, free)).toBe(false)
    expect(referenceMeets(1_000_000, 994_301, 1, 5699, free)).toBe(true)
    // More decimals than are kept round UP: the target asked for is the least it holds to.
    expect(search(994_301, 0.56991, free)).toEqual({ price_cents: 1_000_002, reason: null })
  })

  it("is not fooled by a net that stands still: the test passes at 150, fails at 151, passes at 152", () => {
    // Why the search scans and does not bisect. Cost 53, margin 40%.
    const at = (price: number) => referenceMeets(price, 53, 1, 400_000, FEE_FIRST)
    expect([at(149), at(150), at(151), at(152)]).toEqual([false, true, false, true])
    expect(search(53, 40)).toEqual({ price_cents: 150, reason: null })
  })

  it("starts below the real-number estimate, where rounding sometimes lets a lower price through", () => {
    // (30 x 0.97 + 50) / (0.971 x 0.97 - 0.4) = 145.99..., so the estimate is
    // 146; fees round in the seller's favour at 145 and it passes.
    const estimate = Math.ceil((30 * 0.97 + 50) / (0.971 * 0.97 - 0.4))
    expect(estimate).toBe(146)
    expect(search(50, 40)).toEqual({ price_cents: 145, reason: null })
    expect(referenceMeets(145, 50, 1, 400_000, FEE_FIRST)).toBe(true)
    expect(referenceMeets(144, 50, 1, 400_000, FEE_FIRST)).toBe(false)
  })

  it("spreads the fixed fee over the units in an order: more units, lower floor per unit", () => {
    // Cost 100 a unit. One 30c fixed fee per ORDER, so a 6-unit order
    // carries 5c of it per unit, not 30c.
    expect([1, 2, 6, 12].map((units) => search(100, 0, FEE_FIRST, units).price_cents)).toEqual([137, 122, 112, 109])
    expect([1, 2, 6, 12].map((units) => search(100, 30, FEE_FIRST, units).price_cents)).toEqual([202, 178, 164, 160])
    // Absorbed has no fixed fee: the floor does not depend on the order size
    // beyond rounding. (Rounded to nearest, one unit floored at 103, which
    // the ledger credits as 99.91: under the cost. Rounded up it is 104,
    // which nets 100 and credits 100.88.)
    expect([1, 6].map((units) => search(100, 0, ABSORBED, units).price_cents)).toEqual([104, 104])
    expect(orderNetCents(103, ABSORBED).net_cents).toBeLessThan(100)
  })

  it("costs nothing and asks nothing: 1 cent, because settlement never pays a negative net", () => {
    expect(search(0, 0, FEE_FIRST)).toEqual({ price_cents: 1, reason: null })
    expect(search(0, 0, ABSORBED)).toEqual({ price_cents: 1, reason: null })
    expect(settlementNet(1, FEE_FIRST)).toBe(0)
    // Any margin above nothing needs real income, even at no cost.
    expect(search(0, 20, FEE_FIRST)).toEqual({ price_cents: 39, reason: null })
    expect(bruteForceMinimum(0, 1, 200_000, FEE_FIRST, 100)).toBe(39)
  })

  describe("when no price meets the margin, it says so and returns no number", () => {
    it("a margin outside 0 <= m < 100", () => {
      for (const margin of [-0.01, -5, 100, 150, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
        expect(search(413, margin)).toEqual({ price_cents: null, reason: "margin_out_of_range" })
      }
    })

    it("a margin at or above what the fees leave: proven, without a scan", () => {
      // 2.9% then 3% leave 94.187% of a sale.
      expect(feeCeilingMarginPercent(FEE_FIRST)).toBe(94.187)
      expect(feeCeilingMarginPercent(ABSORBED)).toBe(97)
      for (const margin of [94.187, 94.19, 95, 99, 99.9999]) {
        expect(search(413, margin)).toEqual({ price_cents: null, reason: "margin_above_fee_ceiling" })
        expect(bruteForceMinimum(413, 1, Math.round(margin * 10_000), FEE_FIRST, 3000)).toBeNull()
      }
      for (const margin of [97, 98, 99.9999]) {
        expect(search(413, margin, ABSORBED)).toEqual({ price_cents: null, reason: "margin_above_fee_ceiling" })
      }
      // A 100% commission leaves nothing at any price.
      const all: PricingFees = { ...FEE_FIRST, commission_percent: 100 }
      expect(search(1, 0, all)).toEqual({ price_cents: null, reason: "margin_above_fee_ceiling" })
      expect(search(0, 1, all)).toEqual({ price_cents: null, reason: "margin_above_fee_ceiling" })
    })

    it("the ceiling it states is rounded down, so a target at the stated ceiling is never one the fees put out of reach", () => {
      // 2.9% then 3.3333% leave 93.86336...% of a sale: stated 93.8633, not 93.8634.
      const fees: PricingFees = { model: "fee_first", commission_percent: 3.3333, processing_percent: 2.9, processing_fixed_cents: 30 }
      expect(feeCeilingMarginPercent(fees)).toBe(93.8633)
      expect(feeCeilingMarginPercent({ ...fees, model: "absorbed" })).toBe(96.6667)
      // Just under the true ceiling a price still exists (for a zero cost,
      // only the fixed fee to recover); the stated ceiling is not above it.
      const kept = (1 - 0.029) * (1 - 0.033333) * 100
      expect(feeCeilingMarginPercent(fees)).toBeLessThanOrEqual(kept)
    })

    it("just under the ceiling there is a price, and it is the scanned minimum", () => {
      // 94% against a 94.187% ceiling, at no cost: only the fixed fee to
      // recover, over a sliver of each cent.
      const got = search(0, 94)
      expect(got).toEqual({ price_cents: 15117, reason: null })
      expect(bruteForceMinimum(0, 1, 940_000, FEE_FIRST, 15_200)).toBe(15117)
    })

    it("a cost so large the lowest price would put an order above the maximum", () => {
      expect(search(999_999_999, 10)).toEqual({ price_cents: null, reason: "price_above_maximum" })
      expect(search(999_999, 10, FEE_FIRST, 5000)).toEqual({ price_cents: null, reason: "price_above_maximum" })
      expect(search(MAX_PRICING_ORDER_CENTS, 0, ABSORBED)).toEqual({ price_cents: null, reason: "price_above_maximum" })
    })

    it("the last price the search may try is tried: an order of exactly the maximum is found, one cent of cost more is not", () => {
      const free: PricingFees = { model: "absorbed", commission_percent: 0, processing_percent: 0, processing_fixed_cents: 0 }
      // 10,000 units at 100,000 cents is exactly MAX_PRICING_ORDER_CENTS.
      expect(10_000 * 100_000).toBe(MAX_PRICING_ORDER_CENTS)
      expect(search(100_000, 0, free, 10_000)).toEqual({ price_cents: 100_000, reason: null })
      expect(search(100_001, 0, free, 10_000)).toEqual({ price_cents: null, reason: "price_above_maximum" })
      expect(search(MAX_PRICING_ORDER_CENTS, 0, free)).toEqual({ price_cents: MAX_PRICING_ORDER_CENTS, reason: null })
    })

    it("a target within a hair of the ceiling stops at the search limit, in bounded time, and does not call it impossible", () => {
      const free: PricingFees = { model: "absorbed", commission_percent: 0, processing_percent: 0, processing_fixed_cents: 0 }
      // (P - 1) / P >= 99.9999% first holds at P = 1,000,000, beyond the
      // 50,000 prices the search tries.
      const started = Date.now()
      expect(search(1, 99.9999, free)).toEqual({ price_cents: null, reason: "not_found_within_search_limit" })
      expect(Date.now() - started).toBeLessThan(5000)
      expect(referenceMeets(1_000_000, 1, 1, 999_999, free)).toBe(true)
      expect(referenceMeets(999_999, 1, 1, 999_999, free)).toBe(false)
      expect(PRICE_SEARCH_MAX_STEPS).toBe(5000)
      // 99.99% first holds at 10,000: also beyond 5,000 tries, and not
      // called impossible either.
      expect(search(1, 99.99, free)).toEqual({ price_cents: null, reason: "not_found_within_search_limit" })
      expect(referenceMeets(10_000, 1, 1, 999_900, free)).toBe(true)
      // A tenth of a point easier and it is found.
      expect(search(1, 99.9, free)).toEqual({ price_cents: 1000, reason: null })
    })

    it("runs out of tries only within 0.041 of a point of the fee ceiling: further off, a price or a proof", () => {
      // The window the scan must cover is about 2 x slack / (d x u) prices,
      // d the distance to the ceiling as a fraction; with slack at most 1.01
      // that fits in PRICE_SEARCH_MAX_STEPS once d >= 2 x 1.01 / (steps - 2).
      const rng = seeded(0x5ea7c4)
      const bound = (2 * 1.01) / (PRICE_SEARCH_MAX_STEPS - 2)
      expect(bound * 100).toBeLessThan(0.041)
      const ranOut: unknown[] = []
      let nearCeilingRanOut = 0
      for (let i = 0; i < 4000; i++) {
        const fees: PricingFees = {
          model: rng.pick(["fee_first", "absorbed"] as const),
          commission_percent: rng.pick([0, 2.5, 3, 7.5, 12.5, rng.int(0, 300_000) / 10_000]),
          processing_percent: rng.pick([0, 2.9, 3.5, rng.int(0, 60_000) / 10_000]),
          processing_fixed_cents: rng.pick([0, 30, rng.int(0, 90)]),
        }
        const ceiling = Math.floor(feeCeilingMarginPercent(fees) * 10_000)
        const units = rng.pick([1, 1, 2, 6, rng.int(1, 40)])
        const unitCost = rng.pick([0, 1, 2, 100, rng.int(0, 5000)])
        // At least 0.041 of a point under the ceiling, and at most 3 points.
        const under = rng.int(410, 30_000)
        const marginScaled = ceiling - under
        if (marginScaled < 0) continue
        const got = minimumPriceForMarginCents({ cost_per_sold_unit_cents: unitCost, units_per_order: units, margin_percent: marginScaled / 10_000, fees })
        if (got.reason === "not_found_within_search_limit") ranOut.push({ i, fees, units, unitCost, marginScaled, ceiling })
        // And right at the ceiling, where it may run out:
        const near = minimumPriceForMarginCents({ cost_per_sold_unit_cents: unitCost, units_per_order: 1, margin_percent: (ceiling - 1) / 10_000, fees })
        if (near.reason === "not_found_within_search_limit") nearCeilingRanOut++
      }
      expect(ranOut).toEqual([])
      // The check says something only if the limit is reached right under it.
      expect(nearCeilingRanOut).toBeGreaterThan(500)
    })

    it("never returns a price that fails the test, whatever the reason given", () => {
      const rng = seeded(0xbadc0de)
      const unsound: unknown[] = []
      for (let i = 0; i < 3000; i++) {
        const fees: PricingFees = {
          model: rng.pick(["fee_first", "absorbed"] as const),
          commission_percent: rng.next() * 100,
          processing_percent: rng.next() * 30,
          processing_fixed_cents: rng.int(0, 500),
        }
        const unitCost = rng.int(0, 200_000)
        const units = rng.int(1, 500)
        const marginScaled = rng.int(0, 999_999)
        const got = minimumPriceForMarginCents({
          cost_per_sold_unit_cents: unitCost,
          units_per_order: units,
          margin_percent: marginScaled / 10_000,
          fees,
        })
        const sound =
          got.price_cents === null
            ? typeof got.reason === "string"
            : got.reason === null &&
              Number.isSafeInteger(got.price_cents) &&
              got.price_cents >= 1 &&
              referenceMeets(got.price_cents, unitCost, units, marginScaled, fees)
        if (!sound) unsound.push({ i, unitCost, units, marginScaled, fees, got })
      }
      expect(unsound).toEqual([])
    })
  })

  it("refuses a cost, order size or fee outside its range", () => {
    expect(() => search(-1, 10)).toThrow(RangeError)
    expect(() => search(10.5, 10)).toThrow(RangeError)
    expect(() => search(100, 10, FEE_FIRST, 0)).toThrow(RangeError)
    expect(() => search(100, 10, FEE_FIRST, 1.5)).toThrow(RangeError)
    expect(() => search(100, 10, FEE_FIRST, 10_001)).toThrow(RangeError)
    expect(() => search(100, 10, { ...FEE_FIRST, commission_percent: 101 })).toThrow(RangeError)
  })
})

describe("cost per sold unit: spoilage, fulfilment and unknowns", () => {
  it("spoilage divides the cost, because the units that are sold carry the ones that are not", () => {
    // 10 made for $10.00, 2 never sold: the 8 sold cost $1.25 each.
    expect(resolveCostPerSoldUnit({ total_cents: 1000, yield_qty: 10, spoilage_percent: 20 })).toEqual({
      cents: 125,
      reason: null,
    })
    // 8 sold at the floor recover the batch: 8 x 125 = 1000.
    expect(8 * 125).toBeGreaterThanOrEqual(1000)
    // No spoilage: the plain unit cost.
    expect(costPerSoldUnitCents(1000, 10, 0, 0)).toBe(100)
    expect(costPerSoldUnitCents(1000, 10)).toBe(100)
    // Half lost: double.
    expect(costPerSoldUnitCents(1000, 10, 50, 0)).toBe(200)
  })

  it("spoilage moves the cost and so the price; it is never taken off the price instead", () => {
    const free: PricingFees = { model: "absorbed", commission_percent: 0, processing_percent: 0, processing_fixed_cents: 0 }
    // Cost 100 a unit made, 20% spoilage, no fees, no margin: the floor is
    // 125 (100 / 0.8). Applying the 20% to the price would give 80 or 120.
    const sold = costPerSoldUnitCents(1000, 10, 20, 0)
    expect(sold).toBe(125)
    expect(search(sold as number, 0, free)).toEqual({ price_cents: 125, reason: null })
    expect(search(costPerSoldUnitCents(1000, 10, 0, 0) as number, 0, free)).toEqual({ price_cents: 100, reason: null })
  })

  it("fulfilment is added per sold unit, after spoilage", () => {
    // 125 after spoilage, plus 25 to get it to the buyer. Not (100 + 25) / 0.8 = 157.
    expect(costPerSoldUnitCents(1000, 10, 20, 25)).toBe(150)
    expect(costPerSoldUnitCents(1000, 10, 0, 25)).toBe(125)
  })

  it("rounds up once, over the exact fraction", () => {
    // 100 / 3 = 33.33 -> 34: three units at the unit cost cover the batch.
    expect(unitCostUpCents(100, 3)).toBe(34)
    expect(costPerSoldUnitCents(100, 3, 0, 0)).toBe(34)
    // 100 / (3 x 0.9) = 37.04 -> 38. Rounding the unit cost to 33 first and
    // dividing that gives 37, which is under the true cost.
    expect(costPerSoldUnitCents(100, 3, 10, 0)).toBe(38)
    expect(Math.ceil(Math.round(100 / 3) / 0.9)).toBe(37)
    // Exact where the fraction is exact: 21 / 0.7 is 30. In floating point
    // it is 30.000000000000004, which a careless ceil turns into 31.
    expect(Math.ceil(21 / (1 - 30 / 100))).toBe(31)
    expect(costPerSoldUnitCents(21, 1, 30, 0)).toBe(30)
    expect(costPerSoldUnitCents(168, 1, 30, 0)).toBe(240)
  })

  it("a fractional yield and a yield read back as a string are costed exactly", () => {
    expect(costPerSoldUnitCents(1000, 2.5, 0, 0)).toBe(400)
    expect(costPerSoldUnitCents(1000, "2.5", 0, 0)).toBe(400)
    expect(costPerSoldUnitCents(1000, "24", "12.5", "10")).toBe(58) // 1000 / 21 = 47.6 -> 48, + 10
  })

  it("a yield is never rounded up: fewer units, never more, so the cost per unit is never understated", () => {
    // 100 cents over 0.99999999995 units is 100.000000005: 101 rounded up.
    // Rounded to the nearest millionth the yield became 1 and the cost 100.
    expect(resolveCostPerSoldUnit({ total_cents: 100, yield_qty: 0.99999999995 })).toEqual({ cents: 101, reason: null })
    expect(resolveCostPerSoldUnit({ total_cents: 300, yield_qty: 2.99999999996 })).toEqual({ cents: 101, reason: null })
    expect(resolveCostPerSoldUnit({ total_cents: 100, yield_qty: "0.99999999995" })).toEqual({ cents: 101, reason: null })
    // Within the six decimals kept, exact: 157 over 0.0157 units is 10,000.
    // The float 0.0157 x 10^6 is 15699.999999999998; floored, that made 10,001.
    expect(0.0157 * 1_000_000).toBeLessThan(15_700)
    expect(resolveCostPerSoldUnit({ total_cents: 157, yield_qty: 0.0157 })).toEqual({ cents: 10_000, reason: null })
    expect(resolveCostPerSoldUnit({ total_cents: 57, yield_qty: 0.57 })).toEqual({ cents: 100, reason: null })
    // Smaller than a millionth of a unit: no unit to cost, not a division by zero.
    expect(resolveCostPerSoldUnit({ total_cents: 1, yield_qty: 1e-7 })).toEqual({ cents: null, reason: "yield_unknown" })
  })

  it("an unknown yield is unknown: null and a reason, never 0 and never a division by zero", () => {
    for (const yieldQty of [null, undefined, 0, -3, Number.NaN, Number.POSITIVE_INFINITY, "", "abc", "0"]) {
      const got = resolveCostPerSoldUnit({ total_cents: 1000, yield_qty: yieldQty as never })
      expect({ yieldQty, got }).toEqual({ yieldQty, got: { cents: null, reason: "yield_unknown" } })
      expect(costPerSoldUnitCents(1000, yieldQty as never, 0, 0)).toBeNull()
      expect(unitCostUpCents(1000, yieldQty as never)).toBeNull()
    }
  })

  it("an unknown total is unknown, and a zero total is a known zero", () => {
    expect(resolveCostPerSoldUnit({ total_cents: null, yield_qty: 10 })).toEqual({ cents: null, reason: "total_unknown" })
    expect(resolveCostPerSoldUnit({ total_cents: undefined, yield_qty: 10 })).toEqual({ cents: null, reason: "total_unknown" })
    expect(resolveCostPerSoldUnit({ total_cents: 10.5, yield_qty: 10 })).toEqual({ cents: null, reason: "total_unknown" })
    expect(resolveCostPerSoldUnit({ total_cents: -1, yield_qty: 10 })).toEqual({ cents: null, reason: "total_unknown" })
    expect(resolveCostPerSoldUnit({ total_cents: 0, yield_qty: 10 })).toEqual({ cents: 0, reason: null })
    expect(unitCostUpCents(null, 10)).toBeNull()
  })

  it("spoilage of everything, or outside 0..100, has no cost per sold unit", () => {
    for (const spoilage of [100, 100.5, -1, Number.NaN, "abc"]) {
      expect(resolveCostPerSoldUnit({ total_cents: 1000, yield_qty: 10, spoilage_percent: spoilage as never })).toEqual({
        cents: null,
        reason: "spoilage_out_of_range",
      })
    }
    // Close to everything is still a number, and a large one.
    expect(costPerSoldUnitCents(1000, 10, 99.99, 0)).toBe(1_000_000)
    // Closer than the precision kept rounds UP to all of it: unknown, not cheap.
    expect(resolveCostPerSoldUnit({ total_cents: 1000, yield_qty: 10, spoilage_percent: 99.99999 })).toEqual({
      cents: null,
      reason: "spoilage_out_of_range",
    })
  })

  it("a fulfilment cost that is negative or not whole cents is refused", () => {
    for (const fulfilment of [-1, 2.5, Number.NaN]) {
      expect(
        resolveCostPerSoldUnit({ total_cents: 1000, yield_qty: 10, fulfilment_cents_per_unit: fulfilment })
      ).toEqual({ cents: null, reason: "fulfilment_out_of_range" })
    }
  })

  it("a cost too large to state exactly is unknown", () => {
    expect(
      resolveCostPerSoldUnit({ total_cents: Number.MAX_SAFE_INTEGER, yield_qty: 0.000001, spoilage_percent: 99.99 })
    ).toEqual({ cents: null, reason: "cost_out_of_range" })
    // A total past 2^53 is not stated exactly even where the unit cost would fit.
    expect(resolveCostPerSoldUnit({ total_cents: 2 ** 53 + 2, yield_qty: 1_000_000 })).toEqual({ cents: null, reason: "cost_out_of_range" })
  })

  it("the recipe costing never answers total_unknown: a sum past 2^53 is cost_out_of_range", () => {
    const recipe: RecipeDTO = {
      id: "prec_1", seller_id: "sel_1", name: "Huge", product_id: null, jurisdiction_code: null, suggestion_key: null,
      yield_qty: 1, yield_unit_label: null, spoilage_percent: 0, fulfilment_cents_per_unit: 0, units_per_order: 1,
      target_margin_percent: null, currency_code: "usd", notes: null, created_at: null, updated_at: null,
    }
    const line = (i: number, amount: number): RecipeLineDTO => ({
      id: `l${i}`, recipe_id: "prec_1", position: i, category: "material", source: "purchased", label: `L${i}`,
      quantity: null, unit: "each", unit_amount_cents: null, amount_cents: amount, is_cash_outlay: true,
      price_note: null, on_label: false, allergens: null,
    })
    // Rows the routes would never have stored: two of 2^52 + 1 cents.
    const huge = buildRecipeCosting(recipe, [line(0, 2 ** 52 + 1), line(1, 2 ** 52 + 1)], FEE_FIRST)
    expect(huge.cost.unit_cost_unknown_reason).toBe("cost_out_of_range")
    expect(huge.prices.available).toBe(false)
    // 200 lines at the cap: the largest recipe the routes take, costed exactly.
    const capped = buildRecipeCosting(recipe, Array.from({ length: 200 }, (_, i) => line(i, MAX_RECIPE_LINE_CENTS)), FEE_FIRST)
    expect(capped.cost).toMatchObject({ total_cents: 200_000_000_000, unit_cost_cents: 200_000_000_000, unit_cost_unknown_reason: null })
    expect(capped.prices.break_even?.full_cost.unreachable_reason).toBe("price_above_maximum")
  })
})

describe("recipeLineAmountCents", () => {
  it("rounds a fraction of a cent up, on the exact product", () => {
    expect(recipeLineAmountCents(2.5, 1250)).toBe(3125)
    expect(recipeLineAmountCents(0.125, 399)).toBe(50) // 49.875
    expect(recipeLineAmountCents(0.25, 399)).toBe(100) // 99.75
    // 1.1 x 100 is 110; in floating point it is 110.00000000000001.
    expect(Math.ceil(1.1 * 100)).toBe(111)
    expect(recipeLineAmountCents(1.1, 100)).toBe(110)
    expect(recipeLineAmountCents("2.5", "1250")).toBe(3125)
    expect(recipeLineAmountCents(3, 0)).toBe(0)
  })

  it("costs no line above MAX_RECIPE_LINE_CENTS, the amount_cents limit, so no total passes 2^53", () => {
    expect(MAX_RECIPE_LINE_CENTS).toBe(1_000_000_000)
    expect(recipeLineAmountCents(1_000_000, 1000)).toBe(1_000_000_000)
    expect(recipeLineAmountCents(1_000_000, 1001)).toBeNull()
    // The review's case: 10^6 x 10^8 = 10^14 cents a line; 200 of them passed 2^53.
    expect(recipeLineAmountCents(1_000_000, 100_000_000)).toBeNull()
    expect(200 * MAX_RECIPE_LINE_CENTS).toBeLessThan(Number.MAX_SAFE_INTEGER)
  })

  it("takes the quantity as written, and rounds one finer than a millionth up", () => {
    // 0.0157 x 10^6 is 15699.999999999998 in floating point; floored, the
    // line lost a whole dollar at $1,000,000 a unit.
    expect(recipeLineAmountCents(0.0157, 100_000_000)).toBe(1_570_000)
    expect(recipeLineAmountCents("0.0157", 100_000_000)).toBe(1_570_000)
    expect(recipeLineAmountCents(0.57, 100_000_000)).toBe(57_000_000)
    // Half a millionth of a unit is costed as a whole millionth: never less.
    expect(recipeLineAmountCents(0.0000005, 100_000_000)).toBe(100)
    expect(recipeLineAmountCents(1.0000005, 1_000_000)).toBe(1_000_001)
  })

  it("a line with no quantity or no price has no amount: null, not 0", () => {
    expect(recipeLineAmountCents(null, 100)).toBeNull()
    expect(recipeLineAmountCents(2, null)).toBeNull()
    expect(recipeLineAmountCents(undefined, undefined)).toBeNull()
    expect(recipeLineAmountCents(0, 100)).toBeNull()
    expect(recipeLineAmountCents(-1, 100)).toBeNull()
    expect(recipeLineAmountCents(2, -5)).toBeNull()
    expect(recipeLineAmountCents(2, 12.5)).toBeNull()
    expect(recipeLineAmountCents(Number.NaN, 100)).toBeNull()
  })
})

describe("pricingAtPrice", () => {
  it("states the order as settlement splits it, and the margin it leaves", () => {
    expect(pricingAtPrice({ price_cents: 595, cost_per_sold_unit_cents: 413, units_per_order: 1, fees: FEE_FIRST })).toEqual({
      price_cents: 595,
      units_per_order: 1,
      order: {
        total_cents: 595,
        processing_cents: 47, // 2.9% of 595 = 17.255 -> 17, + 30
        commission_cents: 16, // 3% of 548 = 16.44 -> 16
        net_cents: 532,
        cost_cents: 413,
        profit_cents: 119,
      },
      per_unit: { processing_cents: 47, commission_cents: 16, net_cents: 532, cost_cents: 413, profit_cents: 119 },
      margin_percent: 20,
    })
    // 595 is the floor for 20%; a cent less falls short.
    expect(search(413, 20)).toEqual({ price_cents: 595, reason: null })
    expect(pricingAtPrice({ price_cents: 594, cost_per_sold_unit_cents: 413, units_per_order: 1, fees: FEE_FIRST })?.margin_percent).toBe(19.86)
  })

  it("the order's net is settlement's net on units x price, with the fixed fee charged once", () => {
    const rng = seeded(0x0de7)
    const mismatches: unknown[] = []
    for (let i = 0; i < 5000; i++) {
      const fees: PricingFees = {
        model: rng.pick(["fee_first", "absorbed"] as const),
        commission_percent: rng.pick([0, 3, 12.5, rng.next() * 100]),
        processing_percent: rng.pick([0, 2.9, rng.next() * 10]),
        processing_fixed_cents: rng.pick([0, 30, rng.int(0, 300)]),
      }
      const units = rng.int(1, 30)
      const price = rng.int(1, 4000)
      const unitCost = rng.int(0, 3000)
      const got = pricingAtPrice({ price_cents: price, cost_per_sold_unit_cents: unitCost, units_per_order: units, fees })
      const net = settlementNet(units * price, fees)
      if (got?.order.total_cents !== units * price || got.order.net_cents !== net || got.order.profit_cents !== net - units * unitCost) {
        mismatches.push({ i, units, price, unitCost, fees, got, net })
      }
    }
    expect(mismatches).toEqual([])
  })

  it("per unit: fees round up and income rounds down, so the split never flatters", () => {
    // 6 units at 111: processing 49, commission 19, net 598, cost 600.
    expect(pricingAtPrice({ price_cents: 111, cost_per_sold_unit_cents: 100, units_per_order: 6, fees: FEE_FIRST })).toEqual({
      price_cents: 111,
      units_per_order: 6,
      order: { total_cents: 666, processing_cents: 49, commission_cents: 19, net_cents: 598, cost_cents: 600, profit_cents: -2 },
      per_unit: {
        processing_cents: 9, // 8.17 up
        commission_cents: 4, // 3.17 up
        net_cents: 99, // 99.67 down
        cost_cents: 100,
        profit_cents: -1, // -0.33 down
      },
      margin_percent: -0.31, // -0.3003 down
    })
  })

  it("a price below the fixed fee nets nothing, and says how far under cost it is", () => {
    expect(pricingAtPrice({ price_cents: 20, cost_per_sold_unit_cents: 100, units_per_order: 1, fees: FEE_FIRST })).toMatchObject({
      order: { total_cents: 20, processing_cents: 20, commission_cents: 0, net_cents: 0, profit_cents: -100 },
      margin_percent: -500,
    })
  })

  it("with no known cost it still states fees and net; cost, profit and margin are null, not 0", () => {
    expect(pricingAtPrice({ price_cents: 595, cost_per_sold_unit_cents: null, units_per_order: 1, fees: FEE_FIRST })).toEqual({
      price_cents: 595,
      units_per_order: 1,
      order: { total_cents: 595, processing_cents: 47, commission_cents: 16, net_cents: 532, cost_cents: null, profit_cents: null },
      per_unit: { processing_cents: 47, commission_cents: 16, net_cents: 532, cost_cents: null, profit_cents: null },
      margin_percent: null,
    })
  })

  it("a price that is not a whole number of cents from 1, or too large, has no answer", () => {
    for (const price of [0, -5, 1.5, Number.NaN, MAX_PRICING_ORDER_CENTS + 1]) {
      expect(pricingAtPrice({ price_cents: price, cost_per_sold_unit_cents: 100, units_per_order: 1, fees: FEE_FIRST })).toBeNull()
    }
    expect(
      pricingAtPrice({ price_cents: MAX_PRICING_ORDER_CENTS, cost_per_sold_unit_cents: 100, units_per_order: 2, fees: FEE_FIRST })
    ).toBeNull()
  })

  it("the suggested price always reports a margin at or above the target, to the two decimals shown", () => {
    const rng = seeded(0x5ca1e)
    const short: unknown[] = []
    for (let i = 0; i < 2000; i++) {
      const fees = rng.pick([FEE_FIRST, ABSORBED])
      const units = rng.pick([1, 1, 2, 6])
      const unitCost = rng.int(1, 5000)
      const marginScaled = rng.int(0, 9000) * 100 // two decimals, 0..90%
      const found = minimumPriceForMarginCents({
        cost_per_sold_unit_cents: unitCost,
        units_per_order: units,
        margin_percent: marginScaled / 10_000,
        fees,
      })
      const at =
        found.price_cents === null
          ? null
          : pricingAtPrice({
              price_cents: found.price_cents,
              cost_per_sold_unit_cents: unitCost,
              units_per_order: units,
              fees,
            })
      if (!at || (at.margin_percent as number) < marginScaled / 10_000 || (at.order.profit_cents as number) < 0) {
        short.push({ i, unitCost, units, marginScaled, model: fees.model, found, at })
      }
    }
    expect(short).toEqual([])
  })
})

describe("orderIngredientsByWeight", () => {
  const line = (label: string, quantity: number | string | null, unit: string | null, on_label = true) => ({
    label,
    quantity,
    unit,
    on_label,
  })

  it("orders label ingredients heaviest first, across g, kg, oz and lb", () => {
    const ordered = orderIngredientsByWeight([
      line("Vanilla", 5, "g"),
      line("Flour", 1, "lb"), // 453.59 g
      line("Butter", 8, "oz"), // 226.80 g
      line("Sugar", 0.3, "kg"), // 300 g
    ])
    expect(ordered?.map((x) => x.label)).toEqual(["Flour", "Sugar", "Butter", "Vanilla"])
    expect(ordered?.map((x) => x.weight_grams)).toEqual([453.59237, 300, 226.796185, 5])
    expect(ordered?.map((x) => x.position)).toEqual([1, 3, 2, 0])
  })

  it("keeps the entered order between ingredients of the same weight", () => {
    const ordered = orderIngredientsByWeight([line("Salt", 5, "g"), line("Baking soda", 5, "g"), line("Flour", 1, "kg")])
    expect(ordered?.map((x) => x.label)).toEqual(["Flour", "Salt", "Baking soda"])
  })

  it("one ingredient in a volume or a count means the order is not known: null, not a partial list", () => {
    for (const unit of ["ml", "l", "tsp", "tbsp", "cup", "each", "hour", "minute", "other", null, "", "G", "pound"]) {
      const lines = [line("Flour", 500, "g"), line("Milk", 1, unit), line("Sugar", 100, "g")]
      expect({ unit, ordered: orderIngredientsByWeight(lines) }).toEqual({ unit, ordered: null })
      expect(resolveIngredientOrder(lines)).toEqual({ ordered: null, reason: "non_weight_unit", lines: ["Milk"] })
    }
  })

  it("an ingredient with no quantity cannot be placed either", () => {
    for (const quantity of [null, 0, -2, "", "abc"]) {
      expect(resolveIngredientOrder([line("Flour", 500, "g"), line("Salt", quantity as never, "g")])).toEqual({
        ordered: null,
        reason: "quantity_missing",
        lines: ["Salt"],
      })
    }
  })

  it("reads only label lines: labour by the hour and a box by the each do not stop the order", () => {
    const ordered = orderIngredientsByWeight([
      line("Flour", "500", "g"),
      line("Baking", 2, "hour", false),
      line("Box", 1, "each", false),
      line("Sugar", "0.1", "kg"),
    ])
    expect(ordered?.map((x) => x.label)).toEqual(["Flour", "Sugar"])
  })

  it("no label lines is an empty list, which is known", () => {
    expect(orderIngredientsByWeight([])).toEqual([])
    expect(orderIngredientsByWeight([line("Box", 1, "each", false)])).toEqual([])
    expect(resolveIngredientOrder([])).toEqual({ ordered: [], reason: null, lines: [] })
  })
})
