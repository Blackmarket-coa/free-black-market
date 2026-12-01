import fs from "fs"
import path from "path"
import { TransactionOrchestrator } from "@medusajs/framework/orchestration"
import { MedusaError } from "@medusajs/framework/utils"
import { RENEWAL_RECORD_PROVIDER_ID } from "../../workflows/subscription/renew-helpers"
import {
  MANUAL_PAYMENT_CHECKOUT_ENV,
  MANUAL_PAYMENT_NOT_ALLOWED,
  MANUAL_PAYMENT_NOT_ALLOWED_MESSAGE,
  ManualPaymentNotAllowedError,
  WORKFLOWS_THAT_RECORD_THEIR_OWN_CHARGE,
  completionRecordsItsOwnCharge,
  isManualPaymentProvider,
  manualPaymentCheckoutAllowed,
  manualSessionsACompletionWouldPayOn,
} from "../manual-payment-provider"

/**
 * Who may complete a cart on Medusa's manual payment provider, which
 * authorizes anything and charges nobody. The guard that asks is
 * `workflows/hooks/validate-manual-payment-provider.ts`; the routes are run
 * on Postgres in `integration-tests/http/complete-cart-validate-guards.spec.ts`
 * (Medusa's workflow) and `storefront-checkout.spec.ts` (the main checkout).
 */

const SRC = path.resolve(__dirname, "../..")

describe("the switch, FBM_ALLOW_MANUAL_PAYMENT_CHECKOUT", () => {
  it("is that variable, and only the literal 1 allows: unset refuses", () => {
    expect(MANUAL_PAYMENT_CHECKOUT_ENV).toBe("FBM_ALLOW_MANUAL_PAYMENT_CHECKOUT")
    expect(manualPaymentCheckoutAllowed({ FBM_ALLOW_MANUAL_PAYMENT_CHECKOUT: "1" })).toBe(true)
    for (const value of [undefined, "", "0", "true", "TRUE", "yes", " 1", "1 "]) {
      expect(manualPaymentCheckoutAllowed({ FBM_ALLOW_MANUAL_PAYMENT_CHECKOUT: value })).toBe(false)
    }
    // NODE_ENV says nothing either way.
    expect(manualPaymentCheckoutAllowed({ NODE_ENV: "test" })).toBe(false)
    expect(manualPaymentCheckoutAllowed({ NODE_ENV: "development" })).toBe(false)
    expect(manualPaymentCheckoutAllowed({ NODE_ENV: "production", FBM_ALLOW_MANUAL_PAYMENT_CHECKOUT: "1" })).toBe(true)
  })

  it("reads the process's environment when it is asked, not when the module loads", () => {
    const before = process.env[MANUAL_PAYMENT_CHECKOUT_ENV]
    try {
      delete process.env[MANUAL_PAYMENT_CHECKOUT_ENV]
      expect(manualPaymentCheckoutAllowed()).toBe(false)
      process.env[MANUAL_PAYMENT_CHECKOUT_ENV] = "1"
      expect(manualPaymentCheckoutAllowed()).toBe(true)
    } finally {
      if (before === undefined) delete process.env[MANUAL_PAYMENT_CHECKOUT_ENV]
      else process.env[MANUAL_PAYMENT_CHECKOUT_ENV] = before
    }
  })
})

describe("isManualPaymentProvider", () => {
  it("is Medusa's system provider, under any registration id, and nothing else", () => {
    for (const id of ["pp_system_default", "pp_system_other"]) expect(isManualPaymentProvider(id)).toBe(true)
    for (const id of ["pp_stripe_stripe", "pp_stripe-ideal_stripe", "pp_stripe_connect_direct_stripe_connect_direct", "system_default", "pp_system", "", null, undefined, 7]) {
      expect(isManualPaymentProvider(id)).toBe(false)
    }
  })

  it("is the provider the subscription renewal records its charge on", () => {
    expect(isManualPaymentProvider(RENEWAL_RECORD_PROVIDER_ID)).toBe(true)
  })
})

