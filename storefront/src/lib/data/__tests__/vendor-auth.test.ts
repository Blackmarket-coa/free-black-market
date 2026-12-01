import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

/**
 * The seller session (lib/data/vendor-auth.ts), run for real between a
 * cookie jar and a declared backend: `cookies.ts`, the JS SDK's client,
 * `backend-request.ts`, `seller-sign-in.ts` and the claims helpers are the
 * shipped ones.
 *
 * - `refreshSellerSession` with the portal flag ON: the keeper stops
 *   renewing seven days after the sign-in, and stores only a token the
 *   backend answered for the same login and a seller. That is what this
 *   keeper does with the cookies as it finds them, not a limit on the
 *   session (the since-cookie is unsigned; the backend renews any valid
 *   token).
 * - With the flag OFF it is the keeper it was before the portal. Its full
 *   record at both edges is in flag-off-parity.test.ts, which also runs
 *   against the code before the portal; the cases here say what that means
 *   for a session, and what happens to one on the day the flag is turned on.
 * - `sellerLogin` / `sellerLogout`: record and clear when the session
 *   started, whatever the flag says.
 *
 * "Open stall tools" is in seller-step-up.test.ts.
 */
const h = await vi.hoisted(async () => {
  const harness = await import("./support/portal-harness")
  process.env.MEDUSA_BACKEND_URL = harness.BACKEND_URL
  process.env.NEXT_PUBLIC_MEDUSA_PUBLISHABLE_KEY = harness.PUBLISHABLE_KEY
  return harness.createHarness()
})

vi.mock("next/headers", () => ({ cookies: async () => h.cookies }))
vi.mock("next/cache", () => ({ revalidatePath: h.revalidatePath, revalidateTag: h.revalidateTag }))
vi.mock("@/lib/feature-flags", () => ({ phase1ModuleFlags: h.flags }))
vi.mock("@/lib/logger", () => ({ logger: h.logger }))

import {
  refreshSellerSession,
  retrieveSellerSession,
  sellerLogin,
  sellerLogout,
} from "@/lib/data/vendor-auth"
import { PUSH_DETACH_TIMEOUT_MS } from "@/lib/data/portal-session"
import { KEEPER_RENEWAL_LIMIT_MS } from "@/lib/helpers/seller-token"
import {
  DAY,
  HOUR,
  NOW,
  PUBLISHABLE_KEY,
  customerToken,
  leaks,
  makeToken,
  newTestPassword,
  sellerToken,
  sinceFor,
} from "./support/portal-harness"

const SECOND = 1000
const LOGIN_A = "authid_01AAAAAAAAAAAAAAAAAAAAAAAA"
const LOGIN_B = "authid_01BBBBBBBBBBBBBBBBBBBBBBBB"
const EMAIL = "ada@example.test"
const SIGN_IN = { method: "POST", path: "/auth/seller/emailpass" }
const REFRESH = { method: "POST", path: "/auth/token/refresh" }
const DETACH = { method: "DELETE", path: "/v1/seller/push-tokens" }

const SELLER_COOKIE_OPTIONS = { maxAge: 24 * 60 * 60, httpOnly: true, sameSite: "lax", secure: false, path: "/" }
const SINCE_COOKIE_OPTIONS = { maxAge: 7 * 24 * 60 * 60, httpOnly: true, sameSite: "lax", secure: false, path: "/" }

const ownSeller = (over: Partial<Parameters<typeof sellerToken>[0]> = {}) =>
  sellerToken({ login: LOGIN_A, actor: "mem_01", issuedAt: NOW, ...over })

beforeEach(() => {
  h.reset()
  h.flags.unifiedPortal = true
  h.revalidatePath.mockClear()
  vi.stubGlobal("fetch", h.fetch)
  vi.useFakeTimers({ toFake: ["Date"] })
  vi.setSystemTime(NOW)
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
  // A request no test declared is a failure, not an "unavailable".
  expect(h.unexpected).toEqual([])
})

