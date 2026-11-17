import type { MedusaNextFunction, MedusaRequest, MedusaResponse, MiddlewareRoute } from "@medusajs/framework/http"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { createLogger } from "../../shared/logger"
import {
  CART_PAYMENT_AMOUNT_MISMATCH,
  type CartPaymentAmounts,
  cartPaymentAmountMismatchResponse,
  cartPaymentRefreshFailedResponse,
  judgeCartPaymentAmount,
  paymentsLeftWithoutSession,
} from "../../lib/cart-payment-amount"
import { recomputeCartTaxLines, refreshCartPaymentCollection, retireOrphanedPayments } from "../../lib/cart-payment-refresh"

const log = createLogger("api/middlewares/cart-payment-refresh")

/**
 * SD-115: a cart's payment side is kept at the cart's total around the
 * routes of `@mercurjs/b2c-core` that change that total and leave it behind,
 * a completion on a session for another amount is refused, and a cart so
 * refused is left ready to be paid at its total. Why, and what each end
 * guarantees: `lib/cart-payment-amount.ts`.
 *
 * FBM cannot edit Mercur's routes and neither of its two workflows has a hook
 * that runs after its last write (`add-seller-shipping-method-to-cart`
 * declares none; Medusa's `addShippingMethodToCartWorkflow` inside it has
 * `validate`, which runs before, and refreshes the collection itself before
 * Mercur re-adds the other sellers' methods; `remove-cart-shipping-methods`
 * is one step). So these sit in front of the routes, as
 * `refuseUnfinishedCartCompletion` does, and act once the handler has
 * answered.
 *
 * Mercur's add leaves the cart's tax behind too: the other sellers' methods
 * it puts back carry no tax lines, so only the method picked last was ever
 * taxed. On that route the cart's tax lines are recomputed first
 * (`recomputeCartTaxLines`), so that the payment refresh after it takes the
 * taxed total.
 */

const statusOf = (res: MedusaResponse): number => (res as unknown as { statusCode?: number }).statusCode ?? 200

type ShippingMethodRow = { id: string; cart_id?: string | null }
type CartModuleLike = {
  listShippingMethods: (
    filters: Record<string, unknown>,
    config?: Record<string, unknown>
  ) => Promise<ShippingMethodRow[]>
}
type QueryLike = {
  graph: (args: { entity: string; fields: string[]; filters: Record<string, unknown> }) => Promise<{ data: unknown[] }>
}

const cartModule = (scope: MedusaRequest["scope"]) => scope.resolve(Modules.CART) as unknown as CartModuleLike
const queryOf = (scope: MedusaRequest["scope"]) => scope.resolve(ContainerRegistrationKeys.QUERY) as unknown as QueryLike

/**
 * Which shipping methods each cart holds, by id. Medusa's add replaces every
 * method (new ids) and its remove soft-deletes the ones named; a workflow
 * that failed restores what it removed and deletes what it added. So the ids
 * differ from before exactly when a write went through.
 */
async function shippingMethodIds(scope: MedusaRequest["scope"], cartIds: string[]): Promise<Map<string, string>> {
  const held = new Map<string, string[]>(cartIds.map((id) => [id, []]))
  if (cartIds.length) {
    const rows = await cartModule(scope).listShippingMethods({ cart_id: cartIds }, { select: ["id", "cart_id"], take: null })
    for (const row of rows) {
      if (row.cart_id) held.get(row.cart_id)?.push(row.id)
    }
  }
  return new Map([...held].map(([id, ids]) => [id, ids.sort().join(",")]))
}

/** The carts a request is about to write, read before the handler runs. */
type CartsOf = (req: MedusaRequest) => Promise<string[]>

/** `POST /store/carts/:id/shipping-methods`, `DELETE /store/carts/:id/line-items/:line_id` and `POST /store/carts/:id/taxes`: the cart in the path. */
const cartInPath: CartsOf = async (req) => {
  const id = String(req.params.id ?? "")
  return id ? [id] : []
}

/**
 * `DELETE /store/carts/:id/shipping-methods`: the carts that hold the methods
 * named in the body. Mercur's route hands the body's ids to its workflow and
 * never reads the cart in the path, so that is the cart written, whichever
 * one the path names. (A method's id is served only with its cart, so naming
 * another cart's method takes knowing that cart: nothing the caller could not
 * already do through that cart's own path.)
 */
