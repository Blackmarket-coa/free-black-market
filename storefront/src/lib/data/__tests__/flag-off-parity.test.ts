import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

/**
 * With the portal flag off, the storefront does exactly what it did before
 * the member portal's session work, at its two edges: the same backend
 * requests with the same bearer, the same cookie reads and writes with the
 * same options, in the same order.
 *
 * Three surfaces are recorded:
 *
 * - the shopper's sign-in, sign-up, sign-out and account deletion
 *   (lib/data/customer.ts);
 * - the `/vendor` keeper: `refreshSellerSession` (lib/data/vendor-auth.ts),
 *   and `VendorSessionKeeper`, the component every vendor page mounts to
 *   run it, mounted as React mounts it;
 * - the `/vendor` sign-in and sign-out, `sellerLogin` and `sellerLogout`.
 *
 * Each case records everything the action does and compares the whole record
 * with the one the code at `fa6aff16` (before the portal's storefront work)
 * produces. This file uses only what existed at that commit, so it runs
 * against that commit's `customer.ts`, `vendor-auth.ts`, `cookies.ts`,
 * `seller-token.ts` and `VendorSessionKeeper.tsx` too, and passes there
 * unchanged: that run is how the expected records were confirmed to be
 * "before", not copied from "after".
 *
 * What the flag-on code would act on is on the device in every case: a
 * seller session of the SAME login for the shopper's actions, and both
 * since-cookies. With the flag off none of it is read or touched.
 *
 * One thing is NOT identical with the flag off, on purpose (the lead's
 * decision A): `sellerLogin` also writes `_fbm_seller_since`, and
 * `sellerLogout` also clears it, so that a session begun before the flag is
 * turned on has its start on record. Nothing reads that cookie while the
 * flag is off. The `/vendor` sign-in and sign-out records below leave out
 * writes to that one cookie, by name, and nothing else; the writes
 * themselves are pinned in vendor-auth.test.ts.
 *
 * And one thing about `sellerLogout` is deliberately not the same, with the
 * flag off too, and is outside what these records hold (each lists requests
 * and cookie writes apart, not interleaved): its push detach is now given
 * three seconds (`PUSH_DETACH_TIMEOUT_MS`), and the seller cookies are
 * cleared before it is sent rather than after it answers. The request, its
 * bearer, its body and every cookie write are as before, which is what the
 * records below check. The bound and the order are pinned in
 * vendor-auth.test.ts.
 */
const h = await vi.hoisted(async () => {
  const harness = await import("./support/portal-harness")
  process.env.MEDUSA_BACKEND_URL = harness.BACKEND_URL
  process.env.NEXT_PUBLIC_MEDUSA_PUBLISHABLE_KEY = harness.PUBLISHABLE_KEY
  return harness.createHarness()
})

/** The effects a mounted component asked React to run, in order. */
const mounted = vi.hoisted(() => ({ effects: [] as Array<{ run: () => unknown; deps: unknown }> }))

vi.mock("next/headers", () => ({ cookies: async () => h.cookies }))
vi.mock("next/cache", () => ({ revalidatePath: h.revalidatePath, revalidateTag: h.revalidateTag }))
vi.mock("next/navigation", () => ({ redirect: h.redirect }))
vi.mock("@/lib/feature-flags", () => ({ phase1ModuleFlags: h.flags }))
vi.mock("@/lib/logger", () => ({ logger: h.logger }))
// No DOM: a component is called as the function it is, and the effect it
// registers is run by the test, which is what React does once on mount for
// an effect with no dependencies.
vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>()
  return {
    ...actual,
    useEffect: (run: () => unknown, deps: unknown) => {
      mounted.effects.push({ run, deps })
    },
  }
})

import { VendorSessionKeeper } from "@/components/providers/VendorSessionKeeper"
import { deleteCustomerAccount, login, signout, signup } from "@/lib/data/customer"
import { refreshSellerSession, sellerLogin, sellerLogout } from "@/lib/data/vendor-auth"
import {
  DAY,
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
  tokens = {}
  mounted.effects.length = 0
  const get = h.cookies.get
  vi.spyOn(h.cookies, "get").mockImplementation((name: string) => {
    reads.push(name)
    return get(name)
  })
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
  vi.unstubAllGlobals()
  expect(h.unexpected).toEqual([])
  expect(h.revalidatePath).not.toHaveBeenCalled()
})