describe("refreshSellerSession with the portal flag on: the keeper stops renewing seven days after the sign-in", () => {
  /** A seller session on the device: its token and when it started. */
  function sellerSignedIn(input: { signedInAt: number; issuedAt: number; expiresAt?: number; since?: string | null }) {
    const token = ownSeller({ issuedAt: input.issuedAt, expiresAt: input.expiresAt })
    h.jar.set("_fbm_seller_jwt", token)
    if (input.since !== null) {
      h.jar.set("_fbm_seller_since", input.since ?? sinceFor(LOGIN_A, input.signedInAt))
    }
    return token
  }
  const dueSession = (over: { since?: string | null } = {}) =>
    sellerSignedIn({ signedInAt: NOW - 20 * HOUR, issuedAt: NOW - 20 * HOUR, ...over })

  beforeEach(() => {
    h.flags.unifiedPortal = true
  })

  it("renews a token in its last six hours, with the seller token and no other", async () => {
    const customer = customerToken({ login: LOGIN_A, actor: "cus_01", issuedAt: NOW - HOUR })
    h.jar.set("_medusa_jwt", customer)
    const old = dueSession()
    const fresh = ownSeller()
    h.backend([{ ...REFRESH, answer: { status: 200, body: { token: fresh } } }])

    await expect(refreshSellerSession()).resolves.toEqual({ refreshed: true })

    expect(h.calls).toHaveLength(1)
    expect(h.calls[0].headers.authorization).toBe(`Bearer ${old}`)
    expect(leaks(h.calls, [customer])).toEqual([])
    expect(h.writes).toEqual([{ name: "_fbm_seller_jwt", value: fresh, options: SELLER_COOKIE_OPTIONS }])
    // The start does not move, and the customer session is not touched.
    expect(h.jar.get("_fbm_seller_since")).toBe(sinceFor(LOGIN_A, NOW - 20 * HOUR))
    expect(h.jar.get("_medusa_jwt")).toBe(customer)
  })

  it("asks nothing while the token has more than six hours left", async () => {
    sellerSignedIn({ signedInAt: NOW - HOUR, issuedAt: NOW - HOUR })
    await expect(refreshSellerSession()).resolves.toEqual({ refreshed: false })
    expect(h.calls).toEqual([])
    expect(h.writes).toEqual([])
  })

  it("a missing since-cookie is not a session that starts now: no refresh", async () => {
    const token = dueSession({ since: null })

    await expect(refreshSellerSession()).resolves.toEqual({ refreshed: false })

    expect(h.calls).toEqual([])
    expect(h.writes).toEqual([])
    expect(h.jar.get("_fbm_seller_jwt")).toBe(token)
    expect(h.jar.has("_fbm_seller_since")).toBe(false)
  })

  it.each([
    ["malformed", "yesterday"],
    ["dated in the future", sinceFor(LOGIN_A, NOW + HOUR)],
    ["moved to after the current token was issued", sinceFor(LOGIN_A, NOW - HOUR)],
    ["another login's", sinceFor(LOGIN_B, NOW - 20 * HOUR)],
    ["empty", ""],
  ])("a tampered since-cookie (%s): no refresh", async (_label, since) => {
    const token = dueSession({ since })
    await expect(refreshSellerSession()).resolves.toEqual({ refreshed: false })
    expect(h.calls).toEqual([])
    expect(h.writes).toEqual([])
    expect(h.jar.get("_fbm_seller_jwt")).toBe(token)
  })

  it("the customer session's since-cookie does not start the seller session's clock", async () => {
    dueSession({ since: null })
    h.jar.set("_fbm_portal_since", sinceFor(LOGIN_A, NOW - 20 * HOUR))
    await expect(refreshSellerSession()).resolves.toEqual({ refreshed: false })
    expect(h.calls).toEqual([])
  })

  describe("seven days from the sign-in", () => {
    const signedInAt = NOW - 6 * DAY
    const renewUntil = signedInAt + KEEPER_RENEWAL_LIMIT_MS
    const lateSession = () => sellerSignedIn({ signedInAt, issuedAt: NOW - 20 * HOUR })

    it("the last refresh is the one whose token ends exactly seven days after the sign-in", async () => {
      lateSession()
      const fresh = ownSeller({ expiresAt: renewUntil })
      h.backend([{ ...REFRESH, answer: { status: 200, body: { token: fresh } } }])
      await expect(refreshSellerSession()).resolves.toEqual({ refreshed: true })
      expect(h.jar.get("_fbm_seller_jwt")).toBe(fresh)
    })

    it("one second later the backend is not asked", async () => {
      const token = lateSession()
      vi.setSystemTime(NOW + SECOND)
      await expect(refreshSellerSession()).resolves.toEqual({ refreshed: false })
      expect(h.calls).toEqual([])
      expect(h.jar.get("_fbm_seller_jwt")).toBe(token)
    })

    it("is counted from the sign-in, not from the last refresh", async () => {
      const token = lateSession()
      vi.setSystemTime(NOW + 2 * HOUR)
      await expect(refreshSellerSession()).resolves.toEqual({ refreshed: false })
      expect(h.calls).toEqual([])
      expect(h.jar.get("_fbm_seller_jwt")).toBe(token)
    })

    it("a token the backend issued that would be valid past seven days is thrown away, to the second", async () => {
      const token = lateSession()
      h.backend([{ ...REFRESH, answer: { status: 200, body: { token: ownSeller({ expiresAt: renewUntil + SECOND }) } } }])
      await expect(refreshSellerSession()).resolves.toEqual({ refreshed: false })
      expect(h.calls).toHaveLength(1)
      expect(h.writes).toEqual([])
      expect(h.jar.get("_fbm_seller_jwt")).toBe(token)
    })
  })

  it.each([
    ["401", { status: 401, body: { message: "Unauthorized" } }],
    ["429", { status: 429, body: { type: "rate_limit_exceeded" } }],
    ["500", { status: 500, body: {} }],
    ["no answer", "network_error"],
    ["a 200 with no token", { status: 200, body: {} }],
  ] as const)("a refresh the backend refuses (%s) extends nothing and signs nobody out", async (_label, answer) => {
    const token = dueSession()
    h.backend([{ ...REFRESH, answer }])
    await expect(refreshSellerSession()).resolves.toEqual({ refreshed: false })
    expect(h.calls).toHaveLength(1)
    expect(h.writes).toEqual([])
    expect(h.jar.get("_fbm_seller_jwt")).toBe(token)
    // What was logged about the failure does not hold the token.
    expect(leaks(h.logs, [token])).toEqual([])
  })

  it.each([
    ["a different login", () => sellerToken({ login: LOGIN_B, actor: "mem_01", issuedAt: NOW })],
    ["no seller (the login's store link is gone)", () => sellerToken({ login: LOGIN_A, issuedAt: NOW })],
    ["a customer token", () => customerToken({ login: LOGIN_A, actor: "cus_01", issuedAt: NOW })],
    ["garbage", () => "not-a-token"],
  ])("a refreshed token for %s is not stored", async (_label, answered) => {
    const token = dueSession()
    const refused = answered()
    h.backend([{ ...REFRESH, answer: { status: 200, body: { token: refused } } }])
    await expect(refreshSellerSession()).resolves.toEqual({ refreshed: false })
    expect(h.writes).toEqual([])
    expect(h.jar.get("_fbm_seller_jwt")).toBe(token)
    expect(leaks(h.logs, [token, refused])).toEqual([])
  })

  it("an expired token is cleared, with its clock, and not refreshed", async () => {
    sellerSignedIn({ signedInAt: NOW - DAY, issuedAt: NOW - DAY, expiresAt: NOW })
    await expect(refreshSellerSession()).resolves.toEqual({ refreshed: false })
    expect(h.calls).toEqual([])
    expect(h.jar.has("_fbm_seller_jwt")).toBe(false)
    expect(h.jar.has("_fbm_seller_since")).toBe(false)
  })

  it("does nothing with no seller token", async () => {
    await expect(refreshSellerSession()).resolves.toEqual({ refreshed: false })
    expect(h.calls).toEqual([])
    expect(h.writes).toEqual([])
  })
})

