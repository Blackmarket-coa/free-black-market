import { readFileSync } from "fs"
import path from "path"

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

/**
 * The member portal's data layer (lib/data/portal.ts), run for real between
 * a cookie jar and a declared backend. `cookies.ts`, `backend-request.ts`,
 * `session.ts`, `vendor-auth.ts`, `seller-sign-in.ts`, the readers and the
 * resolver are the shipped ones; only `next/headers`, `next/cache`, `fetch`,
 * the flag and the logger are stood in for.
 *
 * Bodies are the contract's own examples (lib/portal/__tests__/fixtures.ts).
 *
 * After every case, whatever it was about, three things are checked over
 * every request it made:
 *
 * - none went anywhere the test did not declare;
 * - each carried the one bearer its route takes: the customer token on the
 *   portal's routes, none on the seller sign-in, the seller token that
 *   sign-in just answered on the filing;
 * - the seller token on the device was sent nowhere.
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
  applyPortalBuild,
  applyToSell,
  openStallTools,
  retrievePortalBuild,
  retrievePortalContext,
  savePortalDraft,
} from "@/lib/data/portal"
import {
  ANSWERS,
  DIGEST,
  FILING,
  appliedBuildBody,
  asRead,
  buildBody,
  buyerDecisionBody,
  contextBody,
  shopperContextBody,
} from "@/lib/portal/__tests__/fixtures"
import { STORE_NAME_NEEDS_LATIN } from "@/lib/portal/registration-text"
import type { PortalAnswers } from "@/lib/portal/types"
import {
  HOUR,
  NOW,
  PUBLISHABLE_KEY,
  customerToken,
  leaks,
  makeToken,
  newIdempotencyKey,
  newTestPassword,
  opaque,
  sellerToken,
  sinceFor,
  type BackendAnswer,
  type BackendRoute,
} from "./support/portal-harness"

const LOGIN_A = "authid_01AAAAAAAAAAAAAAAAAAAAAAAA"
const LOGIN_B = "authid_01BBBBBBBBBBBBBBBBBBBBBBBB"
const EMAIL = "ada@example.com"

const CONTEXT = { method: "GET", path: "/store/portal/context" }
const BUILD = { method: "GET", path: "/store/portal/build" }
const SAVE = { method: "PUT", path: "/store/portal/build" }
const APPLY = { method: "POST", path: "/store/portal/build/apply" }
const SIGN_IN = { method: "POST", path: "/auth/seller/emailpass" }
const FILE = { method: "POST", path: "/auth/seller/register-request" }

const ok = (body: unknown, status = 200): BackendAnswer => ({ status, body })

/** What a form sends for a field left empty. */
const NOTHING_TYPED = String()

/** The contract's refusals (§2), as the backend writes them. */
const REFUSALS = {
  unauthorized: { status: 401, body: { message: "Unauthorized" } },
  login_unlinked: {
    status: 401,
    body: { type: "unauthorized", code: "login_unlinked", message: "This sign-in no longer opens a shopper account. Sign in again." },
  },
  portal_not_available: { status: 403, body: { type: "portal_not_available", message: "Not available for this account." } },
  feature_disabled: { status: 404, body: { type: "feature_disabled", message: "Feature flag FF_UNIFIED_PORTAL_V1 is disabled" } },
  invalid_data: { status: 400, body: { type: "invalid_data", message: "answers.goals.main: is not valid" } },
  rate_limited: {
    status: 429,
    body: { message: "Too many requests, please try again later", type: "rate_limit_exceeded", retry_after: 17 },
    headers: { "retry-after": "17" },
  },
  server_error: { status: 500, body: { message: "An unknown error occurred." } },
} satisfies Record<string, BackendAnswer>

let customer: string
let password: string
/** A seller token put on the device by a test; checked after it for having gone nowhere. */
let deviceSeller: string | null
/** The seller token a sign-in route answered in a test, if any. */
let issuedSeller: string | null

const routes = (...list: BackendRoute[]) => h.backend(list)
const paths = () => h.calls.map((c) => `${c.method} ${c.path}`)

/** A sign-in route that answers a seller token and remembers it. */
const signInAnswering = (token: string): BackendRoute => {
  issuedSeller = token
  return { ...SIGN_IN, answer: ok({ token }) }
}

beforeEach(() => {
  h.reset()
  h.flags.unifiedPortal = true
  vi.stubGlobal("fetch", h.fetch)
  vi.useFakeTimers({ toFake: ["Date"] })
  vi.setSystemTime(NOW)

  password = newTestPassword("portal")
  customer = customerToken({ login: LOGIN_A, actor: "cus_01", issuedAt: NOW - HOUR })
  h.jar.set("_medusa_jwt", customer)
  h.jar.set("_fbm_portal_since", sinceFor(LOGIN_A, NOW - HOUR))
  deviceSeller = null
  issuedSeller = null
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()

  expect(h.unexpected).toEqual([])
  for (const call of h.calls) {
    const sent = call.headers.authorization
    const where = `${call.method} ${call.path}`
    if (call.path.startsWith("/store/portal")) {
      expect({ where, bearer: sent }).toEqual({ where, bearer: `Bearer ${customer}` })
    } else if (call.path === SIGN_IN.path) {
      expect({ where, bearer: sent }).toEqual({ where, bearer: undefined })
    } else if (call.path === FILE.path) {
      expect(issuedSeller).not.toBeNull()
      expect({ where, bearer: sent }).toEqual({ where, bearer: `Bearer ${issuedSeller}` })
    } else {
      throw new Error(`a request to a route no portal function calls: ${where}`)
    }
    expect(call.headers["x-publishable-api-key"]).toBe(PUBLISHABLE_KEY)
    // An answer made for one member is never kept for the next request.
    expect({ where, cache: call.cache }).toEqual({ where, cache: "no-store" })
  }
  if (deviceSeller) expect(leaks(h.calls, [deviceSeller])).toEqual([])
})

/* ------------------------------------------------------------------------- */

describe("retrievePortalContext", () => {
  it("answers the context the backend sent, read through the contract, and the seller cookie's state", async () => {
    routes({ ...CONTEXT, answer: ok(contextBody()) })

    const result = await retrievePortalContext()

    expect(result).toEqual({ ok: true, context: contextBody(), sellerSession: "none" })
    expect(h.calls).toHaveLength(1)
    expect(h.calls[0]).toMatchObject({ method: "GET", path: "/store/portal/context", body: null })
    expect(h.calls[0].headers["content-type"]).toBeUndefined()
    expect(h.writes).toEqual([])
    expect(leaks(result, [customer])).toEqual([])
  })

  it("passes on nothing the contract does not name", async () => {
    routes({ ...CONTEXT, answer: ok({ ...contextBody(), seller_id: "sel_01", payouts: [{ amount: 5 }] }) })
    const result = await retrievePortalContext()
    expect(result).toEqual({ ok: true, context: contextBody(), sellerSession: "none" })
  })

  it.each([
    ["same_login", LOGIN_A],
    ["other_login", LOGIN_B],
  ])("reports a seller cookie as %s without sending it anywhere", async (state, login) => {
    deviceSeller = sellerToken({ login, actor: "mem_01", issuedAt: NOW - HOUR })
    h.jar.set("_fbm_seller_jwt", deviceSeller)
    routes({ ...CONTEXT, answer: ok(contextBody()) })

    const result = await retrievePortalContext()

    expect(result).toMatchObject({ ok: true, sellerSession: state })
    expect(leaks(result, [deviceSeller])).toEqual([])
    expect(h.jar.get("_fbm_seller_jwt")).toBe(deviceSeller)
  })
})

describe("retrievePortalBuild", () => {
  it("answers the draft, the preview and the applied version", async () => {
    routes({ ...BUILD, answer: ok({ build: appliedBuildBody() }) })
    await expect(retrievePortalBuild()).resolves.toEqual({ ok: true, build: asRead(appliedBuildBody()) })
    expect(paths()).toEqual(["GET /store/portal/build"])
  })

  it("an empty draft is a build too", async () => {
    const empty = buildBody({
      draft: { revision: 0, answers: {}, dropped: [], updated_at: null },
      preview: { digest: "0".repeat(64), apply_ready: false, missing: ["goals.main"], decision: buyerDecisionBody() },
    })
    routes({ ...BUILD, answer: ok({ build: empty }) })
    await expect(retrievePortalBuild()).resolves.toEqual({ ok: true, build: empty })
  })
})

