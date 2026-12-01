import type { ReactNode } from "react"
import * as React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { beforeEach, describe, expect, it, vi } from "vitest"

/**
 * With the portal flag off, `/user` is today's storefront: the layout, the
 * page and `UserNavigation` render exactly what they rendered at `6d38592d`,
 * before the portal's pages, for the same data.
 *
 * The expected markup is in `__snapshots__/user-flag-off/`. It was written by
 * running this file against the `6d38592d` versions of
 * `app/[locale]/(main)/user/{layout,page}.tsx` and
 * `components/molecules/UserNavigation/UserNavigation.tsx`, in the commit
 * that adds it, before either was changed. Every later commit has to render
 * the same bytes.
 *
 * And with the flag off nothing of the portal is asked: no portal read, no
 * seller-session read, no keeper mounted.
 */
const h = await vi.hoisted(async () => {
  // The storefront's vitest compiles JSX to the classic `React.createElement`,
  // and the components' modules build elements when they load (the mobile
  // launcher's icons), so React is global before any of them is imported.
  ;(globalThis as { React?: unknown }).React = await import("react")
  const portalCalls: string[] = []
  return {
    flags: { unifiedPortal: false } as Record<string, boolean>,
    customerContext: vi.fn(),
    pathname: "/user",
    unread: 0,
    portalCalls,
    /**
     * Anything of the portal's that the flag-off pages might reach: each one
     * records that it was asked, and the cases assert nothing was.
     */
    asked: (name: string) =>
      vi.fn(async () => {
        portalCalls.push(name)
        return { ok: false, reason: "feature_disabled", message: "" }
      }),
  }
})

vi.mock("@/lib/feature-flags", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/feature-flags")>()
  return {
    ...actual,
    phase1ModuleFlags: new Proxy(actual.phase1ModuleFlags, {
      get: (flags, key) =>
        typeof key === "string" && key in h.flags ? h.flags[key] : flags[key as keyof typeof flags],
    }),
  }
})
vi.mock("next/navigation", () => ({
  usePathname: () => h.pathname,
  useParams: () => ({ locale: "us" }),
  useRouter: () => ({ push: vi.fn(), refresh: vi.fn() }),
  redirect: vi.fn(),
}))
vi.mock("@/providers/MatrixChatProvider", () => ({
  useMatrixChat: () => ({ unreadCount: h.unread }),
}))
vi.mock("@/lib/data/customer", () => ({
  retrieveCustomerContext: h.customerContext,
  signout: vi.fn(),
  login: vi.fn(),
  deleteCustomerAccount: vi.fn(),
  exportCustomerData: vi.fn(),
}))
vi.mock("@/lib/data/portal", () => ({
  retrievePortalContext: h.asked("retrievePortalContext"),
  retrievePortalBuild: h.asked("retrievePortalBuild"),
  savePortalDraft: h.asked("savePortalDraft"),
  applyPortalBuild: h.asked("applyPortalBuild"),
  openStallTools: h.asked("openStallTools"),
  applyToSell: h.asked("applyToSell"),
}))
vi.mock("@/lib/data/session", () => ({
  retrieveSellerSessionState: h.asked("retrieveSellerSessionState"),
  refreshCustomerSession: h.asked("refreshCustomerSession"),
}))
vi.mock("@/lib/data/vendor-auth", () => ({
  refreshSellerSession: h.asked("refreshSellerSession"),
  sellerLogout: h.asked("sellerLogout"),
}))
vi.mock("@/lib/data/orders", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  listOrders: h.asked("listOrders"),
}))
vi.mock("@/lib/data/wishlist", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getUserWishlists: h.asked("getUserWishlists"),
}))
vi.mock("@/lib/config", () => ({
  medusaFetch: vi.fn(() => new Promise(() => {})),
  sdk: {},
}))

import UserLayout from "@/app/[locale]/(main)/user/layout"
import UserPage from "@/app/[locale]/(main)/user/page"
import { UserNavigation } from "@/components/molecules/UserNavigation/UserNavigation"
import { PortalSessionKeeper } from "@/components/providers/PortalSessionKeeper"
import { VendorSessionKeeper } from "@/components/providers/VendorSessionKeeper"
import { elements } from "./support/html"

