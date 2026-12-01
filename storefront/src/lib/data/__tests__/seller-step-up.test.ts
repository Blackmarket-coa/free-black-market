import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

/**
 * "Open stall tools" (lib/data/seller-step-up.ts), run for real between a
 * cookie jar and a declared backend: `cookies.ts`, `backend-request.ts`,
 * `seller-sign-in.ts` and the claims helpers are the shipped ones.
 *
 * A seller token is stored only when the backend answered it for the SAME
 * login as the customer token on the device, and only when it names a
 * seller. Behind the portal flag.
 *
 * `stepUpSellerSession` is not a server action: it takes the address to sign
 * in with, and the browser's one door to it is `openStallTools`
 * (portal.test.ts), which takes that address from the backend. The last
 * block here holds that no `"use server"` module exports a step-up.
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

import { readFileSync, readdirSync } from "fs"
import path from "path"

import { stepUpSellerSession } from "@/lib/data/seller-step-up"
import { refreshSellerSession } from "@/lib/data/vendor-auth"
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

const LOGIN_A = "authid_01AAAAAAAAAAAAAAAAAAAAAAAA"
const LOGIN_B = "authid_01BBBBBBBBBBBBBBBBBBBBBBBB"
const EMAIL = "ada@example.test"
const SIGN_IN = { method: "POST", path: "/auth/seller/emailpass" }

const SELLER_COOKIE_OPTIONS = { maxAge: 24 * 60 * 60, httpOnly: true, sameSite: "lax", secure: false, path: "/" }
const SINCE_COOKIE_OPTIONS = { maxAge: 7 * 24 * 60 * 60, httpOnly: true, sameSite: "lax", secure: false, path: "/" }

const ownSeller = (over: Partial<Parameters<typeof sellerToken>[0]> = {}) =>
  sellerToken({ login: LOGIN_A, actor: "mem_01", issuedAt: NOW, ...over })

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

describe("stepUpSellerSession", () => {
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

    const result = await stepUpSellerSession({ email: EMAIL, password })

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

    await stepUpSellerSession({ email: `  ${EMAIL} `, password })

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

    const result = await stepUpSellerSession({ email: "someone-else@example.test", password })

    expect(result).toMatchObject({ ok: false, reason: "different_login" })
    expect(h.writes).toEqual([])
    expect(h.jar.has("_fbm_seller_jwt")).toBe(false)
    expect(h.jar.has("_fbm_seller_since")).toBe(false)
    expect(leaks([result, h.logs], [others, customer, password])).toEqual([])
  })

  it("compares the login, not the actor: the same actor id under another login is refused", async () => {
    const sameActorOtherLogin = sellerToken({ login: LOGIN_B, actor: "cus_01", issuedAt: NOW })
    h.backend([{ ...SIGN_IN, answer: { status: 200, body: { token: sameActorOtherLogin } } }])

    await expect(stepUpSellerSession({ email: EMAIL, password })).resolves.toMatchObject({
      ok: false,
      reason: "different_login",
    })
    expect(h.writes).toEqual([])
  })

  it("refuses when the answered token names no login at all", async () => {
    const nameless = makeToken({ actor_id: "mem_01", actor_type: "seller", iat: NOW / 1000, exp: (NOW + DAY) / 1000 })
    h.backend([{ ...SIGN_IN, answer: { status: 200, body: { token: nameless } } }])

    await expect(stepUpSellerSession({ email: EMAIL, password })).resolves.toMatchObject({
      ok: false,
      reason: "different_login",
    })
    expect(h.writes).toEqual([])
  })

  it("never stores an unregistered token: the same login, not a seller", async () => {
    // What Medusa answers for a login with no store: actor_id "".
    const unregistered = sellerToken({ login: LOGIN_A, issuedAt: NOW })
    h.backend([{ ...SIGN_IN, answer: { status: 200, body: { token: unregistered } } }])

    const result = await stepUpSellerSession({ email: EMAIL, password })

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
    await expect(stepUpSellerSession({ email: EMAIL, password })).resolves.toMatchObject({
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
    const result = await stepUpSellerSession({ email: EMAIL, password })
    expect(result).toMatchObject({ ok: false, reason })
    expect(h.writes).toEqual([])
    expect(leaks([result, h.logs], [password, customer])).toEqual([])
  })

  it("says how long to wait when the shared sign-in limit is spent", async () => {
    h.backend([
      { ...SIGN_IN, answer: { status: 429, body: { type: "rate_limit_exceeded" }, headers: { "retry-after": "42" } } },
    ])
    await expect(stepUpSellerSession({ email: EMAIL, password })).resolves.toMatchObject({
      ok: false,
      reason: "rate_limited",
      retryAfterSeconds: 42,
    })
    expect(h.writes).toEqual([])
  })

  it("does not replace another login's seller session: that account is signed out by its own action", async () => {
    const others = sellerToken({ login: LOGIN_B, actor: "mem_02", issuedAt: NOW - HOUR })
    h.jar.set("_fbm_seller_jwt", others)

    await expect(stepUpSellerSession({ email: EMAIL, password })).resolves.toMatchObject({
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
    await expect(stepUpSellerSession({ email: EMAIL, password })).resolves.toEqual({ ok: true })
    expect(h.jar.get("_fbm_seller_jwt")).toBe(seller)
  })

  it("a new step-up for the same login replaces the session and restarts its clock", async () => {
    h.jar.set("_fbm_seller_jwt", ownSeller({ issuedAt: NOW - 3 * DAY, expiresAt: NOW + HOUR }))
    h.jar.set("_fbm_seller_since", sinceFor(LOGIN_A, NOW - 5 * DAY))
    const seller = ownSeller()
    h.backend([{ ...SIGN_IN, answer: { status: 200, body: { token: seller } } }])

    await expect(stepUpSellerSession({ email: EMAIL, password })).resolves.toEqual({ ok: true })

    expect(h.jar.get("_fbm_seller_jwt")).toBe(seller)
    expect(h.jar.get("_fbm_seller_since")).toBe(sinceFor(LOGIN_A, NOW))
  })

  it("a token that cannot say when it was issued is stored without a clock, and an old clock is removed", async () => {
    h.jar.set("_fbm_seller_since", sinceFor(LOGIN_A, NOW - 5 * DAY))
    const noIat = makeToken({ actor_id: "mem_01", actor_type: "seller", auth_identity_id: LOGIN_A, exp: (NOW + DAY) / 1000 })
    h.backend([{ ...SIGN_IN, answer: { status: 200, body: { token: noIat } } }])

    await expect(stepUpSellerSession({ email: EMAIL, password })).resolves.toEqual({ ok: true })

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

      await expect(stepUpSellerSession({ email: EMAIL, password })).resolves.toMatchObject({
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
      stepUpSellerSession(input() as unknown as { email: string; password: string })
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
      await expect(stepUpSellerSession({ email: EMAIL, password })).resolves.toMatchObject({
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

describe("a step-up is not the browser's to call", () => {
  const dataDir = path.join(__dirname, "..")
  const serverActionModules = readdirSync(dataDir)
    .filter((file) => file.endsWith(".ts"))
    .map((file) => ({ file, source: readFileSync(path.join(dataDir, file), "utf8") }))
    .filter(({ source }) => /^\s*["']use server["']/.test(source))

  /** The names a `"use server"` module exports as functions: each is callable from the browser. */
  const exportedActions = (source: string) =>
    [...source.matchAll(/^export\s+(?:async\s+function\s+(\w+)|const\s+(\w+)\s*=)/gm)].map((m) => m[1] ?? m[2])

  it("finds the server-action modules", () => {
    expect(serverActionModules.map((m) => m.file)).toEqual(
      expect.arrayContaining(["customer.ts", "portal.ts", "session.ts", "vendor-auth.ts"])
    )
  })

  it("no server-action module exports a step-up, or anything that takes the address to sign in with", () => {
    for (const { file, source } of serverActionModules) {
      const actions = exportedActions(source)
      expect({ file, stepUps: actions.filter((name) => /step.?up/i.test(name)) }).toEqual({ file, stepUps: [] })
    }
    // The seller surface's actions are the five it had before the portal.
    const vendorAuth = serverActionModules.find((m) => m.file === "vendor-auth.ts")
    expect(exportedActions(vendorAuth?.source ?? "").sort()).toEqual([
      "refreshSellerSession",
      "registerSellerPushToken",
      "retrieveSellerSession",
      "sellerLogin",
      "sellerLogout",
    ])
    // The portal's: the six of the plan, and the session's two.
    const portal = serverActionModules.find((m) => m.file === "portal.ts")
    expect(exportedActions(portal?.source ?? "").sort()).toEqual([
      "applyPortalBuild",
      "applyToSell",
      "openStallTools",
      "retrievePortalBuild",
      "retrievePortalContext",
      "savePortalDraft",
    ])
    const session = serverActionModules.find((m) => m.file === "session.ts")
    expect(exportedActions(session?.source ?? "").sort()).toEqual([
      "refreshCustomerSession",
      "retrieveSellerSessionState",
    ])
  })

  it("the step-up, the seller sign-in and the session-ending helpers are server-only modules, not server actions", () => {
    for (const file of ["seller-step-up.ts", "seller-sign-in.ts", "portal-session.ts", "backend-request.ts"]) {
      const source = readFileSync(path.join(dataDir, file), "utf8")
      expect({ file, serverOnly: /^import "server-only"/m.test(source) }).toEqual({ file, serverOnly: true })
      expect({ file, useServer: /^\s*["']use server["']/m.test(source) }).toEqual({ file, useServer: false })
    }
  })

  it("the one door, `openStallTools`, takes a password and nothing else", () => {
    const portal = readFileSync(path.join(dataDir, "portal.ts"), "utf8")
    expect(portal).toMatch(/export async function openStallTools\(input: \{ password: string \}\)/)
    expect(portal).toMatch(/stepUpSellerSession\(\{ email: context\.login\.email, password \}\)/)
  })
})
