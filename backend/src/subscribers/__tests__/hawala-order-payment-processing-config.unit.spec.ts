import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import hawalaOrderPaymentSubscriber from "../hawala-order-payment"
import { PHASE0_FEATURE_FLAGS } from "../../shared/feature-flags"
import { clearPlanFeatureCache } from "../../shared/plan-entitlement-cache"
import { HAWALA_LEDGER_MODULE } from "../../modules/hawala-ledger"
import { CARD_PROCESSING_LEG } from "../../modules/hawala-ledger/card-processing"
import { PAYOUT_BREAKDOWN_MODULE } from "../../modules/payout-breakdown"
import { CREATOR_ATTRIBUTION_MODULE } from "../../modules/creator-attribution"
import { VENDOR_PLAN_MODULE } from "../../modules/vendor-plan"
import { ENTITLEMENT_MODULE } from "../../modules/entitlement"
import { TENANCY_MODULE } from "../../modules/tenancy"
import { MARKETPLACE_WEBHOOKS_MODULE } from "../../modules/marketplace-webhooks"
import { computeFeeFirstSplit } from "../../modules/payout-breakdown/fee-first"
import { makeAccount, makePoolLedger } from "../../modules/hawala-ledger/__tests__/in-memory-pool-ledger"
import { makeBreakdownService } from "../../modules/payout-breakdown/__tests__/fee-first-harness"

/**
 * Which payout_config processing figures the order.placed settlement accepts,
 * pinned by what it posts (PL-5 review round, item 6).
 *
 * Written before the settlement's private acceptance rule and the copy the
 * recipe costing kept of it became one function, and run at 23085c16 (the
 * copy's last commit) as well as after, so the refactor can be shown not to
 * change what the settlement does. Every shape the rule tells apart is here:
 * a config that cannot be read, figures that are missing or not numbers,
 * figures out of range, valid figures (zero, a hundred, text that reads as a
 * number, a rate of 50% or more, a fixed part over 30 cents), and whether the
 * processing leg says it used the documented default.
 *
 * The REAL subscriber, the REAL `PayoutBreakdownService` (the fee-first
 * harness) and the REAL `HawalaLedgerModuleService` over the in-memory store,
 * as in `hawala-order-payment-fee-first.unit.spec.ts`; only the payout_config
 * row is the shape under test. Modules are keyed by their imported constants.
 */

const FLAG = PHASE0_FEATURE_FLAGS.FEE_FIRST_SPLIT_V1
const TOTAL = 4000
const FREE_PLAN_RATE = 3

type Shape = {
  name: string
  /** The payout_config row's two processing columns, or "throws" for a read that fails. */
  config: { percent: unknown; fixed: unknown } | "throws"
  /** What the settlement must use: the figures, and whether it fell back. */
  uses: { percent: number; fixedCents: number; fallback: boolean }
}

const DEFAULT = { percent: 2.9, fixedCents: 30, fallback: true }

