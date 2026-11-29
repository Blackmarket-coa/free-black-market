import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

/**
 * With the portal flag off, the shopper's sign-in, sign-up, sign-out and
 * account deletion do exactly what they did before the member portal's
 * session work: the same backend requests with the same bearer, the same
 * cookie reads and writes with the same options, in the same order.
 *
 * Each case records everything the action does at its two edges (the cookie
 * jar and the backend) and compares the whole record with the one the code
 * at `fa6aff16` (before the portal's storefront work) produces. This file
 * uses only what existed at that commit, so it runs against that commit's
 * `customer.ts`, `vendor-auth.ts`, `cookies.ts` and `seller-token.ts` too,
 * and passes there unchanged: that run is how the expected records were
 * confirmed to be "before", not copied from "after".
 *
 * A seller session of the SAME login is on the device in every case, because
 * that is what the flag-on code would act on. With the flag off it is never
 * read and never touched.
 *
 * The seller keeper's cap is the one thing that is not behind the flag, on
 * purpose (plan §3, §10 answer 5); it is pinned in vendor-auth.test.ts.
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
import {
  HOUR,
  NOW,
  customerToken,
  newTestPassword,
  sellerToken,
  sinceFor,
} from "./support/portal-harness"

const LOGIN_A = "authid_01AAAAAAAAAAAAAAAAAAAAAAAA"
const EMAIL = "ada@example.test"
const REMOVED = { maxAge: -1 }
const SESSION_COOKIE = { maxAge: 7 * 24 * 60 * 60, httpOnly: true, sameSite: "lax", secure: false }

let reads: string[]
let seller: string
let tokens: Record<string, string>

/** Which known token a request carried, by name, so a record never holds a token. */
const bearerOf = (authorization: string | undefined): string => {
  if (!authorization) return "none"
  const match = Object.entries(tokens).find(([, token]) => authorization === `Bearer ${token}`)
  return match ? match[0] : "unknown"
}

/** Everything the action did at its two edges. */
const record = () => ({
  requests: h.calls.map((c) => ({ request: `${c.method} ${c.path}`, bearer: bearerOf(c.headers.authorization), body: c.body })),
  reads,
  writes: h.writes.map((w) => ({
    ...w,
    value: Object.entries(tokens).find(([, token]) => token === w.value)?.[0] ?? w.value,
  })),
  revalidated: h.revalidateTag.mock.calls.map(([tag]) => tag),
  redirected: h.redirect.mock.calls.map(([to]) => to),
})

const fd = (entries: Record<string, string>) => {
  const form = new FormData()
  for (const [key, value] of Object.entries(entries)) form.set(key, value)
  return form
}

beforeEach(() => {
  h.reset()
  h.flags.unifiedPortal = false
  h.revalidateTag.mockClear()
  h.revalidatePath.mockClear()
  h.redirect.mockClear()
  vi.stubGlobal("fetch", h.fetch)
  vi.useFakeTimers({ toFake: ["Date"] })
  vi.setSystemTime(NOW)

  reads = []
  const get = h.cookies.get
  vi.spyOn(h.cookies, "get").mockImplementation((name: string) => {
    reads.push(name)
    return get(name)
  })

  // What is on the device besides the shopper's own session: a seller
  // session of the same login, both sessions' clocks, a cart, a cache id.
  seller = sellerToken({ login: LOGIN_A, actor: "mem_01", issuedAt: NOW - HOUR })
  tokens = { seller }
  h.jar.set("_fbm_seller_jwt", seller)
  h.jar.set("_fbm_seller_since", sinceFor(LOGIN_A, NOW - HOUR))
  h.jar.set("_fbm_portal_since", sinceFor(LOGIN_A, NOW - HOUR))
  h.jar.set("_medusa_cache_id", "cache1")
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  expect(h.unexpected).toEqual([])
  // The seller session of the same login, and both clocks, are as they were.
  expect(h.jar.get("_fbm_seller_jwt")).toBe(seller)
  expect(h.jar.get("_fbm_seller_since")).toBe(sinceFor(LOGIN_A, NOW - HOUR))
  expect(h.jar.get("_fbm_portal_since")).toBe(sinceFor(LOGIN_A, NOW - HOUR))
  expect(h.revalidatePath).not.toHaveBeenCalled()
})

