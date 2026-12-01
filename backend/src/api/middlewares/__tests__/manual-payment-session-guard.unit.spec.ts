const logWarn = jest.fn()
jest.mock("../../../shared/logger", () => ({
  createLogger: () => ({ error: jest.fn(), warn: (...args: unknown[]) => logWarn(...args), info: jest.fn(), debug: jest.fn() }),
}))

import type { MedusaNextFunction, MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import {
  MANUAL_PAYMENT_CHECKOUT_ENV,
  MANUAL_PAYMENT_NOT_ALLOWED,
  MANUAL_PAYMENT_SESSION_NOT_ALLOWED_MESSAGE,
} from "../../../lib/manual-payment-provider"
import { manualPaymentSessionMiddlewareRoutes, refuseManualPaymentSession } from "../manual-payment-session-guard"

/**
 * A store client may not open a session on Medusa's manual provider, which
 * charges nobody, unless `FBM_ALLOW_MANUAL_PAYMENT_CHECKOUT=1`. The
 * completion guards alone were raced at the main checkout (a manual session
 * opened between the guard's read and Mercur's was paid on); refused here, a
 * client cannot hold one. On Postgres: `storefront-checkout.spec.ts`.
 */

function call(body: unknown, validatedBody?: unknown) {
  const req = { params: { id: "paycol_1" }, body, ...(validatedBody === undefined ? {} : { validatedBody }) } as unknown as MedusaRequest
  type Res = { statusCode?: number; body?: unknown; status: jest.Mock; json: jest.Mock }
  const res: Res = {
    status: jest.fn((code: number) => {
      res.statusCode = code
      return res
    }),
    json: jest.fn((out: unknown) => {
      res.body = out
      return res
    }),
  }
  const next = jest.fn() as unknown as jest.Mock & MedusaNextFunction
  refuseManualPaymentSession(req, res as unknown as MedusaResponse, next)
  return { res, next }
}

const refused = { code: MANUAL_PAYMENT_NOT_ALLOWED, type: "not_allowed", message: MANUAL_PAYMENT_SESSION_NOT_ALLOWED_MESSAGE }

let saved: string | undefined
beforeEach(() => {
  saved = process.env[MANUAL_PAYMENT_CHECKOUT_ENV]
  delete process.env[MANUAL_PAYMENT_CHECKOUT_ENV]
  logWarn.mockClear()
})
afterEach(() => {
  if (saved === undefined) delete process.env[MANUAL_PAYMENT_CHECKOUT_ENV]
  else process.env[MANUAL_PAYMENT_CHECKOUT_ENV] = saved
})

describe("refuseManualPaymentSession", () => {
  it.each(["pp_system_default", "pp_system_other", "PP_SYSTEM_DEFAULT", " pp_system_default "])(
    "refuses %j with 400 manual_payment_not_allowed, before Medusa's route opens anything",
    (provider) => {
      const t = call({ provider_id: provider })
      expect(t.res.status).toHaveBeenCalledWith(400)
      expect(t.res.body).toEqual(refused)
      expect(t.next).not.toHaveBeenCalled()
      expect(logWarn).toHaveBeenCalledWith(expect.stringContaining("refused"), { payment_collection_id: "paycol_1" })
    }
  )

  it("refuses when only the validated body names it", () => {
    const t = call({ provider_id: "pp_stripe_stripe" }, { provider_id: "pp_system_default" })
    expect(t.res.body).toEqual(refused)
  })

  it.each([
    ["the card", { provider_id: "pp_stripe_stripe" }],
    ["a Stripe method variant", { provider_id: "pp_stripe-ideal_stripe" }],
    ["no provider (Medusa's validator answers it)", {}],
    ["no body", undefined],
    ["a provider that is not a string", { provider_id: 7 }],
  ])("lets %s through to Medusa's route untouched", (_label, body) => {
    const t = call(body)
    expect(t.next).toHaveBeenCalledWith()
    expect(t.res.status).not.toHaveBeenCalled()
  })

  it("lets the manual provider through only while the switch is exactly \"1\", read on every call, and logs each one", () => {
    for (const value of ["0", "true", "yes", " 1", ""]) {
      process.env[MANUAL_PAYMENT_CHECKOUT_ENV] = value
      expect(call({ provider_id: "pp_system_default" }).res.body).toEqual(refused)
    }
    process.env[MANUAL_PAYMENT_CHECKOUT_ENV] = "1"
    const allowed = call({ provider_id: "pp_system_default" })
    expect(allowed.next).toHaveBeenCalledWith()
    expect(allowed.res.status).not.toHaveBeenCalled()
    expect(logWarn).toHaveBeenLastCalledWith(expect.stringContaining(`allowed by ${MANUAL_PAYMENT_CHECKOUT_ENV}=1`), { payment_collection_id: "paycol_1" })
    delete process.env[MANUAL_PAYMENT_CHECKOUT_ENV]
    expect(call({ provider_id: "pp_system_default" }).res.body).toEqual(refused)
  })

  it("sits on Medusa's session route, POST only", () => {
    expect(manualPaymentSessionMiddlewareRoutes).toEqual([
      { matcher: "/store/payment-collections/:id/payment-sessions", method: "POST", middlewares: [refuseManualPaymentSession] },
    ])
  })
})
