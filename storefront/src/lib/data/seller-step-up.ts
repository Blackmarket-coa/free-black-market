import "server-only"

import { phase1ModuleFlags } from "../feature-flags"
import {
  formatSessionSince,
  readTokenClaims,
  sellerSessionState,
} from "../helpers/seller-token"
import {
  getAuthToken,
  getSellerToken,
  removeSellerSince,
  setSellerAuthToken,
  setSellerSince,
} from "./cookies"
import { signInSellerForLogin } from "./seller-sign-in"

/**
 * "Open stall tools": the seller session a member opens for their own login
 * by typing the password again, and the record of when a seller session
 * started.
 *
 * NOT a `"use server"` module, and it must never become one. Every export of
 * a `"use server"` module is callable from the browser, with its arguments
 * chosen there. `stepUpSellerSession` takes the address to sign in with and
 * does not itself ask the backend whether the login has a store to open
 * tools for, so it is not the browser's to call. The one browser-callable
 * door to a step-up is `openStallTools` (lib/data/portal.ts): it takes the
 * address from the backend's portal context and goes on only when the
 * resolver says the tools are this login's to open.
 */

/**
 * Record when a seller session started: the since-cookie the seller keeper's
 * seven-day renewal limit is measured from, written from the token a
 * password has just been answered with. Called only where that has just
 * happened (`sellerLogin`, `stepUpSellerSession`), never by the keeper. A
 * token that cannot give a start (no `iat`, no login) leaves none.
 *
 * Written whatever the portal flag says, though only the flag-on keeper
 * reads it: a session that starts while the flag is off then has its start
 * on record on the day the flag is turned on.
 */
export async function startSellerSessionClock(token: string): Promise<void> {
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
      retryAfterSeconds?: number
    }

/**
 * Give the signed-in member a seller session for THEIR OWN login, for the
 * password typed again (docs/contracts/unified-portal-v1.md §10, plan §3).
 *
 * The member proves the password, the backend answers a seller token, and it
 * is stored in `_fbm_seller_jwt` only if all of these hold, checked on the
 * token the backend answered, before anything is written:
 *
 *   - it names the same login (`auth_identity_id`) as the customer token on
 *     this device (SD-126: decide from the token before storing it);
 *   - it is a seller token that names an actor. A login that is not a seller
 *     gets a token with none, which is never stored.
 *
 * Whether the login has tools to open at all (a live, active store) is not
 * decided here: the caller has read that from the backend. That is why this
 * is not a server action.
 *
 * Every call spends one sign-in from the limit all visitors share (SD-58).
 */
export async function stepUpSellerSession(input: {
  /** The login's own address, from the portal context. */
  email: string
  password: string
}): Promise<SellerStepUpResult> {
  const refused = (
    reason: Exclude<SellerStepUpResult, { ok: true }>["reason"],
    retryAfterSeconds?: number | null
  ): SellerStepUpResult => ({
    ok: false,
    reason,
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
  await startSellerSessionClock(signIn.token)
  return { ok: true }
}
