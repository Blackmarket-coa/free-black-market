"use server"

import { fetchQuery, medusaFetch, sdk } from "../config"
import medusaError from "@/lib/helpers/medusa-error"
import { HttpTypes } from "@medusajs/types"
import { revalidatePath, revalidateTag } from "next/cache"
import { redirect } from "next/navigation"
import {
  getAuthHeaders,
  getCacheOptions,
  getCacheTag,
  getCartId,
  removeCartId,
  setCartId,
} from "./cookies"
import { getRegion } from "./regions"
import { parseVariantIdsFromError } from "@/lib/helpers/parse-variant-error"
import { applyAttributionToCart } from "./attribution"
import { applyBookingToCart } from "./booking"
import { CART_FIELDS } from "./cart-query"
import {
  ALREADY_PLACED_GUEST_MESSAGE,
  CART_ALREADY_COMPLETED,
  orderConfirmationPath,
} from "@/lib/helpers/cart-completion"

/**
 * Drops the cart cookie when it still names `cartId`, so the next add to cart
 * starts a new cart instead of writing to this one.
 *
 * Best effort by design: Next.js lets only a Server Action or a Route Handler
 * write cookies, and `retrieveCart` also runs while a page renders, where the
 * write throws. There the completed cart is simply treated as no cart, and
 * the next Server Action that reads it (an add to cart) replaces the cookie.
 */
async function forgetCart(cartId: string) {
  try {
    if ((await getCartId()) === cartId) {
      await removeCartId()
    }
  } catch {
    // A page render: cookies are read-only there. See above.
  }
}

/**
 * Retrieves a cart by its ID. If no ID is provided, it will use the cart ID from the cookies.
 *
 * A cart with `completed_at` is no cart: it is already an order, the backend
 * refuses every change to it ("Cart … is already completed."), and the cookie
 * holding it would otherwise last its full seven days. It is answered as null,
 * and the cookie is dropped where Next.js allows it (`forgetCart`).
 * @param cartId - optional - The ID of the cart to retrieve.
 * @returns The cart object if found and still open, or null.
 */
export async function retrieveCart(cartId?: string) {
  const id = cartId || (await getCartId())

  if (!id) {
    return null
  }

  const headers = {
    ...(await getAuthHeaders()),
  }

  const cart = await medusaFetch<HttpTypes.StoreCartResponse>(`/store/carts/${id}`, {
    method: "GET",
    query: {
      fields: CART_FIELDS,
    },
    headers,
    cache: "no-cache",
  })
    .then(({ cart }) => cart)
    .catch(() => null)

  if (cart?.completed_at) {
    await forgetCart(id)
    return null
  }

  return cart
}

/**
 * The visitor's open cart, created when there is none. A completed cart in
 * the cookie reads as none (`retrieveCart`), so it is replaced here with a new
 * one rather than written to.
 */
export async function getOrSetCart(countryCode: string) {
  const region = await getRegion(countryCode)

  if (!region) {
    throw new Error(`Region not found for country code: ${countryCode}`)
  }

  let cart = await retrieveCart()

  const headers = {
    ...(await getAuthHeaders()),
  }

  if (!cart) {
    const cartResp = await sdk.store.cart.create(
      { region_id: region.id },
      {},
      headers
    )
    cart = cartResp.cart

    await setCartId(cart.id)

    const cartCacheTag = await getCacheTag("carts")
    revalidateTag(cartCacheTag)
  }

  if (cart && cart?.region_id !== region.id) {
    await sdk.store.cart.update(cart.id, { region_id: region.id }, {}, headers)
    const cartCacheTag = await getCacheTag("carts")
    revalidateTag(cartCacheTag)
  }

  if (cart?.id) {
    // Best-effort: stamp affiliate attribution onto the cart from the
    // visitor's `_fbm_aff` cookie. Idempotent.
    try {
      await applyAttributionToCart(cart.id)
    } catch {
      // never block cart load on attribution failures
    }

    // Same, for a booking the visitor arrived with (`?booking_id=` →
    // `_fbm_booking`). Without this the id never leaves the URL and
    // `link-booking-on-order-placed` can never fire — D9-6.
    try {
      await applyBookingToCart(cart.id)
    } catch {
      // never block cart load on booking failures
    }
  }

  return cart
}

