import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

/**
 * The seller session (lib/data/vendor-auth.ts), run for real between a
 * cookie jar and a declared backend: `cookies.ts`, the JS SDK's client,
 * `backend-request.ts`, `seller-sign-in.ts` and the claims helpers are the
 * shipped ones.
 *
 * - `sellerStepUp` ("Open stall tools"): a seller token is stored only when
 *   the backend answered it for the SAME login as the customer token on the
 *   device, and only when it names a seller. Behind the portal flag.
 * - `refreshSellerSession`: the absolute cap. NOT behind the portal flag
 *   (plan §3, §10 answer 5), so its cases run with the flag off and on.
 * - `sellerLogin` / `sellerLogout`: start and clear the session's clock.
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
  sellerStepUp,
} from "@/lib/data/vendor-auth"
import { SESSION_ABSOLUTE_CAP_MS } from "@/lib/helpers/seller-token"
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

describe("sellerStepUp", () => {
  let password: string
  let customer: string

  beforeEach(() => {
    password = newTestPassword("stepup")
    customer = customerToken({ login: LOGIN_A, actor: "cus_01", issuedAt: NOW - HOUR })
    h.jar.set("_medusa_jwt", customer)
  })

  it("stores the seller token the backend answered for the same login, and starts its clock", async () => {
    const seller = ownSeller()
    h.backend([{ ...SIGN_IN, answer: { status: 200, body: { token: seller } } }])

    const result = await sellerStepUp({ email: EMAIL, password })

    expect(result).toEqual({ ok: true })
    expect(h.writes).toEqual([
      { name: "_fbm_seller_jwt", value: seller, options: SELLER_COOKIE_OPTIONS },
      { name: "_fbm_seller_since", value: sinceFor(LOGIN_A, NOW), options: SINCE_COOKIE_OPTIONS },
    ])
    // The customer session is not touched.
    expect(h.jar.get("_medusa_jwt")).toBe(customer)
    expect(leaks(result, [seller, customer, password])).toEqual([])
  })

  it("proves the password to the backend with no bearer: the customer token is never exchanged", async () => {
    h.backend([{ ...SIGN_IN, answer: { status: 200, body: { token: ownSeller() } } }])

    await sellerStepUp({ email: `  ${EMAIL} `, password })

    expect(h.calls).toHaveLength(1)
    expect(h.calls[0].body).toEqual({ email: EMAIL, password })
    expect(h.calls[0].headers.authorization).toBeUndefined()
    expect(h.calls[0].headers["x-publishable-api-key"]).toBe(PUBLISHABLE_KEY)
    expect(leaks(h.calls[0].headers, [customer])).toEqual([])
  })

  it("refuses a token for a different login: nothing is stored", async () => {
    // Another account's address and its right password: the backend answers
    // that account's seller token.
    const others = sellerToken({ login: LOGIN_B, actor: "mem_02", issuedAt: NOW })
    h.backend([{ ...SIGN_IN, answer: { status: 200, body: { token: others } } }])

    const result = await sellerStepUp({ email: "someone-else@example.test", password })

    expect(result).toMatchObject({ ok: false, reason: "different_login" })
    expect(h.writes).toEqual([])
    expect(h.jar.has("_fbm_seller_jwt")).toBe(false)
    expect(h.jar.has("_fbm_seller_since")).toBe(false)
    expect(leaks([result, h.logs], [others, customer, password])).toEqual([])
  })

  it("compares the login, not the actor: the same actor id under another login is refused", async () => {
    const sameActorOtherLogin = sellerToken({ login: LOGIN_B, actor: "cus_01", issuedAt: NOW })
    h.backend([{ ...SIGN_IN, answer: { status: 200, body: { token: sameActorOtherLogin } } }])

    await expect(sellerStepUp({ email: EMAIL, password })).resolves.toMatchObject({
      ok: false,
      reason: "different_login",
    })
    expect(h.writes).toEqual([])
  })

  it("refuses when the answered token names no login at all", async () => {
    const nameless = makeToken({ actor_id: "mem_01", actor_type: "seller", iat: NOW / 1000, exp: (NOW + DAY) / 1000 })
    h.backend([{ ...SIGN_IN, answer: { status: 200, body: { token: nameless } } }])

    await expect(sellerStepUp({ email: EMAIL, password })).resolves.toMatchObject({
      ok: false,
      reason: "different_login",
    })
    expect(h.writes).toEqual([])
  })

  it("never stores an unregistered token: the same login, not a seller", async () => {
    // What Medusa answers for a login with no store: actor_id "".
    const unregistered = sellerToken({ login: LOGIN_A, issuedAt: NOW })
    h.backend([{ ...SIGN_IN, answer: { status: 200, body: { token: unregistered } } }])

    const result = await sellerStepUp({ email: EMAIL, password })

    expect(result).toMatchObject({ ok: false, reason: "not_a_seller" })
    expect(h.writes).toEqual([])
    expect(h.jar.has("_fbm_seller_jwt")).toBe(false)
    expect(leaks([result, h.logs], [unregistered, password])).toEqual([])
  })

  it.each([
    ["a customer token", () => customerToken({ login: LOGIN_A, actor: "cus_01", issuedAt: NOW })],
    ["something that is not a token", () => "not-a-token"],
    ["nothing", () => undefined],
    ["a seller token that has already expired", () => ownSeller({ issuedAt: NOW - 2 * DAY, expiresAt: NOW })],
  ])("stores nothing when the backend answers %s", async (_label, answered) => {
    h.backend([{ ...SIGN_IN, answer: { status: 200, body: { token: answered() } } }])
    await expect(sellerStepUp({ email: EMAIL, password })).resolves.toMatchObject({
      ok: false,
      reason: "unavailable",
    })
    expect(h.writes).toEqual([])
  })

  it.each([
    ["401", { status: 401, body: { type: "unauthorized", message: "Invalid email or password" } }, "wrong_password"],
    ["500", { status: 500, body: {} }, "unavailable"],
    ["no answer", "network_error", "unavailable"],
  ] as const)("the backend answers %s: nothing is stored", async (_label, answer, reason) => {
    h.backend([{ ...SIGN_IN, answer }])
    const result = await sellerStepUp({ email: EMAIL, password })
    expect(result).toMatchObject({ ok: false, reason })
    expect(h.writes).toEqual([])
    expect(leaks([result, h.logs], [password, customer])).toEqual([])
  })

  it("says how long to wait when the shared sign-in limit is spent", async () => {
    h.backend([
      { ...SIGN_IN, answer: { status: 429, body: { type: "rate_limit_exceeded" }, headers: { "retry-after": "42" } } },
    ])
    await expect(sellerStepUp({ email: EMAIL, password })).resolves.toMatchObject({
      ok: false,
      reason: "rate_limited",
      retryAfterSeconds: 42,
    })
    expect(h.writes).toEqual([])
  })

  it("does not replace another login's seller session: that account is signed out by its own action", async () => {
    const others = sellerToken({ login: LOGIN_B, actor: "mem_02", issuedAt: NOW - HOUR })
    h.jar.set("_fbm_seller_jwt", others)

    await expect(sellerStepUp({ email: EMAIL, password })).resolves.toMatchObject({
      ok: false,
      reason: "other_seller_session",
    })

    // No sign-in was spent, and the other account's cookie is as it was.
    expect(h.calls).toEqual([])
    expect(h.writes).toEqual([])
    expect(h.jar.get("_fbm_seller_jwt")).toBe(others)
  })

  it("an expired cookie of another login is in nobody's way", async () => {
    h.jar.set("_fbm_seller_jwt", sellerToken({ login: LOGIN_B, actor: "mem_02", issuedAt: NOW - 2 * DAY, expiresAt: NOW }))
    const seller = ownSeller()
    h.backend([{ ...SIGN_IN, answer: { status: 200, body: { token: seller } } }])
    await expect(sellerStepUp({ email: EMAIL, password })).resolves.toEqual({ ok: true })
    expect(h.jar.get("_fbm_seller_jwt")).toBe(seller)
  })

  it("a new step-up for the same login replaces the session and restarts its clock", async () => {
    h.jar.set("_fbm_seller_jwt", ownSeller({ issuedAt: NOW - 3 * DAY, expiresAt: NOW + HOUR }))
    h.jar.set("_fbm_seller_since", sinceFor(LOGIN_A, NOW - 5 * DAY))
    const seller = ownSeller()
    h.backend([{ ...SIGN_IN, answer: { status: 200, body: { token: seller } } }])

    await expect(sellerStepUp({ email: EMAIL, password })).resolves.toEqual({ ok: true })

    expect(h.jar.get("_fbm_seller_jwt")).toBe(seller)
    expect(h.jar.get("_fbm_seller_since")).toBe(sinceFor(LOGIN_A, NOW))
  })

  it("a token that cannot say when it was issued is stored without a clock, and an old clock is removed", async () => {
    h.jar.set("_fbm_seller_since", sinceFor(LOGIN_A, NOW - 5 * DAY))
    const noIat = makeToken({ actor_id: "mem_01", actor_type: "seller", auth_identity_id: LOGIN_A, exp: (NOW + DAY) / 1000 })
    h.backend([{ ...SIGN_IN, answer: { status: 200, body: { token: noIat } } }])

    await expect(sellerStepUp({ email: EMAIL, password })).resolves.toEqual({ ok: true })

    expect(h.jar.get("_fbm_seller_jwt")).toBe(noIat)
    // No start is known, so this session is never refreshed.
    expect(h.jar.has("_fbm_seller_since")).toBe(false)
    vi.setSystemTime(NOW + 20 * HOUR)
    await expect(refreshSellerSession()).resolves.toEqual({ refreshed: false })
    expect(h.callsTo("POST", "/auth/token/refresh")).toEqual([])
  })

  describe("needs a live customer session to step up from", () => {
    it.each([
      ["no customer token", () => undefined],
      ["an expired customer token", () => customerToken({ login: LOGIN_A, actor: "cus_01", issuedAt: NOW - 2 * DAY, expiresAt: NOW })],
      ["a customer token that names no customer", () => customerToken({ login: LOGIN_A, issuedAt: NOW - HOUR })],
      ["a customer token that names no login", () => makeToken({ actor_id: "cus_01", actor_type: "customer", exp: (NOW + DAY) / 1000 })],
      ["a seller token where the customer token goes", () => ownSeller({ issuedAt: NOW - HOUR })],
      ["garbage", () => "garbage"],
    ])("%s: signed_out, and the password is not sent anywhere", async (_label, token) => {
      const value = token()
      if (value === undefined) h.jar.delete("_medusa_jwt")
      else h.jar.set("_medusa_jwt", value)

      await expect(sellerStepUp({ email: EMAIL, password })).resolves.toMatchObject({
        ok: false,
        reason: "signed_out",
      })
      expect(h.calls).toEqual([])
      expect(h.writes).toEqual([])
    })
  })

  it.each([
    ["no email", () => ({ email: "", password })],
    ["a blank email", () => ({ email: "   ", password })],
    ["an empty password", () => ({ email: EMAIL, password: String() })],
    ["no password", () => ({ email: EMAIL })],
    ["no input", () => undefined],
  ])("refuses input with %s without calling the backend", async (_label, input) => {
    await expect(
      sellerStepUp(input() as unknown as { email: string; password: string })
    ).resolves.toMatchObject({ ok: false, reason: "invalid_input" })
    expect(h.calls).toEqual([])
    expect(h.writes).toEqual([])
  })

  describe("with the flag off", () => {
    beforeEach(() => {
      h.flags.unifiedPortal = false
    })

    it("is refused before a cookie is read or the backend is asked", async () => {
      const get = vi.spyOn(h.cookies, "get")
      await expect(sellerStepUp({ email: EMAIL, password })).resolves.toMatchObject({
        ok: false,
        reason: "feature_disabled",
      })
      expect(get).not.toHaveBeenCalled()
      expect(h.calls).toEqual([])
      expect(h.writes).toEqual([])
      get.mockRestore()
    })
  })
})

describe.each([
  ["off", false],
  ["on", true],
])("refreshSellerSession: the cap holds with the portal flag %s", (_label, flag) => {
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
    h.flags.unifiedPortal = flag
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
    // The customer session's own cookie value is a different session's start.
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
    const capAt = signedInAt + SESSION_ABSOLUTE_CAP_MS
    const lateSession = () => sellerSignedIn({ signedInAt, issuedAt: NOW - 20 * HOUR })

    it("the last refresh is the one whose token ends exactly at the cap", async () => {
      lateSession()
      const fresh = ownSeller({ expiresAt: capAt })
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

    it("a token the backend issued that would outlive the cap is thrown away, to the second", async () => {
      const token = lateSession()
      h.backend([{ ...REFRESH, answer: { status: 200, body: { token: ownSeller({ expiresAt: capAt + SECOND }) } } }])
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

describe.each([
  ["off", false],
  ["on", true],
])("sellerLogin and sellerLogout, portal flag %s", (_label, flag) => {
  let password: string

  beforeEach(() => {
    h.flags.unifiedPortal = flag
    password = newTestPassword("vendor")
  })

  it("sellerLogin stores an approved seller's token and starts the session's clock", async () => {
    const token = sellerToken({ login: LOGIN_A, actor: "sel_01", issuedAt: NOW })
    h.backend([{ ...SIGN_IN, answer: { status: 200, body: { token } } }])

    await expect(sellerLogin({ email: EMAIL, password })).resolves.toEqual({ ok: true })

    expect(h.writes).toEqual([
      { name: "_fbm_seller_jwt", value: token, options: SELLER_COOKIE_OPTIONS },
      { name: "_fbm_seller_since", value: sinceFor(LOGIN_A, NOW), options: SINCE_COOKIE_OPTIONS },
    ])
    await expect(retrieveSellerSession()).resolves.toEqual({ seller_id: "sel_01" })
  })

  it("a session started by sellerLogin can be refreshed, and one whose clock is deleted cannot", async () => {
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
})
