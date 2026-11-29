import type { HttpTypes } from "@medusajs/types"
import * as React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest"

/**
 * Why Place order was refused, after the page has come back without the
 * button that was pressed.
 *
 * `placeOrder` is a Server Action that revalidates the cart before it
 * answers, so the action's own response carries the checkout page rendered
 * again, with the cart read afresh. Two of the main checkout's refusals
 * delete the cart's payment sessions before they answer: 409
 * `cart_seller_inactive` (naming the lines) and 409
 * `cart_payment_amount_mismatch` (SD-115). The page that comes back has no
 * session. `PaymentWrapper` then renders a `<div>` where it rendered
 * Stripe's `<Elements>`, so React mounts the whole page afresh (pinned
 * below), and the review step draws "Select a payment method" where the
 * button was. The message used to be that button's own state, so the buyer
 * read nothing (lib/helpers/place-order-refusal.ts).
 *
 * Same harness as checkout-card-payment-refused.test.tsx: a server render of
 * the real components. A second render is a component mounted afresh, which
 * is what the page coming back does to everything under `PaymentWrapper`.
 * Nothing survives from one render to the next but module state, so what the
 * second render shows is what the buyer would be left reading.
 *
 * Two things the server render cannot do on its own, stood in for through
 * the `react` mock below:
 *
 * - It reads `useSyncExternalStore`'s server snapshot, which for the refusal
 *   is always none. The page an action sends back is rendered in the
 *   browser, which reads the store's own snapshot, so that is what the
 *   harness reads, unless a test asks for the server's (`h.serverRead`).
 * - It never subscribes, so what `PaymentButton` subscribes with is kept
 *   (`h.stores`) and a test calls it as React would.
 *
 * And, as in that file, every later `useState` update is written down
 * (`h.stateUpdates`), with the setter it went through (`h.setterCalls`): the
 * card button's own error is state that a server render never paints again.
 */

const h = vi.hoisted(() => {
  // PaymentWrapper reads the key once, when the module loads.
  process.env.NEXT_PUBLIC_STRIPE_KEY = "pk_test_checkout_render_spec"
  return {
    subscriptionsOn: false,
    placeOrder: vi.fn(async (): Promise<unknown> => ({ ok: true })),
    placeTicketOrder: vi.fn(async (): Promise<unknown> => ({ ok: true })),
    completeSubscriptionCheckout: vi.fn(async (): Promise<unknown> => ({ ok: true })),
    confirmCardPayment: vi.fn(async (): Promise<unknown> => ({ paymentIntent: { status: "requires_capture" } })),
    payButton: { props: undefined as undefined | { disabled?: boolean; onClick?: () => unknown } },
    /** As in checkout-card-payment-refused.test.tsx: the card button starts as its effect would leave it for a complete card. */
    cardEntered: false,
    stateUpdates: [] as unknown[],
    /** Each later update, by setter, and how many times Stripe had been asked to confirm a card by then. */
    setterCalls: [] as Array<{ setter: unknown; next: unknown; confirmsBefore: number }>,
    /** Every `useSyncExternalStore` read: what it subscribes with and what it reads. */
    stores: [] as Array<{ subscribe: (listener: () => void) => () => void; getSnapshot: () => unknown }>,
    /** Read the server snapshot, as a server render of the page does, instead of the browser's. */
    serverRead: false,
  }
})

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>()
  return {
    ...actual,
    useState: (initial: unknown) => {
      const [value, set] = actual.useState(h.cardEntered && initial === true ? false : initial)
      const recordingSet = (next: unknown) => {
        h.stateUpdates.push(next)
        h.setterCalls.push({ setter: recordingSet, next, confirmsBefore: h.confirmCardPayment.mock.calls.length })
        set(next)
      }
      return [value, recordingSet]
    },
    useSyncExternalStore: <T,>(
      subscribe: (listener: () => void) => () => void,
      getSnapshot: () => T,
      getServerSnapshot?: () => T
    ): T => {
      h.stores.push({ subscribe, getSnapshot })
      return actual.useSyncExternalStore(subscribe, getSnapshot, h.serverRead ? getServerSnapshot : getSnapshot)
    },
  }
})