describe("refreshSellerSession with the portal flag off: the keeper it was before the portal", () => {
  /** A seller session in its refresh window, as old as `age`. */
  function oldSession(age: number) {
    const token = ownSeller({ issuedAt: NOW - 20 * HOUR })
    h.jar.set("_fbm_seller_jwt", token)
    return { token, signedInAt: NOW - age }
  }

  beforeEach(() => {
    h.flags.unifiedPortal = false
  })

  it("renews a session that has no since-cookie, and does not look for one", async () => {
    const { token } = oldSession(20 * HOUR)
    const fresh = ownSeller()
    h.backend([{ ...REFRESH, answer: { status: 200, body: { token: fresh } } }])
    const get = vi.spyOn(h.cookies, "get")

    await expect(refreshSellerSession()).resolves.toEqual({ refreshed: true })

    expect(get.mock.calls.map(([name]) => name)).toEqual(["_fbm_seller_jwt"])
    expect(h.calls[0].headers.authorization).toBe(`Bearer ${token}`)
    expect(h.writes).toEqual([{ name: "_fbm_seller_jwt", value: fresh, options: SELLER_COOKIE_OPTIONS }])
    get.mockRestore()
  })

  it("goes on renewing a session older than seven days, whatever a since-cookie says", async () => {
    const { signedInAt } = oldSession(30 * DAY)
    h.jar.set("_fbm_seller_since", sinceFor(LOGIN_A, signedInAt))
    const fresh = ownSeller()
    h.backend([{ ...REFRESH, answer: { status: 200, body: { token: fresh } } }])

    await expect(refreshSellerSession()).resolves.toEqual({ refreshed: true })
    expect(h.jar.get("_fbm_seller_jwt")).toBe(fresh)
  })

  it("an expired token is cleared and its since-cookie is left as it was", async () => {
    h.jar.set("_fbm_seller_jwt", ownSeller({ issuedAt: NOW - DAY, expiresAt: NOW }))
    h.jar.set("_fbm_seller_since", sinceFor(LOGIN_A, NOW - DAY))

    await expect(refreshSellerSession()).resolves.toEqual({ refreshed: false })

    expect(h.writes).toEqual([{ name: "_fbm_seller_jwt", value: "", options: { maxAge: -1 } }])
    expect(h.jar.has("_fbm_seller_since")).toBe(true)
  })
})