describe.each([
  ["retrievePortalContext", CONTEXT, () => retrievePortalContext()],
  ["retrievePortalBuild", BUILD, () => retrievePortalBuild()],
  ["savePortalDraft", SAVE, () => savePortalDraft({ baseRevision: 3, answers: ANSWERS as PortalAnswers })],
  ["applyPortalBuild", APPLY, () => applyPortalBuild({ revision: 3, previewDigest: DIGEST })],
] as const)("%s: the statuses every portal route shares", (_name, route, call) => {
  it.each([
    ["401, Medusa's own", REFUSALS.unauthorized],
    ["401 login_unlinked", REFUSALS.login_unlinked],
  ])("%s: signed_out, and the customer session is dropped", async (_label, answer) => {
    routes({ ...route, answer })

    const result = await call()

    expect(result).toMatchObject({ ok: false, reason: "signed_out" })
    expect(h.calls).toHaveLength(1)
    expect(h.jar.has("_medusa_jwt")).toBe(false)
    expect(h.jar.has("_fbm_portal_since")).toBe(false)
  })

  it("401 also drops a seller session of the same login, which a later sign-out could no longer match to its member", async () => {
    deviceSeller = sellerToken({ login: LOGIN_A, actor: "mem_01", issuedAt: NOW - HOUR })
    h.jar.set("_fbm_seller_jwt", deviceSeller)
    h.jar.set("_fbm_seller_since", sinceFor(LOGIN_A, NOW - HOUR))
    routes({ ...route, answer: REFUSALS.login_unlinked })

    await expect(call()).resolves.toMatchObject({ ok: false, reason: "signed_out" })

    for (const name of ["_medusa_jwt", "_fbm_portal_since", "_fbm_seller_jwt", "_fbm_seller_since"]) {
      expect({ name, left: h.jar.has(name) }).toEqual({ name, left: false })
    }
    // Only the portal's own request was made: no push service is told.
    expect(h.calls).toHaveLength(1)
  })

  it("401 leaves another login's seller session exactly as it is", async () => {
    deviceSeller = sellerToken({ login: LOGIN_B, actor: "mem_02", issuedAt: NOW - HOUR })
    h.jar.set("_fbm_seller_jwt", deviceSeller)
    h.jar.set("_fbm_seller_since", sinceFor(LOGIN_B, NOW - HOUR))
    routes({ ...route, answer: REFUSALS.unauthorized })

    await expect(call()).resolves.toMatchObject({ ok: false, reason: "signed_out" })

    expect(h.jar.has("_medusa_jwt")).toBe(false)
    expect(h.jar.get("_fbm_seller_jwt")).toBe(deviceSeller)
    expect(h.jar.get("_fbm_seller_since")).toBe(sinceFor(LOGIN_B, NOW - HOUR))
    expect(h.writesTo("_fbm_seller_jwt")).toEqual([])
    expect(h.writesTo("_fbm_seller_since")).toEqual([])
  })

  it("401 during a render, where cookies cannot be written: still signed_out, and nothing is thrown", async () => {
    routes({ ...route, answer: REFUSALS.unauthorized })
    const sealed = vi.spyOn(h.cookies, "set").mockImplementation(() => {
      throw new Error("Cookies can only be modified in a Server Action or Route Handler.")
    })

    await expect(call()).resolves.toMatchObject({ ok: false, reason: "signed_out" })

    expect(sealed).toHaveBeenCalled()
    sealed.mockRestore()
  })

  it("403 portal_not_available: not_available, and the session is kept", async () => {
    routes({ ...route, answer: REFUSALS.portal_not_available })
    await expect(call()).resolves.toMatchObject({ ok: false, reason: "not_available" })
    expect(h.jar.get("_medusa_jwt")).toBe(customer)
  })

  it.each([
    ["the flag's own body", REFUSALS.feature_disabled],
    ["a backend that has no such route", { status: 404, body: { type: "not_found", message: "Cannot GET" } }],
    ["no body", { status: 404 }],
  ])("404 (%s): feature_disabled, which shows today's /user", async (_label, answer) => {
    routes({ ...route, answer })
    await expect(call()).resolves.toMatchObject({ ok: false, reason: "feature_disabled" })
    expect(h.writes).toEqual([])
  })

  it("429: rate_limited, with how long to wait", async () => {
    routes({ ...route, answer: REFUSALS.rate_limited })
    await expect(call()).resolves.toMatchObject({ ok: false, reason: "rate_limited", retryAfterSeconds: 17 })

    // From the header when the body does not say, and never an absurd wait.
    h.reset()
    h.jar.set("_medusa_jwt", customer)
    routes({ ...route, answer: { status: 429, body: {}, headers: { "retry-after": "999999" } } })
    await expect(call()).resolves.toMatchObject({ ok: false, reason: "rate_limited", retryAfterSeconds: 3600 })

    h.reset()
    h.jar.set("_medusa_jwt", customer)
    routes({ ...route, answer: { status: 429, body: { retry_after: "soon" } } })
    const bare = await call()
    expect(bare).toMatchObject({ ok: false, reason: "rate_limited" })
    expect(bare).not.toHaveProperty("retryAfterSeconds")
  })

  it.each([
    ["the header says longer", { body: 17, header: "30" }, 30],
    ["the body says longer", { body: 17, header: "5" }, 17],
    ["only the body says", { body: 17, header: undefined }, 17],
    ["only the header says", { body: undefined, header: "30" }, 30],
  ])("429 whose header and body disagree: the longer wait is believed (%s)", async (_label, said, want) => {
    routes({
      ...route,
      answer: {
        status: 429,
        body: said.body === undefined ? {} : { retry_after: said.body },
        headers: said.header === undefined ? {} : { "retry-after": said.header },
      },
    })
    await expect(call()).resolves.toMatchObject({ ok: false, reason: "rate_limited", retryAfterSeconds: want })
  })

  it.each([
    ["500", REFUSALS.server_error],
    ["502 that is not JSON", { status: 502 }],
    ["no answer", "network_error"],
    ["a status the contract does not have", { status: 418, body: {} }],
  ] as const)("%s: unavailable, and the session is kept", async (_label, answer) => {
    routes({ ...route, answer })
    await expect(call()).resolves.toMatchObject({ ok: false, reason: "unavailable" })
    expect(h.jar.get("_medusa_jwt")).toBe(customer)
    expect(h.writes).toEqual([])
  })

  it.each([
    ["a body that is not this contract's", { status: 200, body: { contract: "unified-portal-v9", build: { scope: "organization" } } }],
    ["a body that is not JSON", { status: 200 }],
    ["an empty object", { status: 200, body: {} }],
  ])("200 with %s: unavailable, never a guess", async (_label, answer) => {
    routes({ ...route, answer })
    await expect(call()).resolves.toMatchObject({ ok: false, reason: "unavailable" })
  })

  it("answers a message a page can show, and no part of what the backend sent", async () => {
    // What a backend should never say and a page must never show: the
    // member's own token, in a sentence with a marker to look for.
    const marker = opaque("marker")
    const planted = [customer, marker].join(" ")
    for (const answer of [
      { status: 401, body: { message: planted } },
      { status: 403, body: { type: "portal_not_available", message: planted } },
      { status: 404, body: { type: "feature_disabled", message: planted } },
      { status: 429, body: { message: planted, retry_after: 3 } },
      { status: 500, body: { message: planted, stack: planted } },
      { status: 400, body: { type: "invalid_data", message: planted } },
    ]) {
      h.reset()
      h.jar.set("_medusa_jwt", customer)
      routes({ ...route, answer })
      const result = await call()
      expect(result.ok).toBe(false)
      if (!result.ok) {
        expect(result.message.length).toBeGreaterThan(10)
        expect(result.message).not.toContain(marker)
      }
      expect(leaks([result, h.logs], [customer, marker])).toEqual([])
    }
  })

  describe("with no customer session", () => {
    it.each([
      ["no token", () => undefined],
      ["a token that names no customer", () => customerToken({ login: LOGIN_A, issuedAt: NOW - HOUR })],
      ["a seller token where the customer token goes", () => sellerToken({ login: LOGIN_A, actor: "mem_01", issuedAt: NOW - HOUR })],
      // A customer in every other respect; with no login there is nothing to
      // compare a seller session with, so it is no session.
      ["a customer token that names no login", () => makeToken({ actor_id: "cus_01", actor_type: "customer", iat: (NOW - HOUR) / 1000, exp: (NOW + HOUR) / 1000 })],
      ["garbage", () => "garbage"],
    ])("%s: signed_out, and nothing is sent", async (_label, token) => {
      const value = token()
      if (value === undefined) h.jar.delete("_medusa_jwt")
      else h.jar.set("_medusa_jwt", value)

      await expect(call()).resolves.toMatchObject({ ok: false, reason: "signed_out" })

      expect(h.calls).toEqual([])
      expect(h.writes).toEqual([])
    })
  })

  describe("with the flag off", () => {
    beforeEach(() => {
      h.flags.unifiedPortal = false
    })

    it("feature_disabled before a cookie is read or anything is sent", async () => {
      const get = vi.spyOn(h.cookies, "get")
      await expect(call()).resolves.toMatchObject({ ok: false, reason: "feature_disabled" })
      expect(get).not.toHaveBeenCalled()
      expect(h.calls).toEqual([])
      expect(h.writes).toEqual([])
      get.mockRestore()
    })
  })
})

