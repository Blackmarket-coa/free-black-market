import type { MedusaContainer } from "@medusajs/framework/types"
import { createLogger } from "./logger"
import { featureFlagState } from "./feature-flags"
import { getSellerPlanSnapshot } from "./seller-plan"
import { getPlanDefinition } from "../modules/vendor-plan/catalog"
import { PAYOUT_BREAKDOWN_MODULE } from "../modules/payout-breakdown"
import type PayoutBreakdownService from "../modules/payout-breakdown/service"
import {
  ZERO_FEE_TRANSACTION_KINDS,
  type PlatformFeeSource,
  type PlatformFeeTransactionKind,
  type ResolvedPlatformFee,
} from "../modules/payout-breakdown/fee-resolution"
import {
  DEFAULT_PROCESSING_FIXED_CENTS,
  DEFAULT_PROCESSING_PERCENT,
} from "../modules/payout-breakdown/fee-first"

const log = createLogger("shared/platform-fee")

/**
 * The composition point for the platform-fee precedence chain.
 *
 * `payout-breakdown` is a Medusa module service and cannot resolve `vendor-plan`
 * across the module boundary, and `vendor-plan` has no business knowing about
 * payout config. This helper holds both: it reads the seller's plan rate and
 * hands it to `getPlatformFeeDetail`, which applies the ordering
 * (transaction kind → seller override → plan → platform default).
 *
 * Anything holding a container — subscribers, jobs, API routes — should call
 * this rather than `getEffectivePlatformFee` directly, or the plan tier silently
 * stops applying.
 *
 * This is also the one place `FF_NONPROFIT_PARITY_V1` touches the fee chain.
 * The pure resolver in `fee-resolution.ts` is unconditional; what the flag
 * gates is whether a caller holding a container may classify a charge as
 * anything other than a sale. Off, every kind is coerced to `sale` and this
 * file behaves exactly as it did before the kind existed.
 */

export type SellerPlatformFee = ResolvedPlatformFee & {
  /** The plan the rate was read from, or null when the plan could not be read. */
  plan_code: string | null
  /** The plan's own rate, for display. Null means the plan has no opinion. */
  plan_percent: number | null
}

/**
 * The plan rate for a seller, or null.
 *
 * Never throws: a plan-service problem must not stop an order settling. It
 * degrades to "no plan opinion", which lands on the platform default — the
 * behaviour before plans existed.
 */
async function planFeePercent(
  container: MedusaContainer,
  sellerId: string
): Promise<{ plan_code: string | null; percent: number | null }> {
  try {
    const snapshot = await getSellerPlanSnapshot(container, sellerId)
    const definition = getPlanDefinition(snapshot.plan_code)
    return {
      plan_code: snapshot.plan_code,
      percent: definition?.platform_fee_percent ?? null,
    }
  } catch (err) {
    log.warn(
      `[platform-fee] plan lookup failed for ${sellerId}; using platform default`,
      err
    )
    return { plan_code: null, percent: null }
  }
}

/**
 * The kind a caller asked for, or `sale` while the nonprofit-parity flag is
 * off. Only the literal string "true" enables the flag (`feature-flags.ts`),
 * so a deploy with no env set never classifies anything as a donation.
 */
function effectiveKind(
  kind: PlatformFeeTransactionKind | undefined
): PlatformFeeTransactionKind {
  if (!featureFlagState.isEnabled("NONPROFIT_PARITY_V1")) return "sale"
  return kind ?? "sale"
}

/**
 * Full provenance of the fee applying to a charge of a given kind.
 *
 * For a zero-fee kind the plan is not read at all: the resolver would ignore
 * it anyway, and reading it would put a `plan_code` / `plan_percent` on a
 * donation's provenance that had nothing to do with the result. Both are null
 * in that case, which is also what they are when the plan could not be read —
 * "no plan opinion applied" is the honest statement either way.
 */
