"use server"

import { revalidatePath } from "next/cache"
import { medusaFetch } from "../config"
import { phase1ModuleFlags } from "../feature-flags"
import { logger } from "../logger"
import {
  getSellerAuthHeaders,
  getSellerSince,
  getSellerToken,
  removeSellerAuthToken,
  removeSellerSince,
  setSellerAuthToken,
} from "./cookies"
import {
  acceptRefreshedToken,
  decideRefresh,
  isTokenExpired,
  readSellerClaims,
  shouldRefreshToken,
} from "../helpers/seller-token"
import { PUSH_DETACH_TIMEOUT_MS } from "./portal-session"
import { startSellerSessionClock } from "./seller-step-up"

/**
 * Seller sign-in for the in-app vendor surface.
 *
 * This is a PARALLEL, opt-in path — it does not change shopper login.
 * `customer.ts#login` still bounces seller emails to the vendor portal
 * with its existing message, because a seller account genuinely has no
 * shopper profile. A vendor reaches this surface deliberately, from the
 * vendor entry points or a push notification.
 *
 * Everything runs server-side on purpose. Two reasons, both load-bearing:
 *   - CORS: the MercurJS plugin fronts `/vendor/*` with its own allowlist
 *     that does not include the storefront origin, so a browser-side call
 *     dies at the preflight. Server-to-server has no preflight.
 *   - Custody: a seller bearer authorizes payout-capable endpoints. It
 *     stays in an httpOnly cookie and never enters page JS.
 */

export type SellerSession = {
  seller_id: string
}

export type SellerLoginResult =
  | { ok: true }
  | { ok: false; error: string }

/** Sign a seller in and store their token in the seller cookie. */
export async function sellerLogin(input: {
  email: string
  password: string
}): Promise<SellerLoginResult> {
  const email = input.email?.trim()
  const password = input.password

  if (!email || !password) {
    return { ok: false, error: "Enter your email and password." }
  }

  try {
    const result = await medusaFetch<string | { token?: string }>(
      "/auth/seller/emailpass",
      {
        method: "POST",
        body: { email, password },
        cache: "no-store",
      }
    )

    // Medusa returns either a bare token string or { token }.
    const token = typeof result === "string" ? result : result?.token
    if (!token) {
      return { ok: false, error: "Sign-in failed. Please try again." }
    }

    const claims = readSellerClaims(token)
    if (!claims?.seller_id) {
      // An authenticated identity with no seller_id is a seller who has
      // not been approved yet (or a shopper email). Do not store it.
      return {
        ok: false,
        error:
          "This account is not an approved vendor yet. Once your application is approved you can sign in here.",
      }
    }

    await setSellerAuthToken(token)
    // When this session started, for the keeper's renewal limit. Written
    // whatever the portal flag says; only the flag-on keeper reads it.
    await startSellerSessionClock(token)
    return { ok: true }
  } catch (error) {
    logger.warn("[vendor-auth] seller sign-in failed", error)
    return { ok: false, error: "Incorrect email or password." }
  }
}

/**
 * Sign the seller out: clear the session, then detach this device from
 * seller pushes so a signed-out phone stops receiving vendor notifications.
 * The shopper session on the same device is untouched.
 *
 * The detach is told, not waited on: it is sent with the ended session's
 * token and given `PUSH_DETACH_TIMEOUT_MS` (three seconds), as the portal's
 * sign-out gives it (lib/data/portal-session.ts). Before, a push service that
 * did not answer held the sign-out, with the seller cookie still set, for as
 * long as the connection stayed open (measured in review: still waiting at
 * eight seconds). The browser receives the cleared cookies only with this
 * action's response, so the bound is what makes the sign-out end; clearing
 * first orders the server's own cookie store the same way.
 *
 * The same with the portal flag on or off: the bound is strictly safer, and
 * the request itself (path, bearer, body) is what it always was.
 */
export async function sellerLogout(pushToken?: string): Promise<void> {
  // The ended session's own bearer, read before it is cleared.
  const headers = await getSellerAuthHeaders()

  await removeSellerAuthToken()
  await removeSellerSince()
  revalidatePath("/", "layout")

  // Always call the detach, with the token when we have one and without it
  // otherwise. The FCM registration event fires once at launch and may not
  // have arrived, so gating this on a client-held token left signed-out
  // phones still receiving that vendor's order pushes. Omitting the token
  // detaches every device for the authenticated seller.
  if (!headers) return
  try {
    await medusaFetch("/v1/seller/push-tokens", {
      method: "DELETE",
      body: pushToken ? { token: pushToken } : {},
      cache: "no-store",
      headers,
      signal: AbortSignal.timeout(PUSH_DETACH_TIMEOUT_MS),
    })
  } catch (error) {
    // Best-effort: never block sign-out on the push detach. A detach that
    // took longer than the bound lands here too.
    logger.warn("[vendor-auth] push detach on logout failed", error)
  }
}