/* ------------------------------------------------------------------------- */

describe("savePortalDraft", () => {
  const saved = () => buildBody({ draft: { revision: 4, answers: structuredClone(ANSWERS), dropped: [], updated_at: "2026-11-22T11:00:00.000Z" } })

  it("replaces the draft at the revision it read", async () => {
    routes({ ...SAVE, answer: ok({ build: saved() }) })

    const result = await savePortalDraft({ baseRevision: 3, answers: ANSWERS as PortalAnswers })

    expect(result).toEqual({ ok: true, build: saved() })
    expect(h.calls).toHaveLength(1)
    expect(h.calls[0].body).toEqual({ base_revision: 3, answers: ANSWERS })
    expect(h.calls[0].headers["content-type"]).toBe("application/json")
  })

  it("a first save goes from revision 0", async () => {
    routes({ ...SAVE, answer: ok({ build: saved() }) })
    await savePortalDraft({ baseRevision: 0, answers: {} })
    expect(h.calls[0].body).toEqual({ base_revision: 0, answers: {} })
  })

  it("sends only the fields the contract allows: nothing the backend takes from the token, nothing extra", async () => {
    routes({ ...SAVE, answer: ok({ build: saved() }) })
    const loaded = {
      baseRevision: 3,
      customer_id: "cus_someone_else",
      seller_id: "sel_01",
      revision: 99,
      answers: {
        ...ANSWERS,
        customer_id: "cus_someone_else",
        seller_id: "sel_01",
        schema_version: 7,
        goals: { ...ANSWERS.goals, customer_id: "cus_someone_else" },
        stall: { playbook: "harvest", roles: ["harvest"], vendor_type: "producer", seller_id: "sel_01" },
      },
    }

    await savePortalDraft(loaded as unknown as Parameters<typeof savePortalDraft>[0])

    expect(h.calls[0].body).toEqual({
      base_revision: 3,
      answers: { ...ANSWERS, stall: { playbook: "harvest", roles: ["harvest"] } },
    })
    expect(JSON.stringify(h.calls[0].body)).not.toMatch(/customer_id|seller_id|schema_version|vendor_type/)
  })

  describe("a 409: the draft moved on", () => {
    const conflict = { status: 409, body: { type: "revision_conflict", message: "Your build changed since you last loaded it.", current_revision: 5 } }
    const latest = () =>
      buildBody({
        draft: { revision: 5, answers: { goals: { main: "get_needs_met" } }, dropped: [], updated_at: "2026-11-22T12:00:00.000Z" },
        preview: { digest: "1".repeat(64), apply_ready: true, missing: [], decision: buyerDecisionBody() },
      })

    it("is not a success, reads the build again once, and hands back the draft as it stands", async () => {
      routes({ ...SAVE, answer: conflict }, { ...BUILD, answer: ok({ build: latest() }) })

      const result = await savePortalDraft({ baseRevision: 3, answers: ANSWERS as PortalAnswers })

      expect(result).toEqual({
        ok: false,
        reason: "revision_conflict",
        message: expect.any(String),
        currentRevision: 5,
        build: latest(),
      })
      // The member's answers are not sent again over the newer draft.
      expect(paths()).toEqual(["PUT /store/portal/build", "GET /store/portal/build"])
      expect(h.writes).toEqual([])
    })

    it("still says so when the second read fails, with the revision the refusal named", async () => {
      routes({ ...SAVE, answer: conflict }, { ...BUILD, answer: REFUSALS.server_error })

      const result = await savePortalDraft({ baseRevision: 3, answers: ANSWERS as PortalAnswers })

      expect(result).toEqual({
        ok: false,
        reason: "revision_conflict",
        message: expect.any(String),
        currentRevision: 5,
        build: null,
        // Why it failed, so a page offers sign-in only when the session is over.
        rereadFailure: "unavailable",
      })
      expect(paths()).toEqual(["PUT /store/portal/build", "GET /store/portal/build"])
    })

    it("a second read refused as signed out says so: that is the one case for signing in again", async () => {
      routes({ ...SAVE, answer: conflict }, { ...BUILD, answer: { status: 401, body: { message: "Unauthorized" } } })
      const result = await savePortalDraft({ baseRevision: 3, answers: ANSWERS as PortalAnswers })
      expect(result).toMatchObject({ ok: false, reason: "revision_conflict", build: null, rereadFailure: "signed_out" })
    })
  })

  it("400 invalid_data: invalid_request, with no retry", async () => {
    routes({ ...SAVE, answer: REFUSALS.invalid_data })
    await expect(savePortalDraft({ baseRevision: 3, answers: ANSWERS as PortalAnswers })).resolves.toMatchObject({
      ok: false,
      reason: "invalid_request",
    })
    expect(h.calls).toHaveLength(1)
  })

  it.each([
    [{ baseRevision: -1, answers: {} }],
    [{ baseRevision: 1.5, answers: {} }],
    [{ baseRevision: "3", answers: {} }],
    [{ baseRevision: 3, answers: null }],
    [{ baseRevision: 3, answers: [] }],
    [{ baseRevision: 3 }],
    [undefined],
  ])("refuses input it cannot send as the contract's, without a request", async (input) => {
    await expect(savePortalDraft(input as unknown as Parameters<typeof savePortalDraft>[0])).resolves.toMatchObject({
      ok: false,
      reason: "invalid_request",
    })
    expect(h.calls).toEqual([])
  })
})

/* ------------------------------------------------------------------------- */