describe("on the day the portal flag is turned on", () => {
  let password: string

  /** Sign a vendor in under the flag-off code, at `at`. */
  async function signedInUnderFlagOff(at: number) {
    h.flags.unifiedPortal = false
    vi.setSystemTime(at)
    const token = sellerToken({ login: LOGIN_A, actor: "sel_01", issuedAt: at })
    h.backend([{ ...SIGN_IN, answer: { status: 200, body: { token } } }])
    await sellerLogin({ email: EMAIL, password })
    return token
  }

  /** The flag-off keeper, visited every 20 hours from `from` until `until`. */
  async function keptAliveUnderFlagOff(from: number, until: number) {
    h.flags.unifiedPortal = false
    for (let at = from + 20 * HOUR; at <= until; at += 20 * HOUR) {
      vi.setSystemTime(at)
      h.backend([{ ...REFRESH, answer: { status: 200, body: { token: sellerToken({ login: LOGIN_A, actor: "sel_01", issuedAt: at }) } } }])
      await expect(refreshSellerSession()).resolves.toEqual({ refreshed: true })
    }
  }

  beforeEach(() => {
    password = newTestPassword("flip")
  })

  it("a session that began under the flag-off code less than seven days ago carries on, to sign-in plus seven days", async () => {
    // Signed in 40 hours ago; the flag-off keeper renewed it once, 20 hours
    // ago, so its token has four hours left now.
    const signedInAt = NOW - 40 * HOUR
    await signedInUnderFlagOff(signedInAt)
    await keptAliveUnderFlagOff(signedInAt, NOW - 20 * HOUR)
    // `sellerLogin` recorded the start although the flag was off, and the
    // flag-off keeper did not move it.
    expect(h.jar.get("_fbm_seller_since")).toBe(sinceFor(LOGIN_A, signedInAt))

    h.flags.unifiedPortal = true
    vi.setSystemTime(NOW)
    const fresh = sellerToken({ login: LOGIN_A, actor: "sel_01", issuedAt: NOW })
    h.backend([{ ...REFRESH, answer: { status: 200, body: { token: fresh } } }])
    await expect(refreshSellerSession()).resolves.toEqual({ refreshed: true })
    expect(h.jar.get("_fbm_seller_jwt")).toBe(fresh)

    // And it stops where a flag-on session would: seven days from the sign-in.
    const lateToken = sellerToken({ login: LOGIN_A, actor: "sel_01", issuedAt: signedInAt + 6 * DAY - 10 * HOUR })
    h.jar.set("_fbm_seller_jwt", lateToken)
    vi.setSystemTime(signedInAt + 6 * DAY + 10 * HOUR)
    const callsBefore = h.calls.length
    await expect(refreshSellerSession()).resolves.toEqual({ refreshed: false })
    expect(h.calls).toHaveLength(callsBefore)
    expect(h.jar.get("_fbm_seller_jwt")).toBe(lateToken)
  })

  it("a session with no since-cookie is not renewed again: it ends at its token's expiry, and nobody is signed out early", async () => {
    // A session from before `sellerLogin` recorded a start, or one more than
    // seven days old, whose since-cookie the browser has let go.
    const token = ownSeller({ issuedAt: NOW - 20 * HOUR })
    h.jar.set("_fbm_seller_jwt", token)

    h.flags.unifiedPortal = true
    await expect(refreshSellerSession()).resolves.toEqual({ refreshed: false })

    expect(h.calls).toEqual([])
    expect(h.writes).toEqual([])
    // The token is untouched: it works until its own `exp`.
    expect(h.jar.get("_fbm_seller_jwt")).toBe(token)
    await expect(retrieveSellerSession()).resolves.toEqual({ seller_id: "mem_01" })
  })

  it("a session the flag-off keeper kept alive past seven days is not renewed again, even if its since-cookie is still there", async () => {
    // Signed in 220 hours ago (over nine days) and renewed every 20 hours
    // since, so its token has four hours left now. A real browser would have
    // let the since-cookie go at seven days; here it is still in the jar.
    const signedInAt = NOW - 220 * HOUR
    await signedInUnderFlagOff(signedInAt)
    await keptAliveUnderFlagOff(signedInAt, NOW - 20 * HOUR)
    const token = h.jar.get("_fbm_seller_jwt")
    expect(token).toBeDefined()
    expect(h.jar.get("_fbm_seller_since")).toBe(sinceFor(LOGIN_A, signedInAt))

    h.flags.unifiedPortal = true
    vi.setSystemTime(NOW)
    const callsBefore = h.calls.length
    await expect(refreshSellerSession()).resolves.toEqual({ refreshed: false })

    expect(h.calls).toHaveLength(callsBefore)
    expect(h.jar.get("_fbm_seller_jwt")).toBe(token)
  })
})