export async function resolveTransactionPlatformFee(
  container: MedusaContainer,
  input: { sellerId: string | null; kind?: PlatformFeeTransactionKind }
): Promise<SellerPlatformFee> {
  const payouts = container.resolve<PayoutBreakdownService>(
    PAYOUT_BREAKDOWN_MODULE
  )
  const kind = effectiveKind(input.kind)

  if (ZERO_FEE_TRANSACTION_KINDS.has(kind)) {
    const resolved = await payouts.getPlatformFeeDetail(
      input.sellerId,
      null,
      kind
    )
    return { ...resolved, plan_code: null, plan_percent: null }
  }

  // No seller, no plan: a charge with no seller (a direct-charge donation
  // asked for while the flag coerces it to `sale`) has no plan to read and
  // no override to honour, so it lands on the platform default. The donation
  // checkout asserts `percent === 0` on what comes back and refuses to mint
  // anything else, so this branch can only ever make it stop.
  if (input.sellerId === null) {
    const resolved = await payouts.getPlatformFeeDetail(null, null, kind)
    return { ...resolved, plan_code: null, plan_percent: null }
  }

  const plan = await planFeePercent(container, input.sellerId)
  const resolved = await payouts.getPlatformFeeDetail(
    input.sellerId,
    plan.percent,
    kind
  )

  return { ...resolved, plan_code: plan.plan_code, plan_percent: plan.percent }
}

/**
 * Full provenance of the fee applying to a seller's sales. For admin screens.
 *
 * A thin wrapper over `resolveTransactionPlatformFee` with kind `sale`, so the
 * existing callers (the order.placed subscriber, grower payouts, the admin
 * payout-settings route, the Blackout fee quote) keep their signature and
 * their behaviour.
 */
export async function resolveSellerPlatformFee(
  container: MedusaContainer,
  sellerId: string
): Promise<SellerPlatformFee> {
  return resolveTransactionPlatformFee(container, { sellerId, kind: "sale" })
}

/**
 * Just the percentage. The drop-in replacement for
 * `payoutService.getEffectivePlatformFee(sellerId)` on any call path that has a
 * container.
 */
export async function resolveSellerPlatformFeePercent(
  container: MedusaContainer,
  sellerId: string
): Promise<number> {
  const { percent } = await resolveSellerPlatformFee(container, sellerId)
  return percent
}

/**
 * Whether the fee-first split (`FF_FEE_FIRST_SPLIT_V1`, Black Mask F6) is on.
 *
 * Read here, at the composition point, for the reason `effectiveKind` reads
 * `NONPROFIT_PARITY_V1` here: `payout-breakdown` is a module service and never
 * reads env, so a caller holding a container decides and passes
 * `BreakdownInput.feeFirst` (and the ledger amounts) explicitly. Only the
 * literal string "true" enables it (`feature-flags.ts`).
 */
export function feeFirstSplitEnabled(): boolean {
  return featureFlagState.isEnabled("FEE_FIRST_SPLIT_V1")
}

/**
 * The fees a seller's sale is settled with, for showing a seller what a price
 * would pay them (Plates Phase 5, PL-5: recipe costing and the batch rollup).
 *
 * It answers with what the order.placed settlement
 * (`subscribers/hawala-order-payment.ts`) would use for the same seller at
 * this moment, read the same way:
 *
 * - **model**: `fee_first` when `feeFirstSplitEnabled()`, else `absorbed`.
 * - **commission**: `resolveSellerPlatformFee`, the call the settlement makes
 *   (kind `sale`; override, then plan, then platform default).
 * - **processing** (`fee_first` only): payout_config's
 *   `payment_processing_percent` / `payment_processing_fixed`, accepted under
 *   the rule the settlement's `readProcessingEstimate` applies (a percentage
 *   in 0..100 and a whole, non-negative number of cents). A failed read or
 *   unusable figures fall back to the documented default
 *   (`DEFAULT_PROCESSING_*`, 2.9% + 30 cents) exactly as the settlement does,
 *   and `processing_config_fallback` says so. `absorbed`: the seller is not
 *   charged processing, so both figures are 0 and nothing is read.
 *
 * The first four fields are the arithmetic's inputs
 * (`modules/production-costing/costing.ts` `PricingFees`); the rest say where
 * each came from.
 */
