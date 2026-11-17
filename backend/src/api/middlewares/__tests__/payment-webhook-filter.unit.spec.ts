// The middleware makes its logger when its module loads, which jest hoists
// above these consts; the indirection defers the reference until a line is logged.
const logInfo = jest.fn()
jest.mock("../../../shared/logger", () => ({
  createLogger: () => ({
    error: jest.fn(),
    warn: jest.fn(),
    info: (...args: unknown[]) => logInfo(...args),
    debug: jest.fn(),
  }),
}))

import path from "path"
import type { MedusaNextFunction, MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import {
  STRIPE_EVENTS_DROPPED_AT_PAYMENT_WEBHOOK,
  dropStripeEventsMedusaWouldActOn,
  isMedusaStripeWebhookProvider,
  paymentWebhookMiddlewareRoutes,
} from "../payment-webhook-filter"

/**
 * In front of Medusa's `POST /hooks/payment/:provider`: the Stripe events
 * Medusa's handler would act on (it completes and then refunds a cart Mercur
 * already completed) are acknowledged and go no further; everything else
 * reaches Medusa's route untouched.
 * `integration-tests/http/storefront-checkout.spec.ts` posts signed events
 * through the real route after a real checkout.
 */

type Res = { statusCode?: number; sent?: number; status: jest.Mock; json: jest.Mock; send: jest.Mock; sendStatus: jest.Mock }

function call(opts: { provider?: string; body?: unknown; rawBody?: unknown }) {
  const req = {
    params: opts.provider === undefined ? {} : { provider: opts.provider },
    body: opts.body,
    ...(opts.rawBody === undefined ? {} : { rawBody: opts.rawBody }),
  } as unknown as MedusaRequest
  const res: Res = {
    status: jest.fn(() => res),
    json: jest.fn(() => res),
    send: jest.fn(() => res),
    sendStatus: jest.fn((code: number) => {
      res.sent = code
      return res
    }),
  }
  const next = jest.fn() as unknown as jest.Mock & MedusaNextFunction
  dropStripeEventsMedusaWouldActOn(req, res as unknown as MedusaResponse, next)
  return { req, res, next }
}

/** A Stripe event as Stripe posts it: the parsed body and the raw bytes it was parsed from. */
function stripeEvent(type: string) {
  const event = { id: "evt_1", object: "event", type, data: { object: { id: "pi_1", object: "payment_intent", metadata: { session_id: "payses_1" } } } }
  const raw = JSON.stringify(event)
  return { body: JSON.parse(raw) as unknown, rawBody: Buffer.from(raw) }
}

beforeEach(() => logInfo.mockClear())

describe("dropStripeEventsMedusaWouldActOn", () => {
  it("drops exactly the four payment_intent events Medusa's handler acts on (pending, authorized, successful)", () => {
    expect([...STRIPE_EVENTS_DROPPED_AT_PAYMENT_WEBHOOK]).toEqual([
      "payment_intent.created",
      "payment_intent.processing",
      "payment_intent.amount_capturable_updated",
      "payment_intent.succeeded",
    ])
  })

  it.each(STRIPE_EVENTS_DROPPED_AT_PAYMENT_WEBHOOK.map((type) => [type]))(
    "%s for stripe_stripe: answered 200 and never handed to Medusa's route",
    (type) => {
      const t = call({ provider: "stripe_stripe", ...stripeEvent(type) })
      expect(t.res.sendStatus).toHaveBeenCalledWith(200)
      expect(t.next).not.toHaveBeenCalled()
      expect(t.res.status).not.toHaveBeenCalled()
      expect(logInfo).toHaveBeenCalledWith(expect.stringContaining(`stripe_stripe: ${type} acknowledged and not processed`), {
        provider: "stripe_stripe",
        type,
        event_id: "evt_1",
        payment_intent_id: "pi_1",
      })
    }
  )

  it.each([
    ["payment_intent.payment_failed", "FBM's Blackout purchase.failed"],
    ["payment_intent.canceled", "Medusa skips it"],
    ["payment_intent.requires_action", "Medusa skips it"],
    ["payment_intent.partially_funded", "Medusa skips it"],
    ["charge.refunded", "the card-order ledger"],
    ["charge.refund.updated", "the card-order ledger"],
    ["charge.dispute.created", "the card-order ledger and purchase.chargebacked"],
    ["charge.dispute.funds_withdrawn", "the card-order ledger and purchase.chargebacked"],
    ["customer.created", "an event nobody reads"],
  ])("%s (%s) goes on to Medusa's route, the request untouched", (type) => {
    const event = stripeEvent(type)
    const t = call({ provider: "stripe_stripe", ...event })
    expect(t.next).toHaveBeenCalledTimes(1)
    expect(t.next).toHaveBeenCalledWith()
    expect(t.res.sendStatus).not.toHaveBeenCalled()
    expect(t.res.status).not.toHaveBeenCalled()
    // The bytes the subscribers verify the signature against are left as they came.
    expect((t.req as unknown as { rawBody: Buffer }).rawBody).toBe(event.rawBody)
    expect(t.req.body).toBe(event.body)
    expect(logInfo).not.toHaveBeenCalled()
  })

  it.each([
    ["stripe-ideal_stripe"],
    ["stripe-bancontact_stripe"],
    ["stripe-przelewy24_stripe"],
  ])("applies to the Stripe module's method provider %s, which maps events the same way", (provider) => {
    const t = call({ provider, ...stripeEvent("payment_intent.succeeded") })
    expect(t.res.sendStatus).toHaveBeenCalledWith(200)
    expect(t.next).not.toHaveBeenCalled()
  })

  it.each([
    ["system_default", "Medusa's manual provider"],
    ["stripe_connect_direct_stripe_connect_direct", "FBM's direct-charge provider, which answers every webhook not_supported"],
    ["stripe", "not a registered provider id"],
    ["STRIPE_stripe", "not how Medusa names the provider"],
    ["", "no provider"],
  ])("leaves other providers alone (%s: %s), whatever the event", (provider) => {
    const t = call({ provider, ...stripeEvent("payment_intent.succeeded") })
    expect(t.next).toHaveBeenCalledTimes(1)
    expect(t.res.sendStatus).not.toHaveBeenCalled()
  })

  it("reads the type from the raw bytes the provider will verify and parse, not from the parsed body", () => {
    const succeeded = stripeEvent("payment_intent.succeeded")
    // A body parsed some other way (a text body, a parser that disagrees) still drops on what the bytes say...
    const dropped = call({ provider: "stripe_stripe", body: "not an object", rawBody: succeeded.rawBody })
    expect(dropped.res.sendStatus).toHaveBeenCalledWith(200)
    // ...and passes on what they say too.
    const failed = stripeEvent("payment_intent.payment_failed")
    const passed = call({ provider: "stripe_stripe", body: { type: "payment_intent.succeeded" }, rawBody: failed.rawBody })
    expect(passed.next).toHaveBeenCalledTimes(1)
    expect(passed.res.sendStatus).not.toHaveBeenCalled()
  })

  it("without a raw body it reads the parsed body", () => {
    const t = call({ provider: "stripe_stripe", body: { type: "payment_intent.amount_capturable_updated" } })
    expect(t.res.sendStatus).toHaveBeenCalledWith(200)
  })

  it.each([
    ["raw bytes that are not JSON", { body: {}, rawBody: Buffer.from("{not json") }],
    ["an event with no type", { body: { id: "evt_1" }, rawBody: Buffer.from(JSON.stringify({ id: "evt_1" })) }],
    ["a type that is not a string", { body: { type: 7 }, rawBody: Buffer.from(JSON.stringify({ type: 7 })) }],
    ["no body at all", { body: undefined }],
  ])("%s goes on as it came: Medusa's own handling decides", (_label, request) => {
    const t = call({ provider: "stripe_stripe", ...request })
    expect(t.next).toHaveBeenCalledTimes(1)
    expect(t.res.sendStatus).not.toHaveBeenCalled()
  })

  it("logs ids only when they look like ids: the request is not verified", () => {
    const raw = JSON.stringify({ id: "evt_1\n[forged log line]", type: "payment_intent.succeeded", data: { object: { id: { nested: true } } } })
    call({ provider: "stripe_stripe", body: JSON.parse(raw), rawBody: Buffer.from(raw) })
    expect(logInfo).toHaveBeenCalledWith(expect.any(String), {
      provider: "stripe_stripe",
      type: "payment_intent.succeeded",
      event_id: null,
      payment_intent_id: null,
    })
  })
})

describe("isMedusaStripeWebhookProvider", () => {
  it("matches the Stripe module's providers as medusa-config registers it (id stripe), and nothing else", () => {
    for (const provider of ["stripe_stripe", "stripe-ideal_stripe", "stripe-blik_stripe", "stripe-oxxo_stripe"]) {
      expect(isMedusaStripeWebhookProvider(provider)).toBe(true)
    }
    for (const provider of ["system_default", "stripe_connect_direct_stripe_connect_direct", "stripe_stripe_x", "xstripe_stripe", undefined, 1]) {
      expect(isMedusaStripeWebhookProvider(provider)).toBe(false)
    }
  })
})

describe("registration", () => {
  it("is one POST entry on Medusa's webhook route, with no bodyParser of its own (Medusa's preserveRawBody stands)", () => {
    expect(paymentWebhookMiddlewareRoutes).toEqual([
      { matcher: "/hooks/payment/:provider", method: "POST", middlewares: [dropStripeEventsMedusaWouldActOn] },
    ])
  })

  it("src/api/middlewares.ts registers it through Medusa's own loader, and declares no body parser on any /hooks route", async () => {
    // Requiring the route sets creates the rate limiters; pin the in-memory store first.
    const original = process.env.REDIS_URL
    delete process.env.REDIS_URL
    try {
      const httpDir = path.dirname(require.resolve("@medusajs/framework/http"))
      const { MiddlewareFileLoader } = require(path.join(httpDir, "middleware-file-loader")) as {
        MiddlewareFileLoader: new () => {
          scanDir(dir: string): Promise<void>
          getMiddlewares(): Array<{ handler: unknown; matcher: string; methods?: string[] }>
          getBodyParserConfigRoutes(): Array<{ matcher: string }>
        }
      }
      const loader = new MiddlewareFileLoader()
      await loader.scanDir(path.resolve(__dirname, "../.."))
      const onWebhook = loader.getMiddlewares().filter((m) => m.matcher === "/hooks/payment/:provider")
      expect(onWebhook).toEqual([{ handler: dropStripeEventsMedusaWouldActOn, matcher: "/hooks/payment/:provider", methods: ["POST"], policies: undefined }])
      expect(loader.getBodyParserConfigRoutes().filter((r) => r.matcher.startsWith("/hooks"))).toEqual([])
    } finally {
      if (original === undefined) delete process.env.REDIS_URL
      else process.env.REDIS_URL = original
    }
  })
})
