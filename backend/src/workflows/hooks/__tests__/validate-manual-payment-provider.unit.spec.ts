// The guard makes its logger when its module loads, which jest hoists above
// these consts; the indirection defers the reference until a line is logged.
const logWarn = jest.fn()
const logError = jest.fn()
jest.mock("../../../shared/logger", () => ({
  createLogger: () => ({
    error: (...args: unknown[]) => logError(...args),
    warn: (...args: unknown[]) => logWarn(...args),
    info: jest.fn(),
    debug: jest.fn(),
  }),
}))

import { TransactionOrchestrator } from "@medusajs/framework/orchestration"
import { ContainerRegistrationKeys, MedusaError } from "@medusajs/framework/utils"
import type { CompleteCartWorkflowInput } from "@medusajs/medusa/core-flows"
import { MANUAL_PAYMENT_CHECKOUT_ENV, MANUAL_PAYMENT_NOT_ALLOWED_MESSAGE } from "../../../lib/manual-payment-provider"
import { validateManualPaymentProvider } from "../validate-manual-payment-provider"

/**
 * The manual-payment guard, as both seams call it: Medusa's validate hook
 * (`{ input: { id }, cart }` and the step's context) and the main checkout's
 * middleware (`{ input: { id }, cart: { id, completed_at } }` and the
 * request's container).
 *
 * Medusa's manual provider authorizes anything and charges nobody, and any
 * store client can open a session on it, so a completion that would pay on
 * it is refused unless the environment says otherwise or the completion is
 * the subscription renewal's, which collected its money first.
 * `integration-tests/http/complete-cart-validate-guards.spec.ts` and
 * `storefront-checkout.spec.ts` run it through the real workflow and routes,
 * and `subscription-order-settlement.spec.ts` runs the real renewal with the
 * switch off.
 */

type MedusaValidateArgs = { input: CompleteCartWorkflowInput; cart: unknown }
const ARGS: MedusaValidateArgs = { input: { id: "cart_1" }, cart: { id: "cart_1", completed_at: null } }

type Session = { id: string; provider_id: string; status: string }
type CartRow = { id: string; completed_at?: unknown; total?: unknown; payment_collection?: { id: string; payment_sessions: Session[] } | null }

const manual = (status = "pending"): Session => ({ id: "payses_manual", provider_id: "pp_system_default", status })
const card = (status = "pending"): Session => ({ id: "payses_card", provider_id: "pp_stripe_stripe", status })
const cartWith = (sessions: Session[], more: Partial<CartRow> = {}): CartRow => ({
  id: "cart_1",
  completed_at: null,
  total: 25,
  payment_collection: { id: "pay_col_1", payment_sessions: sessions },
  ...more,
})

const graphCalls: Array<{ entity: string; fields: string[]; filters: Record<string, unknown> }> = []

/** A context whose query answers under its real registration key only, for `cart_1` only. */
function ctxWith(cart: CartRow | undefined, opts: { throws?: boolean; parentStepIdempotencyKey?: unknown } = {}) {
  return {
    container: {
      resolve: (key: string) => {
        if (key !== ContainerRegistrationKeys.QUERY) throw new Error(`unresolvable: ${key}`)
        return {
          graph: async (q: { entity: string; fields: string[]; filters: Record<string, unknown> }) => {
            graphCalls.push(q)
            if (opts.throws) throw new Error("database unavailable")
            return { data: cart && q.filters?.id === cart.id ? [cart] : [] }
          },
        }
      },
    },
    ...("parentStepIdempotencyKey" in opts ? { parentStepIdempotencyKey: opts.parentStepIdempotencyKey } : {}),
  }
}

const SAVED = process.env[MANUAL_PAYMENT_CHECKOUT_ENV]
beforeEach(() => {
  graphCalls.length = 0
  logWarn.mockClear()
  logError.mockClear()
  delete process.env[MANUAL_PAYMENT_CHECKOUT_ENV]
})
afterAll(() => {
  if (SAVED === undefined) delete process.env[MANUAL_PAYMENT_CHECKOUT_ENV]
  else process.env[MANUAL_PAYMENT_CHECKOUT_ENV] = SAVED
})

