import { phase1ModuleFlags } from "../feature-flags"
import { getLastPushToken } from "../native/push-notifications"

/**
 * One cross-tab lock around the two things that write a session cookie from
 * the browser: a keeper's refresh and a sign-out.
 *
 * WHAT IT IS FOR. A refresh that is still on its way when the member signs
 * out in another tab puts the cookie back when it lands: the device stays
 * signed in, for up to a day, after a sign-out that said it worked. That was
 * reproduced on a built app (sign-out answered at 1.3 s, the keeper's refresh
 * at 3.8 s set `_medusa_jwt` again; the same for the seller cookie). With
 * both behind one lock, a sign-out waits for a refresh in flight to land
 * before it is sent, and a refresh that starts during a sign-out waits for
 * it and then finds no session to renew.
 *
 * WHAT IT DOES NOT DO. It narrows that race; it does not close it.
 *
 *   - It works between tabs of one browser profile, through `navigator.locks`.
 *     Another browser, another device, or a copy of the cookie is outside it.
 *   - A form that posts `signout` without JavaScript takes no lock.
 *     `AccountLoadingState` is one.
 *   - Where the browser has no Web Locks API, it is a plain call.
 *   - It gives up waiting after `WAIT_MS` and lets go after `HOLD_MS`, so a
 *     request that never comes back cannot hold a sign-out up or stop every
 *     tab renewing.
 *
 * Only the backend can close it: a sign-out that revokes the session there,
 * so that a token refreshed a moment later is refused. (Writing the cookie
 * only if it still holds the token that was refreshed does not help: a server
 * action sees only its own request's cookies. That was rebuilt and measured
 * in review, with no effect.)
 *
 * Behind the storefront's `unifiedPortal` flag, like the rest of the member
 * portal: with the flag off this is a plain call and the buttons that use it
 * do exactly what they did before.
 */

export const SESSION_LOCK_NAME = "fbm-session"

/** How long to wait for another tab's refresh or sign-out before going on without the lock. */
export const SESSION_LOCK_WAIT_MS = 5_000

/** How long one holder may keep every other tab waiting. */
export const SESSION_LOCK_HOLD_MS = 15_000

type LockManagerLike = {
  request(
    name: string,
    options: { signal?: AbortSignal },
    callback: () => Promise<void>
  ): Promise<unknown>
}

const lockManager = (): LockManagerLike | null => {
  if (!phase1ModuleFlags.unifiedPortal) return null
  const locks =
    typeof navigator === "undefined"
      ? undefined
      : (navigator as unknown as { locks?: LockManagerLike }).locks
  return locks && typeof locks.request === "function" ? locks : null
}

const settled = (promise: Promise<unknown>): Promise<void> =>
  promise.then(
    () => undefined,
    () => undefined
  )

/**
 * Run `action` while holding the session lock, and answer exactly what it
 * answers: its value, or its rejection (a server action that redirects
 * rejects, and that must reach the caller as it does without the lock).
 *
 * `whenBusy` says what to do when the lock cannot be had within
 * `SESSION_LOCK_WAIT_MS`, because another tab holds it:
 *
 * - `"run"` (the default, for a sign-out): go on without it. A sign-out is
 *   never held up by another tab.
 * - `"skip"` (for a keeper): do not run, and answer `undefined`. A refresh
 *   that is not made costs nothing; the next one will be.
 */
export function withSessionLock<T>(action: () => Promise<T>, whenBusy?: "run"): Promise<T>
export function withSessionLock<T>(action: () => Promise<T>, whenBusy: "skip"): Promise<T | undefined>
export async function withSessionLock<T>(
  action: () => Promise<T>,
  whenBusy: "run" | "skip" = "run"
): Promise<T | undefined> {
  const locks = lockManager()
  if (!locks) return action()

  let outcome: Promise<T> | undefined
  let busy = false
  const waiting = new AbortController()
  const giveUp = setTimeout(() => {
    busy = true
    waiting.abort()
  }, SESSION_LOCK_WAIT_MS)

  try {
    await locks.request(SESSION_LOCK_NAME, { signal: waiting.signal }, async () => {
      clearTimeout(giveUp)
      // Started inside a promise, so an action that throws before it returns
      // one is a rejection of `outcome`, not a throw out of this callback:
      // thrown from here it would reject the lock request, `outcome` would be
      // unset, and the fallback below would run the action a second time.
      outcome = Promise.resolve().then(action)
      let release: ReturnType<typeof setTimeout> | undefined
      await Promise.race([
        settled(outcome),
        new Promise<void>((resolve) => {
          release = setTimeout(resolve, SESSION_LOCK_HOLD_MS)
        }),
      ])
      clearTimeout(release)
    })
  } catch {
    // The wait was given up, or the lock manager refused the request. Not
    // the action's own failure: that is carried by `outcome`, returned below.
  } finally {
    clearTimeout(giveUp)
  }

  if (outcome) return outcome
  // The action has not run. Another tab held the lock too long: a keeper
  // skips, a sign-out goes on. A lock manager that failed outright is the
  // same as none: run.
  return busy && whenBusy === "skip" ? undefined : action()
}

/**
 * This device's push token, for `signout` and `deleteCustomerAccount`: with
 * it, ending a seller session of the same login also stops this device
 * receiving that store's order pushes. With none (the web, or a native shell
 * that has not registered yet), nothing is detached.
 *
 * `undefined` with the portal flag off, so the two actions are called with
 * exactly what they were called with before.
 */
export function signOutPushToken(): string | undefined {
  if (!phase1ModuleFlags.unifiedPortal) return undefined
  return getLastPushToken() ?? undefined
}