export async function updateCart(data: HttpTypes.StoreUpdateCart) {
  const cartId = await getCartId()

  if (!cartId) {
    throw new Error("No existing cart found, please create one before updating")
  }

  const headers = {
    ...(await getAuthHeaders()),
  }

  return await sdk.store.cart
    .update(cartId, data, {}, headers)
    .then(async ({ cart }) => {
      const cartCacheTag = await getCacheTag("carts")
      await revalidateTag(cartCacheTag)
      return cart
    })
    .catch(medusaError)
}

const ALLOWED_SLIDING_SCALE_TIERS = ["supporter", "standard", "solidarity"] as const
export type SlidingScaleTier = (typeof ALLOWED_SLIDING_SCALE_TIERS)[number]

/**
 * Set the buyer's sliding-scale tier on the current cart.
 *
 * POSTs to the backend's `/store/carts/:id/tier` route, which writes
 * `cart.metadata.tier` AND overrides each eligible line item's unit_price
 * for the chosen tier. Eligibility is determined per seller's playbook
 * (every playbook except Stall opts in).
 *
 * Returns `{ tier, line_items_repriced }` so callers can confirm how many
 * items were affected. Throws on validation / network errors.
 */
export async function setCartTier(
  tier: SlidingScaleTier
): Promise<{ tier: SlidingScaleTier; line_items_repriced: number }> {
  if (!ALLOWED_SLIDING_SCALE_TIERS.includes(tier)) {
    throw new Error(`Invalid sliding-scale tier: ${tier}`)
  }
  const cartId = await getCartId()
  if (!cartId) {
    throw new Error("No existing cart found, please create one before setting tier")
  }

  const headers = {
    ...((await getAuthHeaders()) ?? {}),
  }

  const result = await medusaFetch<{
    cart_id: string
    tier: SlidingScaleTier
    line_items_repriced: number
  }>(`/store/carts/${cartId}/tier`, {
    method: "POST",
    headers,
    body: { tier },
  })

  const cartCacheTag = await getCacheTag("carts")
  await revalidateTag(cartCacheTag)

  return { tier: result.tier, line_items_repriced: result.line_items_repriced }
}

export async function addToCart({
  variantId,
  quantity,
  countryCode,
  metadata,
}: {
  variantId: string
  quantity: number
  countryCode: string
  /**
   * Optional line-item metadata (e.g. ticket seat selections:
   * `{ venue_row_id, seat_number, show_date }`). When set, the item is always
   * created as a NEW line item instead of merging quantity into an existing
   * line item for the same variant — metadata distinguishes the units, and
   * the backend's add-to-cart flow dedupes by (variant, metadata) itself.
   */
  metadata?: Record<string, unknown>
}) {
  if (!variantId) {
    throw new Error("Missing variant ID when adding to cart")
  }

  const cart = await getOrSetCart(countryCode)

  if (!cart) {
    throw new Error("Error retrieving or creating cart")
  }

  const headers = {
    ...(await getAuthHeaders()),
  }

  const currentItem = cart.items?.find((item) => item.variant_id === variantId)

  if (currentItem && !metadata) {
    await sdk.store.cart
      .updateLineItem(
        cart.id,
        currentItem.id,
        { quantity: currentItem.quantity + quantity },
        {},
        headers
      )
      .catch(medusaError)
      .finally(async () => {
        const cartCacheTag = await getCacheTag("carts")
        revalidateTag(cartCacheTag)
      })
  } else {
    await sdk.store.cart
      .createLineItem(
        cart.id,
        {
          variant_id: variantId,
          quantity,
          ...(metadata ? { metadata } : {}),
        },
        {},
        headers
      )
      .then(async () => {
        const cartCacheTag = await getCacheTag("carts")
        revalidateTag(cartCacheTag)
      })
      .catch(medusaError)
      .finally(async () => {
        const cartCacheTag = await getCacheTag("carts")
        revalidateTag(cartCacheTag)
      })
  }
}

