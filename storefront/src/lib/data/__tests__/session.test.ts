import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

/**
 * `refreshCustomerSession` and `retrieveSellerSessionState`
 * (lib/data/session.ts), run for real between a cookie jar and a declared
 * backend: `lib/data/cookies.ts`, `backend-request.ts` and the claims helpers
 * are the shipped ones.
 *
 * What is pinned: the keeper renews the customer token only inside its
 * window, only with a since-cookie that is this login's and no later than the
 * token, stops seven days after the sign-in, and stores only a token the
 * backend answered for the same login; it never writes the since-cookie; a
 * refusal changes nothing on the device; and with the flag off nothing is
 * read or sent at all.
 *
 * The seven days is what this keeper does with the cookies as it finds them.
 * It is not a limit on the session: the since-cookie is unsigned and the
 * backend renews any valid token (lib/helpers/seller-token.ts).
 */
const h = await vi.hoisted(async () => {
  const harness = await import("./support/portal-harness")
  process.env.MEDUSA_BACKEND_URL = harness.BACKEND_URL
  process.env.NEXT_PUBLIC_MEDUSA_PUBLISHABLE_KEY = harness.PUBLISHABLE_KEY
  return harness.createHarness()
})

vi.mock("next/headers", () => ({ cookies: async () => h.cookies }))
vi.mock("@/lib/feature-flags", () => ({ phase1ModuleFlags: h.flags }))
vi.mock("@/lib/logger", () => ({ logger: h.logger }))

import { refreshCustomerSession, retrieveSellerSessionState } from "@/lib/data/session"
import { KEEPER_RENEWAL_LIMIT_MS } from "@/lib/helpers/seller-token"
import {
  DAY,
  HOUR,
  NOW,
  PUBLISHABLE_KEY,
  customerToken,
  leaks,
  makeToken,
  sellerToken,
  sinceFor,
} from "./support/portal-harness"

const SECOND = 1000
const LOGIN_A = "authid_01AAAAAAAAAAAAAAAAAAAAAAAA"
const LOGIN_B = "authid_01BBBBBBBBBBBBBBBBBBBBBBBB"
const REFRESH = { method: "POST", path: "/auth/token/refresh" }

/** Put a customer session on the device: its token and when it started. */
function signedIn(input: { signedInAt: number; issuedAt: number; expiresAt?: number; since?: string | null }) {
  const token = customerToken({ login: LOGIN_A, actor: "cus_01", issuedAt: input.issuedAt, expiresAt: input.expiresAt })
  h.jar.set("_medusa_jwt", token)
  if (input.since !== null) {
    h.jar.set("_fbm_portal_since", input.since ?? sinceFor(LOGIN_A, input.signedInAt))
  }
  return token
}

/** A session in its refresh window: signed in 20 hours ago, 4 hours left on its only token. */
const dueSession = (over: { since?: string | null } = {}) =>
  signedIn({ signedInAt: NOW - 20 * HOUR, issuedAt: NOW - 20 * HOUR, ...over })

const minted = (over: Partial<Parameters<typeof customerToken>[0]> = {}) =>
  customerToken({ login: LOGIN_A, actor: "cus_01", issuedAt: NOW, ...over })

