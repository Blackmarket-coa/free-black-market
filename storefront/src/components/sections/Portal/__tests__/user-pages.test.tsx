import type { ReactNode } from "react"
import * as React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { beforeEach, describe, expect, it, vi } from "vitest"

/**
 * The `/user` pages with the portal flag on, between their data layer and
 * their markup: which keepers the layout mounts, what the home reads and
 * what it does with each answer, and the build and stall pages' doors.
 * The data layer's functions are stood in for; what they answer is the
 * contract's (lib/portal/__tests__/fixtures.ts, read by the real readers).
 */
const h = await vi.hoisted(async () => {
  ;(globalThis as { React?: unknown }).React = await import("react")
  const NOT_FOUND = new Error("NEXT_NOT_FOUND")
  return {
    NOT_FOUND,
    flags: { unifiedPortal: true } as Record<string, boolean>,
    customerContext: vi.fn(),
    portalContext: vi.fn(),
    portalBuild: vi.fn(),
    sellerSessionState: vi.fn(async () => "none"),
    listOrders: vi.fn(),
    wishlists: vi.fn(),
    redirect: vi.fn((to: string) => {
      throw Object.assign(new Error("NEXT_REDIRECT"), { to })
    }),
    notFound: vi.fn(() => {
      throw NOT_FOUND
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
vi.mock("next/navigation", () => ({
  usePathname: () => "/user",
  useParams: () => ({ locale: "us" }),
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  redirect: h.redirect,
  notFound: h.notFound,
}))
vi.mock("@/providers/MatrixChatProvider", () => ({
  useMatrixChat: () => ({ isConfigured: false, unreadCount: 0, connectionState: "idle" }),
}))
vi.mock("@/lib/data/customer", () => ({
  retrieveCustomerContext: h.customerContext,
  signout: vi.fn(),
  login: vi.fn(),
}))
vi.mock("@/lib/data/portal", () => ({
  retrievePortalContext: h.portalContext,
  retrievePortalBuild: h.portalBuild,
  savePortalDraft: vi.fn(),
  applyPortalBuild: vi.fn(),
  openStallTools: vi.fn(),
  applyToSell: vi.fn(),
}))
vi.mock("@/lib/data/session", () => ({
  retrieveSellerSessionState: h.sellerSessionState,
  refreshCustomerSession: vi.fn(),
}))
vi.mock("@/lib/data/vendor-auth", () => ({ refreshSellerSession: vi.fn(), sellerLogout: vi.fn() }))
vi.mock("@/lib/data/orders", async (importOriginal) => ({ ...(await importOriginal<object>()), listOrders: h.listOrders }))
vi.mock("@/lib/data/wishlist", async (importOriginal) => ({ ...(await importOriginal<object>()), getUserWishlists: h.wishlists }))
vi.mock("@/lib/config", () => ({ medusaFetch: vi.fn(() => new Promise(() => {})), sdk: {} }))

import UserLayout from "@/app/[locale]/(main)/user/layout"
import UserPage from "@/app/[locale]/(main)/user/page"
import BuildPage from "@/app/[locale]/(main)/user/build/page"
import StallPage from "@/app/[locale]/(main)/user/stall/page"
import { PortalSessionKeeper } from "@/components/providers/PortalSessionKeeper"
import { VendorSessionKeeper } from "@/components/providers/VendorSessionKeeper"
import { PortalSurvey } from "@/components/sections/Portal/PortalSurvey"
import { readPortalBuild, readPortalContext } from "@/lib/portal/types"
import {
  appliedBuildBody,
  buildBody,
  buyerDecisionBody,
  contextBody,
  shopperContextBody,
} from "@/lib/portal/__tests__/fixtures"
import { attributeValues, elementWith, elements, textOf } from "./support/html"

const params = Promise.resolve({ locale: "us" })
const customer = { id: "cus_pages", email: "pages@example.test", first_name: "Ada", last_name: "Lovelace" }

const contextOk = (body: Record<string, unknown>, sellerSession = "none") => ({
  ok: true,
  context: readPortalContext(body),
  sellerSession,
})
const buildOk = (body: unknown) => ({ ok: true, build: readPortalBuild(body) })
const failed = (reason: string, message = `Said for ${reason}.`, more: Record<string, unknown> = {}) => ({
  ok: false,
  reason,
  message,
  ...more,
})

async function html(page: Promise<ReactNode> | ReactNode): Promise<string> {
  return renderToStaticMarkup(<>{(await page) as ReactNode}</>)
}

beforeEach(() => {
  vi.clearAllMocks()
  h.flags.unifiedPortal = true
  h.customerContext.mockResolvedValue({ customer, isAuthenticated: true })
  h.portalContext.mockResolvedValue(contextOk(shopperContextBody()))
  h.portalBuild.mockResolvedValue(buildOk(buildBody()))
  h.sellerSessionState.mockResolvedValue("none")
  h.listOrders.mockResolvedValue([])
  h.wishlists.mockResolvedValue({ wishlists: [{ products: [] }] })
})

describe("the /user layout with the flag on", () => {
  const mounted = async (state: string) => {
    h.sellerSessionState.mockResolvedValue(state)
    const tree = await (UserLayout as (props: { children: ReactNode }) => Promise<ReactNode>)({ children: <p>child</p> })
    return elements(tree).map((element) => element.type)
  }

  it("mounts the customer keeper for everyone signed in or not", async () => {
    for (const state of ["none", "same_login", "other_login"]) {
      expect(await mounted(state)).toContain(PortalSessionKeeper)
    }
  })

  it("mounts the seller keeper only for a seller session of this member's own login", async () => {
    expect(await mounted("same_login")).toContain(VendorSessionKeeper)
  })

  it.each(["none", "other_login"])("never for %s: the seller keeper renews whatever seller cookie the device holds", async (state) => {
    expect(await mounted(state)).not.toContain(VendorSessionKeeper)
  })

  it("a seller session that cannot be read is no seller session", async () => {
    h.sellerSessionState.mockRejectedValue(new Error("cookies sealed"))
    const tree = await (UserLayout as (props: { children: ReactNode }) => Promise<ReactNode>)({ children: <p>child</p> })
    expect(elements(tree).map((element) => element.type)).not.toContain(VendorSessionKeeper)
  })
})

describe("the /user home with the flag on", () => {
  it("reads the context, the build and the account's own data, and lists the applied build's destinations in its order", async () => {
    const order = ["wishlist", "messages", "build", "market.browse", "exchanges.buying"]
    h.portalBuild.mockResolvedValue(
      buildOk(
        appliedBuildBody({
          applied: { version: 1, applied_at: null, draft_revision: 1, answers: {}, decision: buyerDecisionBody({ destinations: order }) },
        })
      )
    )
    h.listOrders.mockResolvedValue([{ id: "order_1", created_at: "2026-11-24T12:00:00.000Z" }])
    h.wishlists.mockResolvedValue({ wishlists: [{ products: [{ id: "prod_1" }, { id: "prod_2" }] }] })

    const page = await html(UserPage())

    expect(h.portalContext).toHaveBeenCalledTimes(1)
    expect(h.portalBuild).toHaveBeenCalledTimes(1)
    expect(h.listOrders).toHaveBeenCalledWith(1)
    expect(attributeValues(elementWith(page, "data-testid", "portal-destinations") ?? "", "data-capability")).toEqual(order)
    expect(textOf(elementWith(page, "data-capability", "exchanges.buying") ?? "")).toContain("Nov 24, 2026")
    expect(textOf(elementWith(page, "data-capability", "wishlist") ?? "")).toContain("2 saved.")
  })

  it.each(["feature_disabled", "not_available"])(
    "the API answering %s: today's page, and nothing of the portal's",
    async (reason) => {
      h.portalContext.mockResolvedValue(failed(reason))
      const page = await html(UserPage())
      expect(page).toContain('<div class="md:col-span-3"><h1 class="heading-xl uppercase">Welcome Ada</h1><p class="label-md">Your account is ready to go!</p></div>')
      expect(page).not.toContain("character-card")
      expect(page).not.toContain("portal-destinations")
    }
  )

  it("the context failing: the page renders, with the notice, and the orders link is there", async () => {
    h.portalContext.mockResolvedValue(failed("unavailable", "We couldn't load this part of your account just now."))
    const page = await html(UserPage())
    expect(textOf(elementWith(page, "data-testid", "context-notice") ?? "")).toBe("We couldn't load this part of your account just now.")
    expect(attributeValues(elementWith(page, "data-capability", "exchanges.buying") ?? "", "href")).toEqual(["/us/user/orders"])
    expect(page).not.toContain('data-capability="stall.status"')
  })

  it("a 401 on the context: the notice, and a way to sign in again", async () => {
    h.portalContext.mockResolvedValue(failed("signed_out", "Your session has ended. Sign in again to continue."))
    const page = await html(UserPage())
    const notice = elementWith(page, "data-testid", "context-notice") ?? ""
    expect(textOf(notice)).toContain("Your session has ended. Sign in again to continue.")
    expect(notice).toContain('data-testid="portal-sign-out"')
  })

  it("a 429 on the context says how long to wait", async () => {
    h.portalContext.mockResolvedValue(failed("rate_limited", "Too many requests just now.", { retryAfterSeconds: 20 }))
    const page = await html(UserPage())
    expect(textOf(elementWith(page, "data-testid", "context-notice") ?? "")).toBe(
      "Too many requests just now. You can try again in about 20 seconds."
    )
  })

  it("the orders or the wishlist failing touches nothing else", async () => {
    h.listOrders.mockRejectedValue(new Error("orders down"))
    h.wishlists.mockRejectedValue(new Error("wishlist down"))
    h.portalContext.mockResolvedValue(contextOk(contextBody(), "same_login"))
    const page = await html(UserPage())
    expect(textOf(elementWith(page, "data-capability", "exchanges.buying") ?? "")).toContain("We couldn't load your orders just now.")
    expect(textOf(elementWith(page, "data-capability", "wishlist") ?? "")).toContain("We couldn't load your wishlist just now.")
    expect(page).toContain('data-capability="stall.status"')
  })

  it("the build failing: the starting places, with a notice", async () => {
    h.portalBuild.mockResolvedValue(failed("unavailable"))
    const page = await html(UserPage())
    expect(page).toContain('data-testid="build-notice"')
    expect(attributeValues(elementWith(page, "data-testid", "portal-destinations") ?? "", "data-capability")).toEqual([
      "market.browse",
      "exchanges.buying",
      "messages",
      "wishlist",
      "build",
    ])
  })

  it("signed out, or a session that could not be read: today's forms, before anything of the portal's is asked", async () => {
    h.customerContext.mockResolvedValue({ customer: null, isAuthenticated: false })
    expect(await html(UserPage())).toContain("Log in to your account")
    h.customerContext.mockResolvedValue({ customer: null, isAuthenticated: true })
    expect(await html(UserPage())).toContain("Sign out and log in again")
    expect(h.portalContext).not.toHaveBeenCalled()
    expect(h.portalBuild).not.toHaveBeenCalled()
  })

  it("the navigation has the portal's entries and its own sign-out", async () => {
    const page = await html(UserPage())
    expect(attributeValues(page, "href").slice(0, 2)).toEqual(["/us/user", "/us/user/orders"])
    expect(attributeValues(page, "href")).toContain("/us/user/build")
    expect(page).toContain('data-testid="portal-sign-out"')
  })
})

describe("/user/build", () => {
  it("does not exist with the flag off, as before the portal", async () => {
    h.flags.unifiedPortal = false
    await expect(BuildPage({ params })).rejects.toBe(h.NOT_FOUND)
    expect(h.customerContext).not.toHaveBeenCalled()
    expect(h.portalBuild).not.toHaveBeenCalled()
  })

  it("needs a signed-in member", async () => {
    h.customerContext.mockResolvedValue({ customer: null, isAuthenticated: false })
    expect(await html(BuildPage({ params }))).toContain("Log in to your account")
    expect(h.portalBuild).not.toHaveBeenCalled()
  })

  it("hands the survey the build as read", async () => {
    const tree = (await BuildPage({ params })) as ReactNode
    const survey = elements(tree).find((element) => element.type === PortalSurvey)
    expect(survey?.props).toEqual({ build: readPortalBuild(buildBody()) })
  })

  it.each(["feature_disabled", "not_available"])("the API answering %s sends the member to today's /user", async (reason) => {
    h.portalBuild.mockResolvedValue(failed(reason))
    await expect(BuildPage({ params })).rejects.toMatchObject({ to: "/us/user" })
  })

  it("a build that could not be read: a notice and a way to try again", async () => {
    h.portalBuild.mockResolvedValue(failed("unavailable", "We couldn't load this part of your account just now."))
    const page = await html(BuildPage({ params }))
    expect(textOf(elementWith(page, "data-testid", "build-unavailable") ?? "")).toContain("We couldn't load this part of your account just now.")
    expect(attributeValues(page, "href")).toContain("/us/user/build")
  })
})

describe("/user/stall", () => {
  const stallState = async () => attributeValues(await html(StallPage({ params })), "data-state")[0]

  it("does not exist with the flag off, as before the portal", async () => {
    h.flags.unifiedPortal = false
    await expect(StallPage({ params })).rejects.toBe(h.NOT_FOUND)
    expect(h.portalContext).not.toHaveBeenCalled()
  })

  it.each([
    ["no store: the application form", shopperContextBody(), "none", "suggested", "stall-apply-form"],
    ["a pending application", shopperContextBody({ application: { status: "pending", submitted_at: "2026-11-20T15:04:05.000Z" } }), "none", "pending", null],
    ["a live store, no seller session: the password form", contextBody(), "none", "needs_step_up", "stall-step-up-form"],
    ["a live store, its tools open", contextBody(), "same_login", "available", null],
    ["a closed store", shopperContextBody({ store: { link: "closed" } }), "none", "unavailable", null],
  ] as const)("%s", async (_label, body, seller, state, form) => {
    h.portalContext.mockResolvedValue(contextOk(body, seller))
    const page = await html(StallPage({ params }))
    expect(attributeValues(elementWith(page, "data-testid", "stall-panel") ?? "", "data-state")[0]).toBe(state)
    for (const id of ["stall-apply-form", "stall-step-up-form"]) {
      expect({ id, shown: page.includes(`data-testid="${id}"`) }).toEqual({ id, shown: id === form })
    }
  })

  it("the application starts with the member's own name", async () => {
    const page = await html(StallPage({ params }))
    expect(page).toContain('value="Ada Lovelace"')
  })

  it.each(["feature_disabled", "not_available"])("the API answering %s sends the member to today's /user", async (reason) => {
    h.portalContext.mockResolvedValue(failed(reason))
    await expect(StallPage({ params })).rejects.toMatchObject({ to: "/us/user" })
  })

  it("the context failing: a notice, and the orders are still a link away", async () => {
    h.portalContext.mockResolvedValue(failed("unavailable", "We couldn't load this part of your account just now."))
    const page = await html(StallPage({ params }))
    expect(textOf(elementWith(page, "data-testid", "context-notice") ?? "")).toBe("We couldn't load this part of your account just now.")
    expect(attributeValues(page, "href")).toContain("/us/user/orders")
    expect(page).not.toContain("stall-apply-form")
    void stallState
  })
})
