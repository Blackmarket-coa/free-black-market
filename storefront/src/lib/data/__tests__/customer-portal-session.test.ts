import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

/**
 * What the portal flag adds to the shopper's sign-in, sign-out and account
 * deletion (lib/data/customer.ts, lib/data/portal-session.ts), run for real
 * between a cookie jar and a declared backend:
 *
 * - a sign-in records when the customer session started
 *   (`_fbm_portal_since`), from the token that was just issued for the
 *   password;
 * - ending the customer session also ends a seller session of the SAME login
 *   on the device (owner's answer 5), and leaves any other login's alone;
 * - that clears cookies first. The push service is told afterwards, only
 *   about this device, only when its push token was passed, and for a
 *   bounded time. With no token nothing is detached: silencing every device
 *   of a store because one member signed out of the shopper portal is the
 *   worse failure.
 *
 * The flag-off side of each case is in flag-off-parity.test.ts, which also
 * runs against the code before the portal. The cases here that turn the flag
 * off use the same device state as the flag-on case beside them, so the only
 * difference between the two is the flag.
 */
const h = await vi.hoisted(async () => {
  const harness = await import("./support/portal-harness")
  process.env.MEDUSA_BACKEND_URL = harness.BACKEND_URL
  process.env.NEXT_PUBLIC_MEDUSA_PUBLISHABLE_KEY = harness.PUBLISHABLE_KEY
  return harness.createHarness()
})

vi.mock("next/headers", () => ({ cookies: async () => h.cookies }))
vi.mock("next/cache", () => ({ revalidatePath: h.revalidatePath, revalidateTag: h.revalidateTag }))
vi.mock("next/navigation", () => ({ redirect: h.redirect }))
vi.mock("@/lib/feature-flags", () => ({ phase1ModuleFlags: h.flags }))
vi.mock("@/lib/logger", () => ({ logger: h.logger }))

import { deleteCustomerAccount, login, signout, signup } from "@/lib/data/customer"
import { refreshCustomerSession } from "@/lib/data/session"
import { PUSH_DETACH_TIMEOUT_MS } from "@/lib/data/portal-session"
import {
  DAY,
  HOUR,
  NOW,
  customerToken,
  leaks,
  makeToken,
  newTestPassword,
  opaque,
  sellerToken,
  sinceFor,
} from "./support/portal-harness"

const LOGIN_A = "authid_01AAAAAAAAAAAAAAAAAAAAAAAA"
const LOGIN_B = "authid_01BBBBBBBBBBBBBBBBBBBBBBBB"
const EMAIL = "ada@example.test"
const DETACH = { method: "DELETE", path: "/v1/seller/push-tokens" }
const DELETION = { method: "POST", path: "/store/customers/me/deletion" }
const SINCE_COOKIE_OPTIONS = { maxAge: 7 * 24 * 60 * 60, httpOnly: true, sameSite: "lax", secure: false, path: "/" }
/** Two devices' push registrations, built at run time, as long as the push service requires (16 or more). */
const DEVICE_1 = opaque("device", 40)
const DEVICE_2 = opaque("device", 40)
/** Every cookie that ends with the member's session. */
const SESSION_COOKIES = ["_medusa_jwt", "_medusa_cart_id", "_fbm_seller_jwt", "_fbm_seller_since", "_fbm_portal_since"]

const fd = (entries: Record<string, string>) => {
  const form = new FormData()
  for (const [key, value] of Object.entries(entries)) form.set(key, value)
  return form
}

let customer: string

/** A signed-in member, with the session's clock. */
function memberSignedIn() {
  customer = customerToken({ login: LOGIN_A, actor: "cus_01", issuedAt: NOW - HOUR })
  h.jar.set("_medusa_jwt", customer)
  h.jar.set("_fbm_portal_since", sinceFor(LOGIN_A, NOW - HOUR))
  h.jar.set("_medusa_cart_id", "cart_01")
}

