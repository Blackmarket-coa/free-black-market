import type { ReactElement } from "react"
import * as React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { beforeEach, describe, expect, it, vi } from "vitest"

/**
 * The two sign-outs the portal adds (components/sections/Portal/
 * PortalSignOutButton.tsx, SellerSessionSignOut.tsx), and the navigation
 * that carries the first with the flag on.
 *
 * Each signs out under the cross-tab session lock, with this device's push
 * token, through an async action, and says it is working while it waits:
 * the lock alone can take five seconds (lib/helpers/session-lock.ts). The
 * lock is stood in for by something that records being entered and left;
 * the real one is in lib/helpers/__tests__/session-lock.test.ts.
 */
const h = await vi.hoisted(async () => {
  ;(globalThis as { React?: unknown }).React = await import("react")
  const order: string[] = []
  return {
    order,
    pending: false,
    transitions: [] as Array<Promise<unknown>>,
    actions: [] as Array<() => Promise<unknown>>,
    pushToken: undefined as string | undefined,
    flags: { unifiedPortal: true } as Record<string, boolean>,
    signout: vi.fn(async (_token?: string) => {
      order.push("signout")
    }),
    sellerLogout: vi.fn(async (_token?: string) => {
      order.push("sellerLogout")
    }),
    refresh: vi.fn(() => {
      order.push("router.refresh")
    }),
  }
})

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>()
  return {
    ...actual,
    useTransition: () => [
      h.pending,
      (callback: () => unknown) => {
        h.transitions.push(Promise.resolve(callback()))
      },
    ],
  }
})
vi.mock("@/lib/helpers/session-lock", () => ({
  withSessionLock: async (action: () => Promise<unknown>) => {
    h.actions.push(action)
    h.order.push("lock taken")
    try {
      return await action()
    } finally {
      h.order.push("lock released")
    }
  },
  signOutPushToken: () => h.pushToken,
}))
vi.mock("@/lib/data/customer", () => ({ signout: h.signout }))
vi.mock("@/lib/data/vendor-auth", () => ({ sellerLogout: h.sellerLogout }))
vi.mock("next/navigation", () => ({
  useRouter: () => ({ refresh: h.refresh }),
  useParams: () => ({ locale: "us" }),
  usePathname: () => "/user",
}))
vi.mock("@/lib/feature-flags", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/feature-flags")>()
  return {
    ...actual,
    phase1ModuleFlags: new Proxy(actual.phase1ModuleFlags, {
      get: (flags, key) => (typeof key === "string" && key in h.flags ? h.flags[key] : flags[key as keyof typeof flags]),
    }),
  }
})
vi.mock("@/providers/MatrixChatProvider", () => ({ useMatrixChat: () => ({ unreadCount: 0 }) }))
vi.mock("@/lib/config", () => ({ medusaFetch: vi.fn(() => new Promise(() => {})), sdk: {} }))

import { PortalSignOutButton } from "@/components/sections/Portal/PortalSignOutButton"
import { SellerSessionSignOut } from "@/components/sections/Portal/SellerSessionSignOut"
import { UserNavigation } from "@/components/molecules/UserNavigation/UserNavigation"
import { opaque } from "@/lib/data/__tests__/support/portal-harness"
import { attributeValues, elements } from "./support/html"

/** The one button in a tree with this test id, and its click. */
function button(tree: unknown, testId: string) {
  const found = elements(tree as ReactElement).filter(
    (element) => (element.props as { "data-testid"?: string })["data-testid"] === testId
  )
  expect(found).toHaveLength(1)
  return found[0].props as { onClick: () => void; disabled?: boolean; children?: unknown; "aria-busy"?: boolean }
}

const isAsync = (fn: unknown) => Object.prototype.toString.call(fn) === "[object AsyncFunction]"

beforeEach(() => {
  h.order.length = 0
  h.transitions.length = 0
  h.actions.length = 0
  h.pending = false
  h.pushToken = undefined
  vi.clearAllMocks()
})

describe("the portal's sign-out", () => {
  it("signs out under the session lock, with this device's push token, through an async action", async () => {
    h.pushToken = opaque("device", 24)
    button(PortalSignOutButton({}), "portal-sign-out").onClick()
    await Promise.all(h.transitions)

    expect(h.order).toEqual(["lock taken", "signout", "lock released"])
    expect(h.signout).toHaveBeenCalledTimes(1)
    expect(h.signout).toHaveBeenCalledWith(h.pushToken)
    expect(h.actions).toHaveLength(1)
    expect(isAsync(h.actions[0])).toBe(true)
  })

  it("with no device token (the web) it signs out all the same, and detaching is left to signout", async () => {
    button(PortalSignOutButton({}), "portal-sign-out").onClick()
    await Promise.all(h.transitions)
    expect(h.signout).toHaveBeenCalledWith(undefined)
  })

  it("an action that fails before it returns is still the lock's to pass on: the wrapped action is async", async () => {
    h.signout.mockImplementationOnce(() => {
      throw new Error("NEXT_REDIRECT")
    })
    button(PortalSignOutButton({}), "portal-sign-out").onClick()
    // An async wrapper turns that throw into its own rejection, which the transition hands to Next.
    await expect(h.transitions[0]).rejects.toThrow("NEXT_REDIRECT")
    expect(h.order).toEqual(["lock taken", "lock released"])
  })

  it("while it waits, it says so and takes no second press", () => {
    h.pending = true
    const html = renderToStaticMarkup(<PortalSignOutButton />)
    expect(html).toContain("Signing out…")
    expect(html).toContain('disabled=""')
    expect(html).toContain('aria-busy="true"')
    h.pending = false
    expect(renderToStaticMarkup(<PortalSignOutButton />)).toContain(">Sign out<")
  })
})

describe("signing another account's seller session out", () => {
  it("ends it with its own sign-out, under the session lock, with this device's push token, then reads the page again", async () => {
    h.pushToken = opaque("device", 24)
    const notice = SellerSessionSignOut() as ReactElement
    button(notice, "sign-out-other-seller").onClick()
    await Promise.all(h.transitions)

    expect(h.order).toEqual(["lock taken", "sellerLogout", "lock released", "router.refresh"])
    expect(h.sellerLogout).toHaveBeenCalledWith(h.pushToken)
    expect(h.signout).not.toHaveBeenCalled()
    expect(isAsync(h.actions[0])).toBe(true)
  })

  it("while it waits, it says so and takes no second press", () => {
    h.pending = true
    const html = renderToStaticMarkup(<SellerSessionSignOut />)
    expect(html).toContain("Signing that account out…")
    expect(html).toContain('disabled=""')
  })
})

describe("UserNavigation with the flag on", () => {
  it("carries the portal's sign-out in place of today's button, and the portal's two entries", () => {
    const html = renderToStaticMarkup(<UserNavigation />)
    expect(html).toContain('data-testid="portal-sign-out"')
    expect(html).not.toContain(">Logout<")
    const hrefs = attributeValues(html, "href")
    expect(hrefs.slice(0, 2)).toEqual(["/us/user", "/us/user/orders"])
    expect(hrefs).toContain("/us/user/build")
  })
})
