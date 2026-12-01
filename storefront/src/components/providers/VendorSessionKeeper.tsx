"use client"

import { useEffect } from "react"
import { refreshSellerSession } from "@/lib/data/vendor-auth"
import { withSessionLock } from "@/lib/helpers/session-lock"

/**
 * Renews the seller token when it is close to expiring.
 *
 * This lives in a client component for a concrete reason: Next.js seals
 * cookies during a Server Component render, so the refresh cannot happen
 * where the session is read. Invoking the server action from the client
 * puts the request store in the 'action' phase, where the cookie write is
 * allowed. Without this, a vendor's session would simply die after a day
 * — the worst possible failure for a "tap the push, ship the order" flow.
 *
 * Safe to mount unconditionally: with no session, or a token that is not
 * near expiry, the action is a no-op.
 *
 * With the member portal's flag on, the refresh is made under the cross-tab
 * session lock, which the sign-out buttons take too
 * (lib/helpers/session-lock.ts). With the flag off that is a plain call.
 *
 * It renews whatever seller cookie the device holds, whoever's it is. Mount
 * it under `/user` only when that session is the member's own (`same_login`).
 */
export const VendorSessionKeeper = () => {
  useEffect(() => {
    void withSessionLock(() => refreshSellerSession(), "skip")
  }, [])

  return null
}