describe("applyPortalBuild", () => {
  const KEY = /^[A-Za-z0-9_-]{16,128}$/
  const answered = (replayed: boolean, version = 1) => ({ build: appliedBuildBody(), applied: { version, replayed } })

  it("201: a new version, sent with the revision, the digest and a generated idempotency key", async () => {
    routes({ ...APPLY, answer: ok(answered(false), 201) })

    const result = await applyPortalBuild({ revision: 3, previewDigest: DIGEST })

    expect(h.calls).toHaveLength(1)
    const key = h.calls[0].headers["idempotency-key"]
    expect(key).toMatch(KEY)
    expect(h.calls[0].body).toEqual({ revision: 3, preview_digest: DIGEST })
    expect(result).toEqual({
      ok: true,
      created: true,
      replayed: false,
      version: 1,
      build: asRead(appliedBuildBody()),
      idempotencyKey: key,
    })
  })

  it("200: a replay of the same request, which is not a new version", async () => {
    routes({ ...APPLY, answer: ok(answered(true)) })
    await expect(applyPortalBuild({ revision: 3, previewDigest: DIGEST })).resolves.toMatchObject({
      ok: true,
      created: false,
      replayed: true,
      version: 1,
    })
  })

  it("a new action gets a new key; a retry of the same action is sent with the key it was given", async () => {
    routes({ ...APPLY, answer: REFUSALS.server_error })
    const first = await applyPortalBuild({ revision: 3, previewDigest: DIGEST })
    expect(first).toMatchObject({ ok: false, reason: "unavailable", idempotencyKey: h.calls[0].headers["idempotency-key"] })
    const key = (first as { idempotencyKey: string }).idempotencyKey
    expect(key).toMatch(KEY)

    // The retry: the same request, so the backend answers it once.
    routes({ ...APPLY, answer: ok(answered(true)) })
    const retried = await applyPortalBuild({ revision: 3, previewDigest: DIGEST, idempotencyKey: key })
    expect(h.calls[1].headers["idempotency-key"]).toBe(key)
    expect(retried).toMatchObject({ ok: true, created: false, replayed: true, idempotencyKey: key })

    // A new action, with no key passed in.
    routes({ ...APPLY, answer: ok(answered(false, 2), 201) })
    await applyPortalBuild({ revision: 4, previewDigest: DIGEST })
    expect(h.calls[2].headers["idempotency-key"]).toMatch(KEY)
    expect(h.calls[2].headers["idempotency-key"]).not.toBe(key)
  })

  it("sends only the two fields the contract allows", async () => {
    routes({ ...APPLY, answer: ok(answered(false), 201) })
    await applyPortalBuild({
      revision: 3,
      previewDigest: DIGEST,
      customer_id: "cus_someone_else",
      answers: ANSWERS,
      version: 9,
    } as unknown as Parameters<typeof applyPortalBuild>[0])
    expect(h.calls[0].body).toEqual({ revision: 3, preview_digest: DIGEST })
  })

  describe("the three 409s are told apart, none is a success, and each reads the build again", () => {
    it.each([
      ["revision_conflict", { type: "revision_conflict", message: "m", current_revision: 4 }],
      ["preview_changed", { type: "preview_changed", message: "m", preview_digest: "2".repeat(64) }],
      ["idempotency_key_reused", { type: "idempotency_key_reused", message: "m" }],
    ] as const)("%s", async (reason, body) => {
      const latest = buildBody({ draft: { revision: 4, answers: structuredClone(ANSWERS), dropped: [], updated_at: null } })
      routes({ ...APPLY, answer: { status: 409, body } }, { ...BUILD, answer: ok({ build: latest }) })

      const result = await applyPortalBuild({ revision: 3, previewDigest: DIGEST })

      expect(result).toEqual({
        ok: false,
        reason,
        message: expect.any(String),
        currentRevision: 4,
        build: latest,
      })
      expect(paths()).toEqual(["POST /store/portal/build/apply", "GET /store/portal/build"])
      // The next attempt is a new member action: no key is handed back to reuse.
      expect(result).not.toHaveProperty("idempotencyKey")
    })

    it("a 409 it has no name for is read as a conflict, not as applied", async () => {
      routes(
        { ...APPLY, answer: { status: 409, body: { type: "conflict", message: "The request conflicted with another request." } } },
        { ...BUILD, answer: REFUSALS.server_error }
      )
      await expect(applyPortalBuild({ revision: 3, previewDigest: DIGEST })).resolves.toEqual({
        ok: false,
        reason: "revision_conflict",
        message: expect.any(String),
        currentRevision: null,
        build: null,
        rereadFailure: "unavailable",
      })
    })

    it("each has its own message", async () => {
      const messages = new Set<string>()
      for (const type of ["revision_conflict", "preview_changed", "idempotency_key_reused"]) {
        h.calls.length = 0
        routes({ ...APPLY, answer: { status: 409, body: { type } } }, { ...BUILD, answer: ok({ build: buildBody() }) })
        const result = await applyPortalBuild({ revision: 3, previewDigest: DIGEST })
        if (!result.ok) messages.add(result.message)
      }
      expect(messages.size).toBe(3)
    })
  })

  it("422 draft_incomplete: says which step is missing, and reads only field paths from the answer", async () => {
    routes({
      ...APPLY,
      answer: {
        status: 422,
        body: { type: "draft_incomplete", message: "m", missing: ["goals.main", "Robert'); DROP TABLE", 7, "x".repeat(80), "resources.selected"] },
      },
    })
    await expect(applyPortalBuild({ revision: 3, previewDigest: DIGEST })).resolves.toEqual({
      ok: false,
      reason: "draft_incomplete",
      message: expect.any(String),
      missing: ["goals.main", "resources.selected"],
    })
    expect(h.calls).toHaveLength(1)
  })

  it("400: invalid_request, with no key to retry with", async () => {
    routes({ ...APPLY, answer: REFUSALS.invalid_data })
    const result = await applyPortalBuild({ revision: 3, previewDigest: DIGEST })
    expect(result).toMatchObject({ ok: false, reason: "invalid_request" })
    expect(result).not.toHaveProperty("idempotencyKey")
  })

  it("429 and 401 hand the key back, for the same action after the wait or the sign-in", async () => {
    for (const [answer, reason] of [
      [REFUSALS.rate_limited, "rate_limited"],
      [REFUSALS.unauthorized, "signed_out"],
    ] as const) {
      h.reset()
      h.jar.set("_medusa_jwt", customer)
      routes({ ...APPLY, answer })
      const result = await applyPortalBuild({ revision: 3, previewDigest: DIGEST })
      expect(result).toMatchObject({ ok: false, reason, idempotencyKey: h.calls[0].headers["idempotency-key"] })
    }
  })

  it("a 2xx it cannot read is not reported as applied, and can be retried as the same request", async () => {
    routes({ ...APPLY, answer: ok({ build: appliedBuildBody() }, 201) })
    const result = await applyPortalBuild({ revision: 3, previewDigest: DIGEST })
    expect(result).toMatchObject({ ok: false, reason: "unavailable", idempotencyKey: h.calls[0].headers["idempotency-key"] })
  })

  it.each([
    [{ revision: 0, previewDigest: DIGEST }],
    [{ revision: 1.5, previewDigest: DIGEST }],
    [{ revision: 3, previewDigest: "abc" }],
    [{ revision: 3, previewDigest: DIGEST.toUpperCase() }],
    [{ revision: 3 }],
    [{ revision: 3, previewDigest: DIGEST, idempotencyKey: newIdempotencyKey().slice(0, 15) }],
    [{ revision: 3, previewDigest: DIGEST, idempotencyKey: [newIdempotencyKey(), "with a space"].join(" ") }],
    [{ revision: 3, previewDigest: DIGEST, idempotencyKey: newIdempotencyKey().repeat(4) }],
    [{ revision: 3, previewDigest: DIGEST, idempotencyKey: 12345678901234567890 }],
    [undefined],
  ])("refuses input it cannot send as the contract's, without a request", async (input) => {
    await expect(applyPortalBuild(input as unknown as Parameters<typeof applyPortalBuild>[0])).resolves.toMatchObject({
      ok: false,
      reason: "invalid_request",
    })
    expect(h.calls).toEqual([])
  })
})

/* ------------------------------------------------------------------------- */

