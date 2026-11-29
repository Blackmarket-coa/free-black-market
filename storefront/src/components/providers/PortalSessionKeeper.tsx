"use client"

import { useEffect } from "react"
import { refreshCustomerSession } from "@/lib/data/session"

/**
 * Renews the member's customer token when it is close to expiring, up to the
 * session's seven-day cap (lib/data/session.ts).
 *
 * A client component for the reason `VendorSessionKeeper` is one: Next.js
 * seals cookies during a Server Component render, so the refresh cannot
 * happen where the session is read. Calling the server action from the
 * client puts the request in the phase where a cookie may be written.
 *
 * Mount it in the `/user` layout only, and only with the portal flag on.
 * Each refresh is a `POST /auth/*`, which draws on the one sign-in limit all
 * visitors share (SD-58), so it does not belong in a layout every page
 * renders. Mounted with the flag off, or with no session, or with a token
 * that is not near expiry, the action answers without calling the backend.
 *
 * It renews the customer session only. A seller session the member opened
 * with "Open stall tools" ends at its own token's expiry unless the vendor
 * surface's keeper is mounted too.
 */
export const PortalSessionKeeper = () => {
  useEffect(() => {
    // The answer is not used: a session that was not refreshed simply ends
    // when its token does.
    refreshCustomerSession().catch(() => {})
  }, [])

  return null
}