const cartsOfNamedShippingMethods: CartsOf = async (req) => {
  const body = ((req as { validatedBody?: unknown }).validatedBody ?? req.body ?? {}) as { shipping_method_ids?: unknown }
  const ids = Array.isArray(body.shipping_method_ids)
    ? body.shipping_method_ids.filter((id): id is string => typeof id === "string" && id.length > 0)
    : []
  if (!ids.length) return []
  const rows = await cartModule(req.scope).listShippingMethods({ id: ids }, { select: ["id", "cart_id"], take: null })
  return [...new Set(rows.map((row) => row.cart_id).filter((id): id is string => !!id))]
}

/**
 * The cart the handler put in its answer, read again with the handler's own
 * field list. Mercur's shipping-method routes read the cart before this
 * middleware refreshes its payment collection, so the collection (its amount,
 * and sessions the refresh has just deleted) would otherwise go out as it was
 * a moment ago. A cart with no collection has nothing the refresh could have
 * changed and is sent as the handler read it, unless `taxesRecomputed`: then
 * its totals may have changed with its tax lines, collection or not, and it
 * is read again either way.
 */
async function withCartReadAgain(req: MedusaRequest, cartId: string, body: unknown, taxesRecomputed: boolean): Promise<unknown> {
  const answered = (body as { cart?: { id?: string; payment_collection?: unknown } } | null)?.cart
  if (!answered || typeof answered !== "object" || answered.id !== cartId) return body
  if (!answered.payment_collection && !taxesRecomputed) return body
  const fields = (req as { queryConfig?: { fields?: string[] } }).queryConfig?.fields
  try {
    if (!fields?.length) throw new Error("the request carries no field list")
    const { data } = await queryOf(req.scope).graph({ entity: "cart", fields, filters: { id: cartId } })
    if (!data[0]) throw new Error("the cart was not found")
    return { ...(body as object), cart: data[0] }
  } catch (error) {
    // The refresh went through; only the second read failed. The collection
    // is left out rather than sent stale, and a client reads it with the cart
    // (the storefront reads the cart again after every delivery pick). The
    // totals, when the tax lines were recomputed, are the handler's.
    log.error(
      `[cart-payment] cart ${cartId}: refreshed, but the cart could not be read again for the response, so its payment collection is left out: ${(error as Error)?.message ?? error}`
    )
    const { payment_collection: _stale, ...cart } = answered as Record<string, unknown>
    return { ...(body as object), cart }
  }
}

/**
 * Refresh the payment collection of the carts a route wrote, after its
 * handler has answered and before the answer goes out.
 *
 * - The handler answered a success: its write is done. Each cart is
 *   refreshed (`refreshCartPaymentCollection`: the collection takes the
 *   total, a session for another amount is deleted, and a payment left
 *   without its session is cancelled and taken off the collection; a no-op
 *   when all of that already holds), then the answer is sent. When a
 *   refresh fails the cart has changed and its payment has not, so the caller
 *   is not told it worked: the answer becomes 500
 *   `cart_payment_refresh_failed`. Its message does not say to try again:
 *   on three of the four routes here a repeat never reaches the refresh
 *   (Mercur refuses the same delivery option twice before it writes, and a
 *   repeated removal names what is already gone; see
 *   `CART_PAYMENT_REFRESH_FAILED_MESSAGE`). The completion check below is
 *   what puts the cart right: a session left for the old amount cannot be
 *   completed on, and the refusal brings the cart's payment to its total.
 * - The handler answered an error. A workflow that failed has undone its
 *   write, and then nothing is refreshed. But the write can also have gone
 *   through and the handler failed after it, reading the cart for its
 *   response (SD-117: on the integration database these routes answer 500
 *   that way on every call). The carts' shipping methods are compared with
 *   what they were before the handler ran, and a cart whose methods changed
 *   is refreshed. The error is passed on as it is either way; a refresh that
 *   fails here is logged.
 *
 * When the carts' methods cannot be read before the handler runs, the
 * request goes on (a route that worked is not failed for this) and, should it
 * then answer an error, the cart in the path is refreshed without the
 * comparison: an unneeded refresh changes nothing, a missed one leaves a
 * stale session.
 *
 * With `taxes` (Mercur's add, whose re-added methods carry no tax lines),
 * each cart's tax lines are recomputed before its payment refresh
 * (`recomputeCartTaxLines`), on both paths, so that the collection takes the
 * taxed total; and a success is answered with the cart read again whether or
 * not it has a collection, since its totals changed with its tax. A
 * recompute that fails is logged with the cart and the payment refresh still
 * runs, so the card is charged the total the buyer is shown, as before this
 * repair existed; it does not fail the request, because nothing the buyer
 * could do next would reach it again (Mercur refuses the same delivery
 * option twice, "doubled", before it writes), and the route's own write
 * stands either way.
 */