describe("completionRecordsItsOwnCharge: a completion nested in a workflow that collected the money itself", () => {
  const keyFor = (workflowId: string, transactionId = "01M7TESTTX") =>
    // Medusa's own builder for a step's idempotency key, which `runAsStep`
    // hands the nested run as `parentStepIdempotencyKey`.
    TransactionOrchestrator.getKeyName(workflowId, transactionId, "complete-cart-as-step", "invoke")

  it("is the subscription renewal, by the id its workflow is created with, and no other workflow", () => {
    expect([...WORKFLOWS_THAT_RECORD_THEIR_OWN_CHARGE]).toEqual(["renew-subscription-workflow"])
    const renewal = fs.readFileSync(path.join(SRC, "workflows/subscription/workflows/renew-subscription.ts"), "utf8")
    expect(renewal).toContain('export const renewSubscriptionWorkflowId = "renew-subscription-workflow"')
    expect(renewal).toMatch(/createWorkflow\(\s*renewSubscriptionWorkflowId,/)
    // It is the one workflow that opens a session on the system provider and completes on it.
    expect(renewal).toContain("buildRenewalRecordSessionInput(")
    expect(renewal).toContain("completeCartWorkflow.runAsStep(")
  })

  it("reads the parent's workflow id off the key Medusa builds for the parent step", () => {
    expect(keyFor("renew-subscription-workflow")).toBe("renew-subscription-workflow:01M7TESTTX:complete-cart-as-step:invoke")
    expect(completionRecordsItsOwnCharge(keyFor("renew-subscription-workflow"))).toBe(true)
  })

  it.each([
    ["FBM's subscription checkout, which a store route runs", keyFor("create-subscription-workflow")],
    ["the ticket checkout", keyFor("complete-cart-with-tickets")],
    ["a workflow whose transaction id is the renewal's name", keyFor("create-subscription-workflow", "renew-subscription-workflow")],
    ["a workflow whose id only starts like the renewal's", keyFor("renew-subscription-workflow-2")],
    ["the renewal's name alone, which is no step's key", "renew-subscription-workflow"],
    ["the renewal's name and a transaction id, with no step", "renew-subscription-workflow:01M7TESTTX"],
  ])("is not %s", (_label, key) => {
    expect(completionRecordsItsOwnCharge(key)).toBe(false)
  })

  it("is false with no parent step at all: a store route's top-level run, the main checkout's middleware", () => {
    for (const key of [undefined, null, "", 7, {}, ["renew-subscription-workflow"]]) {
      expect(completionRecordsItsOwnCharge(key)).toBe(false)
    }
  })
})

describe("manualSessionsACompletionWouldPayOn", () => {
  const session = (provider_id: string, status = "pending", id = "payses_1") => ({ id, provider_id, status })
  const cart = (sessions: unknown[], more: Record<string, unknown> = {}) =>
    ({ id: "cart_1", completed_at: null, total: 25, payment_collection: { payment_sessions: sessions }, ...more }) as Parameters<
      typeof manualSessionsACompletionWouldPayOn
    >[0]

  it.each(["pending", "requires_more", "authorized", "captured"])(
    "names a %s session on the manual provider: every status a completion pays with",
    (status) => {
      expect(manualSessionsACompletionWouldPayOn(cart([session("pp_system_default", status)]))).toEqual(["payses_1"])
    }
  )

  it.each(["canceled", "error"])("a %s session is not one a completion would pay with", (status) => {
    expect(manualSessionsACompletionWouldPayOn(cart([session("pp_system_default", status)]))).toEqual([])
  })

  it("a card session is not it; a manual session beside a card session is, whichever comes first", () => {
    expect(manualSessionsACompletionWouldPayOn(cart([session("pp_stripe_stripe")]))).toEqual([])
    const both = [session("pp_stripe_stripe", "pending", "payses_card"), session("pp_system_default", "pending", "payses_manual")]
    expect(manualSessionsACompletionWouldPayOn(cart(both))).toEqual(["payses_manual"])
    expect(manualSessionsACompletionWouldPayOn(cart([...both].reverse()))).toEqual(["payses_manual"])
  })

  it("a cart with no session, no collection, or holes where sessions should be has none", () => {
    expect(manualSessionsACompletionWouldPayOn(cart([]))).toEqual([])
    expect(manualSessionsACompletionWouldPayOn({ id: "cart_1", total: 25, payment_collection: null })).toEqual([])
    expect(manualSessionsACompletionWouldPayOn({ id: "cart_1", total: 25 })).toEqual([])
    expect(manualSessionsACompletionWouldPayOn(cart([null, undefined]))).toEqual([])
  })

  it.each([
    ["0", 0],
    ["a negative total", -3],
    ['the string "0"', "0"],
  ])("a cart that owes nothing (%s) is not paying on it: Medusa skips payment, no session is authorized", (_label, total) => {
    expect(manualSessionsACompletionWouldPayOn(cart([session("pp_system_default")], { total }))).toEqual([])
  })

  it.each([
    ["missing", undefined],
    ["null", null],
    ["not a number", "abc"],
  ])("a total that is %s is not 'owes nothing': the session is named, and the guard refuses", (_label, total) => {
    expect(manualSessionsACompletionWouldPayOn(cart([session("pp_system_default")], { total }))).toEqual(["payses_1"])
  })

  it("a cart that has completed is not judged: a replay authorizes nothing", () => {
    expect(manualSessionsACompletionWouldPayOn(cart([session("pp_system_default", "authorized")], { completed_at: "2026-11-21T12:00:00.000Z" }))).toEqual([])
  })

  it("a session with no id is still one", () => {
    expect(manualSessionsACompletionWouldPayOn(cart([{ provider_id: "pp_system_default", status: "pending" }]))).toEqual(["?"])
  })
})

describe("the refusal", () => {
  it("is not_allowed (400 on every route) with a stable code and a message that names no ids and promises no charge", () => {
    const error = new ManualPaymentNotAllowedError()
    expect(MedusaError.isMedusaError(error)).toBe(true)
    expect(error.type).toBe(MedusaError.Types.NOT_ALLOWED)
    expect(error.code).toBe("manual_payment_not_allowed")
    expect(MANUAL_PAYMENT_NOT_ALLOWED).toBe("manual_payment_not_allowed")
    expect(error.message).toBe(MANUAL_PAYMENT_NOT_ALLOWED_MESSAGE)
    expect(MANUAL_PAYMENT_NOT_ALLOWED_MESSAGE).toMatch(/not placed/)
    expect(MANUAL_PAYMENT_NOT_ALLOWED_MESSAGE).toMatch(/not been charged/)
    expect(MANUAL_PAYMENT_NOT_ALLOWED_MESSAGE).not.toMatch(/cart_|payses_|pp_|\/store\//)
  })
})