describe("openStallTools", () => {
  const liveContext = () => ({ ...CONTEXT, answer: ok(contextBody()) })

  it("signs in as seller with the context's address and the password, and keeps the same login's token", async () => {
    const seller = sellerToken({ login: LOGIN_A, actor: "mem_01", issuedAt: NOW })
    routes(liveContext(), signInAnswering(seller))

    const result = await openStallTools({ password })

    expect(result).toEqual({ ok: true, alreadyOpen: false })
    expect(paths()).toEqual(["GET /store/portal/context", "POST /auth/seller/emailpass"])
    expect(h.calls[1].body).toEqual({ email: EMAIL, password })
    expect(h.jar.get("_fbm_seller_jwt")).toBe(seller)
    expect(h.jar.get("_fbm_seller_since")).toBe(sinceFor(LOGIN_A, NOW))
    expect(h.jar.get("_medusa_jwt")).toBe(customer)
    expect(leaks(result, [seller, customer, password])).toEqual([])
  })

  it("takes the address from the backend, never from the caller", async () => {
    routes(liveContext(), signInAnswering(sellerToken({ login: LOGIN_A, actor: "mem_01", issuedAt: NOW })))
    await openStallTools({ password, email: "someone-else@example.test" } as unknown as { password: string })
    expect(h.calls[1].body).toEqual({ email: EMAIL, password })
  })

  it("refuses a token for a different login: nothing is stored", async () => {
    const others = sellerToken({ login: LOGIN_B, actor: "mem_02", issuedAt: NOW })
    routes(liveContext(), signInAnswering(others))

    const result = await openStallTools({ password })

    expect(result).toMatchObject({ ok: false, reason: "different_login" })
    expect(h.writes).toEqual([])
    expect(h.jar.has("_fbm_seller_jwt")).toBe(false)
    expect(leaks([result, h.logs], [others, password])).toEqual([])
  })

  it("never stores an unregistered token", async () => {
    const unregistered = sellerToken({ login: LOGIN_A, issuedAt: NOW })
    routes(liveContext(), signInAnswering(unregistered))

    const result = await openStallTools({ password })

    expect(result).toMatchObject({ ok: false, reason: "not_a_seller" })
    expect(h.writes).toEqual([])
    expect(h.jar.has("_fbm_seller_jwt")).toBe(false)
  })

  it("with this login's seller session already on the device, asks for nothing and spends no sign-in", async () => {
    deviceSeller = sellerToken({ login: LOGIN_A, actor: "mem_01", issuedAt: NOW - HOUR })
    h.jar.set("_fbm_seller_jwt", deviceSeller)
    routes(liveContext())

    await expect(openStallTools({ password })).resolves.toEqual({ ok: true, alreadyOpen: true })

    expect(paths()).toEqual(["GET /store/portal/context"])
    expect(h.writes).toEqual([])
    expect(leaks(h.calls, [password])).toEqual([])
  })

  it("a seller cookie for another login is not this member's stall: it is neither used nor replaced", async () => {
    deviceSeller = sellerToken({ login: LOGIN_B, actor: "mem_02", issuedAt: NOW - HOUR })
    h.jar.set("_fbm_seller_jwt", deviceSeller)
    routes(liveContext())

    await expect(openStallTools({ password })).resolves.toMatchObject({ ok: false, reason: "other_seller_session" })

    expect(paths()).toEqual(["GET /store/portal/context"])
    expect(h.writes).toEqual([])
    expect(h.jar.get("_fbm_seller_jwt")).toBe(deviceSeller)
  })

  it.each([
    ["no store", shopperContextBody(), "not_linked"],
    ["a removed member", shopperContextBody({ store: { link: "removed" } }), "not_linked"],
    ["a closed store", shopperContextBody({ store: { link: "closed" } }), "needs_support"],
    ["an unmatched link", shopperContextBody({ store: { link: "unmatched", message: "Contact support." } }), "needs_support"],
    ["a suspended store", contextBody({ store: { ...(contextBody().store as object), store_status: "SUSPENDED" } }), "store_suspended"],
    ["a login with no password", contextBody({ login: { email: null } }), "no_password_login"],
  ])("does not ask the backend to sign in when the context says there are no tools to open (%s)", async (_label, body, unavailable) => {
    routes({ ...CONTEXT, answer: ok(body) })

    await expect(openStallTools({ password })).resolves.toEqual({
      ok: false,
      reason: "stall_unavailable",
      message: expect.any(String),
      unavailable,
    })

    expect(paths()).toEqual(["GET /store/portal/context"])
    expect(h.writes).toEqual([])
    // The password went nowhere.
    expect(leaks(h.calls, [password])).toEqual([])
  })

  it("a wrong password is the seller sign-in's 401, not the end of the customer session", async () => {
    routes(liveContext(), { ...SIGN_IN, answer: { status: 401, body: { type: "unauthorized", message: "Invalid email or password" } } })

    const result = await openStallTools({ password })

    expect(result).toMatchObject({ ok: false, reason: "wrong_password" })
    expect(h.writes).toEqual([])
    expect(h.jar.get("_medusa_jwt")).toBe(customer)
    expect(leaks([result, h.logs], [password])).toEqual([])
  })

  it("429 at the sign-in: wait, with how long", async () => {
    routes(liveContext(), { ...SIGN_IN, answer: { status: 429, body: {}, headers: { "retry-after": "60" } } })
    await expect(openStallTools({ password })).resolves.toMatchObject({
      ok: false,
      reason: "rate_limited",
      retryAfterSeconds: 60,
    })
  })

  it("500 at the sign-in: unavailable", async () => {
    routes(liveContext(), { ...SIGN_IN, answer: REFUSALS.server_error })
    await expect(openStallTools({ password })).resolves.toMatchObject({ ok: false, reason: "unavailable" })
    expect(h.writes).toEqual([])
  })

  it.each([
    ["401", REFUSALS.login_unlinked, "signed_out"],
    ["403", REFUSALS.portal_not_available, "not_available"],
    ["404", REFUSALS.feature_disabled, "feature_disabled"],
    ["429", REFUSALS.rate_limited, "rate_limited"],
    ["500", REFUSALS.server_error, "unavailable"],
  ])("the context's %s stops it before any sign-in", async (_label, answer, reason) => {
    routes({ ...CONTEXT, answer })
    await expect(openStallTools({ password })).resolves.toMatchObject({ ok: false, reason })
    expect(paths()).toEqual(["GET /store/portal/context"])
    expect(leaks(h.calls, [password])).toEqual([])
  })

  it.each([
    ["an empty one", () => ({ password: NOTHING_TYPED })],
    ["none", () => ({})],
    ["no input", () => undefined],
    ["one that is not text", () => ({ password: 7 })],
  ])("no password (%s): invalid_input, without a request", async (_label, input) => {
    await expect(openStallTools(input() as unknown as { password: string })).resolves.toMatchObject({
      ok: false,
      reason: "invalid_input",
    })
    expect(h.calls).toEqual([])
  })

  it("with the flag off: feature_disabled before a cookie is read", async () => {
    h.flags.unifiedPortal = false
    const get = vi.spyOn(h.cookies, "get")
    await expect(openStallTools({ password })).resolves.toMatchObject({ ok: false, reason: "feature_disabled" })
    expect(get).not.toHaveBeenCalled()
    expect(h.calls).toEqual([])
    get.mockRestore()
  })
})

/* ------------------------------------------------------------------------- */

