import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

/**
 * `withSessionLock` (lib/helpers/session-lock.ts): one cross-tab lock around
 * a keeper's refresh and a sign-out, so that a refresh on its way does not
 * land after a sign-out in another tab and put the cookie back.
 *
 * It is tested against a stand-in for `navigator.locks` that behaves as the
 * Web Locks API does for one exclusive lock: one holder at a time, the rest
 * queued in order, a queued request cancelled by its signal. Two calls here
 * are two tabs.
 *
 * What it gives is a narrowing, and the cases say where it ends: it gives up
 * waiting after five seconds, lets go after fifteen, and is a plain call
 * where the API is absent or the portal flag is off.
 */
const h = vi.hoisted(() => ({
  flags: { unifiedPortal: true } as Record<string, boolean>,
  lastPushToken: vi.fn<() => string | null>(),
}))

vi.mock("@/lib/feature-flags", () => ({ phase1ModuleFlags: h.flags }))
vi.mock("@/lib/native/push-notifications", () => ({ getLastPushToken: h.lastPushToken }))

import {
  SESSION_LOCK_HOLD_MS,
  SESSION_LOCK_NAME,
  SESSION_LOCK_WAIT_MS,
  signOutPushToken,
  withSessionLock,
} from "../session-lock"

/** One exclusive lock, as `navigator.locks` gives it. */
function fakeLocks() {
  let held = false
  const queue: Array<() => void> = []
  const names: string[] = []
  return {
    names,
    get held() {
      return held
    },
    async request(name: string, options: { signal?: AbortSignal }, callback: () => Promise<void>) {
      names.push(name)
      if (held) {
        await new Promise<void>((resolve, reject) => {
          const grant = () => resolve()
          queue.push(grant)
          options.signal?.addEventListener("abort", () => {
            const at = queue.indexOf(grant)
            if (at !== -1) queue.splice(at, 1)
            reject(Object.assign(new Error("The request was aborted."), { name: "AbortError" }))
          })
        })
      }
      held = true
      try {
        return await callback()
      } finally {
        held = false
        queue.shift()?.()
      }
    },
  }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

/** Let everything already runnable run, without moving the clock. */
const settle = () => vi.advanceTimersByTimeAsync(0)

let locks: ReturnType<typeof fakeLocks>

beforeEach(() => {
  h.flags.unifiedPortal = true
  h.lastPushToken.mockReset()
  locks = fakeLocks()
  vi.stubGlobal("navigator", { locks })
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe("withSessionLock", () => {
  it("runs the action while holding the one session lock, and answers what it answers", async () => {
    let heldDuring: boolean | undefined
    const result = withSessionLock(async () => {
      heldDuring = locks.held
      return "done"
    })

    await expect(result).resolves.toBe("done")
    expect(heldDuring).toBe(true)
    expect(locks.names).toEqual([SESSION_LOCK_NAME])
    expect(SESSION_LOCK_NAME).toBe("fbm-session")
    // Released when the action settled.
    expect(locks.held).toBe(false)
  })

  it("passes on the action's own rejection, the same error, and lets the lock go", async () => {
    // A server action that redirects rejects on the client; that must reach
    // the caller exactly as it does without the lock.
    const redirect = Object.assign(new Error("NEXT_REDIRECT"), { digest: "NEXT_REDIRECT;push;/;307;" })
    const result = withSessionLock(async () => {
      throw redirect
    })

    await expect(result).rejects.toBe(redirect)
    expect(locks.held).toBe(false)
  })

  it.each([
    ["holding the lock", () => {}],
    ["with no lock manager", () => vi.stubGlobal("navigator", {})],
    ["with the portal flag off", () => (h.flags.unifiedPortal = false)],
  ])(
    "an action that throws before it returns a promise runs once, %s, and its error reaches the caller",
    async (_label, arrange) => {
      arrange()
      // Not an async function: it throws synchronously, as a plain function
      // that fails before its first await does. Measured in review: inside the
      // lock this ran twice, once in the lock's callback and again in the
      // fallback that runs an action the lock never got to.
      const refused = new Error("refused before any request")
      const action = vi.fn((): Promise<string> => {
        throw refused
      })

      await expect(withSessionLock(action)).rejects.toBe(refused)
      expect(action).toHaveBeenCalledTimes(1)
      expect(locks.held).toBe(false)
    }
  )

  it("a keeper's action that throws synchronously runs once too, and is not retried as skipped", async () => {
    const refused = new Error("refused before any request")
    const action = vi.fn((): Promise<string> => {
      throw refused
    })

    await expect(withSessionLock(action, "skip")).rejects.toBe(refused)
    expect(action).toHaveBeenCalledTimes(1)
  })

  it("a sign-out waits for a refresh that is on its way, so the refresh lands first", async () => {
    const order: string[] = []
    const refresh = deferred<string>()

    // Tab one: the keeper's refresh, still waiting on the backend.
    const keeper = withSessionLock(async () => {
      order.push("refresh sent")
      const answer = await refresh.promise
      order.push("refresh landed")
      return answer
    }, "skip")
    await settle()

    // Tab two: the member signs out.
    const signOut = withSessionLock(async () => {
      order.push("sign-out sent")
      return "signed out"
    })
    await settle()
    // Not sent yet: the refresh has not come back.
    expect(order).toEqual(["refresh sent"])

    refresh.resolve("refreshed")
    await expect(keeper).resolves.toBe("refreshed")
    await expect(signOut).resolves.toBe("signed out")
    expect(order).toEqual(["refresh sent", "refresh landed", "sign-out sent"])
  })

  it("a refresh that starts while a sign-out is on its way waits for it", async () => {
    const order: string[] = []
    const signedOut = deferred<void>()

    const signOut = withSessionLock(async () => {
      order.push("sign-out sent")
      await signedOut.promise
      order.push("sign-out landed")
    })
    await settle()
    const keeper = withSessionLock(async () => {
      order.push("refresh sent")
    }, "skip")
    await settle()
    expect(order).toEqual(["sign-out sent"])

    signedOut.resolve()
    await signOut
    await keeper
    // By the time the refresh is sent there is no session left for it to renew.
    expect(order).toEqual(["sign-out sent", "sign-out landed", "refresh sent"])
  })

  describe("when another tab holds the lock for more than five seconds", () => {
    let stuck: ReturnType<typeof deferred<void>>

    beforeEach(async () => {
      stuck = deferred<void>()
      void withSessionLock(() => stuck.promise)
      await settle()
      expect(locks.held).toBe(true)
    })

    it("a sign-out goes on without it: it is never held up by another tab", async () => {
      const action = vi.fn(async () => "signed out")
      const signOut = withSessionLock(action)

      await vi.advanceTimersByTimeAsync(SESSION_LOCK_WAIT_MS - 1)
      expect(action).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)

      await expect(signOut).resolves.toBe("signed out")
      expect(action).toHaveBeenCalledTimes(1)
      expect(SESSION_LOCK_WAIT_MS).toBe(5_000)
    })

    it("a keeper's refresh is simply not made", async () => {
      const action = vi.fn(async () => "refreshed")
      const keeper = withSessionLock(action, "skip")

      await vi.advanceTimersByTimeAsync(SESSION_LOCK_WAIT_MS)

      await expect(keeper).resolves.toBeUndefined()
      expect(action).not.toHaveBeenCalled()
    })
  })

  it("an action that never comes back does not keep every other tab waiting: the lock is let go after fifteen seconds", async () => {
    const never = deferred<string>()
    const first = withSessionLock(() => never.promise)
    await settle()

    await vi.advanceTimersByTimeAsync(SESSION_LOCK_HOLD_MS - 1)
    expect(locks.held).toBe(true)
    await vi.advanceTimersByTimeAsync(1)
    expect(locks.held).toBe(false)
    expect(SESSION_LOCK_HOLD_MS).toBe(15_000)

    // Another tab can take it now.
    await expect(withSessionLock(async () => "next")).resolves.toBe("next")

    // And the first caller still gets its answer, whenever it comes.
    never.resolve("late")
    await expect(first).resolves.toBe("late")
  })

  it("an action that settles lets the lock go at once, not at fifteen seconds", async () => {
    await withSessionLock(async () => "quick")
    expect(locks.held).toBe(false)
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each(["run", "skip"] as const)("a lock manager that fails outright is the same as none: the action runs (%s)", async (whenBusy) => {
    vi.stubGlobal("navigator", {
      locks: {
        request: async () => {
          throw new Error("SecurityError")
        },
      },
    })
    const action = vi.fn(async () => "ran")
    const call = whenBusy === "skip" ? withSessionLock(action, "skip") : withSessionLock(action)
    await expect(call).resolves.toBe("ran")
    expect(action).toHaveBeenCalledTimes(1)
  })

  it.each([
    ["no Web Locks API", { }],
    ["a `locks` that is not a lock manager", { locks: {} }],
  ])("is a plain call in a browser with %s", async (_label, navigatorLike) => {
    vi.stubGlobal("navigator", navigatorLike)
    await expect(withSessionLock(async () => "plain")).resolves.toBe("plain")
    await expect(withSessionLock(async () => "plain", "skip")).resolves.toBe("plain")
    expect(locks.names).toEqual([])
  })

  it("is a plain call where there is no navigator at all", async () => {
    vi.stubGlobal("navigator", undefined)
    await expect(withSessionLock(async () => "plain")).resolves.toBe("plain")
  })

  it("with the portal flag off it takes no lock: the buttons that use it do what they did before", async () => {
    h.flags.unifiedPortal = false
    const failure = new Error("as before")

    await expect(withSessionLock(async () => "plain")).resolves.toBe("plain")
    await expect(withSessionLock(async () => "plain", "skip")).resolves.toBe("plain")
    await expect(
      withSessionLock(async () => {
        throw failure
      })
    ).rejects.toBe(failure)

    expect(locks.names).toEqual([])
    expect(vi.getTimerCount()).toBe(0)
  })
})

describe("signOutPushToken", () => {
  it("is this device's push token with the flag on, and nothing when the device has none", () => {
    const device = ["device", "registration", 1].join("-")
    h.lastPushToken.mockReturnValue(device)
    expect(signOutPushToken()).toBe(device)
    h.lastPushToken.mockReturnValue(null)
    expect(signOutPushToken()).toBeUndefined()
  })

  it("is nothing with the flag off, and the device is not asked", () => {
    h.flags.unifiedPortal = false
    h.lastPushToken.mockReturnValue(["device", "registration", 1].join("-"))
    expect(signOutPushToken()).toBeUndefined()
    expect(h.lastPushToken).not.toHaveBeenCalled()
  })
})