/** A seller session on the same device, of `login`. */
function sellerOnDevice(login: string, over: { issuedAt?: number; expiresAt?: number } = {}) {
  const token = sellerToken({ login, actor: "mem_01", issuedAt: over.issuedAt ?? NOW - HOUR, expiresAt: over.expiresAt })
  h.jar.set("_fbm_seller_jwt", token)
  h.jar.set("_fbm_seller_since", sinceFor(login, over.issuedAt ?? NOW - HOUR))
  return token
}

beforeEach(() => {
  h.reset()
  h.flags.unifiedPortal = true
  h.revalidateTag.mockClear()
  h.revalidatePath.mockClear()
  h.redirect.mockClear()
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

describe("signout, flag on", () => {
  beforeEach(memberSignedIn)

  it("also ends a seller session of the same login; with no device token it tells no push service, so no store's devices are detached", async () => {
    sellerOnDevice(LOGIN_A)

    await signout()

    // Nothing is sent anywhere: not the store-wide detach the vendor
    // surface's own sign-out makes when it has no token.
    expect(h.calls).toEqual([])
    for (const name of SESSION_COOKIES) {
      expect({ name, left: h.jar.has(name) }).toEqual({ name, left: false })
    }
    expect(h.redirect).toHaveBeenCalledWith("/")
  })

  it("given this device's push token, detaches this device only, with the seller's own token, after every cookie is cleared", async () => {
    const seller = sellerOnDevice(LOGIN_A)
    h.backend([{ ...DETACH, answer: { status: 200, body: { ok: true, detached: true } } }])

    await signout(DEVICE_1)

    expect(h.calls).toHaveLength(1)
    expect(h.calls[0]).toMatchObject({ method: "DELETE", path: "/v1/seller/push-tokens", body: { token: DEVICE_1 } })
    // The ended seller session's own token, and nothing of the customer's.
    expect(h.calls[0].headers.authorization).toBe(`Bearer ${seller}`)
    expect(leaks(h.calls, [customer])).toEqual([])
    // When the push service was asked, the device held none of the session's cookies.
    expect(Object.keys(h.cookiesAtCall[0]).filter((name) => SESSION_COOKIES.includes(name))).toEqual([])
    expect(h.redirect).toHaveBeenCalledWith("/")

    // The same from a form, which is how `<form action={signout}>` calls it.
    h.reset()
    memberSignedIn()
    sellerOnDevice(LOGIN_A)
    h.backend([{ ...DETACH, answer: { status: 200, body: { ok: true, detached: true } } }])
    await signout(fd({ push_token: DEVICE_2 }))
    expect(h.calls.map((c) => c.body)).toEqual([{ token: DEVICE_2 }])
  })

  it.each([
    ["a form with no such field", () => fd({})],
    ["an empty field", () => fd({ push_token: String() })],
    ["an empty string", () => String()],
    ["one shorter than the push service accepts", () => "x".repeat(15)],
    ["one longer than it accepts", () => "x".repeat(4097)],
  ])("a device token that is not one (%s) detaches nothing, and the sessions still end", async (_label, input) => {
    sellerOnDevice(LOGIN_A)

    await signout(input())

    expect(h.calls).toEqual([])
    for (const name of SESSION_COOKIES) {
      expect({ name, left: h.jar.has(name) }).toEqual({ name, left: false })
    }
  })

  it("the shortest and the longest token the push service accepts are passed on", async () => {
    for (const length of [16, 4096]) {
      h.reset()
      memberSignedIn()
      sellerOnDevice(LOGIN_A)
      h.backend([{ ...DETACH, answer: { status: 200, body: { ok: true } } }])
      const device = "x".repeat(length)
      await signout(device)
      expect(h.calls.map((c) => c.body)).toEqual([{ token: device }])
    }
  })

  it("a push service that never answers does not hold the sign-out up: it is given three seconds, and the member is signed out either way", async () => {
    sellerOnDevice(LOGIN_A)
    h.backend([{ ...DETACH, answer: "never" }])
    // Three seconds is too long to sit through here. Record what the request
    // asked for, and let the wait end after a few milliseconds instead.
    const asked: number[] = []
    const realTimeout = AbortSignal.timeout.bind(AbortSignal)
    const timeout = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => {
      asked.push(ms)
      return realTimeout(5)
    })

    await signout(DEVICE_1)

    expect(asked).toEqual([PUSH_DETACH_TIMEOUT_MS])
    expect(PUSH_DETACH_TIMEOUT_MS).toBe(3_000)
    expect(h.calls).toHaveLength(1)
    for (const name of SESSION_COOKIES) {
      expect({ name, left: h.jar.has(name) }).toEqual({ name, left: false })
    }
    expect(h.redirect).toHaveBeenCalledWith("/")
    timeout.mockRestore()
  })

  it.each([
    ["answers 500", { status: 500, body: {} }],
    ["answers 401", { status: 401, body: { message: "Unauthorized" } }],
    ["does not answer", "network_error"],
  ] as const)("still signs both sessions out when the push detach %s, and logs no token", async (_label, answer) => {
    const seller = sellerOnDevice(LOGIN_A)
    h.backend([{ ...DETACH, answer }])

    await signout(DEVICE_1)

    for (const name of SESSION_COOKIES) {
      expect({ name, left: h.jar.has(name) }).toEqual({ name, left: false })
    }
    expect(h.redirect).toHaveBeenCalledWith("/")
    expect(h.logs.length).toBeGreaterThan(0)
    expect(leaks(h.logs, [seller, customer, DEVICE_1])).toEqual([])
  })

  it("the same device with the flag off: the seller session stays, and the device token is not read", async () => {
    h.flags.unifiedPortal = false
    const seller = sellerOnDevice(LOGIN_A)

    await signout(DEVICE_1)

    expect(h.calls).toEqual([])
    expect(h.jar.get("_fbm_seller_jwt")).toBe(seller)
    expect(h.jar.has("_fbm_seller_since")).toBe(true)
    expect(h.jar.has("_fbm_portal_since")).toBe(true)
    expect(h.jar.has("_medusa_jwt")).toBe(false)
  })

  it("leaves another login's seller session alone, device token or not: it is not this member's to end", async () => {
    for (const input of [undefined, DEVICE_1]) {
      h.reset()
      memberSignedIn()
      const others = sellerOnDevice(LOGIN_B)

      await signout(input)

      expect(h.calls).toEqual([])
      expect(h.jar.get("_fbm_seller_jwt")).toBe(others)
      expect(h.jar.get("_fbm_seller_since")).toBe(sinceFor(LOGIN_B, NOW - HOUR))
      expect(h.writesTo("_fbm_seller_jwt")).toEqual([])
      expect(h.writesTo("_fbm_seller_since")).toEqual([])
      // The member's own session is gone all the same.
      expect(h.jar.has("_medusa_jwt")).toBe(false)
      expect(h.jar.has("_fbm_portal_since")).toBe(false)
      expect(h.redirect).toHaveBeenCalledWith("/")
    }
  })

  it("compares the login, not the actor: a seller token with the member's actor id under another login stays", async () => {
    const lookalike = sellerToken({ login: LOGIN_B, actor: "cus_01", issuedAt: NOW - HOUR })
    h.jar.set("_fbm_seller_jwt", lookalike)

    await signout(DEVICE_1)

    expect(h.calls).toEqual([])
    expect(h.jar.get("_fbm_seller_jwt")).toBe(lookalike)
  })

  it("leaves a seller session alone when the customer token is already gone or cannot say whose it is", async () => {
    for (const value of [undefined, "garbage", makeToken({ actor_id: "cus_01", actor_type: "customer" })]) {
      h.reset()
      if (value !== undefined) h.jar.set("_medusa_jwt", value)
      const seller = sellerOnDevice(LOGIN_A)

      await signout(DEVICE_1)

      expect(h.calls).toEqual([])
      expect(h.jar.get("_fbm_seller_jwt")).toBe(seller)
    }
  })

  it("clears an expired seller cookie of the same login too", async () => {
    sellerOnDevice(LOGIN_A, { issuedAt: NOW - 2 * DAY, expiresAt: NOW - DAY })

    await signout()

    expect(h.calls).toEqual([])
    expect(h.jar.has("_fbm_seller_jwt")).toBe(false)
    expect(h.jar.has("_fbm_seller_since")).toBe(false)
    expect(h.jar.has("_medusa_jwt")).toBe(false)
  })

  it("with no seller session, ends the customer session and forgets when it started", async () => {
    await signout(DEVICE_1)
    expect(h.calls).toEqual([])
    expect(h.jar.has("_medusa_jwt")).toBe(false)
    expect(h.jar.has("_fbm_portal_since")).toBe(false)
  })
})

describe("deleteCustomerAccount, flag on", () => {
  beforeEach(memberSignedIn)

  it("after the deletion, also ends a seller session of the same login, and detaches this device once the cookies are cleared", async () => {
    const seller = sellerOnDevice(LOGIN_A)
    h.backend([
      { ...DELETION, answer: { status: 200, body: { deleted: true } } },
      { ...DETACH, answer: { status: 200, body: { ok: true } } },
    ])

    await expect(deleteCustomerAccount(DEVICE_1)).resolves.toEqual({ success: true })

    // Each request carries its own session's token.
    expect(h.calls.map((c) => [c.path, c.headers.authorization, c.body])).toEqual([
      ["/store/customers/me/deletion", `Bearer ${customer}`, null],
      ["/v1/seller/push-tokens", `Bearer ${seller}`, { token: DEVICE_1 }],
    ])
    // The deletion was asked for with the session in place; the push service after it was gone.
    expect(Object.keys(h.cookiesAtCall[0])).toEqual(expect.arrayContaining(["_medusa_jwt", "_fbm_seller_jwt"]))
    expect(Object.keys(h.cookiesAtCall[1]).filter((name) => SESSION_COOKIES.includes(name))).toEqual([])
    for (const name of SESSION_COOKIES) {
      expect({ name, left: h.jar.has(name) }).toEqual({ name, left: false })
    }
  })

  it("with no device token, ends the seller session and detaches nothing", async () => {
    sellerOnDevice(LOGIN_A)
    h.backend([{ ...DELETION, answer: { status: 200, body: { deleted: true } } }])

    await expect(deleteCustomerAccount()).resolves.toEqual({ success: true })

    expect(h.calls.map((c) => c.path)).toEqual(["/store/customers/me/deletion"])
    for (const name of SESSION_COOKIES) {
      expect({ name, left: h.jar.has(name) }).toEqual({ name, left: false })
    }
  })

  it("the same device with the flag off: the seller session stays", async () => {
    h.flags.unifiedPortal = false
    const seller = sellerOnDevice(LOGIN_A)
    h.backend([{ ...DELETION, answer: { status: 200, body: { deleted: true } } }])

    await expect(deleteCustomerAccount(DEVICE_1)).resolves.toEqual({ success: true })

    expect(h.calls.map((c) => c.path)).toEqual(["/store/customers/me/deletion"])
    expect(h.jar.get("_fbm_seller_jwt")).toBe(seller)
    expect(h.jar.has("_fbm_portal_since")).toBe(true)
  })

  it("leaves another login's seller session alone", async () => {
    const others = sellerOnDevice(LOGIN_B)
    h.backend([{ ...DELETION, answer: { status: 200, body: { deleted: true } } }])

    await expect(deleteCustomerAccount(DEVICE_1)).resolves.toEqual({ success: true })

    expect(h.calls.map((c) => c.path)).toEqual(["/store/customers/me/deletion"])
    expect(h.jar.get("_fbm_seller_jwt")).toBe(others)
  })

  it.each([503, 500])("a deletion the backend refused (%s) ends no session", async (status) => {
    const seller = sellerOnDevice(LOGIN_A)
    h.backend([{ ...DELETION, answer: { status, body: { message: "no" } } }])

    await expect(deleteCustomerAccount()).resolves.toMatchObject({ success: false })

    expect(h.writes).toEqual([])
    expect(h.jar.get("_medusa_jwt")).toBe(customer)
    expect(h.jar.get("_fbm_seller_jwt")).toBe(seller)
  })
})

describe("a sign-in records when the customer session started, flag on", () => {
  let password: string
  beforeEach(() => {
    password = newTestPassword("portal")
    h.jar.set("_medusa_cache_id", "cache1")
  })

  it("login: from the token the backend answered", async () => {
    const token = customerToken({ login: LOGIN_A, actor: "cus_01", issuedAt: NOW })
    h.backend([
      { method: "POST", path: "/auth/customer/emailpass", answer: { status: 200, body: { token } } },
      { method: "GET", path: "/store/customers/me", answer: { status: 200, body: { customer: { id: "cus_01" } } } },
    ])

    await expect(login(fd({ email: EMAIL, password }))).resolves.toBeUndefined()

    expect(h.writesTo("_fbm_portal_since")).toEqual([
      { name: "_fbm_portal_since", value: sinceFor(LOGIN_A, NOW), options: SINCE_COOKIE_OPTIONS },
    ])
    expect(h.jar.get("_medusa_jwt")).toBe(token)
  })

  it("login: a session started this way is one the keeper will renew", async () => {
    h.backend([
      { method: "POST", path: "/auth/customer/emailpass", answer: { status: 200, body: { token: customerToken({ login: LOGIN_A, actor: "cus_01", issuedAt: NOW }) } } },
      { method: "GET", path: "/store/customers/me", answer: { status: 200, body: { customer: { id: "cus_01" } } } },
    ])
    await login(fd({ email: EMAIL, password }))

    vi.setSystemTime(NOW + 20 * HOUR)
    const fresh = customerToken({ login: LOGIN_A, actor: "cus_01", issuedAt: NOW + 20 * HOUR })
    h.backend([{ method: "POST", path: "/auth/token/refresh", answer: { status: 200, body: { token: fresh } } }])
    await expect(refreshCustomerSession()).resolves.toEqual({ refreshed: true })
    expect(h.jar.get("_medusa_jwt")).toBe(fresh)
    // The start on record is still the sign-in's.
    expect(h.jar.get("_fbm_portal_since")).toBe(sinceFor(LOGIN_A, NOW))
  })

  it("login: signing in again starts a new clock", async () => {
    h.jar.set("_fbm_portal_since", sinceFor(LOGIN_A, NOW - 6 * DAY))
    h.backend([
      { method: "POST", path: "/auth/customer/emailpass", answer: { status: 200, body: { token: customerToken({ login: LOGIN_A, actor: "cus_01", issuedAt: NOW }) } } },
      { method: "GET", path: "/store/customers/me", answer: { status: 200, body: { customer: { id: "cus_01" } } } },
    ])
    await login(fd({ email: EMAIL, password }))
    expect(h.jar.get("_fbm_portal_since")).toBe(sinceFor(LOGIN_A, NOW))
  })

  it("login that finishes an unfinished sign-up: from the refreshed token it keeps", async () => {
    const registration = customerToken({ login: LOGIN_A, issuedAt: NOW - HOUR })
    const refreshed = customerToken({ login: LOGIN_A, actor: "cus_01", issuedAt: NOW })
    h.backend([
      { method: "POST", path: "/auth/customer/emailpass", answer: { status: 200, body: { token: registration } } },
      { method: "POST", path: "/store/customers", answer: { status: 200, body: { customer: { id: "cus_01" } } } },
      { method: "POST", path: "/auth/token/refresh", answer: { status: 200, body: { token: refreshed } } },
    ])

    await expect(login(fd({ email: EMAIL, password }))).resolves.toBeUndefined()

    expect(h.jar.get("_medusa_jwt")).toBe(refreshed)
    expect(h.jar.get("_fbm_portal_since")).toBe(sinceFor(LOGIN_A, NOW))
  })

  it("login: no clock for a sign-in that keeps no session", async () => {
    // A vendor-only login: the password is right, and no shopper session is kept.
    const vendorOnly = customerToken({ login: LOGIN_A, issuedAt: NOW, appMetadata: { seller_id: "sel_01" } })
    h.backend([{ method: "POST", path: "/auth/customer/emailpass", answer: { status: 200, body: { token: vendorOnly } } }])

    await expect(login(fd({ email: EMAIL, password }))).resolves.toMatchObject({ code: "vendor_account" })
    expect(h.jar.has("_medusa_jwt")).toBe(false)
    expect(h.writesTo("_fbm_portal_since")).toEqual([])

    // A token the backend then refuses.
    h.reset()
    h.backend([
      { method: "POST", path: "/auth/customer/emailpass", answer: { status: 200, body: { token: customerToken({ login: LOGIN_A, actor: "cus_gone", issuedAt: NOW }) } } },
      { method: "GET", path: "/store/customers/me", answer: { status: 401, body: { message: "Unauthorized" } } },
    ])
    await expect(login(fd({ email: EMAIL, password }))).resolves.toMatchObject({ error: expect.any(String) })
    expect(h.jar.has("_medusa_jwt")).toBe(false)
    expect(h.writesTo("_fbm_portal_since")).toEqual([])

    // A wrong password.
    h.reset()
    h.backend([{ method: "POST", path: "/auth/customer/emailpass", answer: { status: 401, body: { message: "Invalid email or password" } } }])
    await expect(login(fd({ email: EMAIL, password }))).resolves.toMatchObject({ error: expect.any(String) })
    expect(h.writes).toEqual([])
  })

  it("signup: from the refreshed token it keeps", async () => {
    const registration = customerToken({ login: LOGIN_A, issuedAt: NOW - HOUR })
    const refreshed = customerToken({ login: LOGIN_A, actor: "cus_01", issuedAt: NOW })
    h.backend([
      { method: "POST", path: "/auth/customer/emailpass/register", answer: { status: 200, body: { token: registration } } },
      { method: "POST", path: "/store/customers", answer: { status: 200, body: { customer: { id: "cus_01" } } } },
      { method: "POST", path: "/auth/token/refresh", answer: { status: 200, body: { token: refreshed } } },
    ])

    await expect(signup(fd({ email: EMAIL, password, first_name: "Ada", last_name: "L", phone: "555" }))).resolves.toEqual({ id: "cus_01" })

    expect(h.jar.get("_medusa_jwt")).toBe(refreshed)
    expect(h.writesTo("_fbm_portal_since")).toEqual([
      { name: "_fbm_portal_since", value: sinceFor(LOGIN_A, NOW), options: SINCE_COOKIE_OPTIONS },
    ])
  })

  it("a token that cannot say when it was issued leaves no clock, and an old one is removed", async () => {
    h.jar.set("_fbm_portal_since", sinceFor(LOGIN_A, NOW - 6 * DAY))
    const noIat = makeToken({ actor_id: "cus_01", actor_type: "customer", auth_identity_id: LOGIN_A, exp: (NOW + DAY) / 1000 })
    h.backend([
      { method: "POST", path: "/auth/customer/emailpass", answer: { status: 200, body: { token: noIat } } },
      { method: "GET", path: "/store/customers/me", answer: { status: 200, body: { customer: { id: "cus_01" } } } },
    ])

    await expect(login(fd({ email: EMAIL, password }))).resolves.toBeUndefined()

    expect(h.jar.get("_medusa_jwt")).toBe(noIat)
    expect(h.jar.has("_fbm_portal_since")).toBe(false)
  })
})