describe("applyToSell", () => {
  const form = () => ({ storeName: "Ada's Garden", memberName: "Ada Lovelace", password })
  const shopper = () => ({ ...CONTEXT, answer: ok(shopperContextBody()) })
  const applied = () => ({ ...BUILD, answer: ok({ build: appliedBuildBody() }) })
  /** What a login with no store gets from the seller sign-in: a token that names no actor. */
  const unregistered = () => sellerToken({ login: LOGIN_A, issuedAt: NOW })
  const filed = (status: number, body: unknown = { request: { id: "req_01", status: "pending", message: "Check your email and open the verification link to finish setting up your store." } }) => ({
    ...FILE,
    answer: { status, body },
  })

  it("201: files the application for the member's own login with the build's four fields, and says an organizer reviews it", async () => {
    const token = unregistered()
    routes(shopper(), applied(), signInAnswering(token), filed(201))

    const result = await applyToSell(form())

    expect(result).toEqual({ ok: true, created: true, message: "Application received; an organizer reviews new stalls." })
    expect(paths()).toEqual([
      "GET /store/portal/context",
      "GET /store/portal/build",
      "POST /auth/seller/emailpass",
      "POST /auth/seller/register-request",
    ])
    expect(h.calls[2].body).toEqual({ email: EMAIL, password })
    expect(h.calls[3].body).toEqual({
      name: "Ada's Garden",
      member: { name: "Ada Lovelace", email: EMAIL },
      playbook: FILING.playbook,
      roles: FILING.roles,
      recommended_playbook: FILING.recommended_playbook,
      resources: FILING.resources,
    })
    expect(leaks(result, [token, customer, password])).toEqual([])
  })

  it("never stores the token it files with, registered or not", async () => {
    for (const token of [
      unregistered(),
      // A removed member's sign-in still names the member it was.
      sellerToken({ login: LOGIN_A, actor: "mem_removed", issuedAt: NOW }),
    ]) {
      h.reset()
      h.jar.set("_medusa_jwt", customer)
      routes({ ...CONTEXT, answer: ok(shopperContextBody({ store: { link: "removed" } })) }, applied(), signInAnswering(token), filed(201))

      await expect(applyToSell(form())).resolves.toMatchObject({ ok: true })

      expect(h.writes).toEqual([])
      expect(h.jar.has("_fbm_seller_jwt")).toBe(false)
      expect(h.jar.has("_fbm_seller_since")).toBe(false)
    }
  })

  it("sends only the allowed filing fields: no vendor type, no delivery opt-in, no goals, no ids", async () => {
    // A build whose stored decision carries more than the contract's fields.
    const padded = appliedBuildBody()
    const decision = (padded.applied as { decision: { stall: { filing: Record<string, unknown> } } }).decision
    Object.assign(decision.stall.filing, { vendor_type: "producer", node_operator_opt_in: true, seller_id: "sel_01", goals: ["grow_or_make"] })
    Object.assign(decision, { customer_id: "cus_01" })
    routes(shopper(), { ...BUILD, answer: ok({ build: padded }) }, signInAnswering(unregistered()), filed(201))

    await applyToSell({ ...form(), vendor_type: "producer", node_operator_opt_in: true, customer_id: "cus_01", seller_id: "sel_01", email: "x@example.test" } as unknown as ReturnType<typeof form>)

    const body = h.calls[3].body as Record<string, unknown>
    expect(Object.keys(body).sort()).toEqual(["member", "name", "playbook", "recommended_playbook", "resources", "roles"])
    expect(Object.keys(body.member as object).sort()).toEqual(["email", "name"])
    expect(JSON.stringify(body)).not.toMatch(/vendor_type|node_operator|goals|customer_id|seller_id|display_name|participation/)
    expect((body.member as { email: string }).email).toBe(EMAIL)
  })

  it.each([
    ["no build has been applied", () => buildBody()],
    ["the applied build is a buyer's", () => buildBody({ applied: { version: 1, applied_at: null, draft_revision: 1, answers: {}, decision: buyerDecisionBody() } })],
  ])("when %s, the application carries the stall's name and the member, and no playbook fields", async (_label, build) => {
    routes(shopper(), { ...BUILD, answer: ok({ build: build() }) }, signInAnswering(unregistered()), filed(201))

    await expect(applyToSell(form())).resolves.toMatchObject({ ok: true, created: true })

    expect(h.calls[3].body).toEqual({ name: "Ada's Garden", member: { name: "Ada Lovelace", email: EMAIL } })
  })

  it("the draft's preview is not what is filed: only an applied build's fields are", async () => {
    // The draft previews a stall; nothing is applied.
    routes(shopper(), { ...BUILD, answer: ok({ build: buildBody() }) }, signInAnswering(unregistered()), filed(201))
    await applyToSell(form())
    expect(h.calls[3].body).not.toHaveProperty("playbook")
  })

  it("200: an application was already waiting; that is not a new one", async () => {
    routes(shopper(), applied(), signInAnswering(unregistered()), filed(200))
    await expect(applyToSell(form())).resolves.toEqual({
      ok: true,
      created: false,
      message: "Application received; an organizer reviews new stalls.",
    })
  })

  it("never shows the backend's check-your-email text, which is wrong while every stall is approved by an organizer", async () => {
    routes(shopper(), applied(), signInAnswering(unregistered()), filed(201))
    const result = await applyToSell(form())
    expect(JSON.stringify(result)).not.toMatch(/check your email|verification link/i)
  })

  describe("a refused filing: a 409 in the route's own words, a 400 in this storefront's", () => {
    /** For the route's one 400 about the applicant: the stall name has no letter or digit. */
    const NAME_SENTENCE =
      "Your application could not be accepted as it is. A stall name needs at least one letter (A to Z) or digit; check it and try again."
    /**
     * For every other 400: the route's catch-all, which answers for its own
     * failures (a database, the mail), and can answer after the application
     * was created. So nothing about the stall name, and no claim that it
     * failed: `unconfirmed`, and the page reads the context again.
     */
    const UNCONFIRMED_SENTENCE =
      "We couldn't confirm your application just now. If it went through, this page shows it as waiting for an organizer; if not, try again."
    /** A 409 with nothing to show: the route did refuse, without saying why in words a page can show. */
    const NOT_ACCEPTED_SENTENCE = "Your application could not be accepted as it is. Try again, or contact support if this keeps happening."

    // The sentences the registration route writes for an applicant, read from its source.
    const backendSrc = path.join(__dirname, "..", "..", "..", "..", "..", "backend", "src")
    const constant = (file: string, name: string) => {
      const source = readFileSync(path.join(backendSrc, file), "utf8")
      const declared = source.indexOf(`export const ${name} =`)
      const match = declared === -1 ? null : /"([^"]+)"/.exec(source.slice(declared))
      if (!match) throw new Error(`${name} not found in ${file}`)
      return match[1]
    }
    const conflicts = [
      "This account already has a store. Sign in to the vendor panel to manage it.",
      "This account is linked to a store that was closed. Contact support to reopen it or to apply again.",
      constant("shared/linked-store.ts", "LINK_NEEDS_SUPPORT"),
      'The store name "Ada\'s Garden" gives the web address "ada-s-garden", which another store already uses. Choose another store name.',
    ]

    it("the route still writes the two 409 sentences quoted here, and answers 409 with them", () => {
      const route = readFileSync(path.join(backendSrc, "api/shared/seller-registration.ts"), "utf8").replace(/\s+/g, " ")
      for (const sentence of conflicts.slice(0, 2)) {
        expect(route).toContain(`res.status(409).json({ type: "conflict", message: "${sentence}", })`)
      }
    })

    it.each(conflicts)("409: %s", async (message) => {
      routes(shopper(), applied(), signInAnswering(unregistered()), filed(409, { type: "conflict", message }))
      await expect(applyToSell(form())).resolves.toEqual({ ok: false, reason: "refused", message })
      expect(h.writes).toEqual([])
    })

    it.each([
      ["no message", {}],
      ["an empty message", { message: "" }],
      ["a message of spaces", { message: "   " }],
      ["a message over 400 characters", { message: "x".repeat(401) }],
      ["a message that is not text", { message: { nested: "object" } }],
      ["a body that is not an object", "conflict"],
    ])("a 409 with %s says it could not be accepted, and marks no field", async (_label, body) => {
      routes(shopper(), applied(), signInAnswering(unregistered()), filed(409, body))
      await expect(applyToSell(form())).resolves.toEqual({ ok: false, reason: "refused", message: NOT_ACCEPTED_SENTENCE })
    })

    it("a 409's sentence is shown as one line", async () => {
      routes(shopper(), applied(), signInAnswering(unregistered()), filed(409, { message: "  Choose \n another   store name. " }))
      await expect(applyToSell(form())).resolves.toMatchObject({ message: "Choose another store name." })
    })

    /**
     * What the route's catch-all can answer with a 400: whatever an internal
     * error said. The independent review of this module sent these eighteen
     * through the earlier filter of forbidden patterns, and thirteen reached
     * the member word for word, a database host, a database user and a mail
     * account among them. Two are assembled here from their parts, so that no
     * scanner reads this list as holding a credential.
     */
    const internalMessages = (): string[] => [
      "Knex: Timeout acquiring a connection. The pool is probably full. Are you missing a .transacting(trx) call?",
      "connect ETIMEDOUT 10.0.3.7:5432",
      "getaddrinfo ENOTFOUND postgres.railway.internal",
      ["pass", "word authentication failed for user ", '"medusa_prod"'].join(""),
      "Request with id: req_01HZX4 was not found",
      "Could not resolve 'requestModuleService'.",
      "remaining connection slots are reserved for non-replication superuser connections",
      "terminating connection due to administrator command",
      "read ECONNRESET",
      "Redis connection to redis-prod.internal:6379 failed",
      ["SMTP 535 5.7.8 Username and Pass", "word not accepted for mailer@freeblackmarket.com"].join(""),
      "The provider resend is not registered",
      "Trying to query by not existing property Request.submitter",
      "Seller with handle: adas-garden, already exists.",
      'duplicate key value violates unique constraint "IDX_request_submitter"',
      'insert into "request" ("data") values ($1) - relation "request" does not exist',
      "TypeError: x is not a function",
      "Cannot read properties of undefined (reading 'id')",
    ]

    it("not one of eighteen internal errors answered as a 400 reaches the member", async () => {
      const messages = internalMessages()
      expect(messages).toHaveLength(18)
      const shown: string[] = []
      for (const message of messages) {
        h.reset()
        h.jar.set("_medusa_jwt", customer)
        routes(shopper(), applied(), signInAnswering(unregistered()), filed(400, { type: "invalid_data", message }))

        const result = await applyToSell(form())

        // Neither the message, nor a claim that the stall name was wrong.
        expect(result).toEqual({ ok: false, reason: "unconfirmed", message: UNCONFIRMED_SENTENCE })
        if (JSON.stringify(result).includes(message)) shown.push(message)
      }
      expect(shown).toEqual([])
    })

    it("the route's own 400 about the stall name, word for word: the name sentence, and the stall name is the field to mark", async () => {
      const latin = constant("shared/store-handle.ts", "STORE_NAME_NEEDS_LATIN")
      routes(shopper(), applied(), signInAnswering(unregistered()), filed(400, { type: "invalid_data", message: latin }))

      const result = await applyToSell(form())

      expect(result).toEqual({ ok: false, reason: "refused", message: NAME_SENTENCE, field: "storeName" })
    })

    it("the storefront holds the route's sentence about the stall name exactly as the route writes it", () => {
      expect(STORE_NAME_NEEDS_LATIN).toBe(constant("shared/store-handle.ts", "STORE_NAME_NEEDS_LATIN"))
      // And the route answers exactly that, as a 400, from its handler.
      const route = readFileSync(path.join(backendSrc, "api/shared/seller-registration.ts"), "utf8").replace(/\s+/g, " ")
      expect(route).toContain('return res.status(400).json({ type: "invalid_data", message: STORE_NAME_NEEDS_LATIN, })')
    })

    it.each([
      ["the name sentence with something added", () => `${constant("shared/store-handle.ts", "STORE_NAME_NEEDS_LATIN")} (2)`],
      ["the name sentence in other words", () => "A store name needs at least one Latin letter or digit"],
      ["a validation message", () => "Seller name is required"],
      ["something token-shaped", () => `jwt malformed: ${unregistered()}`],
      ["markup", () => "<script>alert(1)</script>"],
      ["nothing", () => ""],
      ["not text", () => ({ nested: "object" })],
    ])("a 400 carrying %s is unconfirmed: no field marked, nothing it said shown", async (_label, message) => {
      routes(shopper(), applied(), signInAnswering(unregistered()), filed(400, { type: "invalid_data", message: message() }))

      const result = await applyToSell(form())

      expect(result).toEqual({ ok: false, reason: "unconfirmed", message: UNCONFIRMED_SENTENCE })
      expect(leaks(result, [issuedSeller as string])).toEqual([])
    })

    it("a 409 never marks a field: its sentence is the route's", async () => {
      routes(shopper(), applied(), signInAnswering(unregistered()), filed(409, { type: "conflict", message: conflicts[3] }))
      const result = await applyToSell(form())
      expect(result).not.toHaveProperty("field")
    })

    it("the name sentence names the one thing an applicant can get wrong in that 400, as the route does", () => {
      expect(constant("shared/store-handle.ts", "STORE_NAME_NEEDS_LATIN")).toMatch(/Latin letter or digit/)
      expect(NAME_SENTENCE).toMatch(/at least one letter \(A to Z\) or digit/)
      expect(UNCONFIRMED_SENTENCE).not.toMatch(/name|letter|digit/i)
      // And it does not say the application failed: it may have gone through.
      expect(UNCONFIRMED_SENTENCE).not.toMatch(/couldn't file|was not|failed/i)
    })
  })

  it("403: a case for support, not the backend's sentence", async () => {
    routes(shopper(), applied(), signInAnswering(unregistered()), filed(403, { type: "not_allowed", message: "Apply with the email address you signed in with." }))
    await expect(applyToSell(form())).resolves.toMatchObject({ ok: false, reason: "needs_support" })
  })

  it("429 at the filing: wait a minute", async () => {
    routes(shopper(), applied(), signInAnswering(unregistered()), filed(429, { type: "rate_limit_exceeded", retry_after: 44 }))
    await expect(applyToSell(form())).resolves.toMatchObject({ ok: false, reason: "rate_limited", retryAfterSeconds: 44 })
  })

  it.each([
    [401, { type: "unauthorized", message: "Create your account or sign in before applying to sell." }],
    [500, { message: "boom" }],
    [204, undefined],
  ])("%s at the filing: unavailable, and the customer session is untouched", async (status, body) => {
    routes(shopper(), applied(), signInAnswering(unregistered()), filed(status, body))
    await expect(applyToSell(form())).resolves.toMatchObject({ ok: false, reason: "unavailable" })
    expect(h.jar.get("_medusa_jwt")).toBe(customer)
    expect(h.writes).toEqual([])
  })

  it("a wrong password files nothing, and does not end the customer session", async () => {
    routes(shopper(), applied(), { ...SIGN_IN, answer: { status: 401, body: { type: "unauthorized", message: "Invalid email or password" } } })

    const result = await applyToSell(form())

    expect(result).toMatchObject({ ok: false, reason: "wrong_password" })
    expect(h.callsTo("POST", FILE.path)).toEqual([])
    expect(h.jar.get("_medusa_jwt")).toBe(customer)
    expect(leaks([result, h.logs], [password])).toEqual([])
  })

  it("refuses a token for a different login: it files nothing with it", async () => {
    const others = sellerToken({ login: LOGIN_B, issuedAt: NOW })
    routes(shopper(), applied(), { ...SIGN_IN, answer: ok({ token: others }) })

    const result = await applyToSell(form())

    expect(result).toMatchObject({ ok: false, reason: "different_login" })
    expect(h.callsTo("POST", FILE.path)).toEqual([])
    expect(leaks([h.calls, result, h.logs], [others])).toEqual([])
    expect(h.writes).toEqual([])
  })

  it("429 at the sign-in: wait, and nothing is filed", async () => {
    routes(shopper(), applied(), { ...SIGN_IN, answer: { status: 429, body: {}, headers: { "retry-after": "30" } } })
    await expect(applyToSell(form())).resolves.toMatchObject({ ok: false, reason: "rate_limited", retryAfterSeconds: 30 })
    expect(h.callsTo("POST", FILE.path)).toEqual([])
  })

  describe("asks nothing of the seller routes unless the resolver suggests applying", () => {
    it("an application already waiting", async () => {
      routes({ ...CONTEXT, answer: ok(shopperContextBody({ application: { status: "pending", submitted_at: "2026-11-20T15:04:05.000Z" } })) })
      await expect(applyToSell(form())).resolves.toMatchObject({ ok: false, reason: "already_pending" })
      expect(paths()).toEqual(["GET /store/portal/context"])
      expect(leaks(h.calls, [password])).toEqual([])
    })

    it.each([
      ["a live store", contextBody(), "not_linked"],
      ["a closed store", shopperContextBody({ store: { link: "closed" } }), "needs_support"],
      ["an unmatched link", shopperContextBody({ store: { link: "unmatched", message: "Contact support." } }), "needs_support"],
      ["an accepted application and no store", shopperContextBody({ application: { status: "accepted", submitted_at: "2026-11-20T15:04:05.000Z" } }), "needs_support"],
      ["a login with no password", shopperContextBody({ login: { email: null } }), "no_password_login"],
    ])("%s", async (_label, body, unavailable) => {
      routes({ ...CONTEXT, answer: ok(body) })
      await expect(applyToSell(form())).resolves.toEqual({
        ok: false,
        reason: "stall_unavailable",
        message: expect.any(String),
        unavailable,
      })
      expect(paths()).toEqual(["GET /store/portal/context"])
      expect(leaks(h.calls, [password])).toEqual([])
    })
  })

  it.each([
    ["cannot be read", REFUSALS.server_error],
    ["is not this contract's", ok({ build: { scope: "organization" } })],
  ])("a build that %s stops the filing rather than filing without it", async (_label, answer) => {
    routes(shopper(), { ...BUILD, answer })

    await expect(applyToSell(form())).resolves.toMatchObject({ ok: false, reason: "unavailable" })

    expect(paths()).toEqual(["GET /store/portal/context", "GET /store/portal/build"])
    expect(leaks(h.calls, [password])).toEqual([])
  })

  describe("an applied build that names something since retired", () => {
    type Stored = { applied: { decision: { destinations: string[]; stall: Record<string, unknown> & { filing: Record<string, unknown> } } } }
    const stored = (change: (decision: Stored["applied"]["decision"]) => void) => {
      const build = appliedBuildBody()
      change((build as unknown as Stored).applied.decision)
      return { ...BUILD, answer: ok({ build }) }
    }

    it.each([
      ["the kind of stall itself", (d: Stored["applied"]["decision"]) => { d.stall.playbook = "bazaar" }],
      ["the kind of stall it recommended", (d: Stored["applied"]["decision"]) => { d.stall.recommended_playbook = "bazaar" }],
      ["a role in its filing", (d: Stored["applied"]["decision"]) => { d.stall.filing.roles = ["harvest", "bazaar"] }],
      ["a resource in its filing", (d: Stored["applied"]["decision"]) => { d.stall.filing.resources = ["land", "luck"] }],
    ])("%s: the member is asked to apply their build again; nothing is filed, and nothing is filed without it", async (_label, change) => {
      routes(shopper(), stored(change))

      await expect(applyToSell(form())).resolves.toEqual({
        ok: false,
        reason: "build_outdated",
        message: expect.stringMatching(/accept it again/),
      })

      // No sign-in was spent and the password went nowhere.
      expect(paths()).toEqual(["GET /store/portal/context", "GET /store/portal/build"])
      expect(leaks(h.calls, [password])).toEqual([])
    })

    it.each([
      ["a destination", (d: Stored["applied"]["decision"]) => { d.destinations = [...d.destinations, "quests.board"] }],
      ["an alternative it suggested", (d: Stored["applied"]["decision"]) => { d.stall.alternatives = ["service", "bazaar"] }],
      ["a tool", (d: Stored["applied"]["decision"]) => { d.stall.feature_keys = ["hasProducts", "hasTeleport"] }],
    ])("%s that the filing does not carry: the application is filed with the build's four fields as they are", async (_label, change) => {
      routes(shopper(), stored(change), signInAnswering(unregistered()), filed(201))

      await expect(applyToSell(form())).resolves.toMatchObject({ ok: true, created: true })

      expect(h.calls[3].body).toEqual({
        name: "Ada's Garden",
        member: { name: "Ada Lovelace", email: EMAIL },
        playbook: FILING.playbook,
        roles: FILING.roles,
        recommended_playbook: FILING.recommended_playbook,
        resources: FILING.resources,
      })
    })

    it("does not stop the member reading, saving or applying their build", async () => {
      const retired = stored((d) => { d.stall.playbook = "bazaar" })
      routes(retired)
      const read = await retrievePortalBuild()
      expect(read).toMatchObject({ ok: true, build: { applied: { dropped: ["stall"], decision: { stall: null } } } })

      routes({ ...SAVE, answer: retired.answer })
      await expect(savePortalDraft({ baseRevision: 3, answers: ANSWERS as PortalAnswers })).resolves.toMatchObject({ ok: true })

      routes({ ...APPLY, answer: ok({ build: (retired.answer as { body: { build: unknown } }).body.build, applied: { version: 2, replayed: false } }, 201) })
      await expect(applyPortalBuild({ revision: 3, previewDigest: DIGEST })).resolves.toMatchObject({ ok: true, created: true, version: 2 })
    })
  })

  it("tidies the two names and sends them as one line each", async () => {
    routes(shopper(), applied(), signInAnswering(unregistered()), filed(201))
    await applyToSell({ storeName: "  Ada's \n  Garden ", memberName: "\tAda   Lovelace ", password })
    expect(h.calls[3].body).toMatchObject({ name: "Ada's Garden", member: { name: "Ada Lovelace" } })
    // The password is sent exactly as typed.
    expect(h.calls[2].body).toEqual({ email: EMAIL, password })
  })

  it("counts a name's length in characters, not UTF-16 units: 120 of any script are a name, 121 are not", async () => {
    // One character, two UTF-16 units: counted by units this name would be 240 long.
    const astral = String.fromCodePoint(0x1f33d)
    expect(astral).toHaveLength(2)
    const longest = astral.repeat(120)

    routes(shopper(), applied(), signInAnswering(unregistered()), filed(201))
    await expect(applyToSell({ ...form(), storeName: longest, memberName: longest })).resolves.toMatchObject({ ok: true })
    expect(h.calls[3].body).toMatchObject({ name: longest, member: { name: longest } })

    h.calls.length = 0
    for (const tooLong of [astral.repeat(121), "x".repeat(121)]) {
      await expect(applyToSell({ ...form(), storeName: tooLong })).resolves.toMatchObject({ ok: false, reason: "invalid_input" })
      await expect(applyToSell({ ...form(), memberName: tooLong })).resolves.toMatchObject({ ok: false, reason: "invalid_input" })
    }
    expect(h.calls).toEqual([])
  })

  it.each([
    ["no stall name", () => ({ ...form(), storeName: "" })],
    ["a blank stall name", () => ({ ...form(), storeName: "   " })],
    ["no member name", () => ({ ...form(), memberName: "" })],
    ["no password", () => ({ ...form(), password: NOTHING_TYPED })],
    ["a stall name over 120 characters", () => ({ ...form(), storeName: "x".repeat(121) })],
    ["a stall name that is not text", () => ({ ...form(), storeName: 7 })],
    ["no input", () => undefined],
  ])("refuses a form with %s, without a request", async (_label, input) => {
    await expect(applyToSell(input() as unknown as ReturnType<typeof form>)).resolves.toMatchObject({
      ok: false,
      reason: "invalid_input",
    })
    expect(h.calls).toEqual([])
  })

  it("puts no password and no token in a log", async () => {
    const token = unregistered()
    routes(shopper(), applied(), signInAnswering(token), filed(500, { message: `failed for ${token}` }))
    await applyToSell(form())
    expect(h.logs.length).toBeGreaterThan(0)
    expect(leaks(h.logs, [token, customer, password])).toEqual([])
  })

  it("with the flag off: feature_disabled before a cookie is read", async () => {
    h.flags.unifiedPortal = false
    const get = vi.spyOn(h.cookies, "get")
    await expect(applyToSell(form())).resolves.toMatchObject({ ok: false, reason: "feature_disabled" })
    expect(get).not.toHaveBeenCalled()
    expect(h.calls).toEqual([])
    get.mockRestore()
  })
})