beforeEach(() => {
  h.reset()
  h.flags.unifiedPortal = true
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

describe("refreshCustomerSession", () => {
  it("renews a token in its last six hours with the token the backend answered", async () => {
    const old = dueSession()
    const fresh = minted()
    h.backend([{ ...REFRESH, answer: { status: 200, body: { token: fresh } } }])

    await expect(refreshCustomerSession()).resolves.toEqual({ refreshed: true })

    // One request, made with the customer token and the publishable key.
    expect(h.calls).toHaveLength(1)
    expect(h.calls[0]).toMatchObject({ method: "POST", path: "/auth/token/refresh", body: null })
    expect(h.calls[0].headers.authorization).toBe(`Bearer ${old}`)
    expect(h.calls[0].headers["x-publishable-api-key"]).toBe(PUBLISHABLE_KEY)

    // The new token replaces the old one, in the same httpOnly cookie.
    expect(h.jar.get("_medusa_jwt")).toBe(fresh)
    expect(h.writes).toEqual([
      {
        name: "_medusa_jwt",
        value: fresh,
        options: { maxAge: 7 * 24 * 60 * 60, httpOnly: true, sameSite: "lax", secure: false },
      },
    ])
  })

  it("never writes the since-cookie: the session's start does not move when it is refreshed", async () => {
    dueSession()
    const since = h.jar.get("_fbm_portal_since")
    h.backend([{ ...REFRESH, answer: { status: 200, body: { token: minted() } } }])

    await expect(refreshCustomerSession()).resolves.toEqual({ refreshed: true })

    expect(h.writesTo("_fbm_portal_since")).toEqual([])
    expect(h.jar.get("_fbm_portal_since")).toBe(since)
    expect(since).toBe(sinceFor(LOGIN_A, NOW - 20 * HOUR))
  })

  it("accepts the bare token string older backends answered", async () => {
    dueSession()
    const fresh = minted()
    h.backend([{ ...REFRESH, answer: { status: 200, body: fresh } }])
    await expect(refreshCustomerSession()).resolves.toEqual({ refreshed: true })
    expect(h.jar.get("_medusa_jwt")).toBe(fresh)
  })

  it("asks nothing of the backend while the token has more than six hours left", async () => {
    const token = signedIn({ signedInAt: NOW - HOUR, issuedAt: NOW - HOUR })
    await expect(refreshCustomerSession()).resolves.toEqual({ refreshed: false, reason: "not_due" })
    expect(h.calls).toEqual([])
    expect(h.writes).toEqual([])
    expect(h.jar.get("_medusa_jwt")).toBe(token)
  })

  it("does nothing with no customer token", async () => {
    h.jar.set("_fbm_portal_since", sinceFor(LOGIN_A, NOW - 20 * HOUR))
    await expect(refreshCustomerSession()).resolves.toEqual({ refreshed: false, reason: "no_token" })
    expect(h.calls).toEqual([])
    expect(h.writes).toEqual([])
  })

  it("does not refresh an expired token, and leaves it for the sign-in flow to clear", async () => {
    const token = signedIn({ signedInAt: NOW - DAY, issuedAt: NOW - DAY, expiresAt: NOW })
    await expect(refreshCustomerSession()).resolves.toEqual({ refreshed: false, reason: "expired" })
    expect(h.calls).toEqual([])
    expect(h.writes).toEqual([])
    expect(h.jar.get("_medusa_jwt")).toBe(token)
  })

  describe("the since-cookie fails closed", () => {
    it("missing: the session is not treated as just started, and is not refreshed", async () => {
      const token = dueSession({ since: null })
      expect(h.jar.has("_fbm_portal_since")).toBe(false)

      await expect(refreshCustomerSession()).resolves.toEqual({ refreshed: false, reason: "no_since" })

      expect(h.calls).toEqual([])
      // Nothing is written: not a new token, and not a since-cookie either.
      expect(h.writes).toEqual([])
      expect(h.jar.get("_medusa_jwt")).toBe(token)
      expect(h.jar.has("_fbm_portal_since")).toBe(false)
    })

    it.each([
      ["malformed", "yesterday", "since_invalid"],
      ["a bare timestamp", `${(NOW - 20 * HOUR) / 1000}`, "since_invalid"],
      ["in milliseconds, which reads as far in the future", `${NOW - 20 * HOUR}.${LOGIN_A}`, "since_invalid"],
      ["dated in the future", sinceFor(LOGIN_A, NOW + HOUR), "since_invalid"],
      ["moved to after the current token was issued", sinceFor(LOGIN_A, NOW - HOUR), "since_invalid"],
      ["moved to this very second", sinceFor(LOGIN_A, NOW), "since_invalid"],
      ["another login's", sinceFor(LOGIN_B, NOW - 20 * HOUR), "since_other_login"],
    ])("tampered (%s): no refresh", async (_label, since, reason) => {
      const token = dueSession({ since })

      await expect(refreshCustomerSession()).resolves.toEqual({ refreshed: false, reason })

      expect(h.calls).toEqual([])
      expect(h.writes).toEqual([])
      expect(h.jar.get("_medusa_jwt")).toBe(token)
      expect(h.jar.get("_fbm_portal_since")).toBe(since)
    })
  })

  describe("the keeper stops renewing seven days after the sign-in", () => {
    // Signed in six days ago; the current token was issued 20 hours ago.
    const signedInAt = NOW - 6 * DAY
    const renewUntil = signedInAt + KEEPER_RENEWAL_LIMIT_MS
    const lateSession = () => signedIn({ signedInAt, issuedAt: NOW - 20 * HOUR })

    it("the last refresh is the one whose token ends exactly seven days after the sign-in", async () => {
      lateSession()
      const fresh = minted({ expiresAt: renewUntil })
      h.backend([{ ...REFRESH, answer: { status: 200, body: { token: fresh } } }])

      await expect(refreshCustomerSession()).resolves.toEqual({ refreshed: true })
      expect(h.jar.get("_medusa_jwt")).toBe(fresh)
    })

    it("one second later the backend is not asked", async () => {
      const token = lateSession()
      vi.setSystemTime(NOW + SECOND)

      await expect(refreshCustomerSession()).resolves.toEqual({ refreshed: false, reason: "past_renewal_limit" })

      expect(h.calls).toEqual([])
      expect(h.writes).toEqual([])
      expect(h.jar.get("_medusa_jwt")).toBe(token)
    })

    it("is counted from the sign-in, not from the last refresh", async () => {
      // The token on the device was itself issued by a refresh 20 hours ago.
      // Seven days from THAT is six days away; seven days from the sign-in is
      // less than a day away.
      const token = lateSession()
      vi.setSystemTime(NOW + 2 * HOUR)

      await expect(refreshCustomerSession()).resolves.toEqual({ refreshed: false, reason: "past_renewal_limit" })
      expect(h.calls).toEqual([])
      expect(h.jar.get("_medusa_jwt")).toBe(token)
    })

    it("a token the backend issued that would be valid past seven days is thrown away, to the second", async () => {
      const token = lateSession()
      // The backend now issues longer tokens than the one on the device.
      h.backend([{ ...REFRESH, answer: { status: 200, body: { token: minted({ expiresAt: renewUntil + SECOND }) } } }])

      await expect(refreshCustomerSession()).resolves.toEqual({ refreshed: false, reason: "outlives_renewal_limit" })

      expect(h.calls).toHaveLength(1)
      expect(h.writes).toEqual([])
      expect(h.jar.get("_medusa_jwt")).toBe(token)
    })

    it("a session older than seven days is not refreshed whatever its token says", async () => {
      const token = signedIn({ signedInAt: NOW - 8 * DAY, issuedAt: NOW - 20 * HOUR })
      await expect(refreshCustomerSession()).resolves.toEqual({ refreshed: false, reason: "past_renewal_limit" })
      expect(h.calls).toEqual([])
      expect(h.jar.get("_medusa_jwt")).toBe(token)
    })
  })

  describe("a refresh the backend refuses extends nothing", () => {
    it.each([
      ["401", { status: 401, body: { message: "Unauthorized" } }, "refused"],
      ["429", { status: 429, body: { type: "rate_limit_exceeded", retry_after: 30 } }, "rate_limited"],
      ["500", { status: 500, body: { message: "boom" } }, "unavailable"],
      ["a 200 with no token", { status: 200, body: {} }, "unreadable"],
      ["a 200 that is not JSON", { status: 200 }, "unreadable"],
    ] as const)("%s", async (_label, answer, reason) => {
      const token = dueSession()
      h.backend([{ ...REFRESH, answer }])

      await expect(refreshCustomerSession()).resolves.toEqual({ refreshed: false, reason })

      expect(h.calls).toHaveLength(1)
      // The device is exactly as it was: same token, same start, nothing written.
      expect(h.writes).toEqual([])
      expect(h.jar.get("_medusa_jwt")).toBe(token)
      expect(h.jar.get("_fbm_portal_since")).toBe(sinceFor(LOGIN_A, NOW - 20 * HOUR))
    })

    it("no answer at all", async () => {
      const token = dueSession()
      h.backend([{ ...REFRESH, answer: "network_error" }])
      await expect(refreshCustomerSession()).resolves.toEqual({ refreshed: false, reason: "unavailable" })
      expect(h.writes).toEqual([])
      expect(h.jar.get("_medusa_jwt")).toBe(token)
    })
  })

  describe("a token is stored only if the backend answered it for this login", () => {
    it.each([
      ["a different login", () => customerToken({ login: LOGIN_B, actor: "cus_01", issuedAt: NOW }), "different_login"],
      ["no customer (the login lost its shopper profile)", () => customerToken({ login: LOGIN_A, issuedAt: NOW }), "unregistered"],
      ["a seller token", () => sellerToken({ login: LOGIN_A, actor: "mem_01", issuedAt: NOW }), "wrong_actor_type"],
      ["no expiry", () => makeToken({ actor_id: "cus_01", actor_type: "customer", auth_identity_id: LOGIN_A, iat: NOW / 1000 }), "no_expiry"],
      ["garbage", () => "not-a-token", "unreadable"],
    ])("%s is not stored", async (_label, answered, reason) => {
      const token = dueSession()
      const refused = answered()
      h.backend([{ ...REFRESH, answer: { status: 200, body: { token: refused } } }])

      const result = await refreshCustomerSession()

      expect(result).toEqual({ refreshed: false, reason })
      expect(h.writes).toEqual([])
      expect(h.jar.get("_medusa_jwt")).toBe(token)
      expect(leaks([result, h.logs], [token, refused])).toEqual([])
    })
  })

  it("sends the customer token only: a seller token on the device is not read, sent or touched", async () => {
    const customer = dueSession()
    const seller = sellerToken({ login: LOGIN_B, actor: "mem_02", issuedAt: NOW - HOUR })
    h.jar.set("_fbm_seller_jwt", seller)
    h.backend([{ ...REFRESH, answer: { status: 200, body: { token: minted() } } }])

    await expect(refreshCustomerSession()).resolves.toEqual({ refreshed: true })

    expect(h.calls[0].headers.authorization).toBe(`Bearer ${customer}`)
    expect(leaks(h.calls, [seller])).toEqual([])
    expect(h.jar.get("_fbm_seller_jwt")).toBe(seller)
    expect(h.writesTo("_fbm_seller_jwt")).toEqual([])
  })

  it("puts no token in a log or in its answer", async () => {
    const token = dueSession()
    const fresh = minted()
    h.backend([{ ...REFRESH, answer: { status: 200, body: { token: fresh } } }])
    const ok = await refreshCustomerSession()

    h.jar.set("_medusa_jwt", token)
    h.backend([{ ...REFRESH, answer: { status: 401, body: { message: token } } }])
    const refused = await refreshCustomerSession()

    expect(refused).toEqual({ refreshed: false, reason: "refused" })
    expect(leaks([ok, refused, h.logs], [token, fresh])).toEqual([])
    // The refusal was logged, so the check above read something.
    expect(h.logs.length).toBeGreaterThan(0)
  })

  describe("with the flag off", () => {
    beforeEach(() => {
      h.flags.unifiedPortal = false
    })

    it("reads no cookie, asks nothing, writes nothing, even for a session that is due", async () => {
      const token = dueSession()
      const get = vi.spyOn(h.cookies, "get")

      await expect(refreshCustomerSession()).resolves.toEqual({ refreshed: false, reason: "flag_off" })

      expect(get).not.toHaveBeenCalled()
      expect(h.calls).toEqual([])
      expect(h.writes).toEqual([])
      expect(h.jar.get("_medusa_jwt")).toBe(token)
      get.mockRestore()
    })
  })
})

describe("retrieveSellerSessionState", () => {
  const customer = () => customerToken({ login: LOGIN_A, actor: "cus_01", issuedAt: NOW - HOUR })

  it("none without a seller cookie", async () => {
    h.jar.set("_medusa_jwt", customer())
    await expect(retrieveSellerSessionState()).resolves.toBe("none")
  })

  it("same_login for this member's own seller session", async () => {
    h.jar.set("_medusa_jwt", customer())
    h.jar.set("_fbm_seller_jwt", sellerToken({ login: LOGIN_A, actor: "mem_01", issuedAt: NOW - HOUR }))
    await expect(retrieveSellerSessionState()).resolves.toBe("same_login")
  })

  it("other_login for a seller cookie another login left on the device", async () => {
    h.jar.set("_medusa_jwt", customer())
    h.jar.set("_fbm_seller_jwt", sellerToken({ login: LOGIN_B, actor: "mem_02", issuedAt: NOW - HOUR }))
    await expect(retrieveSellerSessionState()).resolves.toBe("other_login")
  })

  it("none once the seller token has expired, by the clock at the time of asking", async () => {
    h.jar.set("_medusa_jwt", customer())
    h.jar.set("_fbm_seller_jwt", sellerToken({ login: LOGIN_A, actor: "mem_01", issuedAt: NOW - DAY, expiresAt: NOW + SECOND }))
    await expect(retrieveSellerSessionState()).resolves.toBe("same_login")
    vi.setSystemTime(NOW + SECOND)
    await expect(retrieveSellerSessionState()).resolves.toBe("none")
  })

  it("only reads: no cookie is written and the backend is not asked", async () => {
    h.jar.set("_medusa_jwt", customer())
    h.jar.set("_fbm_seller_jwt", sellerToken({ login: LOGIN_B, actor: "mem_02", issuedAt: NOW - HOUR }))
    await retrieveSellerSessionState()
    expect(h.writes).toEqual([])
    expect(h.calls).toEqual([])
  })
})
