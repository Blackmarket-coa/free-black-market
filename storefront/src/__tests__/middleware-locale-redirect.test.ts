import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { NextRequest } from "next/server"

/**
 * The middleware sends an un-prefixed path to the same path under the
 * visitor's country code. It decided whether a path already carried that code
 * with `segment.includes(countryCode)`, so "/user" (which contains "us") was
 * taken as already prefixed, was not redirected, and Next rendered it as the
 * locale "user": after signing in or registering (both push "/user"), a
 * member landed on the home page instead of their account. The first segment
 * must now BE the country code.
 */

const REGIONS = {
  regions: [
    {
      id: "reg_us",
      name: "United States",
      currency_code: "usd",
      countries: [{ iso_2: "us" }],
    },
    {
      id: "reg_ca",
      name: "Canada",
      currency_code: "cad",
      countries: [{ iso_2: "ca" }],
    },
  ],
}

/** Not a real key: the middleware only needs one to be set before it fetches regions. */
function standInPublishableKey() {
  return ["pk", "stand", "in"].join("_")
}

async function loadMiddleware() {
  vi.resetModules()
  vi.stubEnv("MEDUSA_BACKEND_URL", "http://backend.test")
  vi.stubEnv("NEXT_PUBLIC_MEDUSA_PUBLISHABLE_KEY", standInPublishableKey())
  vi.stubEnv("NEXT_PUBLIC_DEFAULT_REGION", "us")
  const fetchRegions = vi.fn(
    async () => new Response(JSON.stringify(REGIONS), { status: 200, headers: { "content-type": "application/json" } })
  )
  vi.stubGlobal("fetch", fetchRegions)
  const mod = await import("../middleware")
  return { middleware: mod.middleware, fetchRegions }
}

/** A request for `path` on the storefront, without the cache cookie, so the fast path is not taken. */
function requestFor(path: string) {
  return new NextRequest(new URL(path, "http://shop.test"))
}

describe("the locale redirect", () => {
  let middleware: Awaited<ReturnType<typeof loadMiddleware>>["middleware"]
  let fetchRegions: Awaited<ReturnType<typeof loadMiddleware>>["fetchRegions"]

  beforeEach(async () => {
    ;({ middleware, fetchRegions } = await loadMiddleware())
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.unstubAllGlobals()
  })

  it.each([
    ["/user", "http://shop.test/us/user"],
    ["/user/orders", "http://shop.test/us/user/orders"],
    ["/business", "http://shop.test/us/business"],
  ])("%s, whose first segment contains the visitor's country code without being it, goes under that code", async (path, location) => {
    const response = await middleware(requestFor(path))
    expect(response.status).toBe(307)
    expect(response.headers.get("location")).toBe(location)
  })

  it.each([
    ["/campaigns", "http://shop.test/us/campaigns"],
    ["/categories?x=1", "http://shop.test/us/categories?x=1"],
  ])("%s, an un-prefixed path, goes under the visitor's code with its query", async (path, location) => {
    const response = await middleware(requestFor(path))
    expect(response.status).toBe(307)
    expect(response.headers.get("location")).toBe(location)
  })

  it.each(["/us", "/us/user", "/us/user/orders"])("%s already carries the visitor's country code and is served", async (path) => {
    const response = await middleware(requestFor(path))
    // The region list was read: a middleware that never loads regions also
    // serves every path unredirected, so this case would prove nothing.
    expect(fetchRegions).toHaveBeenCalledTimes(1)
    expect(response.headers.get("location")).toBeNull()
  })

  it("another region's code in the URL is that region, and is served", async () => {
    const response = await middleware(requestFor("/ca/user"))
    expect(fetchRegions).toHaveBeenCalledTimes(1)
    expect(response.headers.get("location")).toBeNull()
  })

  it("the root goes to the visitor's country with no trailing segment", async () => {
    const response = await middleware(requestFor("/"))
    expect(response.status).toBe(307)
    expect(response.headers.get("location")).toBe("http://shop.test/us")
  })
})
