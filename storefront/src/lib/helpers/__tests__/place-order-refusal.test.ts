import { beforeEach, describe, expect, it, vi } from "vitest"
import {
  clearPlaceOrderRefusal,
  currentPlaceOrderRefusal,
  placeOrderRefusalFor,
  recordPlaceOrderRefusal,
  subscribePlaceOrderRefusal,
  type RefusedCart,
} from "../place-order-refusal"
import { orderErrorFormatter } from "../order-error-formatter"

const cart = (sessions: string[], lines = ["li_a", "li_b"], id = "cart_1"): RefusedCart => ({
  id,
  items: lines.map((line) => ({ id: line })),
  payment_collection: { payment_sessions: sessions.map((session) => ({ id: session })) },
})

const NOT_PLACED = "Your order was not placed."

beforeEach(() => {
  clearPlaceOrderRefusal()
})

describe("placeOrderRefusalFor: the refusal is shown while it is still about the cart on the page", () => {
  it("is shown once the refusal deleted the session the buyer pressed with", () => {
    recordPlaceOrderRefusal(cart(["payses_1"]), NOT_PLACED)
    expect(placeOrderRefusalFor(currentPlaceOrderRefusal(), cart([]))).toBe(NOT_PLACED)
    // A cart with no payment collection at all reads the same.
    expect(placeOrderRefusalFor(currentPlaceOrderRefusal(), { ...cart([]), payment_collection: null })).toBe(NOT_PLACED)
  })

  it("is shown while the cart keeps the session pressed with", () => {
    recordPlaceOrderRefusal(cart(["payses_1"]), NOT_PLACED)
    expect(placeOrderRefusalFor(currentPlaceOrderRefusal(), cart(["payses_1"]))).toBe(NOT_PLACED)
  })

  it("is not shown once the cart has another session: the buyer chose how to pay again", () => {
    recordPlaceOrderRefusal(cart(["payses_1"]), NOT_PLACED)
    expect(placeOrderRefusalFor(currentPlaceOrderRefusal(), cart(["payses_2"]))).toBeNull()

    recordPlaceOrderRefusal(cart([]), NOT_PLACED)
    expect(placeOrderRefusalFor(currentPlaceOrderRefusal(), cart(["payses_2"]))).toBeNull()
  })

  it("is not shown once the cart's lines changed, in whatever order they come", () => {
    recordPlaceOrderRefusal(cart(["payses_1"], ["li_a", "li_b"]), NOT_PLACED)
    expect(placeOrderRefusalFor(currentPlaceOrderRefusal(), cart([], ["li_b", "li_a"]))).toBe(NOT_PLACED)
    // The line the refusal named, removed.
    expect(placeOrderRefusalFor(currentPlaceOrderRefusal(), cart([], ["li_b"]))).toBeNull()
  })

  it("is not shown on another cart", () => {
    recordPlaceOrderRefusal(cart(["payses_1"]), NOT_PLACED)
    expect(placeOrderRefusalFor(currentPlaceOrderRefusal(), cart([], ["li_a", "li_b"], "cart_2"))).toBeNull()
  })

  it("is nothing when nothing was recorded, or after it was cleared", () => {
    expect(placeOrderRefusalFor(currentPlaceOrderRefusal(), cart([]))).toBeNull()
    recordPlaceOrderRefusal(cart([]), NOT_PLACED)
    clearPlaceOrderRefusal()
    expect(currentPlaceOrderRefusal()).toBeNull()
  })
})

describe("recordPlaceOrderRefusal", () => {
  it("records nothing for a refusal with nothing to say, and leaves the one before it", () => {
    recordPlaceOrderRefusal(cart([]), NOT_PLACED)
    recordPlaceOrderRefusal(cart([]), null)
    recordPlaceOrderRefusal(cart([]), "")
    expect(currentPlaceOrderRefusal()?.message).toBe(NOT_PLACED)
  })

  it("tells its subscribers, until they unsubscribe", () => {
    const listener = vi.fn()
    const unsubscribe = subscribePlaceOrderRefusal(listener)

    recordPlaceOrderRefusal(cart([]), NOT_PLACED)
    clearPlaceOrderRefusal()
    // Clearing what is already clear changes nothing, and says nothing.
    clearPlaceOrderRefusal()
    expect(listener).toHaveBeenCalledTimes(2)

    unsubscribe()
    recordPlaceOrderRefusal(cart([]), NOT_PLACED)
    expect(listener).toHaveBeenCalledTimes(2)
  })
})

/**
 * What the button records for the main checkout's refusals that delete the
 * cart's payment sessions: the backend's own message, as `placeOrder` hands
 * the 409 on (fetchQuery keeps the body's `message`, `type` and `code`).
 */
describe("orderErrorFormatter on the refusals that delete the cart's payment sessions", () => {
  it.each([
    [
      "cart_seller_inactive",
      'Your order was not placed: "Heirloom Tomatoes" is from a seller that is not taking orders right now. Please remove it from your cart and place your order again. You have not been charged.',
    ],
    [
      "cart_payment_amount_mismatch",
      "Your order total changed after you chose how to pay, so your order was not placed and your card was not charged. If your card shows a pending authorization, it will be released. Please choose your payment method again to pay the current total.",
    ],
  ])("passes the backend's message through for %s", (code, message) => {
    expect(orderErrorFormatter({ message, type: code, code })).toBe(message)
  })
})