vi.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams("step=review"),
  useRouter: () => ({ push: vi.fn() }),
  usePathname: () => "/us/checkout",
}))

vi.mock("@/lib/data/cart", () => ({
  initiatePaymentSession: vi.fn(),
  refreshCardPaymentSession: vi.fn(),
  placeOrder: h.placeOrder,
  placeTicketOrder: h.placeTicketOrder,
}))
vi.mock("@/lib/data/subscriptions", () => ({ completeSubscriptionCheckout: h.completeSubscriptionCheckout }))
vi.mock("@/lib/feature-flags", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/feature-flags")>()
  return {
    ...actual,
    phase1ModuleFlags: new Proxy(actual.phase1ModuleFlags, {
      get: (flags, key) => (key === "consumerSubscriptions" ? h.subscriptionsOn : flags[key as keyof typeof flags]),
    }),
  }
})
// Reached only through the atoms barrel (LogoutButton); a server action.
vi.mock("@/lib/data/customer", () => ({ signout: vi.fn() }))

vi.mock("@/components/atoms", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/atoms")>()
  const { createElement } = await import("react")
  return {
    ...actual,
    // The real button, rendered as it is; this only remembers what Place order was given.
    Button: (props: React.ComponentProps<typeof actual.Button>) => {
      if (props.children === "Place order") h.payButton.props = props as typeof h.payButton.props
      return createElement(actual.Button, props)
    },
  }
})

vi.mock("@stripe/react-stripe-js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@stripe/react-stripe-js")>()
  const card = { _complete: true }
  return {
    ...actual,
    useStripe: () => ({ confirmCardPayment: h.confirmCardPayment }),
    useElements: () => ({ getElement: () => card }),
  }
})

// Classic JSX reads a global React; see checkout-card-payment.test.tsx.
;(globalThis as { React?: typeof React }).React = React

let PaymentButton: typeof import("../CartReview/PaymentButton").default
let PaymentWrapper: typeof import("../../organisms/PaymentContainer/PaymentWrapper").default
let refusalStore: typeof import("@/lib/helpers/place-order-refusal")

beforeAll(async () => {
  PaymentButton = (await import("../CartReview/PaymentButton")).default
  PaymentWrapper = (await import("../../organisms/PaymentContainer/PaymentWrapper")).default
  refusalStore = await import("@/lib/helpers/place-order-refusal")
})

beforeEach(() => {
  vi.clearAllMocks()
  h.placeOrder.mockResolvedValue({ ok: true })
  h.placeTicketOrder.mockResolvedValue({ ok: true })
  h.subscriptionsOn = false
  h.payButton.props = undefined
  h.cardEntered = false
  h.stateUpdates.length = 0
  h.setterCalls.length = 0
  h.stores.length = 0
  h.serverRead = false
  // Module state: what one test recorded is not another's.
  refusalStore.clearPlaceOrderRefusal()
})

const CARD = "pp_stripe_stripe"
const MANUAL = "pp_system_default"

const address = { first_name: "Ada", last_name: "Buyer", address_1: "1 Main St", city: "Atlanta", postal_code: "30301", country_code: "us" }
const plainLine = { id: "li_tomatoes", metadata: {} }
const ticketLine = { id: "li_t", metadata: { show_date: "2027-03-14", venue_row_id: "row_1", seat_number: "7" } }

type Line = { id: string; metadata?: Record<string, unknown>; variant_id?: string; quantity?: number }
type Session = { provider_id: string; id?: string; amount?: number }

/** A cart through the address and delivery steps, with the total, lines and pending payment sessions given. */
function cartWith(total: number, sessions: Session[], items: Line[] = [plainLine], extra: Record<string, unknown> = {}) {
  return {
    id: "cart_1",
    email: "buyer@example.com",
    total,
    currency_code: "usd",
    items,
    shipping_address: address,
    billing_address: address,
    shipping_methods: [{ id: "sm_1" }],
    payment_collection: {
      id: "pay_col_1",
      payment_sessions: sessions.map((session, i) => ({
        id: `payses_${i}`,
        status: "pending",
        data: { id: `pi_${i}`, client_secret: `pi_${i}_secret_x` },
        ...session,
      })),
    },
    ...extra,
    // The fields the components read, not a whole StoreCart.
  } as unknown as HttpTypes.StoreCart
}

