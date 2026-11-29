import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

/**
 * What the portal flag adds to the shopper's sign-in, sign-out and account
 * deletion (lib/data/customer.ts), run for real between a cookie jar and a
 * declared backend:
 *
 * - a sign-in starts the customer session's clock (`_fbm_portal_since`), from
 *   the token that was just issued for the password;
 * - ending the customer session also ends a seller session of the SAME login
 *   on the device (owner's answer 5), and leaves any other login's alone.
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
import {
  DAY,
  HOUR,
  NOW,
  customerToken,
  leaks,
  makeToken,
  newTestPassword,
  sellerToken,
  sinceFor,
} from "./support/portal-harness"

const LOGIN_A = "authid_01AAAAAAAAAAAAAAAAAAAAAAAA"
const LOGIN_B = "authid_01BBBBBBBBBBBBBBBBBBBBBBBB"
const EMAIL = "ada@example.test"
const DETACH = { method: "DELETE", path: "/v1/seller/push-tokens" }
const DELETION = { method: "POST", path: "/store/customers/me/deletion" }
const SINCE_COOKIE_OPTIONS = { maxAge: 7 * 24 * 60 * 60, httpOnly: true, sameSite: "lax", secure: false, path: "/" }
/** Two devices' push registrations, assembled here rather than written out. */
const DEVICE_1 = ["device", "push", 1].join("-")
const DEVICE_2 = ["device", "push", 2].join("-")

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

  it("also signs out a seller session of the same login, with the seller's own token", async () => {
    const seller = sellerOnDevice(LOGIN_A)
    h.backend([{ ...DETACH, answer: { status: 200, body: { ok: true, detached: true } } }])

    await signout()

    // The device's seller pushes are detached by the seller token, and by
    // nothing else: the customer token is not sent with it.
    expect(h.calls).toHaveLength(1)
    expect(h.calls[0]).toMatchObject({ method: "DELETE", path: "/v1/seller/push-tokens", body: {} })
    expect(h.calls[0].headers.authorization).toBe(`Bearer ${seller}`)
    expect(leaks(h.calls, [customer])).toEqual([])

    for (const name of ["_medusa_jwt", "_medusa_cart_id", "_fbm_seller_jwt", "_fbm_seller_since", "_fbm_portal_since"]) {
      expect({ name, left: h.jar.has(name) }).toEqual({ name, left: false })
    }
    expect(h.redirect).toHaveBeenCalledWith("/")
  })

  it("given this device's push token, detaches this device only", async () => {
    const seller = sellerOnDevice(LOGIN_A)
    h.backend([{ ...DETACH, answer: { status: 200, body: { ok: true, detached: true } } }])

    await signout(DEVICE_1)

    expect(h.calls).toHaveLength(1)
    expect(h.calls[0].body).toEqual({ token: DEVICE_1 })
    expect(h.calls[0].headers.authorization).toBe(`Bearer ${seller}`)

    // The same from a form, which is how `<form action={signout}>` calls it.
    h.reset()
    memberSignedIn()
    sellerOnDevice(LOGIN_A)
    h.backend([{ ...DETACH, answer: { status: 200, body: { ok: true, detached: true } } }])
    await signout(fd({ push_token: DEVICE_2 }))
    expect(h.calls.map((c) => c.body)).toEqual([{ token: DEVICE_2 }])

    // A form with no such field, or a value that is not a token: every device, as with no argument.
    for (const input of [fd({}), fd({ push_token: String() }), "", "x".repeat(4097)]) {
      h.reset()
      memberSignedIn()
      sellerOnDevice(LOGIN_A)
      h.backend([{ ...DETACH, answer: { status: 200, body: { ok: true } } }])
      await signout(input)
      expect(h.calls.map((c) => c.body)).toEqual([{}])
    }
  })

  it("the same device with the flag off: the seller session stays", async () => {
    h.flags.unifiedPortal = false
    const seller = sellerOnDevice(LOGIN_A)

    await signout(DEVICE_1)

    expect(h.calls).toEqual([])
    expect(h.jar.get("_fbm_seller_jwt")).toBe(seller)
    expect(h.jar.has("_fbm_seller_since")).toBe(true)
    expect(h.jar.has("_fbm_portal_since")).toBe(true)
    expect(h.jar.has("_medusa_jwt")).toBe(false)
  })

  it("leaves another login's seller session alone: it is not this member's to end", async () => {
    const others = sellerOnDevice(LOGIN_B)

    await signout()

    expect(h.calls).toEqual([])
    expect(h.jar.get("_fbm_seller_jwt")).toBe(others)
    expect(h.jar.get("_fbm_seller_since")).toBe(sinceFor(LOGIN_B, NOW - HOUR))
    expect(h.writesTo("_fbm_seller_jwt")).toEqual([])
    // The member's own session is gone all the same.
    expect(h.jar.has("_medusa_jwt")).toBe(false)
    expect(h.jar.has("_fbm_portal_since")).toBe(false)
    expect(h.redirect).toHaveBeenCalledWith("/")
  })

  it("compares the login, not the actor: a seller token with the member's actor id under another login stays", async () => {
    const lookalike = sellerToken({ login: LOGIN_B, actor: "cus_01", issuedAt: NOW - HOUR })
    h.jar.set("_fbm_seller_jwt", lookalike)

    await signout()

    expect(h.calls).toEqual([])
    expect(h.jar.get("_fbm_seller_jwt")).toBe(lookalike)
  })

  it("leaves a seller session alone when the customer token is already gone or cannot say whose it is", async () => {
    for (const value of [undefined, "garbage", makeToken({ actor_id: "cus_01", actor_type: "customer" })]) {
      h.reset()
      if (value !== undefined) h.jar.set("_medusa_jwt", value)
      const seller = sellerOnDevice(LOGIN_A)

      await signout()

      expect(h.calls).toEqual([])
      expect(h.jar.get("_fbm_seller_jwt")).toBe(seller)
    }
  })

  it("clears an expired seller cookie of the same login too", async () => {
    sellerOnDevice(LOGIN_A, { issuedAt: NOW - 2 * DAY, expiresAt: NOW - DAY })
    h.backend([{ ...DETACH, answer: { status: 401, body: { message: "Unauthorized" } } }])

    await signout()

    expect(h.jar.has("_fbm_seller_jwt")).toBe(false)
    expect(h.jar.has("_medusa_jwt")).toBe(false)
  })

  it.each([
    ["answers 500", { status: 500, body: {} }],
    ["does not answer", "network_error"],
  ] as const)("still signs both sessions out when the push detach %s", async (_label, answer) => {
    sellerOnDevice(LOGIN_A)
    h.backend([{ ...DETACH, answer }])

    await signout()

    expect(h.jar.has("_fbm_seller_jwt")).toBe(false)
    expect(h.jar.has("_medusa_jwt")).toBe(false)
    expect(h.redirect).toHaveBeenCalledWith("/")
  })

  it("with no seller session, ends the customer session and its clock", async () => {
    await signout()
    expect(h.calls).toEqual([])
    expect(h.jar.has("_medusa_jwt")).toBe(false)
    expect(h.jar.has("_fbm_portal_since")).toBe(false)
  })

  it("logs no token", async () => {
    const seller = sellerOnDevice(LOGIN_A)
    h.backend([{ ...DETACH, answer: "network_error" }])
    await signout()
    expect(leaks(h.logs, [seller, customer])).toEqual([])
  })
})