const SHAPES: Shape[] = [
  // Absent: the read fails.
  { name: "the config read fails", config: "throws", uses: DEFAULT },
  // Malformed.
  { name: "both figures missing", config: { percent: undefined, fixed: undefined }, uses: DEFAULT },
  { name: "the percentage missing", config: { percent: undefined, fixed: 30 }, uses: DEFAULT },
  { name: "the fixed part missing", config: { percent: 2.9, fixed: undefined }, uses: DEFAULT },
  { name: "a percentage that is not a number", config: { percent: "abc", fixed: 30 }, uses: DEFAULT },
  { name: "a fixed part that is not a number", config: { percent: 2.9, fixed: "thirty" }, uses: DEFAULT },
  { name: "a percentage of NaN", config: { percent: Number.NaN, fixed: 30 }, uses: DEFAULT },
  { name: "an infinite percentage", config: { percent: Number.POSITIVE_INFINITY, fixed: 30 }, uses: DEFAULT },
  // Out of range.
  { name: "a negative percentage", config: { percent: -1, fixed: 30 }, uses: DEFAULT },
  { name: "a percentage over 100", config: { percent: 100.0001, fixed: 30 }, uses: DEFAULT },
  { name: "a negative fixed part", config: { percent: 2.9, fixed: -5 }, uses: DEFAULT },
  { name: "a fixed part that is not whole cents", config: { percent: 2.9, fixed: 30.5 }, uses: DEFAULT },
  { name: "a fixed part past 2^53", config: { percent: 2.9, fixed: 2 ** 53 }, uses: DEFAULT },
  // Valid, used as they are, and no fallback flag.
  { name: "the documented figures", config: { percent: 2.9, fixed: 30 }, uses: { percent: 2.9, fixedCents: 30, fallback: false } },
  { name: "zero and zero", config: { percent: 0, fixed: 0 }, uses: { percent: 0, fixedCents: 0, fallback: false } },
  { name: "a hundred percent", config: { percent: 100, fixed: 0 }, uses: { percent: 100, fixedCents: 0, fallback: false } },
  { name: "figures stored as text", config: { percent: "3.5", fixed: "49" }, uses: { percent: 3.5, fixedCents: 49, fallback: false } },
  // Number(null) and Number("") are 0: accepted as 0, as the settlement always has.
  { name: "both figures null", config: { percent: null, fixed: null }, uses: { percent: 0, fixedCents: 0, fallback: false } },
  { name: "both figures empty text", config: { percent: "", fixed: "" }, uses: { percent: 0, fixedCents: 0, fallback: false } },
  // A rate of 50% or more, and a fixed part over 30 cents: both accepted.
  { name: "a rate of 60% and a fixed part of 31 cents", config: { percent: 60, fixed: 31 }, uses: { percent: 60, fixedCents: 31, fallback: false } },
  { name: "a fixed part of 49 cents", config: { percent: 2.9, fixed: 49 }, uses: { percent: 2.9, fixedCents: 49, fallback: false } },
  { name: "a fixed part of 9999 cents, more than the order", config: { percent: 2.9, fixed: 9999 }, uses: { percent: 2.9, fixedCents: 9999, fallback: false } },
]

function makeWorld(config: Shape["config"]) {
  const order = {
    id: "order_1",
    customer_id: "cus_1",
    seller_id: "sel_1",
    total: TOTAL,
    subtotal: TOTAL,
    currency_code: "usd",
    items: [{ product_id: "prod_1" }],
  }
  const ledger = makePoolLedger({
    accounts: [
      makeAccount("acc-wallet", { owner_id: order.customer_id }),
      makeAccount("acc-escrow", { account_type: "ESCROW", owner_type: "SYSTEM", owner_id: "system", balance: 0, available_balance: 0 }),
      makeAccount("acc-platform", { account_type: "PLATFORM_FEE", owner_type: "SYSTEM", owner_id: "system", balance: 0, available_balance: 0 }),
      makeAccount("acc-earnings", { account_type: "SELLER_EARNINGS", owner_type: "SELLER", owner_id: order.seller_id, balance: 0, available_balance: 0 }),
    ],
  })
  // Postgres balances are exact decimals; keep the in-memory ones so too
  // (the fee-first spec's reason: a float sum would refuse a leg production takes).
  const shadow = ledger.service as unknown as Record<string, unknown>
  const floatUpdate = shadow.updateBalances as (id: string, delta: number) => Promise<void>
  shadow.updateBalances = async (accountId: string, delta: number) => {
    await floatUpdate(accountId, delta)
    const acc = ledger.accounts.find((a) => a.id === accountId)
    if (acc) {
      acc.balance = Math.round(Number(acc.balance) * 1e8) / 1e8
      acc.available_balance = Math.round(Number(acc.available_balance) * 1e8) / 1e8
    }
  }

  const payouts = makeBreakdownService({})
  const svc = payouts.svc as unknown as Record<string, unknown>
  const listConfigs = svc.listPayoutConfigs as () => Promise<Record<string, unknown>[]>
  let reads = 0
  svc.listPayoutConfigs = async () => {
    reads++
    const rows = await listConfigs()
    // Read 1 resolves the platform fee (its own default rate); from read 2 the
    // settlement's processing estimate, and the breakdown's own read.
    if (config === "throws" && reads >= 2) throw new Error("payout_config unreachable")
    if (config === "throws") return rows
    return rows.map((row) => ({ ...row, payment_processing_percent: config.percent, payment_processing_fixed: config.fixed }))
  }

  const resolve = jest.fn((key: string) => {
    if (key === HAWALA_LEDGER_MODULE) return ledger.service
    if (key === PAYOUT_BREAKDOWN_MODULE) return payouts.svc
    if (key === Modules.ORDER) return { retrieveOrder: async () => order }
    if (key === CREATOR_ATTRIBUTION_MODULE) return { listOrderAttributions: async () => [] }
    if (key === VENDOR_PLAN_MODULE) return { ensureAssignment: async () => ({ plan_code: "free" }), getEntitledFeatureKeys: async () => [] }
    if (key === ENTITLEMENT_MODULE) return { listActiveFeatureKeysForSeller: async () => [] }
    if (key === TENANCY_MODULE) return { resolveSellerTier: async () => "tier0_public" }
    if (key === MARKETPLACE_WEBHOOKS_MODULE) return { emitBlackout: async () => true }
    if (key === ContainerRegistrationKeys.QUERY) return { graph: async () => ({ data: [] }) }
    throw new Error(`unexpected container key: ${key}`)
  })
  return { ledger, payouts, container: { resolve } as never }
}