/** The checkout page's own nesting: the wrapper around the page, the review step's button inside it. */
function checkout(cart: HttpTypes.StoreCart) {
  h.payButton.props = undefined
  return renderToStaticMarkup(
    <PaymentWrapper cart={cart}>
      <PaymentButton cart={cart} data-testid="submit-order-button" />
    </PaymentWrapper>
  )
}

/** What a buyer reads: the markup's text, tags dropped and the entities static markup writes put back. */
const textOf = (html: string) =>
  html
    .replace(/<[^>]+>/g, " ")
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim()

/** The backend's message for one line from a seller that is not active (`cartSellerInactiveMessage`, checkout backend unit). */
const SELLER_INACTIVE_MESSAGE =
  'Your order was not placed: "Heirloom Tomatoes" is from a seller that is not taking orders right now. Please remove it from your cart and place your order again. You have not been charged.'
/** `CART_PAYMENT_AMOUNT_MISMATCH_MESSAGE`, backend/src/lib/cart-payment-amount.ts. */
const AMOUNT_MISMATCH_MESSAGE =
  "Your order total changed after you chose how to pay, so your order was not placed and your card was not charged. " +
  "If your card shows a pending authorization, it will be released. " +
  "Please choose your payment method again to pay the current total."
const INCOMPLETE_MESSAGE =
  "Your order could not be completed, and no payment was taken. If your card shows a pending authorization, it will be released. Please try again, or contact support if it happens again."

/** A 409 as `placeOrder` hands it to the button: fetchQuery's refusal, which keeps the body's `message`, `type` and `code`. */
const refusal = (code: string, message: string) => ({
  ok: false,
  status: 409,
  requestId: null,
  data: null,
  error: { message, type: code, code, requestId: null, legacyError: undefined, orderId: undefined },
})

/** What a Server Action that redirects rejects with in the browser (next/dist/client/components/redirect.js). */
const redirected = () => Object.assign(new Error("NEXT_REDIRECT"), { digest: "NEXT_REDIRECT;push;/order/order_1/confirmed;307;" })

const REFUSALS_THAT_DELETE_THE_SESSION = [
  ["cart_seller_inactive", SELLER_INACTIVE_MESSAGE],
  ["cart_payment_amount_mismatch", AMOUNT_MISMATCH_MESSAGE],
] as const

describe("the checkout page coming back without the cart's payment session", () => {
  it("is mounted afresh: PaymentWrapper puts it under Stripe's Elements with a pending card session, and under a plain div without one", () => {
    // A different element at the same place is a new subtree to React, so
    // nothing under the wrapper keeps its state across this change: not the
    // card button, and not PaymentButton around it.
    const page = <i data-testid="page">page</i>
    expect(renderToStaticMarkup(<PaymentWrapper cart={cartWith(20, [{ provider_id: CARD, amount: 20 }])}>{page}</PaymentWrapper>)).toBe(
      '<i data-testid="page">page</i>'
    )
    expect(renderToStaticMarkup(<PaymentWrapper cart={cartWith(20, [])}>{page}</PaymentWrapper>)).toBe('<div><i data-testid="page">page</i></div>')
  })
})