export function refreshCartPaymentAfter(cartsOf: CartsOf, followUp: { taxes?: boolean } = {}) {
  return async function refreshCartPaymentAfterWrite(
    req: MedusaRequest,
    res: MedusaResponse,
    next: MedusaNextFunction
  ): Promise<void> {
    const pathCart = String(req.params.id ?? "")
    let carts: string[] = pathCart ? [pathCart] : []
    let before: Map<string, string> | null = null
    try {
      carts = await cartsOf(req)
      before = await shippingMethodIds(req.scope, carts)
    } catch (error) {
      log.warn(
        `[cart-payment] cart ${pathCart}: could not read the shipping methods before ${req.method} ${req.path}; if it answers an error, the payment collection is refreshed without knowing whether it wrote: ${(error as Error)?.message ?? error}`
      )
    }

    const refresh = async (cartIds: string[]): Promise<string[]> => {
      const failed: string[] = []
      for (const cartId of cartIds) {
        if (followUp.taxes) {
          try {
            await recomputeCartTaxLines(req.scope, cartId)
          } catch (error) {
            log.error(
              `[cart-payment] cart ${cartId}: its tax lines could not be recomputed after ${req.method} ${req.path}, so a seller's shipping may be left untaxed in its total (the payment is still brought to that total): ${(error as Error)?.message ?? error}`,
              { cart_id: cartId }
            )
          }
        }
        try {
          await refreshCartPaymentCollection(req.scope, cartId)
        } catch (error) {
          failed.push(cartId)
          log.error(
            `[cart-payment] cart ${cartId}: its payment collection could not be refreshed after ${req.method} ${req.path}; a session opened before this request may be for an amount that is no longer the cart's total: ${(error as Error)?.message ?? error}`,
            { cart_id: cartId }
          )
        }
      }
      return failed
    }

    const writtenSince = async (): Promise<string[]> => {
      if (!before) return carts
      try {
        const after = await shippingMethodIds(req.scope, carts)
        return carts.filter((id) => after.get(id) !== before?.get(id))
      } catch {
        return carts
      }
    }

    const json = res.json.bind(res)
    let held = false
    res.json = ((body: unknown) => {
      // One answer is held. Anything sent while it is (there is nothing that
      // does) or after it goes straight out.
      if (held) return json(body)
      held = true
      const answered = statusOf(res)
      const settle = async (): Promise<unknown> => {
        if (answered >= 400) {
          const written = await writtenSince()
          if (written.length) await refresh(written)
          return body
        }
        const failed = await refresh(carts)
        if (failed.length) {
          const refusal = cartPaymentRefreshFailedResponse()
          res.status(refusal.status)
          return refusal.body
        }
        return carts.includes(pathCart) ? withCartReadAgain(req, pathCart, body, !!followUp.taxes) : body
      }
      void settle()
        .catch((error: unknown) => {
          // Nothing above is expected to throw. If it does, the cart may be
          // out of step and this request must not read as a success.
          log.error(`[cart-payment] cart ${pathCart}: ${req.method} ${req.path}: ${(error as Error)?.message ?? error}`)
          if (answered >= 400) return body
          const refusal = cartPaymentRefreshFailedResponse()
          res.status(refusal.status)
          return refusal.body
        })
        .then((out) => json(out))
        .catch((error: unknown) => {
          // The answer itself could not be sent (the connection is gone).
          log.error(`[cart-payment] cart ${pathCart}: ${req.method} ${req.path}: the answer could not be sent: ${(error as Error)?.message ?? error}`)
        })
      return res
    }) as MedusaResponse["json"]
    next()
  }
}

/**
 * The fields the completion check reads: the cart's side of the comparison
 * and its sessions, a subset of what Mercur's own completion reads
 * (`completeCartFields`), and the collection's payments, for the ones left
 * without their session. The payment's own session column is read, not the
 * session through it: a nested read of the session leaves out a payment
 * whose session is gone.
 */
const COMPLETION_FIELDS = [
  "id",
  "completed_at",
  "currency_code",
  "total",
  "payment_collection.id",
  "payment_collection.payment_sessions.id",
  "payment_collection.payment_sessions.amount",
  "payment_collection.payment_sessions.status",
  "payment_collection.payments.id",
  "payment_collection.payments.payment_session_id",
  "payment_collection.payments.captured_at",
  "payment_collection.payments.canceled_at",
]