/** What `tryAddToCart` hands a page. */
export type AddToCartResult = { ok: true } | { ok: false; error: string }

/**
 * `addToCart` for a page that tells the buyer why adding failed: the outcome
 * as data, with the backend's message ("Some variant does not have the
 * required inventory.", a price missing in the region, ...).
 *
 * Returned, not thrown, because an error a Server Action throws reaches a
 * production page without its message: React replaces it with "An error
 * occurred in the Server Components render…", so a page that catches it can
 * only guess. `addToCart` itself still throws, for the server-side callers
 * that pass the failure on (the subscription and order-cycle flows).
 *
 * Only a refusal the backend made is handed on in its words: an HTTP 4xx,
 * which the error carries as `status` (the SDK's, or `medusaError`'s). Any
 * other failure is this side's ("fetch failed", "Region not found for country
 * code: xx", a 500's "An unknown error occurred") and tells a buyer nothing
 * they can act on, so it gets the plain sentence.
 */
export async function tryAddToCart(
  input: Parameters<typeof addToCart>[0]
): Promise<AddToCartResult> {
  try {
    await addToCart(input)
    return { ok: true }
  } catch (error) {
    const status = (error as { status?: unknown } | null)?.status
    const refused = typeof status === "number" && status >= 400 && status < 500
    const message = refused && error instanceof Error ? error.message.trim() : ""
    return {
      ok: false,
      error: message || "This item could not be added to your cart. Please try again.",
    }
  }
}

export async function updateLineItem({
  lineId,
  quantity,
}: {
  lineId: string
  quantity: number
}) {
  if (!lineId) {
    throw new Error("Missing lineItem ID when updating line item")
  }

  const cartId = await getCartId()

  if (!cartId) {
    throw new Error("Missing cart ID when updating line item")
  }

  const headers = {
    ...(await getAuthHeaders()),
  }

  const res = await fetchQuery(`/store/carts/${cartId}/line-items/${lineId}`, {
    body: { quantity },
    method: "POST",
    headers,
  })

  const cartCacheTag = await getCacheTag("carts")
  await revalidateTag(cartCacheTag)

  return res
}

export async function deleteLineItem(lineId: string) {
  if (!lineId) {
    throw new Error("Missing lineItem ID when deleting line item")
  }

  const cartId = await getCartId()

  if (!cartId) {
    throw new Error("Missing cart ID when deleting line item")
  }

  const headers = {
    ...(await getAuthHeaders()),
  }

  await sdk.store.cart
    .deleteLineItem(cartId, lineId, {}, headers)
    .then(async () => {
      const cartCacheTag = await getCacheTag("carts")
      await revalidateTag(cartCacheTag)
    })
    .catch(medusaError)
}

export async function setShippingMethod({
  cartId,
  shippingMethodId,
}: {
  cartId: string
  shippingMethodId: string
}) {
  const headers = {
    ...(await getAuthHeaders()),
  }

  const res = await fetchQuery(`/store/carts/${cartId}/shipping-methods`, {
    body: { option_id: shippingMethodId },
    method: "POST",
    headers,
  })

  const cartCacheTag = await getCacheTag("carts")
  revalidateTag(cartCacheTag)

  return res
}

export async function initiatePaymentSession(
  cart: HttpTypes.StoreCart,
  data: {
    provider_id: string
    context?: Record<string, unknown>
    /**
     * Provider data for the session. Set only for an approved subscription
     * cart (`{ setup_future_usage: "off_session" }`, see
     * lib/subscriptions/auto-renew.ts); absent everywhere else.
     */
    data?: Record<string, unknown>
  }
) {
  const headers = {
    ...(await getAuthHeaders()),
  }

  return sdk.store.payment
    .initiatePaymentSession(cart, data, {}, headers)
    .then(async (resp) => {
      const cartCacheTag = await getCacheTag("carts")
      revalidateTag(cartCacheTag)
      return resp
    })
    .catch(medusaError)
}

