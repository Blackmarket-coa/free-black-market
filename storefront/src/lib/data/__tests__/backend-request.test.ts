import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

/**
 * `backendRequest` (lib/data/backend-request.ts): the one fetch the member
 * portal's calls go through. It hands back the status and the body whatever
 * the status was, sends exactly the one bearer it was given, never lets an
 * authenticated answer be cached, and logs no header or body.
 */
const h = await vi.hoisted(async () => {
  const harness = await import("./support/portal-harness")
  process.env.MEDUSA_BACKEND_URL = harness.BACKEND_URL
  process.env.NEXT_PUBLIC_MEDUSA_PUBLISHABLE_KEY = harness.PUBLISHABLE_KEY
  return harness.createHarness()
})

vi.mock("@/lib/logger", () => ({ logger: h.logger }))

import { REQUEST_TIMEOUT_MS, backendRequest, tokenFromAnswer } from "@/lib/data/backend-request"
import {
  BACKEND_URL,
  NOW,
  PUBLISHABLE_KEY,
  customerToken,
  leaks,
  newIdempotencyKey,
  newTestPassword,
} from "./support/portal-harness"

const token = () => customerToken({ login: "authid_01A", actor: "cus_01", issuedAt: NOW })

beforeEach(() => {
  h.reset()
  vi.stubGlobal("fetch", h.fetch)
  process.env.MEDUSA_BACKEND_URL = BACKEND_URL
  process.env.NEXT_PUBLIC_MEDUSA_PUBLISHABLE_KEY = PUBLISHABLE_KEY
})

afterEach(() => {
  vi.unstubAllGlobals()
  expect(h.unexpected).toEqual([])
})

