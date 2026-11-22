import { MedusaError } from "@medusajs/framework/utils"
import { completionPaysWith, whatCartTotalOwes } from "./cart-payment-amount"

/**
 * Medusa's manual payment provider at checkout: who may pay on it.
 *
 * Every payment module registers Medusa's `SystemPaymentProvider` as
 * `pp_system_default` (@medusajs/payment 2.14.2, `loaders/providers.js`). Its
 * `authorizePayment` answers AUTHORIZED and its capture answers captured, and
 * neither touches a rail: an order paid on it is recorded as paid, and as
 * captured once a capture runs, with nobody charged.
 *
 * Any store client can pay on it. `POST
 * /store/payment-collections/:id/payment-sessions` takes whatever
 * `provider_id` it is sent: Medusa's `createPaymentSessionsWorkflow` never
 * reads the cart's region, so the region's provider list is what the
 * storefront offers, not a control (measured on Postgres: a region listing
 * only `pp_stripe_stripe` opened a `pp_system_default` session all the same).
 * A completion on that session then placed a paid, captured order for free:
 * on the main checkout Mercur authorizes the first session and its
 * `order_set.placed` subscriber captures it (`store-cart-path.spec.ts` kept a
 * 25.00 manual order as its fixture), and Medusa's `completeCartWorkflow`
 * authorizes it the same way for tickets, digital products, subscriptions
 * and rentals. Hiding the provider in the storefront does not stop a client.
 *
 * So a session on the manual provider is refused when a store client asks for
 * one (`api/middlewares/manual-payment-session-guard.ts`), and a completion
 * that would pay on one is refused, at both seams FBM's cart-completion
 * guards run at (`workflows/hooks/validate-manual-payment-provider.ts`),
 * unless one of the two exceptions below holds. Both checks are needed: at
 * the main checkout the guard reads the cart's sessions and Mercur's workflow
 * then reads them again and authorizes the first, with nothing holding the
 * cart between the two reads, so a manual session opened in that window was
 * paid on (measured in review: 13 of 40 plain-HTTP attempts placed a paid,
 * captured order nobody was charged for). Refused at the session, a client
 * cannot hold one; the completion guards stay for a session opened while the
 * switch was on, or before the session check existed. The exceptions:
 *
 *  - the environment allows it, `FBM_ALLOW_MANUAL_PAYMENT_CHECKOUT=1`. Unset,
 *    which is what production runs with, it refuses. An environment variable
 *    and not `NODE_ENV`: the integration specs and the local stacks pay on
 *    the provider on purpose (the seed scripts give their region nothing
 *    else) and a stack under test is built and run as production is, so
 *    each one that wants it says so. Read on every call; or
 *  - the completion is run as a step of a workflow that collected the money
 *    itself and uses the provider to record it:
 *    `WORKFLOWS_THAT_RECORD_THEIR_OWN_CHARGE`. (A completion-only exception:
 *    that workflow opens its session server-side, never through the store
 *    route the session check sits on.)
 *
 * A cart that owes nothing is not refused for the session it holds:
 * `validateCartPaymentsStep` skips payment at a total of zero or less, so no
 * session is authorized, on any provider, and the order is recorded with no
 * payment at all (a free ticket order completes this way). A cart that has
 * already completed is not judged (a replay authorizes nothing).
 *
 * Operator: every region that sells must list `pp_stripe_stripe`. A region
 * that lists only the manual provider, as the seed scripts create, can no
 * longer check out unless the switch is set.
 */

/** The switch. Only the literal "1" allows. */
export const MANUAL_PAYMENT_CHECKOUT_ENV = "FBM_ALLOW_MANUAL_PAYMENT_CHECKOUT"

export function manualPaymentCheckoutAllowed(env: Record<string, string | undefined> = process.env): boolean {
  return env[MANUAL_PAYMENT_CHECKOUT_ENV] === "1"
}

/**
 * Whether a payment provider id is Medusa's system provider: `pp_system_`
 * and the id it was registered under (`default`, always; any other
 * registration of the same provider class answers the same way).
 */
export function isManualPaymentProvider(providerId: unknown): boolean {
  return typeof providerId === "string" && providerId.startsWith("pp_system_")
}