export type SellerFeeContext = {
  model: "fee_first" | "absorbed"
  /** The platform fee rate on this seller's sales, 0..100. */
  commission_percent: number
  /** What the seller's leg is charged for card processing: 0 when absorbed. */
  processing_percent: number
  processing_fixed_cents: number

  commission_source: PlatformFeeSource
  /** The plan the rate was read from, or null when the plan could not be read. */
  plan_code: string | null
  /** True when an override existed but had expired, so the rate fell through. */
  commission_override_expired: boolean
  processing_borne_by: "seller" | "platform"
  processing_source: "payout_config" | "documented_default" | "not_charged_to_seller"
  /** True when payout_config could not be read (or was unusable) and the default was used. */
  processing_config_fallback: boolean
}

/**
 * The card-processing estimate as the settlement reads it. Never throws: a
 * failed read or a row without usable figures gives the documented default
 * and `configFallback: true`.
 *
 * The acceptance rule is copied from `readProcessingEstimate` in
 * `subscribers/hawala-order-payment.ts`, which this must keep matching;
 * `__tests__/seller-fee-context.unit.spec.ts` holds the two together.
 */
export async function readSettlementProcessingEstimate(
  container: MedusaContainer
): Promise<{ percent: number; fixedCents: number; configFallback: boolean }> {
  try {
    const payouts = container.resolve<PayoutBreakdownService>(PAYOUT_BREAKDOWN_MODULE)
    const config = await payouts.getDefaultConfig()
    const percent = Number(config.payment_processing_percent)
    const fixedCents = Number(config.payment_processing_fixed)
    if (
      Number.isFinite(percent) && percent >= 0 && percent <= 100 &&
      Number.isSafeInteger(fixedCents) && fixedCents >= 0
    ) {
      return { percent, fixedCents, configFallback: false }
    }
    log.warn(
      `[platform-fee] payout_config processing estimate unusable (${config.payment_processing_percent} / ` +
        `${config.payment_processing_fixed}); using the documented default`
    )
  } catch (error) {
    log.warn(
      "[platform-fee] could not read payout_config for the processing estimate; using the documented default",
      error
    )
  }
  return {
    percent: DEFAULT_PROCESSING_PERCENT,
    fixedCents: DEFAULT_PROCESSING_FIXED_CENTS,
    configFallback: true,
  }
}

/**
 * See {@link SellerFeeContext}.
 *
 * Throws when the commission cannot be resolved (the payout service is
 * unreachable, or hands back a rate outside 0..100). There is no documented
 * default to fall back to for a seller's own rate, and the settlement has
 * none either, so a caller answers "unavailable" and quotes no price; it
 * must not put a rate of its own in its place.
 */
export async function resolveSellerFeeContext(
  container: MedusaContainer,
  sellerId: string
): Promise<SellerFeeContext> {
  const fee = await resolveSellerPlatformFee(container, sellerId)
  if (typeof fee.percent !== "number" || !Number.isFinite(fee.percent) || fee.percent < 0 || fee.percent > 100) {
    throw new Error(`[platform-fee] resolved platform fee for ${sellerId} is not a percentage: ${fee.percent}`)
  }
  const commission = {
    commission_percent: fee.percent,
    commission_source: fee.source,
    plan_code: fee.plan_code,
    commission_override_expired: fee.override_expired,
  }

  if (!feeFirstSplitEnabled()) {
    return {
      model: "absorbed",
      ...commission,
      processing_percent: 0,
      processing_fixed_cents: 0,
      processing_borne_by: "platform",
      processing_source: "not_charged_to_seller",
      processing_config_fallback: false,
    }
  }

  const processing = await readSettlementProcessingEstimate(container)
  return {
    model: "fee_first",
    ...commission,
    processing_percent: processing.percent,
    processing_fixed_cents: processing.fixedCents,
    processing_borne_by: "seller",
    processing_source: processing.configFallback ? "documented_default" : "payout_config",
    processing_config_fallback: processing.configFallback,
  }
}

/**
 * `resolveSellerFeeContext`, or null when the fees cannot be resolved. For a
 * route that shows a seller a price: null is handed on as "unavailable", the
 * costs are still stated, and no price is quoted. The failure is logged here
 * so the route does not need its own catch.
 */
export async function sellerFeeContextOrNull(
  container: MedusaContainer,
  sellerId: string
): Promise<SellerFeeContext | null> {
  try {
    return await resolveSellerFeeContext(container, sellerId)
  } catch (error) {
    log.warn(`[platform-fee] fee context unavailable for ${sellerId}; no price will be quoted`, error)
    return null
  }
}