const SNAPSHOTS = "./__snapshots__/user-flag-off"

/** A customer as `/store/customers/me` answers one, with only what the page reads. */
const customer = (over: Record<string, unknown> = {}) => ({
  id: "cus_parity",
  email: "parity@example.test",
  first_name: "Ada",
  last_name: "Lovelace",
  ...over,
})

/** The page is an async Server Component: await it, then render what it returned. */
async function renderPage(): Promise<string> {
  const page = (await (UserPage as () => Promise<ReactNode>)()) as ReactNode
  return renderToStaticMarkup(<>{page}</>)
}

/** The layout around a marker child, so the wrapper is compared and not the child. */
async function renderLayout(): Promise<string> {
  const layout = (await (UserLayout as (props: { children: ReactNode }) => ReactNode | Promise<ReactNode>)({
    children: <p data-child="">child</p>,
  })) as ReactNode
  return renderToStaticMarkup(<>{layout}</>)
}

beforeEach(() => {
  h.flags.unifiedPortal = false
  h.pathname = "/user"
  h.unread = 0
  h.portalCalls.length = 0
  h.customerContext.mockReset()
})

describe("/user with the portal flag off is the 6d38592d page", () => {
  it("the layout wraps its children as before, and mounts no keeper", async () => {
    await expect(await renderLayout()).toMatchFileSnapshot(`${SNAPSHOTS}/layout.html`)
    expect(h.portalCalls).toEqual([])
    // A keeper renders nothing, so the markup alone cannot show one: read the tree.
    const tree = (await (UserLayout as (props: { children: ReactNode }) => ReactNode | Promise<ReactNode>)({
      children: <p data-child="">child</p>,
    })) as ReactNode
    const types = elements(tree).map((element) => element.type)
    expect(types).not.toContain(PortalSessionKeeper)
    expect(types).not.toContain(VendorSessionKeeper)
  })

  it("signed out: the sign-in form", async () => {
    h.customerContext.mockResolvedValue({ customer: null, isAuthenticated: false })
    await expect(await renderPage()).toMatchFileSnapshot(`${SNAPSHOTS}/page-signed-out.html`)
    expect(h.portalCalls).toEqual([])
  })

  it("a session whose customer could not be read: the loading state", async () => {
    h.customerContext.mockResolvedValue({ customer: null, isAuthenticated: true })
    await expect(await renderPage()).toMatchFileSnapshot(`${SNAPSHOTS}/page-loading.html`)
    expect(h.portalCalls).toEqual([])
  })

  it("a customer with a first name: the welcome", async () => {
    h.customerContext.mockResolvedValue({ customer: customer(), isAuthenticated: true })
    await expect(await renderPage()).toMatchFileSnapshot(`${SNAPSHOTS}/page-customer.html`)
    expect(h.portalCalls).toEqual([])
  })

  it("a customer with no first name: the plain welcome", async () => {
    h.customerContext.mockResolvedValue({ customer: customer({ first_name: null }), isAuthenticated: true })
    await expect(await renderPage()).toMatchFileSnapshot(`${SNAPSHOTS}/page-customer-no-name.html`)
    expect(h.portalCalls).toEqual([])
  })
})

describe("UserNavigation with the portal flag off is the 6d38592d navigation", () => {
  it("on /user", async () => {
    await expect(renderToStaticMarkup(<UserNavigation />)).toMatchFileSnapshot(`${SNAPSHOTS}/nav-user.html`)
    expect(h.portalCalls).toEqual([])
  })

  it("on /user/orders, with unread messages", async () => {
    h.pathname = "/user/orders"
    h.unread = 3
    await expect(renderToStaticMarkup(<UserNavigation />)).toMatchFileSnapshot(`${SNAPSHOTS}/nav-orders-unread.html`)
    expect(h.portalCalls).toEqual([])
  })

  it("on /user/settings", async () => {
    h.pathname = "/user/settings"
    await expect(renderToStaticMarkup(<UserNavigation />)).toMatchFileSnapshot(`${SNAPSHOTS}/nav-settings.html`)
    expect(h.portalCalls).toEqual([])
  })
})
