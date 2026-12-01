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
    /** Every value a component set its one state to (whether a sign-out failed). */
    states: [] as unknown[],
    /** Render as if the last sign-out had failed. */
    failedShown: false,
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
    useState: (initial: unknown) => [initial === false && h.failedShown ? true : initial, (next: unknown) => h.states.push(next)],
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
// Next's own unstable_rethrow, so a redirect is told from a failure as in the app.
vi.mock("next/navigation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/navigation")>()),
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
import { attributeValues, elementWith, elements, textOf } from "./support/html"

/** The one button in a tree with this test id, and its click. */
function button(tree: unknown, testId: string) {
  const found = elements(tree as ReactElement).filter(
    (element) => (element.props as { "data-testid"?: string })["data-testid"] === testId
  )
  expect(found).toHaveLength(1)
  return found[0].props as { onClick: () => void; disabled?: boolean; children?: unknown; "aria-busy"?: boolean }
}

const isAsync = (fn: unknown) => Object.prototype.toString.call(fn) === "[object AsyncFunction]"

/** What a server action that redirects rejects with on the client, as Next makes it. */
const redirected = () => Object.assign(new Error("NEXT_REDIRECT"), { digest: "NEXT_REDIRECT;push;/;307;" })

beforeEach(() => {
  h.order.length = 0
  h.states.length = 0
  h.failedShown = false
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

  it("signout's redirect home is passed on for Next to follow, even one thrown before a promise: the wrapped action is async", async () => {
    const redirect = redirected()
    h.signout.mockImplementationOnce(() => {
      throw redirect
    })
    button(PortalSignOutButton({}), "portal-sign-out").onClick()
    // The async wrapper turns that throw into its own rejection; the button
    // passes it on, and the transition hands it to Next's router.
    await expect(h.transitions[0]).rejects.toBe(redirect)
    expect(h.order).toEqual(["lock taken", "lock released"])
    expect(h.states).toEqual([false])
  })

  it("a sign-out that could not be reached is said, not thrown at the page: the member is still signed in", async () => {
    h.signout.mockRejectedValueOnce(new TypeError("Failed to fetch"))
    button(PortalSignOutButton({}), "portal-sign-out").onClick()
    await expect(h.transitions[0]).resolves.toBeUndefined()
    // Cleared when pressed, then set: the failure is shown.
    expect(h.states).toEqual([false, true])
  })

  it("says so in words, beside the button, and only after a failure", () => {
    expect(renderToStaticMarkup(<PortalSignOutButton />)).not.toContain("portal-sign-out-failed")
    h.failedShown = true
    const html = renderToStaticMarkup(<PortalSignOutButton />)
    expect(textOf(elementWith(html, "data-testid", "portal-sign-out-failed") ?? "")).toBe(
      "You're still signed in: we couldn't reach the server. Try again in a moment."
    )
    expect(html).toContain('role="alert"')
    expect(textOf(elementWith(renderToStaticMarkup(<SellerSessionSignOut />), "data-testid", "sign-out-other-seller-failed") ?? "")).toBe(
      "That account is still signed in on this device: we couldn't reach the server. Try again in a moment."
    )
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

  it("one that could not be reached is said, not thrown, and the page is not read again as if it had worked", async () => {
    h.sellerLogout.mockRejectedValueOnce(new TypeError("Failed to fetch"))
    button(SellerSessionSignOut() as ReactElement, "sign-out-other-seller").onClick()
    await expect(h.transitions[0]).resolves.toBeUndefined()
    expect(h.states).toEqual([false, true])
    expect(h.refresh).not.toHaveBeenCalled()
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