describe("Place order refused by the main checkout, which deleted the cart's payment sessions", () => {
  it.each(REFUSALS_THAT_DELETE_THE_SESSION)(
    "card: the page that comes back says why the order was not placed (%s), under the button that replaced Place order",
    async (code, message) => {
      h.cardEntered = true
      checkout(cartWith(20, [{ provider_id: CARD, amount: 20 }]))
      expect(h.payButton.props?.disabled).toBe(false)
      h.placeOrder.mockResolvedValueOnce(refusal(code, message))

      await h.payButton.props?.onClick?.()
      expect(h.confirmCardPayment).toHaveBeenCalledTimes(1)
      expect(h.placeOrder).toHaveBeenCalledTimes(1)

      // The cart as the backend left it: the same lines, no session.
      const html = checkout(cartWith(20, []))
      const text = textOf(html)

      // The button that was pressed is gone, as its state is.
      expect(h.payButton.props).toBeUndefined()
      expect(text).toContain("Select a payment method")
      // The backend's own words, once.
      expect(html).toContain('data-testid="place-order-refusal"')
      expect(text).toContain(message)
      expect(text.split(message)).toHaveLength(2)
    }
  )

  it.each(REFUSALS_THAT_DELETE_THE_SESSION)(
    "manual provider (a development build): the page that comes back says why (%s)",
    async (code, message) => {
      vi.stubEnv("NODE_ENV", "development")
      try {
        checkout(cartWith(20, [{ provider_id: MANUAL, amount: 20 }]))
        h.placeOrder.mockResolvedValueOnce(refusal(code, message))

        await h.payButton.props?.onClick?.()
        expect(h.placeOrder).toHaveBeenCalledTimes(1)

        const html = checkout(cartWith(20, []))
        expect(h.payButton.props).toBeUndefined()
        expect(textOf(html)).toContain("Select a payment method")
        expect(textOf(html)).toContain(message)
      } finally {
        vi.unstubAllEnvs()
      }
    }
  )

  it("subscription: the page says why its checkout refused the cart", async () => {
    h.subscriptionsOn = true
    h.cardEntered = true
    const items = [{ id: "item_1", variant_id: "variant_1", quantity: 1 }]
    const metadata = { subscription_checkout: { interval: "monthly", auto_renew_approved: true, variant_id: "variant_1" } }
    checkout(cartWith(20, [{ provider_id: CARD, amount: 20 }], items, { metadata }))
    // `completeSubscriptionCheckout` hands on the backend's message alone.
    h.completeSubscriptionCheckout.mockResolvedValueOnce({ ok: false, error: AMOUNT_MISMATCH_MESSAGE })

    await h.payButton.props?.onClick?.()
    expect(h.completeSubscriptionCheckout).toHaveBeenCalledTimes(1)
    expect(h.placeOrder).not.toHaveBeenCalled()

    const text = textOf(checkout(cartWith(20, [], items, { metadata })))
    expect(text).toContain(AMOUNT_MISMATCH_MESSAGE)
  })

  it("ticket checkout for a cart that owes nothing: the page says why", async () => {
    const SEAT_TAKEN = "Seat 7 in row 1 is no longer available. Please choose another seat."
    const cart = cartWith(0, [], [ticketLine])
    checkout(cart)
    h.placeTicketOrder.mockResolvedValueOnce(refusal("seat_unavailable", SEAT_TAKEN))

    await h.payButton.props?.onClick?.()
    expect(h.placeTicketOrder).toHaveBeenCalledTimes(1)

    const text = textOf(checkout(cartWith(0, [], [ticketLine])))
    expect(text).toContain(SEAT_TAKEN)
    expect(text.split(SEAT_TAKEN)).toHaveLength(2)
  })
})

