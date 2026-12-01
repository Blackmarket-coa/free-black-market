import { readFileSync } from "fs"
import { join } from "path"
import {
  readSettlementProcessingEstimate,
  resolveSellerFeeContext,
  resolveSellerPlatformFee,
} from "../platform-fee"
import { PHASE0_FEATURE_FLAGS } from "../feature-flags"
import { clearPlanFeatureCache } from "../plan-entitlement-cache"
import { PAYOUT_BREAKDOWN_MODULE } from "../../modules/payout-breakdown"
import {
  DEFAULT_PROCESSING_FIXED_CENTS,
  DEFAULT_PROCESSING_PERCENT,
  computeFeeFirstSplit,
} from "../../modules/payout-breakdown/fee-first"
import { makeBreakdownService } from "../../modules/payout-breakdown/__tests__/fee-first-harness"
import { VENDOR_PLAN_MODULE } from "../../modules/vendor-plan"
import { ENTITLEMENT_MODULE } from "../../modules/entitlement"
import { TENANCY_MODULE } from "../../modules/tenancy"
import { orderNetCents } from "../../modules/production-costing/costing"

/**
 * `resolveSellerFeeContext`: the fees a costing quotes a seller are the fees
 * the order.placed settlement would use for that seller at that moment.
 *
 * A REAL `PayoutBreakdownService` (the fee-first harness: prototype plus
 * stubbed CRUD) sits behind the container, so the real `getPlatformFeeDetail`,
 * the real resolver and the real `getDefaultConfig` run. Every module is
 * keyed on its imported registration constant and the container throws on
 * anything else (CLAUDE.md rule 2).
 */

const FEE_FIRST_ENV = PHASE0_FEATURE_FLAGS.FEE_FIRST_SPLIT_V1

type HarnessOptions = NonNullable<Parameters<typeof makeBreakdownService>[0]>

function makeContainer(opts: HarnessOptions & { planCode?: string; planThrows?: boolean } = {}) {
  const { svc, configReads } = makeBreakdownService(opts)
  const ensureAssignment = jest.fn(async () => {
    if (opts.planThrows) throw new Error("vendor_plan unreachable")
    return { plan_code: opts.planCode ?? "free" }
  })
  const container = {
    resolve: jest.fn((key: string) => {
      if (key === PAYOUT_BREAKDOWN_MODULE) return svc
      if (key === VENDOR_PLAN_MODULE) return { ensureAssignment, getEntitledFeatureKeys: async () => [] }
      if (key === ENTITLEMENT_MODULE) return { listActiveFeatureKeysForSeller: async () => [] }
      if (key === TENANCY_MODULE) return { resolveSellerTier: async () => "tier0_public" }
      throw new Error(`unexpected container key: ${key}`)
    }),
  }
  return { container: container as never, configReads }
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
})