/**
 * Bring a card session that is for an amount other than the cart's total up
 * to the total, from the page that shows it: the pay button's "Update
 * payment" (SD-114, SD-115). Two of the backend's own store routes, in this
 * order, because each alone leaves one of the two stale states behind:
 *
 *  1. `POST /store/carts/:id` with nothing to change. Medusa's update ends in
 *     its refresh of the cart's payment collection: when the collection's
 *     amount is not the cart's total, the collection takes the total and
 *     every session on it is deleted (its intent cancelled at Stripe).
 *  2. The card session opened again, as `initiatePaymentSession` opens it.
 *     Medusa deletes the collection's sessions and opens one for the
 *     collection's amount, which is now the total. This is what replaces a
 *     session opened for an old total on a collection that was already
 *     right, which (1) leaves alone.
 *
 * `backend/integration-tests/http/cart-payment-refresh.spec.ts` makes exactly
 * these two calls on Postgres, in both states, and then completes the cart.
 *
 * The cart is revalidated once both have gone through. When either fails this
 * throws and the page is left as it was: the pay button stays disabled under
 * its notice, the buyer is told to try again, and a second try finishes the
 * job ((1) changes nothing once the collection is right).
 */
export async function refreshCardPaymentSession(
  cart: HttpTypes.StoreCart,
  data: {
    provider_id: string
    /** As for `initiatePaymentSession`: set only for an approved subscription cart. */
    data?: Record<string, unknown>
  }
) {
  const headers = {
    ...(await getAuthHeaders()),
  }

  await sdk.store.cart.update(cart.id, {}, {}, headers).catch(medusaError)
  const resp = await sdk.store.payment
    .initiatePaymentSession(cart, data, {}, headers)
    .catch(medusaError)

  const cartCacheTag = await getCacheTag("carts")
  revalidateTag(cartCacheTag)
  return resp
}

export async function applyPromotions(codes: string[]) {
  const cartId = await getCartId()

  if (!cartId) {
    throw new Error("No existing cart found")
  }

  const headers = {
    ...(await getAuthHeaders()),
  }

  return sdk.store.cart
    .update(cartId, { promo_codes: codes }, {}, headers)
    .then(async ({ cart }) => {
      const cartCacheTag = await getCacheTag("carts")
      revalidateTag(cartCacheTag)
      const applied = cart.promotions?.some(
        (promotion: HttpTypes.StoreCartPromotion) =>
          promotion.code ? codes.includes(promotion.code) : false
      )
      return applied
    })
    .catch(medusaError)
}

/** What `addPromotionCode` hands the cart page. */
export type AddPromotionCodeResult = {
  /** The new code is on the cart. */
  applied: boolean
  /** Codes the cart had before and still has. */
  kept: string[]
  /** Codes the cart had before and no longer has: they took nothing off the cart as it is now. */
  removed: string[]
}

/**
 * Adds one promotion code to the cart, keeping the codes it already has.
 *
 * `POST /store/carts/:id` with `promo_codes` replaces the cart's codes with
 * the list sent (Medusa's `updateCartPromotionsWorkflow`, REPLACE), and the
 * promotion field used to send the new code alone, so entering a second code
 * silently removed the first. The codes the buyer entered before are now sent
 * with it. They are read from the cart here, not taken from the page, so a
 * page drawn before another code was added cannot drop that code. Automatic
 * promotions are not sent: Medusa applies them whatever the list says.
 *
 * Medusa keeps a code only when it takes something off the cart as it is, so
 * the new code may not be on the cart afterwards (`applied`), and an earlier
 * one may be gone too (`removed`). A code the backend does not know is
 * refused, and this throws.
 */
