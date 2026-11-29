"use client"

import { useTransition } from "react"
import { signout } from "@/lib/data/customer"
import { signOutPushToken, withSessionLock } from "@/lib/helpers/session-lock"
import { cn } from "@/lib/utils"

/**
 * The member portal's sign-out (portal flag on only; with it off `/user`
 * keeps `LogoutButton`, unchanged).
 *
 * Under the cross-tab session lock, so a session refresh on its way in
 * another tab lands before this is sent (lib/helpers/session-lock.ts), and
 * with this device's push token, so a seller session of the same login that
 * ends with this one stops sending this device its order pushes. Waiting for
 * the lock can take up to five seconds, and `signout` itself up to three for
 * the push service, so the button says it is working and takes no second
 * press meanwhile.
 *
 * `signout` redirects home when it is done, which Next delivers to the
 * caller as a rejection; the lock passes it on unchanged and the transition
 * hands it to Next's router.
 */
export const PortalSignOutButton = ({ className }: { className?: string }) => {
  const [pending, startTransition] = useTransition()

  const signOut = () => {
    startTransition(async () => {
      await withSessionLock(async () => signout(signOutPushToken()))
    })
  }

  return (
    <button
      type="button"
      onClick={signOut}
      disabled={pending}
      aria-busy={pending || undefined}
      data-testid="portal-sign-out"
      className={cn("label-md uppercase px-4 py-3 my-3 md:my-0 w-full text-left disabled:opacity-50", className)}
    >
      {pending ? "Signing out…" : "Sign out"}
    </button>
  )
}