const refusal = { type: MedusaError.Types.NOT_ALLOWED, code: "manual_payment_not_allowed", message: MANUAL_PAYMENT_NOT_ALLOWED_MESSAGE }

describe("validateManualPaymentProvider", () => {
  it("refuses a cart that would pay on the manual provider, reading the cart the completion names, under the query's real key", async () => {
    await expect(validateManualPaymentProvider(ARGS, ctxWith(cartWith([manual()])))).rejects.toMatchObject(refusal)
    expect(graphCalls).toEqual([
      {
        entity: "cart",
        fields: [
          "id",
          "completed_at",
          "total",
          "payment_collection.id",
          "payment_collection.payment_sessions.id",
          "payment_collection.payment_sessions.provider_id",
          "payment_collection.payment_sessions.status",
        ],
        filters: { id: "cart_1" },
      },
    ])
    expect(logError).toHaveBeenCalledWith(expect.stringContaining("cart cart_1: completion refused, its payment session payses_manual is on the manual payment provider"), {
      cart_id: "cart_1",
    })
  })

  it("the refusal is a MedusaError, so the main checkout's middleware passes it on as the guard's answer", async () => {
    const error = await validateManualPaymentProvider(ARGS, ctxWith(cartWith([manual()]))).catch((e: unknown) => e)
    expect(MedusaError.isMedusaError(error)).toBe(true)
  })

  it.each(["requires_more", "authorized", "captured"])("refuses a %s manual session as well: an earlier attempt's session is paid on too", async (status) => {
    await expect(validateManualPaymentProvider(ARGS, ctxWith(cartWith([manual(status)])))).rejects.toMatchObject(refusal)
  })

  it("refuses when a manual session sits beside a card session, and when the total cannot be read", async () => {
    await expect(validateManualPaymentProvider(ARGS, ctxWith(cartWith([card(), manual()])))).rejects.toMatchObject(refusal)
    await expect(validateManualPaymentProvider(ARGS, ctxWith(cartWith([manual()], { total: null })))).rejects.toMatchObject(refusal)
  })

  it.each([
    ["a card session", cartWith([card()])],
    ["no session yet", cartWith([])],
    ["no payment collection", cartWith([], { payment_collection: null })],
    ["a manual session that was cancelled", cartWith([manual("canceled")])],
    ["a free cart with no session (an all-ticket $0 order)", cartWith([], { total: 0, payment_collection: null })],
    ["a free cart that holds a manual session: no session is authorized at a total of 0", cartWith([manual()], { total: 0 })],
  ])("lets %s through, and logs nothing", async (_label, cart) => {
    await expect(validateManualPaymentProvider(ARGS, ctxWith(cart))).resolves.toBeUndefined()
    expect(logWarn).not.toHaveBeenCalled()
    expect(logError).not.toHaveBeenCalled()
  })

  it("leaves a cart that is not there to the completion, which answers for it", async () => {
    await expect(validateManualPaymentProvider(ARGS, ctxWith(undefined))).resolves.toBeUndefined()
    expect(graphCalls).toHaveLength(1)
  })

  describe("the switch", () => {
    it("FBM_ALLOW_MANUAL_PAYMENT_CHECKOUT=1 lets the completion through, and says so at warn level each time: nobody is charged", async () => {
      process.env[MANUAL_PAYMENT_CHECKOUT_ENV] = "1"
      await expect(validateManualPaymentProvider(ARGS, ctxWith(cartWith([manual()])))).resolves.toBeUndefined()
      expect(logWarn).toHaveBeenCalledTimes(1)
      expect(logWarn).toHaveBeenCalledWith(expect.stringContaining("allowed by FBM_ALLOW_MANUAL_PAYMENT_CHECKOUT=1"), { cart_id: "cart_1" })
      expect(logWarn.mock.calls[0][0]).toContain("nobody is charged")
      expect(logError).not.toHaveBeenCalled()
    })

    it.each(["true", "0", ""])("any other value (%j) refuses", async (value) => {
      process.env[MANUAL_PAYMENT_CHECKOUT_ENV] = value
      await expect(validateManualPaymentProvider(ARGS, ctxWith(cartWith([manual()])))).rejects.toMatchObject(refusal)
    })

    it("is read on every call: set, then unset, in one process", async () => {
      const ctx = ctxWith(cartWith([manual()]))
      process.env[MANUAL_PAYMENT_CHECKOUT_ENV] = "1"
      await expect(validateManualPaymentProvider(ARGS, ctx)).resolves.toBeUndefined()
      delete process.env[MANUAL_PAYMENT_CHECKOUT_ENV]
      await expect(validateManualPaymentProvider(ARGS, ctx)).rejects.toMatchObject(refusal)
    })

    it("a card cart is not logged about when the switch is on: the warning is for an order nobody pays for", async () => {
      process.env[MANUAL_PAYMENT_CHECKOUT_ENV] = "1"
      await validateManualPaymentProvider(ARGS, ctxWith(cartWith([card()])))
      expect(logWarn).not.toHaveBeenCalled()
    })
  })

  describe("a completion nested in the subscription renewal, which collected the cycle's charge before the order exists", () => {
    const parentKey = (workflowId: string) => TransactionOrchestrator.getKeyName(workflowId, "01M7TESTTX", "complete-cart-as-step", "invoke")

    it("passes on its system-provider session with the switch off, as production runs, and is not logged as an unpaid order", async () => {
      const ctx = ctxWith(cartWith([manual("authorized")]), { parentStepIdempotencyKey: parentKey("renew-subscription-workflow") })
      await expect(validateManualPaymentProvider(ARGS, ctx)).resolves.toBeUndefined()
      expect(logWarn).not.toHaveBeenCalled()
      expect(logError).not.toHaveBeenCalled()
    })

    it.each([
      ["FBM's subscription checkout, which a store route runs", parentKey("create-subscription-workflow")],
      ["the ticket checkout", parentKey("complete-cart-with-tickets")],
      ["the digital checkout", parentKey("create-digital-product-order")],
      ["a run with no parent step (Medusa's webhook, the admin's runner)", undefined],
    ])("%s gets no such pass", async (_label, key) => {
      const ctx = ctxWith(cartWith([manual()]), { parentStepIdempotencyKey: key })
      await expect(validateManualPaymentProvider(ARGS, ctx)).rejects.toMatchObject(refusal)
    })
  })

  describe("closed on doubt", () => {
    it("a cart it cannot read: the read's own error, which is no refusal, so the completion fails before any order", async () => {
      const error = await validateManualPaymentProvider(ARGS, ctxWith(cartWith([card()]), { throws: true })).catch((e: unknown) => e)
      expect((error as Error).message).toBe("database unavailable")
      expect(MedusaError.isMedusaError(error)).toBe(false)
    })

    it("no container, or no cart id: it throws rather than pass a cart it did not look at", async () => {
      await expect(validateManualPaymentProvider(ARGS, undefined)).rejects.toThrow(/no container to read cart cart_1/)
      await expect(validateManualPaymentProvider(ARGS, {})).rejects.toThrow(/no container to read cart cart_1/)
      await expect(validateManualPaymentProvider({ input: {} } as unknown as MedusaValidateArgs, ctxWith(cartWith([card()])))).rejects.toThrow(
        /named no cart/
      )
      expect(graphCalls).toEqual([])
    })

    it("the switch does not excuse a failed read", async () => {
      process.env[MANUAL_PAYMENT_CHECKOUT_ENV] = "1"
      await expect(validateManualPaymentProvider(ARGS, ctxWith(cartWith([manual()]), { throws: true }))).rejects.toThrow("database unavailable")
    })
  })

  it("reads the cart by the completion's id, whatever cart the hook was handed", async () => {
    // The main checkout's middleware hands `{ id, completed_at }` and nothing
    // else; the hook hands Medusa's full read. Neither is what is judged.
    const handed = { input: { id: "cart_1" }, cart: { id: "cart_1", completed_at: null, payment_collection: { payment_sessions: [card()] } } }
    await expect(validateManualPaymentProvider(handed, ctxWith(cartWith([manual()])))).rejects.toMatchObject(refusal)
  })
})