export async function addPromotionCode(code: string): Promise<AddPromotionCodeResult> {
  const cart = await retrieveCart()

  if (!cart) {
    throw new Error("No existing cart found")
  }

  const headers = {
    ...(await getAuthHeaders()),
  }

  const entered = code.trim()
  const existing = (cart.promotions ?? [])
    .filter((promotion) => !!promotion.code && !promotion.is_automatic)
    .map((promotion) => promotion.code as string)
  const codes = [...new Set([...existing, entered])]

  return sdk.store.cart
    .update(cart.id, { promo_codes: codes }, {}, headers)
    .then(async ({ cart: updated }) => {
      const cartCacheTag = await getCacheTag("carts")
      revalidateTag(cartCacheTag)
      const now = new Set(
        (updated.promotions ?? []).map((promotion: HttpTypes.StoreCartPromotion) => promotion.code)
      )
      return {
        applied: now.has(entered),
        kept: existing.filter((kept) => kept !== entered && now.has(kept)),
        removed: existing.filter((kept) => kept !== entered && !now.has(kept)),
      }
    })
    .catch(medusaError)
}

export async function removeShippingMethod(shippingMethodId: string) {
  const cartId = await getCartId()

  if (!cartId) {
    throw new Error("No existing cart found")
  }

  const headers = {
    ...(await getAuthHeaders()),
  }

  return medusaFetch(`/store/carts/${cartId}/shipping-methods`, {
    method: "DELETE",
    body: { shipping_method_ids: [shippingMethodId] },
    headers,
  })
    .then(async () => {
      const cartCacheTag = await getCacheTag("carts")
      revalidateTag(cartCacheTag)
    })
    .catch(medusaError)
}

export async function deletePromotionCode(promoId: string) {
  const cartId = await getCartId()

  if (!cartId) {
    throw new Error("No existing cart found")
  }
  const headers = {
    ...(await getAuthHeaders()),
  }

  return medusaFetch(`/store/carts/${cartId}/promotions`, {
    method: "DELETE",
    body: { promo_codes: [promoId] },
    headers,
  })
    .then(async () => {
      const cartCacheTag = await getCacheTag("carts")
      revalidateTag(cartCacheTag)
    })
    .catch(medusaError)
}

type AddressFormInput = {
  shipping_address: {
    first_name: FormDataEntryValue | null
    last_name: FormDataEntryValue | null
    address_1: FormDataEntryValue | null
    company: FormDataEntryValue | null
    postal_code: FormDataEntryValue | null
    city: FormDataEntryValue | null
    country_code: FormDataEntryValue | null
    province: FormDataEntryValue | null
    phone: FormDataEntryValue | null
  }
  email: FormDataEntryValue | null
}

const toFormString = (value: FormDataEntryValue | null): string =>
  typeof value === "string" ? value : ""

const mapAddressFormData = (formData: FormData): AddressFormInput => ({
  shipping_address: {
    first_name: formData.get("shipping_address.first_name"),
    last_name: formData.get("shipping_address.last_name"),
    address_1: formData.get("shipping_address.address_1"),
    company: formData.get("shipping_address.company"),
    postal_code: formData.get("shipping_address.postal_code"),
    city: formData.get("shipping_address.city"),
    country_code: formData.get("shipping_address.country_code"),
    province: formData.get("shipping_address.province"),
    phone: formData.get("shipping_address.phone"),
  },
  email: formData.get("email"),
})

export async function setAddresses(
  currentState: unknown,
  formInput: FormData | AddressFormInput
) {
  try {
    if (!formInput) {
      throw new Error("No form data found when setting addresses")
    }
    const cartId = await getCartId()
    if (!cartId) {
      throw new Error("No existing cart found when setting addresses")
    }

    const normalizedInput =
      formInput instanceof FormData ? mapAddressFormData(formInput) : formInput

    // FormData entries are `FormDataEntryValue | null` (string | File | null);
    // the address form only carries text inputs, so coerce to plain strings to
    // satisfy the `StoreUpdateCart` address shape without an `as any` escape.
    const address: NonNullable<HttpTypes.StoreUpdateCart["shipping_address"]> = {
      first_name: toFormString(normalizedInput.shipping_address.first_name),
      last_name: toFormString(normalizedInput.shipping_address.last_name),
      address_1: toFormString(normalizedInput.shipping_address.address_1),
      address_2: "",
      company: toFormString(normalizedInput.shipping_address.company),
      postal_code: toFormString(normalizedInput.shipping_address.postal_code),
      city: toFormString(normalizedInput.shipping_address.city),
      country_code: toFormString(normalizedInput.shipping_address.country_code),
      province: toFormString(normalizedInput.shipping_address.province),
      phone: toFormString(normalizedInput.shipping_address.phone),
    }

    // const sameAsBilling = formData.get("same_as_billing")
    // if (sameAsBilling !== "on") billing would be mapped separately.
    const data: HttpTypes.StoreUpdateCart = {
      shipping_address: address,
      billing_address: address,
      email: toFormString(normalizedInput.email),
    }

    await updateCart(data)
    await revalidatePath("/cart")
  } catch (e) {
    return e instanceof Error ? e.message : "Failed to set addresses"
  }
}