/* ------------------------------------------------------------------------- */

describe("which module may read which session's cookie", () => {
  const dataDir = path.join(__dirname, "..")
  const source = (file: string) => readFileSync(path.join(dataDir, file), "utf8")
  /** The names a module imports from `./cookies`. */
  const cookieImports = (file: string) => {
    const match = /import\s*\{([^}]+)\}\s*from\s*"\.\/cookies"/.exec(source(file))
    return match ? match[1].split(",").map((name) => name.trim()).filter(Boolean).sort() : []
  }

  it("the portal's data layer reads the customer cookie and no seller cookie", () => {
    expect(cookieImports("portal.ts")).toEqual(["getAuthToken"])
    expect(source("portal.ts")).not.toMatch(/getSellerAuthHeaders|getSellerToken|setSellerAuthToken|removeSellerAuthToken|_fbm_seller/)
  })

  it("the seller's order calls read the seller cookie and no customer cookie", () => {
    expect(cookieImports("vendor-orders.ts")).toEqual(["getSellerAuthHeaders"])
    expect(source("vendor-orders.ts")).not.toMatch(/getAuthHeaders|getAuthToken|_medusa_jwt/)
  })

  it("the transport and the seller sign-in read no cookie at all, and are not server actions", () => {
    for (const file of ["backend-request.ts", "seller-sign-in.ts"]) {
      expect(source(file)).not.toMatch(/\.\/cookies|next\/headers/)
      // An export of a "use server" module is callable from the browser with
      // its return value sent there, and the sign-in returns a token.
      expect(source(file)).not.toMatch(/^\s*["']use server["']/m)
      expect(source(file)).toMatch(/^import "server-only"/m)
    }
  })

  it("no server action of the portal's hands a token back", () => {
    // Every result type the portal's actions declare, by reading the source:
    // none has a field that could carry one.
    for (const file of ["portal.ts", "session.ts"]) {
      const declared = [...source(file).matchAll(/^export type \w+[\s\S]*?(?=^export |^\/\* -|^const |^async function |^function )/gm)].map((m) => m[0]).join("\n")
      expect(declared.length).toBeGreaterThan(100)
      expect(declared).not.toMatch(/\btoken\??:|\bjwt\??:|\bbearer\??:|\bpassword\??:/i)
    }
  })
})