/** Put a refused cart's payment side right, so that the buyer's next step works. A failure is logged; the refusal stands. */
async function settleAfterRefusal(scope: MedusaRequest["scope"], cartId: string): Promise<void> {
  try {
    await refreshCartPaymentCollection(scope, cartId)
  } catch (error) {
    log.error(
      `[cart-payment] cart ${cartId}: refused, and its payment side could not be put right, so a session for another amount may still be on it: ${(error as Error)?.message ?? error}`,
      { cart_id: cartId }
    )
  }
}

/**
 * `POST /store/carts/:id/complete`: a cart whose payment session is for an
 * amount that is not the cart's total is refused before Mercur's route runs,
 * so nothing is authorized and no order is created
 * (`judgeCartPaymentAmount`). This is what stops a page rendered before the
 * total changed, a session opened while the total was changing, and any
 * caller of the store API, none of which the storefront's own check can.
 * Mercur's workflow has no hook to make the refusal from, which is why it is
 * made here; everything that completes through Medusa's workflow is refused
 * inside it (`workflows/hooks/validate-cart-payment-amount.ts`).
 *
 * The answer is 409 `cart_payment_amount_mismatch` with the message that is
 * true for the reason (`cartPaymentAmountMismatchResponse`), and the cart's
 * payment side is put right on the way out, so that the message's
 * instruction works: the collection takes the total and the session for the
 * wrong amount is deleted, whichever of the two was behind (its intent is
 * cancelled, releasing a hold the storefront's card confirmation may have
 * placed), a payment that session had authorized is cancelled and taken off
 * the collection, and the next session is opened for the cart's total. A
 * captured session is the exception: it is left, and the buyer is sent to
 * support.
 *
 * A completion that passes the check goes on to Mercur's route with no
 * payment left on the collection whose session is gone: Mercur captures the
 * collection's first payment, so one an earlier session left (Medusa's own
 * cart workflows delete an authorized session as readily as FBM's refresh
 * does, and nothing of FBM's runs after them) would be captured instead of
 * the one this completion authorizes. Such a payment is cancelled and taken
 * off first (`retireOrphanedPayments`); when that fails the completion is
 * refused like one whose amounts cannot be read.
 *
 * Closed on doubt: when the cart cannot be read, or the comparison cannot be
 * made, the completion is refused with the same status and code and a
 * message that says only that (nothing is known then about the total having
 * changed). The read is the cart's side and its sessions, a subset of the
 * one Mercur's completion makes next, and the collection's payments, so a
 * cart this cannot read is one that could not have completed. A cart that
 * does not exist goes on to the route, which answers for it.
 *
 * Read only as far as Coalition Credits go: it resolves the query, the
 * payment refresh and the payment module, never the ledger (Posture A).
 */
export async function refuseCompletionOnPaymentAmountMismatch(
  req: MedusaRequest,
  res: MedusaResponse,
  next: MedusaNextFunction
): Promise<void> {
  const cartId = String(req.params.id ?? "")

  let cart: CartPaymentAmounts | undefined
  try {
    const { data } = await queryOf(req.scope).graph({ entity: "cart", fields: COMPLETION_FIELDS, filters: { id: cartId } })
    cart = data[0] as CartPaymentAmounts | undefined
  } catch (error) {
    const refusal = cartPaymentAmountMismatchResponse("amount_unknown")
    log.error(
      `[cart-payment] cart ${cartId}: completion refused, its payment sessions could not be read to compare them with its total: ${(error as Error)?.message ?? error}`,
      { cart_id: cartId, reason: "amount_unknown" }
    )
    res.status(refusal.status).json(refusal.body)
    return
  }
  if (!cart) return next()

  const verdict = judgeCartPaymentAmount(cart)
  if (verdict.ok) {
    if (paymentsLeftWithoutSession(cart).length) {
      // Mercur's capture takes the collection's first payment once the order
      // set is placed, so a payment an earlier session left behind would be
      // captured in place of the one this completion authorizes (measured in
      // review, through Medusa's own add-to-cart after an authorization).
      // Taken off the collection first; and when that cannot be done this
      // completion does not go on, for the same reason.
      try {
        await retireOrphanedPayments(req.scope, cartId)
      } catch (error) {
        const refusal = cartPaymentAmountMismatchResponse("amount_unknown")
        log.error(
          `[cart-payment] cart ${cartId}: completion refused, a payment left without its session could not be taken off the collection, and Mercur's capture would take it: ${(error as Error)?.message ?? error}`,
          { cart_id: cartId, reason: "amount_unknown" }
        )
        res.status(refusal.status).json(refusal.body)
        return
      }
    }
    return next()
  }

  const refusal = cartPaymentAmountMismatchResponse(verdict.reason)
  log.error(`[cart-payment] completion refused: ${verdict.detail}; answered ${refusal.status} ${refusal.body.code}, nothing authorized`, {
    cart_id: cartId,
    reason: verdict.reason,
  })
  await settleAfterRefusal(req.scope, cartId)
  res.status(refusal.status).json(refusal.body)
}