/**
 * Places an order for a cart. If no cart ID is provided, it will use the cart ID from the cookies.
 *
 * What the main checkout answers (lib/helpers/cart-completion.ts):
 * - an order set: the order is placed. The cart is forgotten and the buyer
 *   is sent to the confirmation page.
 * - 409 `cart_already_completed`: the cart was already an order, placed on
 *   another path. It is forgotten too, and the buyer is sent to that order
 *   when the answer names it (`order_id`); otherwise the message is returned,
 *   in guest wording for a buyer who is not signed in.
 * - anything else (409 `cart_completion_incomplete`,
 *   `cart_completion_check_failed`, a guard's 400): nothing was placed. The
 *   response is returned for the button to show its message, and the cart is
 *   kept so that the buyer can try again.
 *
 * The cart's cache tag is revalidated on every answer, so the page this was
 * called from comes back rendered again with the answer. When the refusal
 * deleted the cart's payment sessions (409 `cart_seller_inactive`,
 * `cart_payment_amount_mismatch`) that page has none, and the button that
 * called this is unmounted: it keeps the message outside its own state
 * (lib/helpers/place-order-refusal.ts).
 * @param cartId - optional - The ID of the cart to place an order for.
 * @returns The completion response when the buyer is not sent anywhere.
 */
export async function placeOrder(cartId?: string) {
  const id = cartId || (await getCartId())

  if (!id) {
    throw new Error("No existing cart found when placing an order")
  }

  const headers = {
    ...(await getAuthHeaders()),
  }

  const res = await fetchQuery(`/store/carts/${id}/complete`, {
    method: "POST",
    headers,
  })

  const cartCacheTag = await getCacheTag("carts")
  revalidateTag(cartCacheTag)

  if (res?.data?.order_set) {
    revalidatePath("/user/reviews")
    revalidatePath("/user/orders")
    await forgetCart(id)
    return redirect(orderConfirmationPath(res.data.order_set.orders[0].id))
  }

  if (res?.error?.code === CART_ALREADY_COMPLETED) {
    revalidatePath("/user/orders")
    await forgetCart(id)
    if (res.error.orderId) {
      return redirect(orderConfirmationPath(res.error.orderId))
    }
    if (!("Authorization" in headers)) {
      return { ...res, error: { ...res.error, message: ALREADY_PLACED_GUEST_MESSAGE } }
    }
  }

  return res
}

/**
 * Places an order for a cart that contains ticket line items. Completion goes
 * through the backend's `/store/carts/:id/complete-tickets` route (NOT the
 * default `/complete`): it completes the cart AND validates seat selections +
 * records ticket purchases atomically, responding `{ type: "order", order }`.
 * @param cartId - optional - The ID of the cart to place an order for.
 * @returns The completion response when no order was created (e.g. a seat
 * validation failure), mirroring `placeOrder`.
 */
export async function placeTicketOrder(cartId?: string) {
  const id = cartId || (await getCartId())

  if (!id) {
    throw new Error("No existing cart found when placing an order")
  }

  const headers = {
    ...(await getAuthHeaders()),
  }

  const res = await fetchQuery(`/store/carts/${id}/complete-tickets`, {
    method: "POST",
    headers,
  })

  const cartCacheTag = await getCacheTag("carts")
  revalidateTag(cartCacheTag)

  if (res?.data?.order?.id) {
    revalidatePath("/user/reviews")
    revalidatePath("/user/orders")
    await forgetCart(id)
    return redirect(orderConfirmationPath(res.data.order.id))
  }

  return res
}