describe("with the portal flag off, as before the portal", () => {
  it("signout clears the shopper's token and cart, and nothing else", async () => {
    tokens.customer = customerToken({ login: LOGIN_A, actor: "cus_01", issuedAt: NOW - HOUR })
    h.jar.set("_medusa_jwt", tokens.customer)
    h.jar.set("_medusa_cart_id", "cart_01")

    await signout()

    expect(record()).toEqual({
      requests: [],
      reads: ["_medusa_cache_id", "_medusa_cache_id"],
      writes: [
        { name: "_medusa_jwt", value: "", options: REMOVED },
        { name: "_medusa_cart_id", value: "", options: REMOVED },
      ],
      revalidated: ["customers-cache1", "carts-cache1"],
      redirected: ["/"],
    })
  })

  it("deleteCustomerAccount deletes with the shopper's token, then clears the shopper's session only", async () => {
    tokens.customer = customerToken({ login: LOGIN_A, actor: "cus_01", issuedAt: NOW - HOUR })
    h.jar.set("_medusa_jwt", tokens.customer)
    h.jar.set("_medusa_cart_id", "cart_01")
    h.backend([{ method: "POST", path: "/store/customers/me/deletion", answer: { status: 200, body: { deleted: true } } }])

    await expect(deleteCustomerAccount()).resolves.toEqual({ success: true })

    expect(record()).toEqual({
      requests: [{ request: "POST /store/customers/me/deletion", bearer: "customer", body: null }],
      reads: ["_medusa_jwt", "_medusa_cache_id", "_medusa_cache_id"],
      writes: [
        { name: "_medusa_jwt", value: "", options: REMOVED },
        { name: "_medusa_cart_id", value: "", options: REMOVED },
      ],
      revalidated: ["customers-cache1", "carts-cache1"],
      redirected: [],
    })
  })

  it("login stores the token and writes no other cookie", async () => {
    const password = newTestPassword("login")
    tokens.customer = customerToken({ login: LOGIN_A, actor: "cus_01", issuedAt: NOW })
    h.backend([
      { method: "POST", path: "/auth/customer/emailpass", answer: { status: 200, body: { token: tokens.customer } } },
      { method: "GET", path: "/store/customers/me", answer: { status: 200, body: { customer: { id: "cus_01" } } } },
    ])

    await expect(login(fd({ email: EMAIL, password }))).resolves.toBeUndefined()

    expect(record()).toEqual({
      requests: [
        { request: "POST /auth/customer/emailpass", bearer: "none", body: { email: EMAIL, password } },
        { request: "GET /store/customers/me", bearer: "customer", body: null },
      ],
      reads: ["_medusa_jwt", "_medusa_cache_id", "_medusa_cart_id"],
      writes: [{ name: "_medusa_jwt", value: "customer", options: SESSION_COOKIE }],
      revalidated: ["customers-cache1"],
      redirected: [],
    })
  })

  it("login that finishes an unfinished sign-up stores the refreshed token and writes no other cookie", async () => {
    const password = newTestPassword("finish")
    tokens.registration = customerToken({ login: LOGIN_A, issuedAt: NOW })
    tokens.customer = customerToken({ login: LOGIN_A, actor: "cus_01", issuedAt: NOW })
    h.backend([
      { method: "POST", path: "/auth/customer/emailpass", answer: { status: 200, body: { token: tokens.registration } } },
      { method: "POST", path: "/store/customers", answer: { status: 200, body: { customer: { id: "cus_01" } } } },
      { method: "POST", path: "/auth/token/refresh", answer: { status: 200, body: { token: tokens.customer } } },
    ])

    await expect(login(fd({ email: EMAIL, password }))).resolves.toBeUndefined()

    expect(record()).toEqual({
      requests: [
        { request: "POST /auth/customer/emailpass", bearer: "none", body: { email: EMAIL, password } },
        { request: "POST /store/customers", bearer: "registration", body: { email: EMAIL } },
        { request: "POST /auth/token/refresh", bearer: "registration", body: null },
      ],
      reads: ["_medusa_cache_id", "_medusa_cart_id"],
      writes: [
        { name: "_medusa_jwt", value: "", options: REMOVED },
        { name: "_medusa_jwt", value: "customer", options: SESSION_COOKIE },
      ],
      revalidated: ["customers-cache1"],
      redirected: [],
    })
  })

  it("signup stores the refreshed token and writes no other cookie", async () => {
    const password = newTestPassword("signup")
    tokens.registration = customerToken({ login: LOGIN_A, issuedAt: NOW })
    tokens.customer = customerToken({ login: LOGIN_A, actor: "cus_01", issuedAt: NOW })
    const profile = { email: EMAIL, first_name: "Ada", last_name: "L", phone: "555" }
    h.backend([
      { method: "POST", path: "/auth/customer/emailpass/register", answer: { status: 200, body: { token: tokens.registration } } },
      { method: "POST", path: "/store/customers", answer: { status: 200, body: { customer: { id: "cus_01" } } } },
      { method: "POST", path: "/auth/token/refresh", answer: { status: 200, body: { token: tokens.customer } } },
    ])

    await expect(signup(fd({ ...profile, password }))).resolves.toEqual({ id: "cus_01" })

    expect(record()).toEqual({
      requests: [
        { request: "POST /auth/customer/emailpass/register", bearer: "none", body: { email: EMAIL, password } },
        { request: "POST /store/customers", bearer: "registration", body: profile },
        { request: "POST /auth/token/refresh", bearer: "registration", body: null },
      ],
      reads: ["_medusa_cache_id", "_medusa_cart_id"],
      writes: [{ name: "_medusa_jwt", value: "customer", options: SESSION_COOKIE }],
      revalidated: ["customers-cache1"],
      redirected: [],
    })
  })
})
