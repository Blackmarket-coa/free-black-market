"use client"

import { useEffect } from "react"
import { refreshCustomerSession } from "@/lib/data/session"
import { withSessionLock } from "@/lib/helpers/session-lock"

/**
 * Renews the member's customer token when it is close to expiring, until
 * seven days after the sign-in that started the session, when the keeper
 * stops (lib/data/session.ts; that is the keeper's rule, not a limit on the
 * session).
 *
 * A client component for the reason `VendorSessionKeeper` is one: Next.js
 * seals cookies during a Server Component render, so the refresh cannot
 * happen where the session is read. Calling the server action from the
 * client puts the request in the phase where a cookie may be written.
 *
 * The refresh is made under the cross-tab session lock, which the sign-out
 * buttons take too, so that a refresh on its way does not land after a
 * sign-out in another tab and put the cookie back
 * (lib/helpers/session-lock.ts says what that does and does not cover). When
 * another tab holds the lock, this refresh is simply not made.
 *
 * Mount it in the `/user` layout only, and only with the portal flag on.
 * Each refresh is a `POST /auth/*`, which draws on the one sign-in limit all
 * visitors share (SD-58), so it does not belong in a layout every page
 * renders. Mounted with the flag off, or with no session, or with a token
 * that is not near expiry, the action answers without calling the backend.
 *
 * It runs once, when it mounts, and renews the customer session only.
 */
export const PortalSessionKeeper = () => {
  useEffect(() => {
    // The answer is not used: a session that was not refreshed simply ends
    // when its token does.
    withSessionLock(() => refreshCustomerSession(), "skip").catch(() => {})
  }, [])

  return null
}