describe.each([
  ["off", false],
  ["on", true],
])("sellerLogin and sellerLogout, portal flag %s", (_label, flag) => {
  let password: string

  beforeEach(() => {
    h.flags.unifiedPortal = flag
    password = newTestPassword("vendor")
  })

  it("sellerLogin stores an approved seller's token and records when the session started, whatever the flag", async () => {
    const token = sellerToken({ login: LOGIN_A, actor: "sel_01", issuedAt: NOW })
    h.backend([{ ...SIGN_IN, answer: { status: 200, body: { token } } }])

    await expect(sellerLogin({ email: EMAIL, password })).resolves.toEqual({ ok: true })

    expect(h.writes).toEqual([
      { name: "_fbm_seller_jwt", value: token, options: SELLER_COOKIE_OPTIONS },
      { name: "_fbm_seller_since", value: sinceFor(LOGIN_A, NOW), options: SINCE_COOKIE_OPTIONS },
    ])
    await expect(retrieveSellerSession()).resolves.toEqual({ seller_id: "sel_01" })
  })

  it("sellerLogin stores nothing for a login that is not an approved seller", async () => {
    h.backend([{ ...SIGN_IN, answer: { status: 200, body: { token: sellerToken({ login: LOGIN_A, issuedAt: NOW }) } } }])
    await expect(sellerLogin({ email: EMAIL, password })).resolves.toMatchObject({ ok: false })
    expect(h.writes).toEqual([])
  })

  it("sellerLogin stores nothing when the password is wrong", async () => {
    h.backend([{ ...SIGN_IN, answer: { status: 401, body: { message: "Invalid email or password" } } }])
    await expect(sellerLogin({ email: EMAIL, password })).resolves.toEqual({
      ok: false,
      error: "Incorrect email or password.",
    })
    expect(h.writes).toEqual([])
    expect(h.logs.length).toBeGreaterThan(0)
    expect(leaks(h.logs, [password])).toEqual([])
  })

  it("sellerLogout detaches the device with the seller's own token, then clears the session and its clock", async () => {
    const customer = customerToken({ login: LOGIN_B, actor: "cus_02", issuedAt: NOW - HOUR })
    const seller = ownSeller({ issuedAt: NOW - HOUR })
    h.jar.set("_medusa_jwt", customer)
    h.jar.set("_fbm_seller_jwt", seller)
    h.jar.set("_fbm_seller_since", sinceFor(LOGIN_A, NOW - HOUR))
    h.backend([{ ...DETACH, answer: { status: 200, body: { ok: true, detached: true } } }])

    await sellerLogout()

    expect(h.calls).toHaveLength(1)
    expect(h.calls[0].headers.authorization).toBe(`Bearer ${seller}`)
    expect(leaks(h.calls, [customer])).toEqual([])
    expect(h.jar.has("_fbm_seller_jwt")).toBe(false)
    expect(h.jar.has("_fbm_seller_since")).toBe(false)
    // The shopper session on the same device is untouched.
    expect(h.jar.get("_medusa_jwt")).toBe(customer)
    expect(h.revalidatePath).toHaveBeenCalledWith("/", "layout")
  })

  it("sellerLogout with no seller session left (it expired) still clears its clock, revalidates, and sends nothing", async () => {
    h.jar.set("_fbm_seller_since", sinceFor(LOGIN_A, NOW - HOUR))
    h.backend([])

    await sellerLogout()

    expect(h.calls).toEqual([])
    expect(h.jar.has("_fbm_seller_since")).toBe(false)
    expect(h.writesTo("_fbm_seller_jwt")).toEqual([{ name: "_fbm_seller_jwt", value: "", options: expect.objectContaining({ maxAge: -1 }) }])
    expect(h.revalidatePath).toHaveBeenCalledWith("/", "layout")
  })

  it("sellerLogout clears the seller session before it tells the push service, and still sends the ended session's token", async () => {
    const seller = ownSeller({ issuedAt: NOW - HOUR })
    h.jar.set("_fbm_seller_jwt", seller)
    h.jar.set("_fbm_seller_since", sinceFor(LOGIN_A, NOW - HOUR))
    h.backend([{ ...DETACH, answer: { status: 200, body: { ok: true, detached: true } } }])

    await sellerLogout()

    expect(h.calls).toHaveLength(1)
    expect(h.calls[0].headers.authorization).toBe(`Bearer ${seller}`)
    // What the device held when the detach went out: the session was already gone.
    expect(Object.keys(h.cookiesAtCall[0])).not.toContain("_fbm_seller_jwt")
    expect(Object.keys(h.cookiesAtCall[0])).not.toContain("_fbm_seller_since")
  })

  it("a push service that never answers does not hold sellerLogout up: the detach is given three seconds, and the vendor is signed out either way", async () => {
    const seller = ownSeller({ issuedAt: NOW - HOUR })
    h.jar.set("_fbm_seller_jwt", seller)
    h.jar.set("_fbm_seller_since", sinceFor(LOGIN_A, NOW - HOUR))
    h.backend([{ ...DETACH, answer: "never" }])
    // Three seconds is too long to sit through here: record what the request
    // asked for and let the wait end after a few milliseconds instead. A
    // detach sent with no bound at all is never let go, and the race below
    // says so rather than timing the spec out.
    const asked: number[] = []
    const realTimeout = AbortSignal.timeout.bind(AbortSignal)
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => {
      asked.push(ms)
      return realTimeout(5)
    })

    const outcome = await Promise.race([
      sellerLogout().then(() => "signed out"),
      new Promise((resolve) => setTimeout(() => resolve("still waiting on the push service"), 1_000)),
    ])
    timeout.mockRestore()

    expect(outcome).toBe("signed out")
    expect(asked).toEqual([PUSH_DETACH_TIMEOUT_MS])
    expect(PUSH_DETACH_TIMEOUT_MS).toBe(3_000)
    expect(h.calls).toHaveLength(1)
    expect(h.jar.has("_fbm_seller_jwt")).toBe(false)
    expect(h.jar.has("_fbm_seller_since")).toBe(false)
    expect(h.revalidatePath).toHaveBeenCalledWith("/", "layout")
    // The wait that was given up is logged as a failed detach, with no token.
    expect(leaks(h.logs, [seller])).toEqual([])
  })
})

