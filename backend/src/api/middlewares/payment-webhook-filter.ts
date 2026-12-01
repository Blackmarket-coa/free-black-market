import type { MedusaNextFunction, MedusaRequest, MedusaResponse, MiddlewareRoute } from "@medusajs/framework/http"
import { createLogger } from "../../shared/logger"

const log = createLogger("api/middlewares/payment-webhook-filter")

/**
 * The Stripe events Medusa's payment webhook would act on, acknowledged and
 * dropped before its handler runs.
 *
 * What Medusa does with them. Its route, `POST /hooks/payment/:provider`,
 * re-emits the request as `payment.webhook_received`, and its
 * `payment-webhook-handler` subscriber asks the provider what the event means
 * (`StripeBase.getWebhookActionAndData`: `created`/`processing` are
 * `pending`, `amount_capturable_updated` is `authorized`, `succeeded` is
 * `successful`) and skips only `not_supported`, `canceled`, `failed` and
 * `requires_more`. These four go on to `processPaymentWorkflow`, which
 * captures a `successful` payment and then, whenever no `order_cart` link
 * names the session's cart, completes that cart with Medusa's
 * `completeCartWorkflow` (`completeCartAfterPaymentStep`). Mercur's
 * `split-and-complete-cart`, FBM's main checkout, never writes `order_cart`,
 * so every cart it completed looks unfinished to that check.
 *
 * What that did, measured on Postgres after the storefront's own two-seller
 * card checkout (32.00, captured by Mercur): `payment_intent.succeeded` or
 * `amount_capturable_updated` started a second completion of the completed
 * cart, which failed linking its order to the collection Mercur's orders hold
 * ("Cannot create multiple links between 'order' and 'payment'"), and its
 * `compensatePaymentIfNeededStep` refunded the whole 32.00. Processed before
 * the storefront's "Place order" (Medusa delays the event by 5 seconds; a
 * buyer can be slower), the authorized event completed the cart itself into
 * one order with no seller, never captured, and the storefront's own
 * completion then got 409. A `pending` event takes the same completion path.
 * Whether production's Stripe endpoint sends these types is configuration
 * FBM does not hold; the endpoint FBM documents asks for
 * `payment_intent.payment_failed`, the refund and the dispute events only
 * (`backend/.env.template`, `docs/contracts/blackout-integration.md`), and
 * SD-48 (g) already says never to enable these two.
 *
 * What does not change. Every other event reaches Medusa's route untouched:
 * `payment_intent.payment_failed` (FBM's Blackout `purchase.failed`),
 * `charge.refunded`, `charge.refund.updated`, the `charge.dispute.*` events
 * (the card-order ledger and Blackout `purchase.chargebacked`), and anything
 * else, which the handler skips as it always has. The middleware reads the
 * request and never writes it: the body Medusa's own matcher keeps raw
 * (`bodyParser: { preserveRawBody: true }` on this route, which this entry
 * does not override) reaches the route byte for byte, so the signature the
 * subscribers verify against it still verifies.
 *
 * Why the signature is not checked first. Dropping changes nothing: no event
 * is emitted and nothing is read or written, so a forged event of one of
 * these types achieves exactly what a genuine one now does. And it is
 * answered as Medusa's route answers every request: 200, before any
 * verification, which happens later in the subscribers. Verifying here would
 * take the provider's secret and SDK into an API middleware to tell apart two
 * requests that end the same way.
 *
 * Nothing of FBM's needs them (read across `src/`): the ticket, digital and
 * subscription checkouts complete and capture inside their own workflows; the
 * main checkout's capture is Mercur's `order_set.placed` subscriber; FBM's two
 * subscribers on `payment.webhook_received` act on failure, refund and dispute
 * events only; the other Stripe webhooks FBM receives (`/webhooks/
 * stripe-connect`, `/webhooks/vendor-billing/stripe`, `/webhooks/hawala/
 * stripe`) are routes of their own. With automatic capture a session is
 * authorized and captured at completion, by the authorize step, with no
 * event needed. The one flow Medusa completes from these events alone, a
 * redirect method (iDEAL, Bancontact, ...) whose buyer comes back after
 * paying, is not offered by the storefront (SD-114), and on a Mercur cart it
 * would be the refund above.
 */
export const STRIPE_EVENTS_DROPPED_AT_PAYMENT_WEBHOOK = [
  "payment_intent.created",
  "payment_intent.processing",
  "payment_intent.amount_capturable_updated",
  "payment_intent.succeeded",
] as const

const DROPPED: ReadonlySet<string> = new Set(STRIPE_EVENTS_DROPPED_AT_PAYMENT_WEBHOOK)

/**
 * Whether `:provider` names one of the providers of Medusa's Stripe module as
 * medusa-config registers it (id `stripe`): `stripe_stripe`, the card
 * provider, and its method variants (`stripe-ideal_stripe`,
 * `stripe-bancontact_stripe`, ...). All of them map events through the same
 * `StripeBase.getWebhookActionAndData`. FBM's direct-charge provider answers
 * every webhook `not_supported` and has nothing to drop.
 */
export function isMedusaStripeWebhookProvider(provider: unknown): boolean {
  return typeof provider === "string" && /^stripe(-[a-z0-9]+)?_stripe$/.test(provider)
}

/**
 * The event's `type`, read from the bytes the provider will verify and parse
 * (`constructEvent` decodes the raw body as UTF-8 JSON), else from the parsed
 * body. Null when neither yields a string, and then the request goes on as it
 * came.
 */
function eventTypeOf(req: MedusaRequest): string | null {
  const raw = (req as { rawBody?: unknown }).rawBody
  let event: unknown = req.body
  if (Buffer.isBuffer(raw)) {
    try {
      event = JSON.parse(raw.toString("utf8"))
    } catch {
      return null
    }
  }
  const type = (event as { type?: unknown } | null | undefined)?.type
  return typeof type === "string" ? type : null
}

/** An id fit for a log line: the request is not verified, so anything else is left out. */
function loggableId(value: unknown): string | null {
  return typeof value === "string" && /^[A-Za-z0-9_]{1,64}$/.test(value) ? value : null
}

/**
 * In front of Medusa's `POST /hooks/payment/:provider`: a Stripe event of a
 * type in `STRIPE_EVENTS_DROPPED_AT_PAYMENT_WEBHOOK`, for one of the Stripe
 * module's providers, is answered 200 and goes no further; anything else
 * goes on to Medusa's route unchanged.
 */
export function dropStripeEventsMedusaWouldActOn(req: MedusaRequest, res: MedusaResponse, next: MedusaNextFunction): void {
  const provider = req.params?.provider
  if (!isMedusaStripeWebhookProvider(provider)) return next()
  const type = eventTypeOf(req)
  if (!type || !DROPPED.has(type)) return next()

  const body = (req.body ?? {}) as { id?: unknown; data?: { object?: { id?: unknown } } }
  log.info(
    `[payment-webhook] ${String(provider)}: ${type} acknowledged and not processed (Medusa's handler would complete or refund a Mercur cart on it)`,
    { provider, type, event_id: loggableId(body.id), payment_intent_id: loggableId(body.data?.object?.id) }
  )
  res.sendStatus(200)
}

/** Spread into `routes` in `src/api/middlewares.ts`. No `bodyParser` key: Medusa's own entry keeps the raw body. */
export const paymentWebhookMiddlewareRoutes: MiddlewareRoute[] = [
  {
    matcher: "/hooks/payment/:provider",
    method: "POST",
    middlewares: [dropStripeEventsMedusaWouldActOn],
  },
]
