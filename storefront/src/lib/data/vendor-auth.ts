"use server"

import { revalidatePath } from "next/cache"
import { medusaFetch } from "../config"
import { phase1ModuleFlags } from "../feature-flags"
import { logger } from "../logger"
import {
  getAuthToken,
  getSellerAuthHeaders,
  getSellerSince,
  getSellerToken,
  removeSellerAuthToken,
  removeSellerSince,
  setSellerAuthToken,
  setSellerSince,
} from "./cookies"
import {
  acceptRefreshedToken,
  decideRefresh,
  formatSessionSince,
  isTokenExpired,
  readSellerClaims,
  readTokenClaims,
  sellerSessionState,
} from "../helpers/seller-token"
import { signInSellerForLogin } from "./seller-sign-in"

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
    await noteSellerSignIn(token)
    return { ok: true }
  } catch (error) {
    logger.warn("[vendor-auth] seller sign-in failed", error)
    return { ok: false, error: "Incorrect email or password." }
  }
}

/**
 * Start the seller session's clock: the since-cookie the keeper's absolute
 * cap is measured from, written from the token a password has just been
 * answered with. Called only where that has just happened (`sellerLogin`,
 * `sellerStepUp`), never by the keeper. A token that cannot give a start
 * (no `iat`, no login) leaves none, and that session is never refreshed.
 */
async function noteSellerSignIn(token: string): Promise<void> {
  const since = formatSessionSince(token)
  if (since) {
    await setSellerSince(since)
  } else {
    await removeSellerSince()
  }
}

export type SellerStepUpResult =
  | { ok: true }
  | {
      ok: false
      reason:
        /** The storefront's portal flag is off. */
        | "feature_disabled"
        /** No live customer session to step up from. */
        | "signed_out"
        | "invalid_input"
        /** Another login's seller session is on this device; it is signed out first, by its own action. */
        | "other_seller_session"
        | "wrong_password"
        /** The sign-in limit every visitor shares is spent (SD-58). */
        | "rate_limited"
        /** The backend answered a token for another login. Not stored. */
        | "different_login"
        /** The login is not a seller (its token names no actor). Not stored. */
        | "not_a_seller"
        | "unavailable"
      error: string
      retryAfterSeconds?: number
    }

/** Kept apart from the table so that no key naming a credential has a literal beside it (secret scanners read that as one). */
const TYPED_WRONG = "That password is not right."

const STEP_UP_MESSAGES: Record<
  Exclude<SellerStepUpResult, { ok: true }>["reason"],
  string
> = {
  feature_disabled: "Stall tools are not available here yet.",
  signed_out: "Sign in again to open your stall tools.",
  invalid_input: "Enter your password.",
  other_seller_session:
    "Another vendor account is signed in on this device. Sign that account out first.",
  wrong_password: TYPED_WRONG,
  rate_limited: "Too many sign-in attempts just now. Wait a minute and try again.",
  different_login: "That sign-in belongs to a different account, so it was not used.",
  not_a_seller: "This account does not have an approved stall yet.",
  unavailable: "We couldn't open your stall tools just now. Please try again.",
}

/**
 * "Open stall tools": give the signed-in member a seller session for THEIR
 * OWN login, by asking for the password again
 * (docs/contracts/unified-portal-v1.md §10, plan §3).
 *
 * There is no exchange of the customer token for a seller token. The member
 * proves the password, the backend answers a seller token, and it is stored
 * in `_fbm_seller_jwt` only if all of these hold, checked on the token the
 * backend answered, before anything is written:
 *
 *   - it names the same login (`auth_identity_id`) as the customer token on
 *     this device (SD-126: decide from the token before storing it);
 *   - it is a seller token that names an actor. A login that is not a seller
 *     gets a token with none, which is never stored.
 *
 * `email` is the login's own address, which pages get from the portal
 * context through `openStallTools` (lib/data/portal.ts), the action a page
 * should call. Called directly with any other address, the same-login check
 * still decides: a token for another login is dropped.
 *
 * Every call spends one sign-in from the limit all visitors share (SD-58).
 */