/** The cart a completion route was asked to complete. */
type CartOf = (req: MedusaRequest) => unknown

const cartParam =
  (name: string): CartOf =>
  (req) =>
    req.params?.[name]
/** `POST /store/subscriptions` names its cart in the body. */
const cartInBody: CartOf = (req) => (req.body as { cart_id?: unknown } | null | undefined)?.cart_id

/**
 * The store routes that complete a cart through Medusa's
 * `completeCartWorkflow`: when the guard inside that workflow refuses the
 * completion for its session's amount, the cart's payment side is put right
 * before the refusal goes out, as it is in front of Mercur's route.
 *
 * It acts after the handler, on that one answer and no other (the error
 * handler's 409 `cart_payment_amount_mismatch`, `shared/error-sanitizer.ts`).
 * By then the workflow has ended and released the cart, which the refresh
 * needs; and the handler has run its own checks first, so a caller the route
 * would have turned away (`POST /store/subscriptions` answers a cart that is
 * not the caller's with 403) never reaches the refusal and cannot have this
 * delete a session on someone else's cart. The answer itself is passed on
 * unchanged.
 *
 * The cart is read from the request when this middleware runs, not when the
 * answer is sent. The refusal is answered by the application's error
 * handler, and Express hands that handler the request with its own (empty)
 * path parameters, so `req.params.id` is gone by then: read late, the three
 * routes that name the cart in the path settled nothing (measured on
 * Postgres; the body-named cart of `POST /store/subscriptions` was settled).
 */
export function settleCartPaymentAfterRefusedCompletion(cartOf: CartOf) {
  return function settleCartPaymentAfterRefusal(req: MedusaRequest, res: MedusaResponse, next: MedusaNextFunction): void {
    const cartId = cartOf(req)
    const json = res.json.bind(res)
    let held = false
    res.json = ((body: unknown) => {
      const refused =
        !held &&
        statusOf(res) === cartPaymentAmountMismatchResponse().status &&
        (body as { code?: unknown } | null | undefined)?.code === CART_PAYMENT_AMOUNT_MISMATCH &&
        typeof cartId === "string" &&
        cartId.length > 0
      if (!refused) return json(body)
      held = true
      void settleAfterRefusal(req.scope, cartId as string)
        .then(() => json(body))
        .catch((error: unknown) => {
          // The answer itself could not be sent (the connection is gone).
          log.error(`[cart-payment] cart ${String(cartId)}: ${req.method} ${req.path}: the answer could not be sent: ${(error as Error)?.message ?? error}`)
        })
      return res
    }) as MedusaResponse["json"]
    next()
  }
}

