import "server-only"

import { readTokenClaims, sameLogin } from "../helpers/seller-token"
import { logger } from "../logger"
import { backendRequest } from "./backend-request"
import {
  getAuthToken,
  getSellerToken,
  removeAuthToken,
  removePortalSince,
  removeSellerAuthToken,
  removeSellerSince,
} from "./cookies"

/**
 * What ends on this device when the member's customer session ends: by
 * sign-out, by account deletion, or because the backend answered a portal
 * call with 401.
 *
 * Besides the customer token itself, that is the record of when the session
 * started (`_fbm_portal_since`) and a seller session of the SAME login
 * (owner's answer 5): otherwise a shared device keeps an orders inbox, with
 * buyers' addresses, after its member's session is over. A seller session of
 * another login is not this member's to end and is left exactly as it is.
 *
 * "Same login" is the two tokens' `auth_identity_id`, read without verifying
 * either. That is enough here: all it decides is whether this device drops a
 * cookie.
 *
 * NOT a `"use server"` module: nothing here is the browser's to call. The
 * callers are behind the portal flag (`signout` and `deleteCustomerAccount`
 * in customer.ts, and lib/data/portal.ts on a 401), and with the flag off
 * none of this runs.
 */

/**
 * A device push token as `DELETE /v1/seller/push-tokens` accepts one: 16 to
 * 4096 characters (its `unregisterSchema`). Anything else is no token.
 */
const isDevicePushToken = (value: unknown): value is string =>
  typeof value === "string" && value.length >= 16 && value.length <= 4096

/** The push service is told, not waited on: three seconds, then the sign-out goes on without it. */
export const PUSH_DETACH_TIMEOUT_MS = 3_000

export type EndedSellerSession = {
  /**
   * Stop this device receiving the ended seller session's order pushes, with
   * that session's own token.
   *
   * Only this device, and only when its push token was given. With none,
   * nothing is detached: the vendor surface's own sign-out detaches every
   * device of the store when it has no token, and doing that because one
   * member signed out of the shopper portal on the web would silence the
   * whole store's order alerts. A native app passes its token.
   *
   * Called after every cookie is cleared. It waits a bounded time and never
   * throws: whatever the push service says, the member is signed out.
   */
  detachDevice(pushToken: string | undefined): Promise<void>
}

/**
 * Clear the portal's side sessions: `_fbm_portal_since`, and a seller
 * session of the same login with its since-cookie. Leaves `_medusa_jwt` to
 * the caller, and must run before the caller removes it, because the customer
 * token is what says whose seller session this is.
 *
 * Returns the ended seller session, for its pushes to be detached, or null
 * when no seller session was ended.
 */
export async function endPortalSideSessions(): Promise<EndedSellerSession | null> {
  const sellerToken = await getSellerToken()
  const ended =
    sellerToken && sameLogin(readTokenClaims(await getAuthToken()), readTokenClaims(sellerToken))
      ? sellerToken
      : null

  await removePortalSince()
  if (!ended) return null

  await removeSellerAuthToken()
  await removeSellerSince()

  return {
    async detachDevice(pushToken) {
      if (!isDevicePushToken(pushToken)) return
      // The ended seller session's own token, for its own seller: it is not
      // the customer's bearer and is sent with nothing of the customer's.
      const answer = await backendRequest("/v1/seller/push-tokens", {
        method: "DELETE",
        bearer: ended,
        body: { token: pushToken },
        timeoutMs: PUSH_DETACH_TIMEOUT_MS,
      })
      if (answer.status !== 200) {
        logger.warn("[portal] this device's seller pushes were not detached", {
          status: answer.status,
        })
      }
    },
  }
}

/**
 * The backend says the customer session is over (a portal 401): drop it, and
 * with it everything `endPortalSideSessions` clears. Without the seller half,
 * the seller session would outlive the customer session it was opened from,
 * and a later sign-out, with no customer token left to compare, could no
 * longer tell whose it was.
 *
 * Nothing is detached: there is no device token here, and this is not a
 * sign-out the member asked for.
 */
export async function dropPortalSessions(): Promise<void> {
  await endPortalSideSessions()
  await removeAuthToken()
}
