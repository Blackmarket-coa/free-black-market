"use client"

import { useState, useTransition } from "react"
import { unstable_rethrow } from "next/navigation"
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
 * caller as a rejection: that is passed on (`unstable_rethrow`) for Next's
 * router to follow. Any other failure (the action could not be reached) is
 * caught and said: the member is still signed in. Uncaught, it replaced the
 * page with the error page, every cookie still set (measured in review).
 */
export const PortalSignOutButton = ({ className, label = "Sign out" }: { className?: string; label?: string }) => {
  const [pending, startTransition] = useTransition()
  const [failed, setFailed] = useState(false)

  const signOut = () => {
    setFailed(false)
    startTransition(async () => {
      try {
        await withSessionLock(async () => signout(signOutPushToken()))
      } catch (error) {
        unstable_rethrow(error)
        setFailed(true)
      }
    })
  }

  return (
    <>
      <button
        type="button"
        onClick={signOut}
        disabled={pending}
        aria-busy={pending || undefined}
        data-testid="portal-sign-out"
        className={cn("label-md uppercase px-4 py-3 my-3 md:my-0 w-full text-left disabled:opacity-50", className)}
      >
        {pending ? "Signing out…" : label}
      </button>
      {failed ? (
        <p role="alert" className="label-sm text-negative px-4" data-testid="portal-sign-out-failed">
          You&apos;re still signed in: we couldn&apos;t reach the server. Try again in a moment.
        </p>
      ) : null}
    </>
  )
}
