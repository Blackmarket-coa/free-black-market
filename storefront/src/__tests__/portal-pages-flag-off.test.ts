import { NextRequest } from "next/server"
import { beforeEach, describe, expect, it, vi } from "vitest"

/**
 * With the unified portal's flag off, `/<locale>/user/build` and
 * `/<locale>/user/stall` are today's 404: no route of the portal is reached,
 * so no layout reads anything and no portal title is served.
 *
 * Measured in review before this: each answered 404 from inside the (main)
 * layout, after its three signed-in backend reads, with "Your Build" or
 * "Your Stall" in the page data. Before the portal these URLs matched no
 * route and Next answered with the root not-found page.
 *
 * The middleware (src/middleware.ts) rewrites them, with the flag off only,
 * to a private path no route can match; each page's `generateMetadata`
 * refuses too, where its route is reached anyway.
 */
const h = await vi.hoisted(async () => {
  // The pages' modules build elements when they load (through the component barrels).
  ;(globalThis as { React?: unknown }).React = await import("react")
  // The middleware reads the backend's address when it loads: none here, so it fetches no regions.
  delete process.env.MEDUSA_BACKEND_URL
  delete process.env.NEXT_PUBLIC_MEDUSA_BACKEND_URL
  return {
    flags: { unifiedPortal: false } as Record<string, boolean>,
    notFound: vi.fn(() => {
      throw new Error("NEXT_NOT_FOUND")
    }),
  }
})

vi.mock("@/lib/feature-flags", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/feature-flags")>()
  return {
    ...actual,
    phase1ModuleFlags: new Proxy(actual.phase1ModuleFlags, {
      get: (flags, key) => (typeof key === "string" && key in h.flags ? h.flags[key] : flags[key as keyof typeof flags]),
    }),
  }
})
vi.mock("./lib/feature-flags", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/feature-flags")>()
  return {
    ...actual,
    phase1ModuleFlags: new Proxy(actual.phase1ModuleFlags, {
      get: (flags, key) => (typeof key === "string" && key in h.flags ? h.flags[key] : flags[key as keyof typeof flags]),
    }),
  }
})
vi.mock("next/navigation", () => ({ notFound: h.notFound, redirect: vi.fn() }))

import { middleware } from "@/middleware"
import { generateMetadata as buildMetadata } from "@/app/[locale]/(main)/user/build/page"
import { generateMetadata as stallMetadata } from "@/app/[locale]/(main)/user/stall/page"

/** A request as the browser sends it once it has its cache cookie: the middleware's fast path. */
const request = (path: string, cookie = "_medusa_cache_id=cache-1") =>
  new NextRequest(`http://localhost:3000${path}`, { headers: { cookie } })

/** Where the middleware sends a request on: the rewritten path, or null when it goes on as it came. */
const rewrittenTo = async (path: string, cookie?: string) => {
  const response = await middleware(request(path, cookie))
  const target = response.headers.get("x-middleware-rewrite")
  return target ? new URL(target).pathname : null
}

beforeEach(() => {
  h.flags.unifiedPortal = false
  h.notFound.mockClear()
})

describe("with the portal flag off", () => {
  it.each(["/us/user/build", "/us/user/stall", "/us/user/build/", "/us/user/stall/more", "/gb/user/build"])(
    "%s is sent to a path no route matches, so Next answers with today's 404",
    async (path) => {
      const locale = path.split("/")[1]
      // Next keeps a trailing slash the request had; neither form matches a route.
      expect((await rewrittenTo(path))?.replace(/\/$/, "")).toBe(`/${locale}/user/_portal-off`)
    }
  )

  it("on the first visit too, before the cache cookie exists", async () => {
    // No cookie: the middleware's slower path, which also sets the cookie.
    // With no backend configured it reads no regions and redirects nowhere.
    const response = await middleware(request("/us/user/stall", ""))
    expect(new URL(response.headers.get("x-middleware-rewrite") ?? "http://x/none").pathname).toBe("/us/user/_portal-off")
  })

  it.each(["/us/user", "/us/user/orders", "/us/user/settings", "/us/user/builder", "/us/user/stalls", "/us/build", "/user/build"])(
    "%s goes on as it came",
    async (path) => {
      expect(await rewrittenTo(path)).toBeNull()
    }
  )

  it("the private path matches no route: there is no _portal-off page", async () => {
    const { readdirSync } = await import("fs")
    const path = await import("path")
    const user = path.join(__dirname, "..", "app", "[locale]", "(main)", "user")
    expect(readdirSync(user)).not.toContain("_portal-off")
  })

  it.each([
    ["/user/build", buildMetadata],
    ["/user/stall", stallMetadata],
  ] as const)("%s serves no title of its own: its metadata is a 404", async (_path, generate) => {
    await expect(generate()).rejects.toThrow("NEXT_NOT_FOUND")
    expect(h.notFound).toHaveBeenCalledTimes(1)
  })
})

describe("with the portal flag on", () => {
  beforeEach(() => {
    h.flags.unifiedPortal = true
  })

  it.each(["/us/user/build", "/us/user/stall"])("%s reaches its page", async (path) => {
    expect(await rewrittenTo(path)).toBeNull()
  })

  it("the pages have their titles", async () => {
    await expect(buildMetadata()).resolves.toMatchObject({ title: "Your Build" })
    await expect(stallMetadata()).resolves.toMatchObject({ title: "Your Stall" })
    expect(h.notFound).not.toHaveBeenCalled()
  })
})