describe("deleteCustomerAccount, flag on", () => {
  beforeEach(memberSignedIn)

  it("after the deletion, also signs out a seller session of the same login", async () => {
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
    for (const name of ["_medusa_jwt", "_fbm_seller_jwt", "_fbm_seller_since", "_fbm_portal_since"]) {
      expect({ name, left: h.jar.has(name) }).toEqual({ name, left: false })
    }
  })

  it("the same device with the flag off: the seller session stays", async () => {
    h.flags.unifiedPortal = false
    const seller = sellerOnDevice(LOGIN_A)
    h.backend([{ ...DELETION, answer: { status: 200, body: { deleted: true } } }])

    await expect(deleteCustomerAccount()).resolves.toEqual({ success: true })

    expect(h.calls.map((c) => c.path)).toEqual(["/store/customers/me/deletion"])
    expect(h.jar.get("_fbm_seller_jwt")).toBe(seller)
    expect(h.jar.has("_fbm_portal_since")).toBe(true)
  })

  it("leaves another login's seller session alone", async () => {
    const others = sellerOnDevice(LOGIN_B)
    h.backend([{ ...DELETION, answer: { status: 200, body: { deleted: true } } }])

    await expect(deleteCustomerAccount()).resolves.toEqual({ success: true })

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

describe("a sign-in starts the customer session's clock, flag on", () => {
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

  it("login: a session started this way is the one the keeper will refresh, until its cap", async () => {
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
    // The clock is still the sign-in's.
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