describe("resolveSellerFeeContext", () => {
  it("flag off: absorbed, the seller's commission, and no processing charged or read", async () => {
    const { container, configReads } = makeContainer({ planCode: "free" })
    const context = await withFeeFirst(false, () => resolveSellerFeeContext(container, "sel_1"))
    expect(context).toEqual({
      model: "absorbed",
      commission_percent: 3,
      commission_source: "plan",
      plan_code: "free",
      commission_override_expired: false,
      processing_percent: 0,
      processing_fixed_cents: 0,
      processing_borne_by: "platform",
      processing_source: "not_charged_to_seller",
      processing_config_fallback: false,
    })
    // One read, for the commission's platform default; none for processing.
    expect(configReads.count).toBe(1)
  })

  it("flag on: fee_first with payout_config's processing estimate", async () => {
    const { container } = makeContainer({ planCode: "pro", processingPercent: 3.5, processingFixed: 25 })
    const context = await withFeeFirst(true, () => resolveSellerFeeContext(container, "sel_1"))
    expect(context).toEqual({
      model: "fee_first",
      commission_percent: 2,
      commission_source: "plan",
      plan_code: "pro",
      commission_override_expired: false,
      processing_percent: 3.5,
      processing_fixed_cents: 25,
      processing_borne_by: "seller",
      processing_source: "payout_config",
      processing_config_fallback: false,
    })
  })

  it("only the literal true turns fee-first on", async () => {
    for (const value of ["1", "TRUE", "yes", ""]) {
      const { container } = makeContainer()
      process.env[FEE_FIRST_ENV] = value
      try {
        expect((await resolveSellerFeeContext(container, "sel_1")).model).toBe("absorbed")
      } finally {
        delete process.env[FEE_FIRST_ENV]
      }
    }
  })

  it("the commission is the one the settlement resolves: override, then plan, then default", async () => {
    const override = makeContainer({
      planCode: "pro",
      settings: [{ id: "sps_1", seller_id: "sel_1", custom_platform_fee_percent: 10 }],
    })
    expect(await withFeeFirst(true, () => resolveSellerFeeContext(override.container, "sel_1"))).toMatchObject({
      commission_percent: 10,
      commission_source: "seller_override",
      plan_code: "pro",
    })
    // Another seller's override is not this seller's.
    clearPlanFeatureCache()
    expect(await withFeeFirst(true, () => resolveSellerFeeContext(override.container, "sel_2"))).toMatchObject({
      commission_percent: 2,
      commission_source: "plan",
    })

    // The internal plan has no rate of its own: the platform default.
    clearPlanFeatureCache()
    const internal = makeContainer({ planCode: "internal", defaultPercent: 4 })
    expect(await withFeeFirst(false, () => resolveSellerFeeContext(internal.container, "sel_1"))).toMatchObject({
      commission_percent: 4,
      commission_source: "platform_default",
      plan_code: "internal",
    })

    // An unreadable plan degrades to the default, as it does at settlement.
    clearPlanFeatureCache()
    const noPlan = makeContainer({ planThrows: true })
    expect(await withFeeFirst(false, () => resolveSellerFeeContext(noPlan.container, "sel_1"))).toMatchObject({
      commission_percent: 3,
      commission_source: "platform_default",
      plan_code: null,
    })
  })

  it("is the same rate resolveSellerPlatformFee gives, whatever the seller's state", async () => {
    const cases: HarnessOptions[] = [
      {},
      { defaultPercent: 7 },
      { settings: [{ id: "sps_1", seller_id: "sel_1", custom_platform_fee_percent: 0 }] },
      { settings: [{ id: "sps_1", seller_id: "sel_1", custom_platform_fee_percent: 12.5 }] },
    ]
    for (const opts of cases) {
      for (const planCode of ["free", "starter", "scale", "all_access", "internal"]) {
        clearPlanFeatureCache()
        const { container } = makeContainer({ ...opts, planCode })
        const settled = await resolveSellerPlatformFee(container, "sel_1")
        const context = await withFeeFirst(true, () => resolveSellerFeeContext(container, "sel_1"))
        expect({ planCode, percent: context.commission_percent, source: context.commission_source }).toEqual({
          planCode,
          percent: settled.percent,
          source: settled.source,
        })
      }
    }
  })

  describe("a processing estimate that cannot be read falls back to the documented default and says so", () => {
    it("payout_config unreachable for the processing read", async () => {
      // The first read (the commission's platform default) succeeds; the
      // second (processing) throws.
      const { container } = makeContainer({ configThrowsFrom: 2 })
      const context = await withFeeFirst(true, () => resolveSellerFeeContext(container, "sel_1"))
      expect(context).toMatchObject({
        model: "fee_first",
        processing_percent: DEFAULT_PROCESSING_PERCENT,
        processing_fixed_cents: DEFAULT_PROCESSING_FIXED_CENTS,
        processing_borne_by: "seller",
        processing_source: "documented_default",
        processing_config_fallback: true,
      })
      expect([DEFAULT_PROCESSING_PERCENT, DEFAULT_PROCESSING_FIXED_CENTS]).toEqual([2.9, 30])
    })

    it("a config row whose processing figures are missing", async () => {
      const { container } = makeContainer({ processingUnusable: true })
      expect(await readSettlementProcessingEstimate(container)).toEqual({
        percent: 2.9,
        fixedCents: 30,
        configFallback: true,
      })
    })

    it.each([
      ["a negative percentage", { processingPercent: -1 }],
      ["a percentage over 100", { processingPercent: 101 }],
      ["a negative fixed fee", { processingFixed: -5 }],
      ["a fixed fee that is not whole cents", { processingFixed: 30.5 }],
    ])("%s", async (_name, opts) => {
      const { container } = makeContainer(opts)
      expect(await readSettlementProcessingEstimate(container)).toEqual({
        percent: 2.9,
        fixedCents: 30,
        configFallback: true,
      })
    })

    it("usable figures are used as they are, zero included", async () => {
      const { container } = makeContainer({ processingPercent: 0, processingFixed: 0 })
      expect(await readSettlementProcessingEstimate(container)).toEqual({
        percent: 0,
        fixedCents: 0,
        configFallback: false,
      })
    })
  })

  it("an unreachable payout service is not papered over: it throws, and the caller quotes no price", async () => {
    const { container } = makeContainer({ configThrowsFrom: 1 })
    await expect(withFeeFirst(true, () => resolveSellerFeeContext(container, "sel_1"))).rejects.toThrow(
      "payout_config unreachable"
    )
    await expect(withFeeFirst(false, () => resolveSellerFeeContext(container, "sel_1"))).rejects.toThrow(
      "payout_config unreachable"
    )
  })

  it("the context prices an order exactly as the settlement's split does", async () => {
    const { container } = makeContainer({
      planCode: "starter",
      processingPercent: 2.9,
      processingFixed: 30,
    })
    const context = await withFeeFirst(true, () => resolveSellerFeeContext(container, "sel_1"))
    for (const total of [1, 20, 31, 595, 4000, 123_456]) {
      const settled = computeFeeFirstSplit({
        sellers: [{ sellerId: "sel_1", subtotalCents: total, feePercent: context.commission_percent }],
        processingPercent: context.processing_percent,
        processingFixedCents: context.processing_fixed_cents,
      }).sellers[0]
      expect(orderNetCents(total, context)).toEqual({
        order_total_cents: total,
        processing_cents: settled.processingCents,
        commission_cents: settled.commissionCents,
        net_cents: settled.sellerNetCents,
      })
    }
  })
})