/**
 * Updates the countrycode param and revalidates the regions cache
 * @param regionId
 * @param countryCode
 */
export async function updateRegion(countryCode: string, currentPath: string) {
  const cartId = await getCartId()
  const region = await getRegion(countryCode)

  if (!region) {
    throw new Error(`Region not found for country code: ${countryCode}`)
  }

  if (cartId) {
    await updateCart({ region_id: region.id })
    const cartCacheTag = await getCacheTag("carts")
    revalidateTag(cartCacheTag)
  }

  const regionCacheTag = await getCacheTag("regions")
  revalidateTag(regionCacheTag)

  const productsCacheTag = await getCacheTag("products")
  revalidateTag(productsCacheTag)

  redirect(`/${countryCode}${currentPath}`)
}

/**
 * Updates the region and returns removed items for notification
 * This is a wrapper around updateRegion that doesn't redirect
 * Uses error-driven approach: tries to update, catches price errors, removes problem items, retries
 * @param countryCode - The country code to update to
 * @param currentPath - The current path for redirect
 * @returns Array of removed item names and new path
 */
export async function updateRegionWithValidation(
  countryCode: string,
  currentPath: string
): Promise<{ removedItems: string[]; newPath: string }> {
  const cartId = await getCartId()
  const region = await getRegion(countryCode)

  if (!region) {
    throw new Error(`Region not found for country code: ${countryCode}`)
  }

  let removedItems: string[] = []

  if (cartId) {
    const headers = {
      ...(await getAuthHeaders()),
    }

    try {
      await updateCart({ region_id: region.id })
    } catch (error) {
      const message = error instanceof Error ? error.message : ""
      // Check if error is about variants not having prices
      if (!message.includes("do not have a price")) {
        // Re-throw if it's a different error
        throw error
      }

      // Parse variant IDs from error message
      const problematicVariantIds = parseVariantIdsFromError(message)

      // Early return if no variant IDs found
      if (!problematicVariantIds.length) {
        throw new Error("Failed to parse variant IDs from error")
      }

      // Fetch cart with minimal fields to get items
      try {
        const { cart } = await medusaFetch<HttpTypes.StoreCartResponse>(
          `/store/carts/${cartId}`,
          {
            method: "GET",
            query: {
              fields: "*items",
            },
            headers,
            cache: "no-cache",
          }
        )

        // Iterate over problematic variants and remove corresponding items
        for (const variantId of problematicVariantIds) {
          const item = cart?.items?.find(
            (item) => item.variant_id === variantId
          )
          if (item) {
            try {
              await sdk.store.cart.deleteLineItem(cart.id, item.id, {}, headers)
              removedItems.push(item.product_title || "Unknown product")
            } catch (deleteError) {
              // Silent failure - item removal failed but continue
            }
          }
        }

        // Retry region update after removing problematic items
        if (removedItems.length > 0) {
          await updateCart({ region_id: region.id })
        }
      } catch (fetchError) {
        throw new Error("Failed to handle incompatible cart items")
      }
    }

    // Revalidate caches
    const cartCacheTag = await getCacheTag("carts")
    revalidateTag(cartCacheTag)
  }

  const regionCacheTag = await getCacheTag("regions")
  revalidateTag(regionCacheTag)

  const productsCacheTag = await getCacheTag("products")
  revalidateTag(productsCacheTag)

  return {
    removedItems,
    newPath: `/${countryCode}${currentPath}`,
  }
}

export async function listCartOptions() {
  const cartId = await getCartId()
  const headers = {
    ...(await getAuthHeaders()),
  }
  const next = {
    ...(await getCacheOptions("shippingOptions")),
  }

  return await medusaFetch<{
    shipping_options: HttpTypes.StoreCartShippingOption[]
  }>("/store/shipping-options", {
    query: { cart_id: cartId },
    next,
    headers,
    cache: "force-cache",
  })
}
