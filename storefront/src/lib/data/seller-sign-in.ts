import "server-only"

import {
  readTokenClaims,
  sameLogin,
  type TokenClaims,
} from "../helpers/seller-token"
import { backendRequest, tokenFromAnswer } from "./backend-request"

/**
 * A seller sign-in with the member's password, on behalf of the login the
 * customer session belongs to. Shared by the portal's two seller flows:
 * "Open stall tools" (`stepUpSellerSession`, lib/data/seller-step-up.ts,
 * which keeps the token) and "Open your stall" (`applyToSell`,
 * lib/data/portal.ts, which files one application with it and lets it go).
 *
 * NOT a `"use server"` module, and it must never become one: this function
 * returns a token, and every export of a `"use server"` module is callable
 * from the browser with its return value sent there. It reads no cookie: the
 * caller says which login the sign-in must be for.
 *
 * The token is handed on only when the backend answered it and it names the
 * same login as the customer token (`auth_identity_id`). A token for any
 * other login is dropped here, so no caller can store or send it. There is no
 * exchange of one token for another anywhere: the member proves the password
 * again, and the backend decides what that login may do as a seller.
 */

export type SellerSignIn =
  | { ok: true; token: string; claims: TokenClaims }
  | {
      ok: false
      reason:
        /** 401: the password is not this login's. */
        | "wrong_password"
        /** 429: the sign-in limit every visitor shares is spent (SD-58). */
        | "rate_limited"
        | "unavailable"
        /** The backend answered a token for another login. */
        | "different_login"
      retryAfterSeconds: number | null
    }

export async function signInSellerForLogin(input: {
  /** The login's own email-and-password address, from the portal context. */
  email: string
  password: string
  /** The customer token's claims: the login this sign-in must be for. */
  customer: TokenClaims
}): Promise<SellerSignIn> {
  const refused = (reason: Exclude<SellerSignIn, { ok: true }>["reason"], retryAfterSeconds: number | null = null) => ({
    ok: false as const,
    reason,
    retryAfterSeconds,
  })

  const answer = await backendRequest("/auth/seller/emailpass", {
    method: "POST",
    body: { email: input.email, password: input.password },
  })
  if (answer.status === 401) return refused("wrong_password")
  if (answer.status === 429) return refused("rate_limited", answer.retryAfter)
  if (answer.status !== 200) return refused("unavailable")

  const token = tokenFromAnswer(answer.body)
  const claims = readTokenClaims(token)
  if (!token || !claims || claims.actor_type !== "seller") return refused("unavailable")
  if (!sameLogin(input.customer, claims)) return refused("different_login")

  return { ok: true, token, claims }
}
