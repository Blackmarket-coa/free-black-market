"use client"

import { useTransition } from "react"
import { useRouter } from "next/navigation"
import { sellerLogout } from "@/lib/data/vendor-auth"
import { signOutPushToken, withSessionLock } from "@/lib/helpers/session-lock"
import { PortalNotice } from "./PortalNotice"

/**
 * "Sign that account out": a seller session of ANOTHER login is on this
 * device (left by `/vendor` on a shared device, say). The portal ignores it
 * for everything (contract §9) and will not open this member's own stall
 * tools over it; this ends it, with its own token, through the vendor
 * surface's own sign-out (`sellerLogout`). The member's shopper session is
 * untouched.
 *
 * Under the cross-tab session lock, like every sign-out, with this device's
 * push token. On the web there is no device token, and `sellerLogout` with
 * none detaches every device of that account's store from its order pushes,
 * as the vendor surface's own sign-out always has: whether a member's tidy-up
 * should do that to another account is the owner's call (recorded as open).
 */
export const SellerSessionSignOut = () => {
  const router = useRouter()
  const [pending, startTransition] = useTransition()

  const signThatAccountOut = () => {
    startTransition(async () => {
      await withSessionLock(async () => sellerLogout(signOutPushToken()))
      router.refresh()
    })
  }

  return (
    <PortalNotice tone="info" testId="other-seller-session">
      <p>
        Another vendor account is signed in on this device. Your portal leaves it alone, and your own stall
        tools open only once it is signed out.
      </p>
      <button
        type="button"
        onClick={signThatAccountOut}
        disabled={pending}
        aria-busy={pending || undefined}
        className="label-md underline mt-2 disabled:opacity-50"
        data-testid="sign-out-other-seller"
      >
        {pending ? "Signing that account out…" : "Sign that account out"}
      </button>
    </PortalNotice>
  )
}