/**
 * The workflows that may complete a cart on the manual provider wherever
 * they run, by workflow id, because the money was collected by their own
 * step before the order exists and the session only records it.
 *
 * `renew-subscription-workflow` charges the saved card with a direct
 * off-session Stripe PaymentIntent, then gives the renewal cart a session on
 * the system provider and completes it (`workflows/subscription/workflows/
 * renew-subscription.ts`, `renew-helpers.ts`). Only the renewal job runs it;
 * no store route does.
 */
export const WORKFLOWS_THAT_RECORD_THEIR_OWN_CHARGE: readonly string[] = ["renew-subscription-workflow"]

/**
 * Whether a completion is running as a step of one of those workflows, read
 * from the key Medusa's engine gives a nested run for its parent step
 * (`parentStepIdempotencyKey` in the step context, set by `runAsStep`): the
 * parent's own idempotency key, `<workflow id>:<transaction id>:<step>:
 * <action>` (`TransactionOrchestrator.getKeyName`, which Medusa itself splits
 * the same way to find a step by its key). The workflow id comes first and is
 * the id the parent workflow was created with, so nothing a request carries
 * can put a name there. A completion that is not nested (a store route's own
 * workflow is a different parent; the main checkout's middleware has none)
 * reads as false.
 */
export function completionRecordsItsOwnCharge(parentStepIdempotencyKey: unknown): boolean {
  if (typeof parentStepIdempotencyKey !== "string" || !parentStepIdempotencyKey) return false
  // Workflow id, transaction id, step, action: anything shorter is not a step's key.
  const parts = parentStepIdempotencyKey.split(":")
  return parts.length >= 4 && WORKFLOWS_THAT_RECORD_THEIR_OWN_CHARGE.includes(parts[0])
}

/** The `code` of a completion refused for paying on the manual provider. Stable: clients and tests key on it. */
export const MANUAL_PAYMENT_NOT_ALLOWED = "manual_payment_not_allowed"

/**
 * What the buyer is told. True whenever it is sent: the refusal comes before
 * anything is authorized, and the manual provider charges nobody.
 */
export const MANUAL_PAYMENT_NOT_ALLOWED_MESSAGE =
  "This payment method is not available, so your order was not placed and you have not been charged. Please choose another payment method."

/**
 * What a client asking for a session on the manual provider is told
 * (`api/middlewares/manual-payment-session-guard.ts`), with the same code.
 * Nothing was opened, and no order is in question yet.
 */
export const MANUAL_PAYMENT_SESSION_NOT_ALLOWED_MESSAGE = "This payment method is not available. Please choose another payment method."

/**
 * The refusal: `not_allowed`, which every route answers 400, as FBM's other
 * cart-completion guards refuse, with the code above. It keeps both across a
 * workflow boundary.
 */
export class ManualPaymentNotAllowedError extends MedusaError {
  constructor() {
    super(MedusaError.Types.NOT_ALLOWED, MANUAL_PAYMENT_NOT_ALLOWED_MESSAGE, MANUAL_PAYMENT_NOT_ALLOWED)
  }
}

/** A cart as far as the decision reads it. */
export type CartPaymentProviders = {
  id?: string | null
  completed_at?: unknown
  total?: unknown
  payment_collection?: {
    payment_sessions?: Array<{ id?: string | null; provider_id?: unknown; status?: unknown } | null> | null
  } | null
}

/**
 * The sessions on the manual provider that a completion of this cart would
 * pay with: every session of a status `validateCartPaymentsStep` lets
 * through (pending, requires more, authorized or captured), on that provider.
 * Any of them, not only the first: the completion takes the first session it
 * is handed, and which one that is is not this decision's to guess.
 *
 * Empty when the cart has completed, and when it owes nothing (no session is
 * used then). A total that cannot be read is not "owes nothing": the
 * sessions are returned, and the caller refuses.
 */
export function manualSessionsACompletionWouldPayOn(cart: CartPaymentProviders): string[] {
  if (cart.completed_at) return []
  const sessions = (cart.payment_collection?.payment_sessions ?? []).filter(
    (session): session is NonNullable<typeof session> =>
      !!session && completionPaysWith(session.status) && isManualPaymentProvider(session.provider_id)
  )
  if (!sessions.length) return []
  if (whatCartTotalOwes(cart.total) === "nothing") return []
  return sessions.map((session) => (typeof session.id === "string" && session.id ? session.id : "?"))
}