describe("when nothing is to be said", () => {
  it("says nothing after an order is placed (the action redirects)", async () => {
    h.cardEntered = true
    checkout(cartWith(20, [{ provider_id: CARD, amount: 20 }]))
    h.placeOrder.mockRejectedValueOnce(redirected())

    await h.payButton.props?.onClick?.()
    expect(h.placeOrder).toHaveBeenCalledTimes(1)

    const html = checkout(cartWith(20, []))
    expect(html).not.toContain('data-testid="place-order-refusal"')
    expect(html).not.toContain('role="alert"')
  })

  it("keeps the reason while the session is the one pressed with, and forgets it when Place order is pressed again", async () => {
    // A refusal that leaves the session: the same card button comes back.
    h.cardEntered = true
    const cart = cartWith(20, [{ provider_id: CARD, amount: 20 }])
    checkout(cart)
    h.placeOrder.mockResolvedValueOnce(refusal("cart_completion_incomplete", INCOMPLETE_MESSAGE))
    await h.payButton.props?.onClick?.()

    expect(textOf(checkout(cart))).toContain(INCOMPLETE_MESSAGE)
    expect(h.payButton.props?.disabled).toBe(false)

    h.placeOrder.mockRejectedValueOnce(redirected())
    await h.payButton.props?.onClick?.()

    expect(h.placeOrder).toHaveBeenCalledTimes(2)
    expect(checkout(cart)).not.toContain('data-testid="place-order-refusal"')
  })

  it("stops saying it once the buyer has chosen the payment method again", async () => {
    h.cardEntered = true
    checkout(cartWith(20, [{ provider_id: CARD, amount: 20 }]))
    h.placeOrder.mockResolvedValueOnce(refusal("cart_payment_amount_mismatch", AMOUNT_MISMATCH_MESSAGE))
    await h.payButton.props?.onClick?.()
    expect(textOf(checkout(cartWith(20, [])))).toContain(AMOUNT_MISMATCH_MESSAGE)

    // The new session the payment step opened, for the current total.
    const html = checkout(cartWith(20, [{ provider_id: CARD, amount: 20, id: "payses_new" }]))
    expect(html).not.toContain(AMOUNT_MISMATCH_MESSAGE)
    expect(html).not.toContain('data-testid="place-order-refusal"')
  })
})

describe("refusals no Server Action brings back", () => {
  it("a cart with tickets and other lines: says tickets check out on their own, and places nothing", async () => {
    const MIXED =
      "Tickets must be checked out on their own. Please purchase the tickets in your cart separately from other items."
    h.cardEntered = true
    const cart = cartWith(20, [{ provider_id: CARD, amount: 20 }], [ticketLine, plainLine])
    checkout(cart)

    await h.payButton.props?.onClick?.()

    expect(h.placeOrder).not.toHaveBeenCalled()
    expect(h.placeTicketOrder).not.toHaveBeenCalled()
    expect(textOf(checkout(cart))).toContain(MIXED)
  })

  it("an error the action threw: says what it was, without the SDK's prefix", async () => {
    const UNREACHABLE = "The store could not be reached. Please try again."
    h.cardEntered = true
    const cart = cartWith(20, [{ provider_id: CARD, amount: 20 }])
    checkout(cart)
    h.placeOrder.mockRejectedValueOnce(new Error(`Error setting up the request: ${UNREACHABLE}`))

    await h.payButton.props?.onClick?.()
    expect(h.placeOrder).toHaveBeenCalledTimes(1)

    const text = textOf(checkout(cart))
    expect(text).toContain(UNREACHABLE)
    expect(text).not.toContain("Error setting up the request")
  })
})