describe("the shopper's actions with the portal flag off, as before the portal", () => {
  beforeEach(() => {
    // What is on the device besides the shopper's own session: a seller
    // session of the same login, both sessions' since-cookies, a cache id.
    seller = sellerToken({ login: LOGIN_A, actor: "mem_01", issuedAt: NOW - HOUR })
    tokens = { seller }
    h.jar.set("_fbm_seller_jwt", seller)
    h.jar.set("_fbm_seller_since", sinceFor(LOGIN_A, NOW - HOUR))
    h.jar.set("_fbm_portal_since", sinceFor(LOGIN_A, NOW - HOUR))
    h.jar.set("_medusa_cache_id", "cache1")
  })

  afterEach(() => {
    // The seller session of the same login, and both since-cookies, are as they were.
    expect(h.jar.get("_fbm_seller_jwt")).toBe(seller)
    expect(h.jar.get("_fbm_seller_since")).toBe(sinceFor(LOGIN_A, NOW - HOUR))
    expect(h.jar.get("_fbm_portal_since")).toBe(sinceFor(LOGIN_A, NOW - HOUR))
  })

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

describe("the /vendor keeper with the portal flag off, as before the portal", () => {
  const SELLER_COOKIE = { maxAge: 24 * 60 * 60, httpOnly: true, sameSite: "lax", secure: false, path: "/" }
  const REFRESH = { method: "POST", path: "/auth/token/refresh" }
  let customer: string

  /** A seller token issued `age` ago with a day's life, put on the device. */
  const sellerOnDevice = (age: number, login = LOGIN_A) => {
    tokens.seller = sellerToken({ login, actor: "mem_01", issuedAt: NOW - age })
    h.jar.set("_fbm_seller_jwt", tokens.seller)
  }

  beforeEach(() => {
    // A shopper session on the same device: the keeper has nothing to do with it.
    customer = customerToken({ login: LOGIN_A, actor: "cus_01", issuedAt: NOW - HOUR })
    tokens.customer = customer
    h.jar.set("_medusa_jwt", customer)
    h.jar.set("_fbm_portal_since", sinceFor(LOGIN_A, NOW - HOUR))
  })

  afterEach(() => {
    expect(h.jar.get("_medusa_jwt")).toBe(customer)
    expect(h.jar.get("_fbm_portal_since")).toBe(sinceFor(LOGIN_A, NOW - HOUR))
    expect(h.revalidateTag).not.toHaveBeenCalled()
    expect(h.redirect).not.toHaveBeenCalled()
  })

  it("with no seller session, reads the seller cookie and does nothing", async () => {
    await expect(refreshSellerSession()).resolves.toEqual({ refreshed: false })
    expect(record()).toEqual({ requests: [], reads: ["_fbm_seller_jwt"], writes: [], revalidated: [], redirected: [] })
  })

  it("a token with more than six hours left is left alone", async () => {
    sellerOnDevice(HOUR)
    await expect(refreshSellerSession()).resolves.toEqual({ refreshed: false })
    expect(record()).toEqual({ requests: [], reads: ["_fbm_seller_jwt"], writes: [], revalidated: [], redirected: [] })
  })

  it("an expired token is cleared, and nothing else is written", async () => {
    sellerOnDevice(DAY)
    h.jar.set("_fbm_seller_since", sinceFor(LOGIN_A, NOW - DAY))

    await expect(refreshSellerSession()).resolves.toEqual({ refreshed: false })

    expect(record()).toEqual({
      requests: [],
      reads: ["_fbm_seller_jwt"],
      writes: [{ name: "_fbm_seller_jwt", value: "", options: { maxAge: -1 } }],
      revalidated: [],
      redirected: [],
    })
    expect(h.jar.get("_fbm_seller_since")).toBe(sinceFor(LOGIN_A, NOW - DAY))
  })

  it("a token in its last six hours is renewed with the seller token, with no since-cookie on the device", async () => {
    sellerOnDevice(20 * HOUR)
    tokens.refreshed = sellerToken({ login: LOGIN_A, actor: "mem_01", issuedAt: NOW })
    h.backend([{ ...REFRESH, answer: { status: 200, body: { token: tokens.refreshed } } }])

    await expect(refreshSellerSession()).resolves.toEqual({ refreshed: true })

    expect(record()).toEqual({
      requests: [{ request: "POST /auth/token/refresh", bearer: "seller", body: null }],
      reads: ["_fbm_seller_jwt"],
      writes: [{ name: "_fbm_seller_jwt", value: "refreshed", options: SELLER_COOKIE }],
      revalidated: [],
      redirected: [],
    })
    expect(h.jar.has("_fbm_seller_since")).toBe(false)
  })

  it("a session that began a month ago is renewed all the same, whatever a since-cookie says", async () => {
    sellerOnDevice(20 * HOUR)
    h.jar.set("_fbm_seller_since", sinceFor(LOGIN_A, NOW - 30 * DAY))
    tokens.refreshed = sellerToken({ login: LOGIN_A, actor: "mem_01", issuedAt: NOW })
    h.backend([{ ...REFRESH, answer: { status: 200, body: { token: tokens.refreshed } } }])

    await expect(refreshSellerSession()).resolves.toEqual({ refreshed: true })

    expect(record()).toEqual({
      requests: [{ request: "POST /auth/token/refresh", bearer: "seller", body: null }],
      reads: ["_fbm_seller_jwt"],
      writes: [{ name: "_fbm_seller_jwt", value: "refreshed", options: SELLER_COOKIE }],
      revalidated: [],
      redirected: [],
    })
    expect(h.jar.get("_fbm_seller_since")).toBe(sinceFor(LOGIN_A, NOW - 30 * DAY))
  })

  it("whatever token the backend answers is stored, as it was before", async () => {
    // The flag-on keeper checks the answered token's login, kind and expiry
    // before storing it. The keeper before the portal did not, and with the
    // flag off this is that keeper.
    sellerOnDevice(20 * HOUR)
    tokens.refreshed = sellerToken({ login: "authid_01BBBBBBBBBBBBBBBBBBBBBBBB", issuedAt: NOW, expiresAt: NOW + 30 * DAY })
    h.backend([{ ...REFRESH, answer: { status: 200, body: { token: tokens.refreshed } } }])

    await expect(refreshSellerSession()).resolves.toEqual({ refreshed: true })

    expect(record().writes).toEqual([{ name: "_fbm_seller_jwt", value: "refreshed", options: SELLER_COOKIE }])
  })

  it.each([
    ["401", { status: 401, body: { message: "Unauthorized" } }],
    ["429", { status: 429, body: { type: "rate_limit_exceeded" } }],
    ["500", { status: 500, body: {} }],
    ["a 200 with no token", { status: 200, body: {} }],
  ])("a refresh the backend answers with %s writes nothing and signs nobody out", async (_label, answer) => {
    sellerOnDevice(20 * HOUR)
    h.backend([{ ...REFRESH, answer }])

    await expect(refreshSellerSession()).resolves.toEqual({ refreshed: false })

    expect(record()).toEqual({
      requests: [{ request: "POST /auth/token/refresh", bearer: "seller", body: null }],
      reads: ["_fbm_seller_jwt"],
      writes: [],
      revalidated: [],
      redirected: [],
    })
    expect(h.jar.get("_fbm_seller_jwt")).toBe(tokens.seller)
  })

  describe("VendorSessionKeeper, mounted on a vendor page", () => {
    /** A browser that has the Web Locks API, recording whether anything asked it for a lock. */
    const lockRequest = vi.fn(async (_name: string, _options: unknown, callback: () => Promise<unknown>) => callback())

    beforeEach(() => {
      lockRequest.mockClear()
      vi.stubGlobal("navigator", { locks: { request: lockRequest } })
    })

    /** Mount the keeper as React does: render it, then run the one effect it registered. */
    async function mountKeeper(done: () => boolean) {
      expect(VendorSessionKeeper()).toBeNull()
      expect(mounted.effects).toHaveLength(1)
      expect(mounted.effects[0].deps).toEqual([])
      // Rendering alone did nothing.
      expect(reads).toEqual([])
      mounted.effects[0].run()
      await vi.waitFor(() => expect(done()).toBe(true))
      // Let anything still queued behind it run too.
      await new Promise((resolve) => setTimeout(resolve, 0))
    }

    it("renews a token in its last six hours with exactly the record of the action alone, and takes no lock", async () => {
      sellerOnDevice(20 * HOUR)
      tokens.refreshed = sellerToken({ login: LOGIN_A, actor: "mem_01", issuedAt: NOW })
      h.backend([{ ...REFRESH, answer: { status: 200, body: { token: tokens.refreshed } } }])

      await mountKeeper(() => h.writes.length > 0)

      expect(record()).toEqual({
        requests: [{ request: "POST /auth/token/refresh", bearer: "seller", body: null }],
        reads: ["_fbm_seller_jwt"],
        writes: [{ name: "_fbm_seller_jwt", value: "refreshed", options: SELLER_COOKIE }],
        revalidated: [],
        redirected: [],
      })
      expect(lockRequest).not.toHaveBeenCalled()
    })

    it("with a token that is not due, reads the seller cookie and nothing else, and takes no lock", async () => {
      sellerOnDevice(HOUR)
      h.jar.set("_fbm_seller_since", sinceFor(LOGIN_A, NOW - 30 * DAY))

      await mountKeeper(() => reads.length > 0)

      expect(record()).toEqual({ requests: [], reads: ["_fbm_seller_jwt"], writes: [], revalidated: [], redirected: [] })
      expect(lockRequest).not.toHaveBeenCalled()
    })
  })
})

describe("the /vendor sign-in and sign-out with the portal flag off, as before the portal", () => {
  const SELLER_COOKIE = { maxAge: 24 * 60 * 60, httpOnly: true, sameSite: "lax", secure: false, path: "/" }
  /** The one cookie decision A adds a write to with the flag off. */
  const SELLER_SINCE = "_fbm_seller_since"
  let customer: string

  /** The record, without writes to the seller since-cookie, and with the paths revalidated. */
  const vendorRecord = () => {
    const { writes, ...rest } = record()
    return {
      ...rest,
      writes: writes.filter((w) => w.name !== SELLER_SINCE),
      revalidatedPaths: h.revalidatePath.mock.calls,
    }
  }

  beforeEach(() => {
    // A shopper session of the same login on the device: the vendor surface leaves it alone.
    customer = customerToken({ login: LOGIN_A, actor: "cus_01", issuedAt: NOW - HOUR })
    tokens.customer = customer
    h.jar.set("_medusa_jwt", customer)
    h.jar.set("_fbm_portal_since", sinceFor(LOGIN_A, NOW - HOUR))
  })

  afterEach(() => {
    expect(h.jar.get("_medusa_jwt")).toBe(customer)
    expect(h.jar.get("_fbm_portal_since")).toBe(sinceFor(LOGIN_A, NOW - HOUR))
    // Checked in each record; the file's own check is for the other surfaces.
    h.revalidatePath.mockClear()
  })

  it("sellerLogin signs in with the typed address and password and stores the seller token", async () => {
    const password = newTestPassword("vendor")
    tokens.seller = sellerToken({ login: LOGIN_A, actor: "sel_01", issuedAt: NOW })
    h.backend([{ method: "POST", path: "/auth/seller/emailpass", answer: { status: 200, body: { token: tokens.seller } } }])

    await expect(sellerLogin({ email: ` ${EMAIL} `, password })).resolves.toEqual({ ok: true })

    expect(vendorRecord()).toEqual({
      requests: [{ request: "POST /auth/seller/emailpass", bearer: "none", body: { email: EMAIL, password } }],
      reads: [],
      writes: [{ name: "_fbm_seller_jwt", value: "seller", options: SELLER_COOKIE }],
      revalidated: [],
      redirected: [],
      revalidatedPaths: [],
    })
  })

  it("sellerLogin stores nothing for a login that is not an approved vendor", async () => {
    const password = newTestPassword("vendor")
    h.backend([
      {
        method: "POST",
        path: "/auth/seller/emailpass",
        answer: { status: 200, body: { token: sellerToken({ login: LOGIN_A, issuedAt: NOW }) } },
      },
    ])

    await expect(sellerLogin({ email: EMAIL, password })).resolves.toMatchObject({ ok: false })

    expect(record().writes).toEqual([])
  })

  it.each([
    ["this device only, given its push token", true],
    ["every device of the store, given none, as the vendor surface always has", false],
  ] as const)("sellerLogout clears the seller cookie and detaches %s, with the ended session's token", async (_label, withDevice) => {
    tokens.seller = sellerToken({ login: LOGIN_A, actor: "sel_01", issuedAt: NOW - HOUR })
    h.jar.set("_fbm_seller_jwt", tokens.seller)
    h.jar.set(SELLER_SINCE, sinceFor(LOGIN_A, NOW - HOUR))
    // A device registration as the push service takes one, built at run time.
    const device = withDevice ? ["device", LOGIN_A, NOW].join("-") : undefined
    h.backend([{ method: "DELETE", path: "/v1/seller/push-tokens", answer: { status: 200, body: { ok: true } } }])

    await sellerLogout(device)

    expect(vendorRecord()).toEqual({
      requests: [
        { request: "DELETE /v1/seller/push-tokens", bearer: "seller", body: device ? { token: device } : {} },
      ],
      reads: ["_fbm_seller_jwt"],
      writes: [{ name: "_fbm_seller_jwt", value: "", options: { maxAge: -1 } }],
      revalidated: [],
      redirected: [],
      revalidatedPaths: [["/", "layout"]],
    })
  })

  it("sellerLogout still signs the vendor out when the push service fails", async () => {
    tokens.seller = sellerToken({ login: LOGIN_A, actor: "sel_01", issuedAt: NOW - HOUR })
    h.jar.set("_fbm_seller_jwt", tokens.seller)
    h.backend([{ method: "DELETE", path: "/v1/seller/push-tokens", answer: { status: 500, body: {} } }])

    await sellerLogout()

    expect(vendorRecord().writes).toEqual([{ name: "_fbm_seller_jwt", value: "", options: { maxAge: -1 } }])
    expect(h.revalidatePath.mock.calls).toEqual([["/", "layout"]])
  })
})
