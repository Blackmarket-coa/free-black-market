/**
 * Why Place order was refused, kept where the checkout page's re-render
 * cannot take it away.
 *
 * `placeOrder` and `placeTicketOrder` (lib/data/cart.ts) are Server Actions
 * that revalidate the cart's cache tag before they answer. On Next 15 a
 * Server Action that revalidates sends the page it was called from rendered
 * again, in its own response (`pathWasRevalidated`, read in
 * next/dist/server/app-render/action-handler.js, 15.5.28), and the checkout
 * page reads the cart afresh for it. Two of the main checkout's refusals
 * delete the cart's payment sessions before they answer: 409
 * `cart_payment_amount_mismatch` (SD-115) and 409 `cart_seller_inactive`. So
 * the page that comes back with the refusal has no session, and:
 *
 * - `PaymentWrapper`, around the whole checkout page, renders a plain `<div>`
 *   where it rendered Stripe's `<Elements>`, so React unmounts everything
 *   under it and mounts it again, the review step's Place order included;
 * - `PaymentButton` falls to its disabled "Select a payment method" in place
 *   of the button that was pressed.
 *
 * A message held in the button's state, or in anything else under
 * `PaymentWrapper`, goes with it: the buyer was told nothing. It is kept
 * here instead, outside React, and `PaymentButton` shows it each time it is
 * mounted.
 *
 * It is shown only while it is still about the cart on the page: the same
 * cart, with the same lines, and with no payment session other than the one
 * the refused attempt was made with (a new session is the buyer acting on
 * it). Pressing Place order again clears it.
 *
 * It is read in the browser only. Only event handlers write it, and they run
 * there; but this module is also loaded by the server, where one copy serves
 * every request, so a server render reads `serverPlaceOrderRefusal` (always
 * null) rather than whatever that copy holds. The page an action sends back
 * is rendered in the browser, so it reads the refusal. Pure TS with no
 * imports, so a test can hold it without a Next runtime.
 */

/** The fields of a cart this reads; a `StoreCart` has them. */
export type RefusedCart = {
  id: string
  items?: ReadonlyArray<{ id: string }> | null
  payment_collection?: { payment_sessions?: ReadonlyArray<{ id: string }> | null } | null
}

export type PlaceOrderRefusal = {
  cartId: string
  /** The session Place order was pressed with: the one `PaymentButton` chose its button by. */
  sessionId: string | null
  /** The cart's line ids, sorted. */
  lines: string
  message: string
}

let refusal: PlaceOrderRefusal | null = null
const listeners = new Set<() => void>()

const sessionOf = (cart: RefusedCart): string | null =>
  cart.payment_collection?.payment_sessions?.[0]?.id ?? null

const linesOf = (cart: RefusedCart): string =>
  (cart.items ?? [])
    .map((item) => item.id)
    .sort()
    .join(" ")

const publish = (next: PlaceOrderRefusal | null) => {
  if (next === refusal) return
  refusal = next
  listeners.forEach((listener) => listener())
}

/**
 * Records that Place order was refused for `cart`, as it was when the buyer
 * pressed it, with what the buyer is to be told. A refusal with nothing to
 * say (`orderErrorFormatter` answers null for a redirect) records nothing.
 */
export function recordPlaceOrderRefusal(cart: RefusedCart, message: string | null | undefined): void {
  if (!message) return
  publish({ cartId: cart.id, sessionId: sessionOf(cart), lines: linesOf(cart), message })
}

/** Forgets the refusal: Place order was pressed again. */
export function clearPlaceOrderRefusal(): void {
  publish(null)
}

/** The refusal last recorded: `useSyncExternalStore`'s snapshot in the browser. */
export function currentPlaceOrderRefusal(): PlaceOrderRefusal | null {
  return refusal
}

/** A server render's snapshot: none, whatever the server's copy of this module holds. */
export function serverPlaceOrderRefusal(): PlaceOrderRefusal | null {
  return null
}

/** For `useSyncExternalStore`: `listener` runs whenever the refusal changes. */
export function subscribePlaceOrderRefusal(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** What to tell the buyer beside `cart`'s Place order: the refusal's message while it is still about this cart, else null. */
export function placeOrderRefusalFor(recorded: PlaceOrderRefusal | null, cart: RefusedCart): string | null {
  if (!recorded || recorded.cartId !== cart.id || recorded.lines !== linesOf(cart)) return null
  const session = sessionOf(cart)
  if (session && session !== recorded.sessionId) return null
  return recorded.message
}