/**
 * Keep an active vendor signed in.
 *
 * Medusa seller tokens last a day and nothing renews them, so without
 * this a vendor who taps an order push on day two lands on a login form.
 *
 * With the portal flag OFF this is exactly what it was before the member
 * portal: any live token in its last six hours is renewed, for as long as the
 * vendor keeps coming back (`refreshSellerSessionAsBefore`).
 *
 * With the portal flag ON the keeper stops renewing seven days after the
 * password sign-in that started the session (`_fbm_seller_since`, written by
 * `sellerLogin` and the portal's step-up), and stores a refreshed token only
 * when it names the same login and a seller and ends by then
 * (`acceptRefreshedToken`). That is a rule this keeper follows, not a limit
 * on the session: the since-cookie is unsigned and the backend renews any
 * valid token (lib/helpers/seller-token.ts says what it is and is not).
 *
 * When the flag is turned on, a seller session with no since-cookie (one
 * that began before `sellerLogin` wrote it, or more than seven days ago, the
 * cookie's own life) is not renewed again: it ends at its current token's
 * expiry, within a day, and the next sign-in starts one that is renewed for
 * seven days. A session that began under the flag-off code less than seven
 * days earlier has its cookie and carries on to sign-in plus seven days.
 *
 * IMPORTANT: this writes a cookie, so it must only ever run in a context
 * Next.js allows that in — a server action invoked from the client, or a
 * route handler. Cookies are sealed during a Server Component render;
 * calling this from a page render would throw. `retrieveSellerSession`
 * below is therefore strictly read-only, and `VendorSessionKeeper`
 * invokes this from the client.
 */
export async function refreshSellerSession(): Promise<{ refreshed: boolean }> {
  if (!phase1ModuleFlags.unifiedPortal) return refreshSellerSessionAsBefore()

  const token = await getSellerToken()
  if (!token) return { refreshed: false }
  const now = Date.now()
  if (isTokenExpired(token, now)) {
    await removeSellerAuthToken()
    await removeSellerSince()
    return { refreshed: false }
  }
  const decision = decideRefresh({
    token,
    since: await getSellerSince(),
    actorType: "seller",
    now,
  })
  if (!decision.refresh) return { refreshed: false }

  try {
    const result = await medusaFetch<string | { token?: string }>(
      "/auth/token/refresh",
      {
        method: "POST",
        cache: "no-store",
        headers: { Authorization: `Bearer ${token}` },
      }
    )
    const refreshed = typeof result === "string" ? result : result?.token
    const verdict = acceptRefreshedToken({
      current: token,
      refreshed,
      actorType: "seller",
      renewUntil: decision.renew_until,
      now,
    })
    if (refreshed && verdict.accept) {
      await setSellerAuthToken(refreshed)
      return { refreshed: true }
    }
    if (!verdict.accept) {
      logger.warn("[vendor-auth] refreshed seller token not stored", {
        reason: verdict.reason,
      })
    }
  } catch (error) {
    // A failed refresh is not a sign-out: the current token stays valid
    // until its own expiry.
    logger.warn("[vendor-auth] seller token refresh failed", error)
  }
  return { refreshed: false }
}

/**
 * The seller keeper as it was before the member portal, kept line for line:
 * what `refreshSellerSession` does with the portal flag off.
 */
async function refreshSellerSessionAsBefore(): Promise<{ refreshed: boolean }> {
  const token = await getSellerToken()
  if (!token) return { refreshed: false }
  if (isTokenExpired(token, Date.now())) {
    await removeSellerAuthToken()
    return { refreshed: false }
  }
  if (!shouldRefreshToken(token, Date.now())) return { refreshed: false }

  try {
    const result = await medusaFetch<string | { token?: string }>(
      "/auth/token/refresh",
      {
        method: "POST",
        cache: "no-store",
        headers: { Authorization: `Bearer ${token}` },
      }
    )
    const refreshed = typeof result === "string" ? result : result?.token
    if (refreshed) {
      await setSellerAuthToken(refreshed)
      return { refreshed: true }
    }
  } catch (error) {
    // A failed refresh is not a sign-out: the current token stays valid
    // until its own expiry.
    logger.warn("[vendor-auth] seller token refresh failed", error)
  }
  return { refreshed: false }
}

/**
 * Current seller session, or null when signed out / expired.
 *
 * READ-ONLY by construction — it is called from Server Component renders,
 * where `cookies().set()` throws. An expired cookie is simply reported as
 * "no session" and left for `refreshSellerSession` (or the next sign-in)
 * to clear; it cannot authorize anything either way, and its own maxAge
 * matches the token lifetime.
 */
export async function retrieveSellerSession(): Promise<SellerSession | null> {
  const token = await getSellerToken()
  if (!token) return null
  if (isTokenExpired(token, Date.now())) return null

  const claims = readSellerClaims(token)
  if (!claims?.seller_id) return null

  return { seller_id: claims.seller_id }
}

/**
 * Register this device for SELLER pushes. Called from the vendor surface
 * once a seller session exists; the buyer-side registration is separate
 * and unaffected.
 */
export async function registerSellerPushToken(input: {
  token: string
  platform: "ios" | "android"
}): Promise<{ ok: boolean }> {
  try {
    const headers = await getSellerAuthHeaders()
    if (!headers) return { ok: false }
    await medusaFetch("/v1/seller/push-tokens", {
      method: "POST",
      body: input,
      cache: "no-store",
      headers,
    })
    return { ok: true }
  } catch (error) {
    logger.warn("[vendor-auth] seller push registration failed", error)
    return { ok: false }
  }
}