const cents = (n: unknown) => Math.round(Number(n) * 100)

beforeEach(() => {
  clearPlanFeatureCache()
  process.env[FLAG] = "true"
})
afterEach(() => {
  delete process.env[FLAG]
})

describe("order.placed, fee-first on: the payout_config processing figures it accepts", () => {
  it.each(SHAPES.map((shape) => [shape.name, shape] as const))("%s", async (_name, shape) => {
    const w = makeWorld(shape.config)
    await hawalaOrderPaymentSubscriber({ event: { data: { id: "order_1" } }, container: w.container } as never)

    // What the settlement's own split gives for the figures it must use.
    const split = computeFeeFirstSplit({
      sellers: [{ sellerId: "sel_1", subtotalCents: TOTAL, chargedCents: TOTAL, feePercent: FREE_PLAN_RATE }],
      processingPercent: shape.uses.percent,
      processingFixedCents: shape.uses.fixedCents,
    }).sellers[0]

    // The legs, in order: the commission and the seller leg are posted even
    // at 0 (a processing estimate of the whole order leaves both at 0); the
    // processing leg only when there is processing.
    const legs = w.ledger.entries.map((e) => [e.entry_type, cents(e.amount), e.status])
    const expected: Array<[string, number, string]> = [
      ["PURCHASE", TOTAL, "COMPLETED"],
      ["COMMISSION", split.commissionCents, "COMPLETED"],
    ]
    if (split.processingCents > 0) expected.push(["FEE", split.processingCents, "COMPLETED"])
    expected.push(["TRANSFER", split.sellerNetCents, "COMPLETED"])
    expect(legs).toEqual(expected)

    // The processing leg names the figures, and says when it fell back.
    const processing = w.ledger.entries.find((e) => e.entry_type === "FEE")
    if (split.processingCents > 0) {
      expect(processing?.metadata).toMatchObject({
        leg: CARD_PROCESSING_LEG,
        processing_percent: shape.uses.percent,
        processing_fixed_cents: shape.uses.fixedCents,
      })
      if (shape.uses.fallback) expect(processing?.metadata).toMatchObject({ config_fallback: true })
      else expect(processing?.metadata).not.toHaveProperty("config_fallback")
    } else {
      expect(processing).toBeUndefined()
    }
  })

  it("covers every shape the rule tells apart, a fallback and a use of each kind", () => {
    expect(SHAPES.filter((s) => s.uses.fallback).length).toBeGreaterThanOrEqual(10)
    expect(SHAPES.filter((s) => !s.uses.fallback).length).toBeGreaterThanOrEqual(8)
    expect(SHAPES.some((s) => s.config === "throws")).toBe(true)
  })
})