describe("a second press", () => {
  it("manual provider: forgets the first press's refusal", async () => {
    vi.stubEnv("NODE_ENV", "development")
    try {
      const cart = cartWith(20, [{ provider_id: MANUAL, amount: 20 }])
      checkout(cart)
      h.placeOrder.mockResolvedValueOnce(refusal("cart_completion_incomplete", INCOMPLETE_MESSAGE))
      await h.payButton.props?.onClick?.()
      expect(textOf(checkout(cart))).toContain(INCOMPLETE_MESSAGE)

      // Pressed again on the page that came back, and placed.
      h.placeOrder.mockRejectedValueOnce(redirected())
      await h.payButton.props?.onClick?.()

      expect(h.placeOrder).toHaveBeenCalledTimes(2)
      expect(checkout(cart)).not.toContain('data-testid="place-order-refusal"')
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it("ticket checkout for a cart that owes nothing: forgets the first press's refusal", async () => {
    const SEAT_TAKEN = "Seat 7 in row 1 is no longer available. Please choose another seat."
    const cart = cartWith(0, [], [ticketLine])
    checkout(cart)
    h.placeTicketOrder.mockResolvedValueOnce(refusal("seat_unavailable", SEAT_TAKEN))
    await h.payButton.props?.onClick?.()
    expect(textOf(checkout(cart))).toContain(SEAT_TAKEN)

    h.placeTicketOrder.mockRejectedValueOnce(redirected())
    await h.payButton.props?.onClick?.()

    expect(h.placeTicketOrder).toHaveBeenCalledTimes(2)
    expect(checkout(cart)).not.toContain('data-testid="place-order-refusal"')
  })

  it("card: clears what Stripe said about the card the last time, so a decline is not read beside this press's refusal", async () => {
    const DECLINED = "Your card was declined."
    h.cardEntered = true
    const cart = cartWith(20, [{ provider_id: CARD, amount: 20 }])
    checkout(cart)
    h.confirmCardPayment.mockResolvedValueOnce({ error: { message: DECLINED, payment_intent: { status: "requires_payment_method" } } })
    await h.payButton.props?.onClick?.()
    expect(h.placeOrder).not.toHaveBeenCalled()
    // The state Stripe's message was put in: the card's own error.
    const cardError = h.setterCalls.find((call) => call.next === DECLINED)?.setter
    expect(cardError).toBeDefined()

    // The same button again (a decline brings no new page): the card goes
    // through, and the order is refused with the session kept.
    h.placeOrder.mockResolvedValueOnce(refusal("cart_completion_incomplete", INCOMPLETE_MESSAGE))
    const atPress = h.setterCalls.length
    await h.payButton.props?.onClick?.()
    const second = h.setterCalls.slice(atPress)

    expect(h.confirmCardPayment).toHaveBeenCalledTimes(2)
    expect(h.placeOrder).toHaveBeenCalledTimes(1)
    // That same state set back to none at the press, before Stripe was asked
    // about this card (one confirmation so far, the first press's), and not
    // set to anything else after.
    expect(second.filter((call) => call.setter === cardError)).toEqual([{ setter: cardError, next: null, confirmsBefore: 1 }])
    expect(textOf(checkout(cart))).toContain(INCOMPLETE_MESSAGE)
  })
})

describe("the store as PaymentButton reads it", () => {
  /** PaymentButton's read of the refusal store, out of every `useSyncExternalStore` in the tree. */
  const refusalRead = () => {
    const reads = h.stores.filter((read) => read.getSnapshot === refusalStore.currentPlaceOrderRefusal)
    expect(reads.length).toBeGreaterThan(0)
    return reads[reads.length - 1]
  }

  it("subscribes, so a refusal recorded while the button stays mounted is drawn", async () => {
    // The manual provider: the page around the button is the same `<div>`
    // before and after, so PaymentButton stays mounted, and is told.
    vi.stubEnv("NODE_ENV", "development")
    try {
      checkout(cartWith(20, [{ provider_id: MANUAL, amount: 20 }]))
      const listener = vi.fn()
      const unsubscribe = refusalRead().subscribe(listener)
      h.placeOrder.mockResolvedValueOnce(refusal("cart_seller_inactive", SELLER_INACTIVE_MESSAGE))

      await h.payButton.props?.onClick?.()

      // Told once: the press had nothing to clear, then the refusal.
      expect(listener).toHaveBeenCalledTimes(1)
      expect(refusalRead().getSnapshot()).toMatchObject({ cartId: "cart_1", message: SELLER_INACTIVE_MESSAGE })

      unsubscribe()
      refusalStore.clearPlaceOrderRefusal()
      expect(listener).toHaveBeenCalledTimes(1)
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it("reads none in a server render, whatever the server's copy of the store holds", () => {
    // Nothing records one on the server; this records one there anyway.
    refusalStore.recordPlaceOrderRefusal(cartWith(20, []), SELLER_INACTIVE_MESSAGE)

    h.serverRead = true
    expect(checkout(cartWith(20, []))).not.toContain('data-testid="place-order-refusal"')

    // The control: the browser's read of the same store.
    h.serverRead = false
    expect(textOf(checkout(cartWith(20, [])))).toContain(SELLER_INACTIVE_MESSAGE)
  })
})