describe("the settlement's own reading of the processing estimate", () => {
  // One rule, `processingEstimateFromConfig` (payout-breakdown/fee-first.ts),
  // which the order.placed subscriber and this file both call. Until the PL-5
  // review this file kept a copy of the subscriber's private rule and a spec
  // compared the two as source text; the review's mutants R2 and R3 changed
  // one and the spec still passed. What the subscriber posts for each shape
  // is pinned in subscribers/__tests__/hawala-order-payment-processing-config.unit.spec.ts;
  // here, the costing's side reads every shape the same way.
  const subscriber = readFileSync(
    join(__dirname, "..", "..", "subscribers", "hawala-order-payment.ts"),
    "utf8"
  )
  const shared = readFileSync(join(__dirname, "..", "platform-fee.ts"), "utf8")

  it("both call the one rule, and neither keeps a rule of its own", () => {
    for (const source of [subscriber, shared]) {
      expect(source).toContain("processingEstimateFromConfig(config)")
      expect(source).not.toContain("Number.isSafeInteger(fixedCents)")
      expect(source).not.toContain("Number(config.payment_processing_percent)")
    }
  })

  const DEFAULT = { percent: 2.9, fixedCents: 30, configFallback: true }
  it.each([
    ["both missing", { processingUnusable: true }, DEFAULT],
    ["text that is not a number", { processingPercent: "abc" as never }, DEFAULT],
    ["an infinite percentage", { processingPercent: Number.POSITIVE_INFINITY }, DEFAULT],
    ["a percentage over 100", { processingPercent: 100.0001 }, DEFAULT],
    ["a fixed part past 2^53", { processingFixed: 2 ** 53 }, DEFAULT],
    ["a hundred percent", { processingPercent: 100, processingFixed: 0 }, { percent: 100, fixedCents: 0, configFallback: false }],
    ["text that reads as numbers", { processingPercent: "3.5" as never, processingFixed: "49" as never }, { percent: 3.5, fixedCents: 49, configFallback: false }],
    ["empty text, read as 0", { processingPercent: "" as never, processingFixed: "" as never }, { percent: 0, fixedCents: 0, configFallback: false }],
    ["60% and 31 cents (the review's R2 and R3)", { processingPercent: 60, processingFixed: 31 }, { percent: 60, fixedCents: 31, configFallback: false }],
    ["9999 cents, more than most orders", { processingFixed: 9999 }, { percent: 2.9, fixedCents: 9999, configFallback: false }],
  ])("%s", async (_name, opts, expected) => {
    const { container } = makeContainer(opts as HarnessOptions)
    expect(await readSettlementProcessingEstimate(container)).toEqual(expected)
  })

  it("the settlement still splits with computeFeeFirstSplit on the fee base and the charge", () => {
    // What `orderNetCents` is proven against (pricing.unit.spec.ts) is what
    // the subscriber calls.
    expect(subscriber).toContain("const split = computeFeeFirstSplit({")
    expect(subscriber).toContain("subtotalCents: args.feeBaseCents,")
    expect(subscriber).toContain("chargedCents: args.chargedCents,")
  })
})
