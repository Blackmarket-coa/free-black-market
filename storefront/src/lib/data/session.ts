"use server"

import { phase1ModuleFlags } from "../feature-flags"
import { logger } from "../logger"
import {
  acceptRefreshedToken,
  decideRefresh,
  sellerSessionState,
  type RefreshRefusal,
  type RefreshedTokenRefusal,
  type SellerSessionState,
} from "../helpers/seller-token"
import { backendRequest, tokenFromAnswer } from "./backend-request"
import {
  getAuthToken,
  getPortalSince,
  getSellerToken,
  setAuthToken,
} from "./cookies"

/**
 * The member portal's customer session
 * (docs/UNIFIED_MEMBER_PORTAL_R1_PLAN.md §3, owner's answer 5).
 *
 * Medusa issues customer tokens for one day and nothing renewed them, so a
 * member was signed out a day after signing in whatever the cookie's own
 * seven days said. `refreshCustomerSession` renews the token in its last six
 * hours, until seven days after the sign-in that started the session
 * (`_fbm_portal_since`, lib/data/cookies.ts), and then stops.
 *
 * That seven days is a rule this keeper follows, not a limit on the session:
 * the since-cookie is unsigned, and the backend renews any valid token
 * whoever asks (lib/helpers/seller-token.ts says what it is and is not).
 *
 * Behind the storefront's `unifiedPortal` flag: off, it reads no cookie and
 * calls nothing.
 *
 * Like `refreshSellerSession`, it writes a cookie, so it only ever runs as a
 * server action called from the client (`PortalSessionKeeper`), never during
 * a Server Component render, where cookies are sealed.
 *
 * A refresh that is still on its way when the member signs out in another
 * tab would put the cookie back when it lands. `PortalSessionKeeper` and the
 * sign-out buttons take one cross-tab lock to keep the two apart
 * (lib/helpers/session-lock.ts), which narrows that and does not close it.
 *
 * It is called from the `/user` layout only, on purpose: every refresh is a
 * `POST /auth/*`, which draws on the one sign-in limit all visitors share
 * (20 a minute for the storefront server's address, SD-58).
 */

export type CustomerSessionRefresh =
  | { refreshed: true }
  | {
      refreshed: false
      reason:
        | "flag_off"
        /** Nothing was asked of the backend (`decideRefresh`). */
        | RefreshRefusal
        /** The backend answered 401: the token is no longer good. */
        | "refused"
        /** The shared sign-in limit is spent (429). */
        | "rate_limited"
        | "unavailable"
        /** The backend answered a token that must not be stored (`acceptRefreshedToken`). */
        | RefreshedTokenRefusal
    }

/**
 * Renew the customer token when it is close to expiring and the session
 * began less than seven days ago. Never signs anyone out: when it does not
 * refresh, the current token is left as it is, to end at its own `exp`.
 *
 * A new token is stored only after it has come back from the backend and
 * names the same login and a customer, and ends by sign-in plus seven days.
 */
export async function refreshCustomerSession(): Promise<CustomerSessionRefresh> {
  if (!phase1ModuleFlags.unifiedPortal) {
    return { refreshed: false, reason: "flag_off" }
  }

  const now = Date.now()
  const token = await getAuthToken()
  const decision = decideRefresh({
    token,
    since: await getPortalSince(),
    actorType: "customer",
    now,
  })
  if (!decision.refresh) return { refreshed: false, reason: decision.reason }

  // The customer token and nothing else: this request renews that session.
  const answer = await backendRequest("/auth/token/refresh", {
    method: "POST",
    bearer: token,
  })
  if (answer.status !== 200) {
    logger.warn("[session] customer token refresh failed", { status: answer.status })
    return {
      refreshed: false,
      reason:
        answer.status === 401
          ? "refused"
          : answer.status === 429
            ? "rate_limited"
            : "unavailable",
    }
  }

  const refreshed = tokenFromAnswer(answer.body)
  const verdict = acceptRefreshedToken({
    current: token,
    refreshed,
    actorType: "customer",
    renewUntil: decision.renew_until,
    now,
  })
  if (!verdict.accept || !refreshed) {
    const reason = verdict.accept ? "unreadable" : verdict.reason
    logger.warn("[session] refreshed customer token not stored", { reason })
    return { refreshed: false, reason }
  }

  await setAuthToken(refreshed)
  return { refreshed: true }
}

/**
 * The seller cookie on this device, as the portal sees it: `none`,
 * `same_login` (a live seller session of the login the customer token names)
 * or `other_login` (anyone else's, which the portal ignores and offers to
 * sign out). The capability resolver's input (lib/portal/capabilities.ts).
 *
 * Read-only, so it is safe in a Server Component render. Decided from the
 * two tokens' unverified claims: it settles only whether the storefront will
 * send the seller token for this member, and the backend verifies it when it
 * is sent (lib/helpers/seller-token.ts).
 */
export async function retrieveSellerSessionState(): Promise<SellerSessionState> {
  return sellerSessionState(await getAuthToken(), await getSellerToken(), Date.now())
}
