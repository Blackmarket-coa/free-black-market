import type { MedusaNextFunction, MedusaRequest, MedusaResponse, MiddlewareRoute } from "@medusajs/framework/http"
import {
  MANUAL_PAYMENT_CHECKOUT_ENV,
  MANUAL_PAYMENT_NOT_ALLOWED,
  MANUAL_PAYMENT_SESSION_NOT_ALLOWED_MESSAGE,
  isManualPaymentProvider,
  manualPaymentCheckoutAllowed,
} from "../../lib/manual-payment-provider"
import { createLogger } from "../../shared/logger"

const log = createLogger("api/middlewares/manual-payment-session-guard")

/**
 * `POST /store/payment-collections/:id/payment-sessions` with Medusa's manual
 * provider (`pp_system_*`) is refused before Medusa's route opens the session:
 * 400 `manual_payment_not_allowed`, unless `FBM_ALLOW_MANUAL_PAYMENT_CHECKOUT`
 * is exactly "1" (`lib/manual-payment-provider.ts`, read on every call).
 *
 * Why at the session, and not only at completion. The completion guards
 * (`workflows/hooks/validate-manual-payment-provider.ts`, run by the main
 * checkout's middleware and by `completeCartWorkflow`'s validate hook) read
 * the cart's sessions; at the main checkout Mercur's `split-and-complete-cart`
 * then reads the cart again and authorizes `paymentSessions[0]`, and nothing
 * holds the cart between the two reads. A client that opened a manual session
 * between them got a paid, captured order with nobody charged: measured in
 * review on Postgres, deterministically with the swap landed just before
 * Mercur's cart read (200, 15.00 captured on `pp_system_default`), and over
 * plain HTTP in 13 of 40 attempts, a losing attempt costing nothing. This
 * route is where a store client chooses the provider (Medusa's
 * `createPaymentSessionsWorkflow` takes any `provider_id` it is sent and never
 * reads the region's list), so a client can no longer hold a manual session
 * at all. The completion guards stay, as the backstop for a session opened
 * while the switch was on or before this existed. `completeCartWorkflow`'s
 * hook was not racy: it authorizes the session its own earlier read found,
 * and opening another hard-deletes that one.
 *
 * What does not go through here: the subscription renewal and Blackout's
 * hosted checkout page open their sessions server-side with
 * `createPaymentSessionsWorkflow` (the renewal's on `pp_system_default` to
 * record an off-session charge it already took; the page's on
 * `FBM_SUBSCRIPTION_PAYMENT_PROVIDER_ID`), and the donation and pool
 * contribution routes open theirs on FBM's direct-charge provider through the
 * payment module. No other store route takes a client's `provider_id`.
 *
 * The provider is read from the body Medusa's route reads (`req.body`, which
 * its validator leaves as sent) and from the validated body, either of which
 * naming the manual provider refuses; trimmed and lower-cased, though the
 * payment module resolves only the exact id. Writes nothing; never a ledger
 * (Posture A).
 */
export function refuseManualPaymentSession(req: MedusaRequest, res: MedusaResponse, next: MedusaNextFunction): void {
  const named = [req.body, (req as { validatedBody?: unknown }).validatedBody]
    .map((body) => (body as { provider_id?: unknown } | null | undefined)?.provider_id)
    .filter((id): id is string => typeof id === "string")
    .find((id) => isManualPaymentProvider(id.trim().toLowerCase()))
  if (!named) return next()

  const collectionId = String(req.params?.id ?? "")
  if (manualPaymentCheckoutAllowed()) {
    log.warn(
      `[manual-payment] payment collection ${collectionId}: a session on the manual payment provider (${named}) opened, allowed by ${MANUAL_PAYMENT_CHECKOUT_ENV}=1; a completion on it records a paid order nobody is charged for`,
      { payment_collection_id: collectionId }
    )
    return next()
  }

  log.warn(
    `[manual-payment] payment collection ${collectionId}: a session on the manual payment provider (${named}) refused; nothing opened`,
    { payment_collection_id: collectionId }
  )
  res.status(400).json({ code: MANUAL_PAYMENT_NOT_ALLOWED, type: "not_allowed", message: MANUAL_PAYMENT_SESSION_NOT_ALLOWED_MESSAGE })
}

/** Spread into `routes` in `src/api/middlewares.ts`. */
export const manualPaymentSessionMiddlewareRoutes: MiddlewareRoute[] = [
  {
    matcher: "/store/payment-collections/:id/payment-sessions",
    method: "POST",
    middlewares: [refuseManualPaymentSession],
  },
]