export async function sellerStepUp(input: {
  email: string
  password: string
}): Promise<SellerStepUpResult> {
  const refused = (
    reason: Exclude<SellerStepUpResult, { ok: true }>["reason"],
    retryAfterSeconds?: number | null
  ): SellerStepUpResult => ({
    ok: false,
    reason,
    error: STEP_UP_MESSAGES[reason],
    ...(typeof retryAfterSeconds === "number" ? { retryAfterSeconds } : {}),
  })

  if (!phase1ModuleFlags.unifiedPortal) return refused("feature_disabled")

  const now = Date.now()
  const customerToken = await getAuthToken()
  const customer = readTokenClaims(customerToken)
  if (
    !customer ||
    customer.actor_type !== "customer" ||
    !customer.actor_id ||
    !customer.auth_identity_id ||
    (customer.expires_at !== null && now >= customer.expires_at)
  ) {
    return refused("signed_out")
  }

  const typed = (value: unknown): string => (typeof value === "string" ? value : "")
  const email = typed(input?.email).trim()
  const password = typed(input?.password)
  if (!email || !password) return refused("invalid_input")

  // A seller session of ANOTHER login (left by /vendor on a shared device) is
  // not replaced silently: replacing it would leave that vendor's order
  // pushes attached to this device. It is signed out by its own action
  // (`sellerLogout`), which detaches them with its own token.
  if (sellerSessionState(customerToken, await getSellerToken(), now) === "other_login") {
    return refused("other_seller_session")
  }

  const signIn = await signInSellerForLogin({ email, password, customer })
  if (!signIn.ok) return refused(signIn.reason, signIn.retryAfterSeconds)

  if (!signIn.claims.actor_id) return refused("not_a_seller")
  if (signIn.claims.expires_at !== null && now >= signIn.claims.expires_at) {
    return refused("unavailable")
  }

  await setSellerAuthToken(signIn.token)
  await noteSellerSignIn(signIn.token)
  return { ok: true }
}

/**
 * Sign the seller out. Detaches this device from seller pushes first so a
 * signed-out phone stops receiving vendor notifications, then clears the
 * cookie. The shopper session on the same device is untouched.
 */
export async function sellerLogout(pushToken?: string): Promise<void> {
  // Always call the detach, with the token when we have one and without it
  // otherwise. The FCM registration event fires once at launch and may not
  // have arrived, so gating this on a client-held token left signed-out
  // phones still receiving that vendor's order pushes. Omitting the token
  // detaches every device for the authenticated seller.
  try {
    const headers = await getSellerAuthHeaders()
    if (headers) {
      await medusaFetch("/v1/seller/push-tokens", {
        method: "DELETE",
        body: pushToken ? { token: pushToken } : {},
        cache: "no-store",
        headers,
      })
    }
  } catch (error) {
    // Best-effort: never block sign-out on the push detach.
    logger.warn("[vendor-auth] push detach on logout failed", error)
  }

  await removeSellerAuthToken()
  await removeSellerSince()
  revalidatePath("/", "layout")
}

/**
 * Keep an active vendor signed in.
 *
 * Medusa seller tokens last a day and nothing renews them, so without
 * this a vendor who taps an order push on day two lands on a login form.
 *
 * Up to an absolute cap: seven days from the password sign-in that started
 * the session (`_fbm_seller_since`, written by `sellerLogin` and
 * `sellerStepUp`). Until this cap a seller token, which reaches
 * payout-capable routes, could be refreshed forever. The cap does not depend
 * on the portal flag (plan §3 and §10 answer 5: "the same cap for the seller
 * keeper"). With no since-cookie the session's start is unknown and it is
 * not refreshed: a seller session that predates the cap ends at its own
 * token's expiry, and the next sign-in starts a capped one.
 *
 * A refreshed token is stored only when it names the same login and a
 * seller, and ends by the cap (`acceptRefreshedToken`).
 *
 * IMPORTANT: this writes a cookie, so it must only ever run in a context
 * Next.js allows that in — a server action invoked from the client, or a
 * route handler. Cookies are sealed during a Server Component render;
 * calling this from a page render would throw. `retrieveSellerSession`
 * below is therefore strictly read-only, and `VendorSessionKeeper`
 * invokes this from the client.
 */
export async function refreshSellerSession(): Promise<{ refreshed: boolean }> {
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
      capAt: decision.cap_at,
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