/**
 * Spread into `routes` in `src/api/middlewares.ts`.
 *
 * Which writers are here, and which are not:
 *  - Mercur's `POST` and `DELETE /store/carts/:id/shipping-methods` leave the
 *    collection behind on every multi-seller cart (measured, SD-115). The
 *    `POST` also leaves every other seller's shipping untaxed (it puts their
 *    methods back without tax lines), so there the cart's tax lines are
 *    recomputed before the refresh; the `DELETE` only removes, and the
 *    methods it leaves keep theirs.
 *  - Mercur's `DELETE /store/carts/:id/line-items/:line_id` removes the
 *    seller's shipping method and runs Medusa's `deleteLineItemsWorkflow`
 *    side by side (`parallelize`), and the refresh inside that workflow reads
 *    the total whenever it gets there. The removal is one statement and won
 *    every time it was measured, but nothing orders the two.
 *  - Mercur's `POST /store/carts/:id/promotions` is not here because it
 *    cannot write. It would be a writer of this kind (it runs Medusa's
 *    `updateCartPromotionsWorkflow` without `force_refresh_payment_collection`),
 *    but it runs that workflow without a container, and the run fails on
 *    "Could not resolve 'query'" before anything changes (measured: 500, the
 *    cart as it was). `integration-tests/http/cart-payment-refresh.spec.ts`
 *    pins that; a Mercur release that repairs the route makes that case fail,
 *    and the route then needs an entry here.
 *  - Medusa's own routes end in the refresh themselves, read in
 *    `@medusajs/core-flows` 2.14.2: add, update and (under Mercur's) delete a
 *    line item, update the cart (addresses, region, promo codes: what the
 *    storefront applies a code with), `DELETE .../promotions` (what it
 *    removes one with), transfer the cart.
 *  - One of Medusa's does not: `POST /store/carts/:id/taxes`
 *    (`updateTaxLinesWorkflow` with `force_tax_calculation`), which writes
 *    the cart's tax lines and answers. In a region with `automatic_taxes` off
 *    that is the only thing that taxes a cart, so it raises the total after
 *    the session was opened (measured with this entry removed: a 15.00 cart
 *    with a card session for 15.00, taxed to 16.50, and its collection left
 *    at 15.00). Nothing of FBM's calls it, but any client may, so it is here. Its write does not change
 *    the cart's shipping methods, so an error answer after a write that went
 *    through is not noticed here and is left to the completion check below;
 *    on this tree the route answers 200 after its write (SD-117).
 *  - FBM's tier and wholesale routes refresh in their handlers
 *    (`lib/cart-payment-refresh.ts`). Its other cart routes (attribution,
 *    channel, group, booking, credits) write metadata only, and its
 *    rental add-to-cart runs Medusa's `addToCartWorkflow`.
 *  - FBM's `POST /store/quotes/:id/accept` creates a cart and reprices its
 *    lines through the cart module before that cart has a payment
 *    collection, so no session can be behind it: the collection, when the
 *    buyer opens one, takes the total as it is then. (Whether a promotion
 *    applied automatically when the cart was created follows that reprice
 *    was not checked here.)
 *
 * Which completions are here:
 *  - Mercur's `POST /store/carts/:id/complete` is checked before it runs.
 *  - FBM's four store routes that complete through Medusa's workflow are
 *    refused inside it and settled after it: `complete-tickets`,
 *    `complete-digital`, `POST /store/rentals/:cart_id` and `POST
 *    /store/subscriptions` (each measured on Postgres).
 *  - Refused inside Medusa's workflow and not settled: the hosted checkout
 *    pages (`/v1/checkout/sessions/:id/page` and Blackout's), which answer
 *    the refusal as they answer any failed checkout (not measured), and
 *    subscription renewals and Medusa's payment webhook, which have no caller
 *    to answer. There the session is left as it was (measured for the
 *    webhook's workflow): the guard cannot settle it while the workflow holds
 *    the cart, and every later completion on it is refused the same way
 *    until a store route's refusal, or the pay button's "Update payment",
 *    puts it right.
 */
export const cartPaymentMiddlewareRoutes: MiddlewareRoute[] = [
  {
    matcher: "/store/carts/:id/shipping-methods",
    method: "POST",
    middlewares: [refreshCartPaymentAfter(cartInPath, { taxes: true })],
  },
  {
    matcher: "/store/carts/:id/shipping-methods",
    method: "DELETE",
    middlewares: [refreshCartPaymentAfter(cartsOfNamedShippingMethods)],
  },
  {
    matcher: "/store/carts/:id/line-items/:line_id",
    method: "DELETE",
    middlewares: [refreshCartPaymentAfter(cartInPath)],
  },
  {
    matcher: "/store/carts/:id/taxes",
    method: "POST",
    middlewares: [refreshCartPaymentAfter(cartInPath)],
  },
  {
    matcher: "/store/carts/:id/complete",
    method: "POST",
    middlewares: [refuseCompletionOnPaymentAmountMismatch],
  },
  {
    matcher: "/store/carts/:id/complete-tickets",
    method: "POST",
    middlewares: [settleCartPaymentAfterRefusedCompletion(cartParam("id"))],
  },
  {
    matcher: "/store/carts/:id/complete-digital",
    method: "POST",
    middlewares: [settleCartPaymentAfterRefusedCompletion(cartParam("id"))],
  },
  {
    matcher: "/store/rentals/:cart_id",
    method: "POST",
    middlewares: [settleCartPaymentAfterRefusedCompletion(cartParam("cart_id"))],
  },
  {
    matcher: "/store/subscriptions",
    method: "POST",
    middlewares: [settleCartPaymentAfterRefusedCompletion(cartInBody)],
  },
]
