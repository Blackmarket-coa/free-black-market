import { readFileSync, readdirSync } from "fs"
import path from "path"

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

/**
 * The server's SDK instance keeps no token between requests.
 *
 * `lib/config.ts` builds ONE `sdk` when the module loads, and on the Next
 * server every visitor's request shares it. `sdk.auth.login`, `register` and
 * `refresh` each hand the token they received to `client.setToken`, and the
 * client then sends whatever `getToken` returns as `Authorization` on every
 * request that does not pass its own. On the server there is no
 * localStorage, so the SDK's default storage is "nostore" and that token goes
 * nowhere: each caller passes the bearer it read from its own cookie.
 *
 * Configured to keep it in memory instead (the SDK's `jwtTokenStorageMethod`
 * option set to `memory`), the token would
 * sit in a field of that shared instance, and the next visitor's request with
 * no bearer of its own would be sent with the last visitor's token. The
 * member portal puts two kinds of token on one device, so this is pinned
 * rather than left to the SDK's default (plan §1 item 11).
 */
const h = await vi.hoisted(async () => {
  const harness = await import("../data/__tests__/support/portal-harness")
  process.env.MEDUSA_BACKEND_URL = harness.BACKEND_URL
  process.env.NEXT_PUBLIC_MEDUSA_PUBLISHABLE_KEY = harness.PUBLISHABLE_KEY
  return harness.createHarness()
})

vi.mock("@/lib/logger", () => ({ logger: h.logger }))

import { medusaFetch, sdk } from "@/lib/config"
import {
  NOW,
  customerToken,
  leaks,
  newTestPassword,
} from "../data/__tests__/support/portal-harness"

const LOGIN_A = "authid_01AAAAAAAAAAAAAAAAAAAAAAAA"
const srcDir = path.join(__dirname, "..", "..")

beforeEach(() => {
  h.reset()
  vi.stubGlobal("fetch", h.fetch)
})

afterEach(() => {
  vi.unstubAllGlobals()
  expect(h.unexpected).toEqual([])
})

describe("the server's Medusa SDK", () => {
  it("runs here as it does on the server: no window, so no browser storage", () => {
    // If this suite ever moves to a browser-like environment, the cases below
    // would exercise localStorage and prove nothing about the server.
    expect(typeof window).toBe("undefined")
  })

  it("does not carry one visitor's token into the next visitor's request", async () => {
    const token = customerToken({ login: LOGIN_A, actor: "cus_01", issuedAt: NOW })
    const anonymous = { method: "GET", path: "/store/products", answer: { status: 200, body: { products: [] } } }
    h.backend([
      { method: "POST", path: "/auth/customer/emailpass", answer: { status: 200, body: { token } } },
      { method: "POST", path: "/auth/customer/emailpass/register", answer: { status: 200, body: { token } } },
      { method: "POST", path: "/auth/token/refresh", answer: { status: 200, body: { token } } },
      anonymous,
    ])
    const credentials = { email: "ada@example.test", password: newTestPassword("sdk") }

    // Each of the three SDK calls that hand a token to `client.setToken`,
    // followed by a request from someone else that passes no bearer.
    await expect(sdk.auth.login("customer", "emailpass", credentials)).resolves.toBe(token)
    await sdk.client.fetch("/store/products")
    await expect(sdk.auth.register("customer", "emailpass", credentials)).resolves.toBe(token)
    await medusaFetch("/store/products")
    await expect(sdk.auth.refresh({ Authorization: `Bearer ${token}` })).resolves.toBe(token)
    await sdk.client.fetch("/store/products")

    const strangers = h.callsTo("GET", "/store/products")
    expect(strangers).toHaveLength(3)
    for (const call of strangers) {
      expect(call.headers.authorization).toBeUndefined()
    }
    expect(leaks(strangers, [token])).toEqual([])
    // The refresh did carry it, so the header is one this harness can see.
    expect(h.callsTo("POST", "/auth/token/refresh")[0].headers.authorization).toBe(`Bearer ${token}`)
  })

  it("keeps nothing a token can be read back from", async () => {
    const token = customerToken({ login: LOGIN_A, actor: "cus_01", issuedAt: NOW })
    await sdk.client.setToken(token)
    expect(await sdk.client.getToken()).toBeFalsy()
  })

  it("is the only SDK instance, and nothing in the storefront asks for token storage", () => {
    const sources: Array<{ file: string; source: string }> = []
    const walk = (dir: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name)
        if (entry.isDirectory()) {
          if (entry.name !== "__tests__" && entry.name !== "node_modules") walk(full)
        } else if (/\.(ts|tsx)$/.test(entry.name) && !/\.(spec|test)\.tsx?$/.test(entry.name)) {
          sources.push({ file: path.relative(srcDir, full), source: readFileSync(full, "utf8") })
        }
      }
    }
    walk(srcDir)
    // Guards the walk: an empty list would pass everything below.
    expect(sources.length).toBeGreaterThan(100)

    const constructing = sources.filter(({ source }) => /new\s+Medusa\s*\(/.test(source)).map(({ file }) => file)
    expect(constructing).toEqual(["lib/config.ts"])

    const storing = sources
      .filter(({ source }) => /jwtTokenStorageMethod|jwtTokenStorageKey/.test(source))
      .map(({ file }) => file)
    expect(storing).toEqual([])
  })
})
