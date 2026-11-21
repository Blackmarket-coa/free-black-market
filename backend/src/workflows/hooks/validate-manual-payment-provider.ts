import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import {
  type CartPaymentProviders,
  MANUAL_PAYMENT_CHECKOUT_ENV,
  ManualPaymentNotAllowedError,
  completionRecordsItsOwnCharge,
  manualPaymentCheckoutAllowed,
  manualSessionsACompletionWouldPayOn,
} from "../../lib/manual-payment-provider"
import { createLogger } from "../../shared/logger"
import type { CompleteCartValidateArgs } from "./complete-cart-validate-args"

const log = createLogger("workflows/hooks/validate-manual-payment-provider")

/**
 * Refuse to complete a cart that would pay on Medusa's manual payment
 * provider, which authorizes anything and charges nobody (the decision, and
 * why a store client can reach it, are in `lib/manual-payment-provider.ts`).
 *
 * One guard for both seams, from the one list (`complete-cart-guards.ts`):
 * on `completeCartWorkflow.hooks.validate` it covers everything built on
 * Medusa's workflow (`POST /store/carts/:id/complete-tickets` and
 * `/complete-digital`, `POST /store/subscriptions`, `POST
 * /store/rentals/:cart_id`, the hosted checkout pages, Medusa's payment
 * webhook), and the middleware in front of Mercur's `POST
 * /store/carts/:id/complete` runs it for the main checkout. On both it runs
 * before anything is authorized, so a refusal writes nothing.
 *
 * It reads the cart by the completion's `input.id`, as the Coalition Credits
 * and order-cycle guards do, because the main checkout's middleware hands the
 * guards no more than the id. On the hook that is a second read of a cart
 * the workflow has just read; a session swapped between the two is refused
 * either way (a manual session this read finds is refused, and one the
 * workflow read that is gone by now cannot be authorized).
 *
 * Two completions pass on a manual session (`lib/manual-payment-provider.ts`
 * says why each): one nested in a workflow that collected the money itself
 * (the subscription renewal), told by the engine's own parent-step key in
 * the hook's context, and any completion while
 * `FBM_ALLOW_MANUAL_PAYMENT_CHECKOUT=1`, which is logged at warn level each
 * time, since it places an order nobody paid for.
 *
 * Closed on doubt. A cart that cannot be read, or a completion with no cart
 * id or no container to read it with, throws: on the hook the workflow fails
 * before it creates an order, and the main checkout's middleware answers its
 * 409 `cart_completion_check_failed`. A cart that is not there is left to
 * the completion, which answers for it. It resolves the query and nothing
 * else; never a ledger (Posture A).
 */
export async function validateManualPaymentProvider(
  args: CompleteCartValidateArgs,
  context?: { container?: { resolve: (key: string) => unknown }; parentStepIdempotencyKey?: unknown }
): Promise<void> {
  const cartId = args?.input?.id
  if (typeof cartId !== "string" || !cartId) {
    throw new Error("validate-manual-payment-provider: the completion named no cart, so its payment provider could not be checked")
  }
  const container = context?.container
  if (!container) {
    throw new Error(`validate-manual-payment-provider: no container to read cart ${cartId} with, so its payment provider could not be checked`)
  }

  const query = container.resolve(ContainerRegistrationKeys.QUERY) as QueryLike
  const { data } = await query.graph({ entity: "cart", fields: CART_FIELDS, filters: { id: cartId } })
  const cart = data[0] as CartPaymentProviders | undefined
  if (!cart) return

  const sessions = manualSessionsACompletionWouldPayOn(cart)
  if (!sessions.length) return
  if (completionRecordsItsOwnCharge(context?.parentStepIdempotencyKey)) return

  if (manualPaymentCheckoutAllowed()) {
    log.warn(
      `[manual-payment] cart ${cartId}: completing on the manual payment provider (session ${sessions.join(", ")}), allowed by ${MANUAL_PAYMENT_CHECKOUT_ENV}=1; the order will be recorded as paid and nobody is charged`,
      { cart_id: cartId }
    )
    return
  }

  log.error(
    `[manual-payment] cart ${cartId}: completion refused, its payment session ${sessions.join(", ")} is on the manual payment provider, which charges nobody; nothing authorized, no order created`,
    { cart_id: cartId }
  )
  throw new ManualPaymentNotAllowedError()
}

const CART_FIELDS = [
  "id",
  "completed_at",
  "total",
  "payment_collection.id",
  "payment_collection.payment_sessions.id",
  "payment_collection.payment_sessions.provider_id",
  "payment_collection.payment_sessions.status",
]

type QueryLike = {
  graph: (args: { entity: string; fields: string[]; filters: Record<string, unknown> }) => Promise<{ data: unknown[] }>
}