describe("backendRequest", () => {
  it("a GET with a bearer: that bearer, the publishable key, no body, never cached, and abandoned if it hangs", async () => {
    const bearer = token()
    h.backend([{ method: "GET", path: "/store/portal/context", answer: { status: 200, body: { contract: "x" } } }])

    await expect(backendRequest("/store/portal/context", { method: "GET", bearer })).resolves.toEqual({
      status: 200,
      body: { contract: "x" },
      retryAfter: null,
    })

    expect(h.calls).toEqual([
      {
        method: "GET",
        path: "/store/portal/context",
        headers: { accept: "application/json", authorization: `Bearer ${bearer}`, "x-publishable-api-key": PUBLISHABLE_KEY },
        body: null,
        cache: "no-store",
        abortable: true,
      },
    ])
  })

  it("with no bearer given, sends none", async () => {
    h.backend([{ method: "POST", path: "/auth/seller/emailpass", answer: { status: 200, body: {} } }])
    await backendRequest("/auth/seller/emailpass", { method: "POST", body: { email: "a@example.test" } })
    await backendRequest("/auth/seller/emailpass", { method: "POST", bearer: null })
    await backendRequest("/auth/seller/emailpass", { method: "POST", bearer: "" })
    for (const call of h.calls) expect(call.headers.authorization).toBeUndefined()
  })

  it("a body is sent as JSON, and an idempotency key as its header", async () => {
    h.backend([{ method: "POST", path: "/store/portal/build/apply", answer: { status: 201, body: {} } }])
    const sentWith = newIdempotencyKey()
    await backendRequest("/store/portal/build/apply", {
      method: "POST",
      bearer: token(),
      body: { revision: 3, preview_digest: "d" },
      idempotencyKey: sentWith,
    })
    expect(h.calls[0].body).toEqual({ revision: 3, preview_digest: "d" })
    expect(h.calls[0].headers["content-type"]).toBe("application/json")
    expect(h.calls[0].headers["idempotency-key"]).toBe(sentWith)
  })

  describe("a backend that does not answer", () => {
    /** Records what each request asked `AbortSignal.timeout` for, and makes the wait a few milliseconds. */
    const shortWaits = () => {
      const asked: number[] = []
      const real = AbortSignal.timeout.bind(AbortSignal)
      const spy = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms: number) => {
        asked.push(ms)
        return real(5)
      })
      return { asked, restore: () => spy.mockRestore() }
    }

    it("is given ten seconds, then the request is abandoned and reads as no answer", async () => {
      const waits = shortWaits()
      h.backend([{ method: "GET", path: "/store/portal/context", answer: "never" }])

      await expect(backendRequest("/store/portal/context", { method: "GET", bearer: token() })).resolves.toEqual({
        status: 0,
        body: null,
        retryAfter: null,
      })

      expect(waits.asked).toEqual([REQUEST_TIMEOUT_MS])
      expect(REQUEST_TIMEOUT_MS).toBe(10_000)
      waits.restore()
    })

    it("is given the caller's own wait when the caller names one", async () => {
      const waits = shortWaits()
      h.backend([{ method: "DELETE", path: "/x", answer: "never" }])

      await expect(backendRequest("/x", { method: "DELETE", timeoutMs: 3_000 })).resolves.toMatchObject({ status: 0 })

      expect(waits.asked).toEqual([3_000])
      waits.restore()
    })
  })

  it.each([401, 403, 404, 409, 422, 429, 500])("hands back a %s with its body instead of throwing", async (status) => {
    const body = { type: "some_code", message: "why", current_revision: 4 }
    h.backend([{ method: "GET", path: "/x", answer: { status, body } }])
    await expect(backendRequest("/x", { method: "GET" })).resolves.toEqual({ status, body, retryAfter: null })
  })

  it("reads Retry-After only as whole seconds", async () => {
    for (const [header, want] of [["30", 30], [" 5 ", 5], ["Wed, 21 Oct 2026 07:28:00 GMT", null], ["-1", null], ["1.5", null]] as const) {
      h.backend([{ method: "GET", path: "/x", answer: { status: 429, body: {}, headers: { "retry-after": header } } }])
      expect((await backendRequest("/x", { method: "GET" })).retryAfter).toBe(want)
    }
  })

  it("an answer that is not JSON has no body", async () => {
    h.backend([{ method: "GET", path: "/x", answer: { status: 502 } }])
    await expect(backendRequest("/x", { method: "GET" })).resolves.toEqual({ status: 502, body: null, retryAfter: null })
  })

  it("no answer at all is status 0, not an exception", async () => {
    h.backend([{ method: "GET", path: "/x", answer: "network_error" }])
    await expect(backendRequest("/x", { method: "GET", bearer: token() })).resolves.toEqual({
      status: 0,
      body: null,
      retryAfter: null,
    })
  })

  it("is status 0 without a request when the backend or the publishable key is not configured", async () => {
    for (const name of ["MEDUSA_BACKEND_URL", "NEXT_PUBLIC_MEDUSA_PUBLISHABLE_KEY"]) {
      const saved = process.env[name]
      delete process.env[name]
      delete process.env.NEXT_PUBLIC_MEDUSA_BACKEND_URL
      await expect(backendRequest("/x", { method: "GET" })).resolves.toMatchObject({ status: 0 })
      process.env[name] = saved
    }
    expect(h.calls).toEqual([])
  })

  it("joins a base URL that ends in a slash", async () => {
    process.env.MEDUSA_BACKEND_URL = `${BACKEND_URL}/`
    h.backend([{ method: "GET", path: "/store/portal/build", answer: { status: 200, body: {} } }])
    await backendRequest("/store/portal/build", { method: "GET" })
    expect(h.calls[0].path).toBe("/store/portal/build")
  })

  it("logs no bearer, no request body and no response body", async () => {
    const bearer = token()
    const password = newTestPassword("transport")
    h.backend([{ method: "POST", path: "/x", answer: "network_error" }])
    await backendRequest("/x", { method: "POST", bearer, body: { password } })

    const saved = process.env.MEDUSA_BACKEND_URL
    delete process.env.MEDUSA_BACKEND_URL
    await backendRequest("/x", { method: "POST", bearer, body: { password } })
    process.env.MEDUSA_BACKEND_URL = saved

    expect(h.logs.length).toBe(2)
    expect(leaks(h.logs, [bearer, password])).toEqual([])
  })
})

describe("tokenFromAnswer", () => {
  it("reads `{ token }`, or the bare string older builds answered", () => {
    const issued = token()
    expect(tokenFromAnswer({ token: issued })).toBe(issued)
    expect(tokenFromAnswer(issued)).toBe(issued)
  })

  it("is null for anything else", () => {
    for (const body of [null, undefined, "", {}, { token: String() }, { token: 7 }, { token: null }, [], 7]) {
      expect(tokenFromAnswer(body)).toBeNull()
    }
  })
})