describe("a session started by sellerLogin", () => {
  it("with the flag on, a session started by sellerLogin is renewed, and one whose since-cookie is deleted is not", async () => {
    h.flags.unifiedPortal = true
    const password = newTestPassword("vendor")
    h.backend([{ ...SIGN_IN, answer: { status: 200, body: { token: sellerToken({ login: LOGIN_A, actor: "sel_01", issuedAt: NOW }) } } }])
    await sellerLogin({ email: EMAIL, password })

    vi.setSystemTime(NOW + 20 * HOUR)
    const fresh = sellerToken({ login: LOGIN_A, actor: "sel_01", issuedAt: NOW + 20 * HOUR })
    h.backend([{ ...REFRESH, answer: { status: 200, body: { token: fresh } } }])
    await expect(refreshSellerSession()).resolves.toEqual({ refreshed: true })
    expect(h.jar.get("_fbm_seller_jwt")).toBe(fresh)

    // The refreshed token's own window, with the clock gone.
    vi.setSystemTime(NOW + 40 * HOUR)
    h.jar.delete("_fbm_seller_since")
    const before = h.calls.length
    await expect(refreshSellerSession()).resolves.toEqual({ refreshed: false })
    expect(h.calls).toHaveLength(before)
    expect(h.jar.get("_fbm_seller_jwt")).toBe(fresh)
  })
})
