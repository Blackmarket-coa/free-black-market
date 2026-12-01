import type { ReactElement, ReactNode } from "react"
import * as React from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

/**
 * The two keepers, and the three client-side places a session is ended from,
 * each make their server action under the cross-tab session lock
 * (lib/helpers/session-lock.ts), and the sign-outs pass this device's push
 * token.
 *
 * There is no DOM here. A component is called as the function it is, with
 * React's hooks stood in for: an effect is kept and run by the test (which is
 * what mounting does, once, for an effect with no dependencies), a transition
 * runs its callback, state is whatever the case needs. What comes back is the
 * element tree, and its handlers are called as a click would call them.
 *
 * The lock itself is stood in for by something that only records that it was
 * entered and left, so each case can say the action ran inside it; the real
 * one is in lib/helpers/__tests__/session-lock.test.ts.
 */
const h = vi.hoisted(() => {
  const order: string[] = []
  return {
    order,
    effects: [] as Array<{ run: () => void; deps: unknown }>,
    transitions: [] as Array<Promise<unknown>>,
    confirmingDelete: false,
    lockedWith: [] as Array<string | undefined>,
    pushToken: undefined as string | undefined,
    refreshCustomerSession: vi.fn(async () => {
      order.push("refreshCustomerSession")
      return { refreshed: false, reason: "not_due" }
    }),
    refreshSellerSession: vi.fn(async () => {
      order.push("refreshSellerSession")
      return { refreshed: false }
    }),
    signout: vi.fn(async (_input?: unknown) => {
      order.push("signout")
    }),
    sellerLogout: vi.fn(async (_pushToken?: string) => {
      order.push("sellerLogout")
    }),
    deleteCustomerAccount: vi.fn(async (_pushToken?: string) => {
      order.push("deleteCustomerAccount")
      return { success: true as const }
    }),
    routerRefresh: vi.fn(() => {
      order.push("router.refresh")
    }),
    lastPushToken: vi.fn<() => string | null>(() => null),
  }
})

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>()
  return {
    ...actual,
    useEffect: (run: () => void, deps: unknown) => {
      h.effects.push({ run, deps })
    },
    useTransition: () => [
      false,
      (callback: () => unknown) => {
        h.transitions.push(Promise.resolve(callback()))
      },
    ],
    // The one boolean state in these components is "confirming the deletion".
    useState: (initial: unknown) => [initial === false ? h.confirmingDelete : initial, vi.fn()],
  }
})

vi.mock("@/lib/helpers/session-lock", () => ({
  withSessionLock: async (action: () => Promise<unknown>, whenBusy?: string) => {
    h.lockedWith.push(whenBusy)
    h.order.push("lock taken")
    try {
      return await action()
    } finally {
      h.order.push("lock released")
    }
  },
  signOutPushToken: () => h.pushToken,
}))
vi.mock("@/lib/data/session", () => ({ refreshCustomerSession: h.refreshCustomerSession }))
vi.mock("@/lib/data/vendor-auth", () => ({
  refreshSellerSession: h.refreshSellerSession,
  sellerLogout: h.sellerLogout,
}))
vi.mock("@/lib/data/customer", () => ({
  signout: h.signout,
  deleteCustomerAccount: h.deleteCustomerAccount,
  exportCustomerData: vi.fn(),
}))
vi.mock("@/lib/native/push-notifications", () => ({ getLastPushToken: h.lastPushToken }))
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: h.routerRefresh }) }))
vi.mock("@/components/atoms/Card/Card", () => ({ Card: "section" }))
vi.mock("@medusajs/ui", () => ({ Button: "button", Heading: "h2", Text: "p" }))

import { LogoutButton } from "@/components/atoms/LogoutButton/LogoutButton"
import { PrivacyDataSettings } from "@/components/molecules/PrivacyDataSettings/PrivacyDataSettings"
import { PortalSessionKeeper } from "@/components/providers/PortalSessionKeeper"
import { VendorSessionKeeper } from "@/components/providers/VendorSessionKeeper"
import { VendorSessionControls } from "@/components/sections/VendorSessionControls/VendorSessionControls"

// This suite's esbuild emits classic `React.createElement` for the TSX under
// test (the app's tsconfig is `jsx: preserve`, which Next compiles itself).
;(globalThis as { React?: typeof React }).React = React

/** Every element in a tree, without rendering function components. */
function elements(node: ReactNode): ReactElement[] {
  if (!node || typeof node !== "object") return []
  if (Array.isArray(node)) return node.flatMap(elements)
  const element = node as ReactElement<{ children?: ReactNode }>
  return [element, ...elements(element.props?.children)]
}

/** The handler of the one button in a tree whose text is `label`. */
function clickOf(tree: ReactNode, label: string): () => unknown {
  const buttons = elements(tree).filter((element) => {
    const props = element.props as { children?: ReactNode; onClick?: unknown }
    return typeof props.onClick === "function" && [props.children].flat().some((child) => child === label)
  })
  expect(buttons.map((b) => b.type)).toHaveLength(1)
  return (buttons[0].props as { onClick: () => unknown }).onClick
}

/** A device's push registration, built here rather than written out. */
const device = () => ["device", "registration", h.order.length].join("-")

beforeEach(() => {
  h.order.length = 0
  h.effects.length = 0
  h.transitions.length = 0
  h.lockedWith.length = 0
  h.confirmingDelete = false
  h.pushToken = undefined
  vi.clearAllMocks()
  h.lastPushToken.mockReturnValue(null)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe.each([
  ["PortalSessionKeeper", (): unknown => PortalSessionKeeper(), h.refreshCustomerSession, "refreshCustomerSession"],
  ["VendorSessionKeeper", (): unknown => VendorSessionKeeper(), h.refreshSellerSession, "refreshSellerSession"],
] as const)("%s", (_name, mount, refresh, action) => {
  it("renders nothing, and refreshes once, when it mounts, under the session lock", async () => {
    expect(mount()).toBeNull()

    // One effect, with no dependencies: React runs it once, on mount.
    expect(h.effects).toHaveLength(1)
    expect(h.effects[0].deps).toEqual([])
    // Rendering alone asked for nothing.
    expect(refresh).not.toHaveBeenCalled()

    h.effects[0].run()
    await vi.waitFor(() => expect(h.order).toContain("lock released"))

    expect(refresh).toHaveBeenCalledTimes(1)
    expect(refresh).toHaveBeenCalledWith()
    expect(h.order).toEqual(["lock taken", action, "lock released"])
    // A keeper whose turn does not come simply does not refresh.
    expect(h.lockedWith).toEqual(["skip"])
  })
})

describe("PortalSessionKeeper", () => {
  it("a refresh that fails is nobody's error: nothing is thrown at the page", async () => {
    h.refreshCustomerSession.mockRejectedValueOnce(new Error("the action could not be reached"))
    const unhandled = vi.fn()
    process.once("unhandledRejection", unhandled)

    PortalSessionKeeper()
    h.effects[0].run()
    await vi.waitFor(() => expect(h.order).toContain("lock released"))
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(unhandled).not.toHaveBeenCalled()
    process.removeListener("unhandledRejection", unhandled)
  })
})

describe("LogoutButton", () => {
  it("signs out under the session lock, passing this device's push token", async () => {
    h.pushToken = device()
    const button = LogoutButton({}) as ReactElement<{ onClick: () => Promise<void> }>

    await button.props.onClick()

    expect(h.order).toEqual(["lock taken", "signout", "lock released"])
    expect(h.signout).toHaveBeenCalledTimes(1)
    expect(h.signout).toHaveBeenCalledWith(h.pushToken)
    // A sign-out is never skipped: it waits its turn, then goes on regardless.
    expect(h.lockedWith).toEqual([undefined])
  })

  it("with no push token to pass (the web, or the portal flag off) calls signout as it always did: with nothing", async () => {
    const button = LogoutButton({}) as ReactElement<{ onClick: () => Promise<void> }>
    await button.props.onClick()
    // Not even an `undefined`: the server action is sent exactly the call it was before.
    expect(h.signout.mock.calls).toEqual([[]])
    expect(h.signout.mock.calls[0]).toHaveLength(0)
  })
})

describe("VendorSessionControls", () => {
  it("signs the vendor out under the session lock, with the device's push token, then refreshes the page", async () => {
    const registered = device()
    h.lastPushToken.mockReturnValue(registered)

    clickOf(VendorSessionControls(), "Sign out")()
    await Promise.all(h.transitions)

    expect(h.order).toEqual(["lock taken", "sellerLogout", "lock released", "router.refresh"])
    expect(h.sellerLogout).toHaveBeenCalledWith(registered)
    expect(h.lockedWith).toEqual([undefined])
  })

  it("with no push token the vendor's own sign-out still detaches every device, as before", async () => {
    clickOf(VendorSessionControls(), "Sign out")()
    await Promise.all(h.transitions)
    expect(h.sellerLogout).toHaveBeenCalledWith(undefined)
  })
})

describe("PrivacyDataSettings", () => {
  it("deletes the account under the session lock, passing this device's push token, then leaves", async () => {
    h.confirmingDelete = true
    h.pushToken = device()
    const location = { href: "/user/settings" }
    vi.stubGlobal("window", { location })

    clickOf(PrivacyDataSettings(), "Yes, delete")()
    await Promise.all(h.transitions)

    expect(h.order).toEqual(["lock taken", "deleteCustomerAccount", "lock released"])
    expect(h.deleteCustomerAccount).toHaveBeenCalledWith(h.pushToken)
    expect(h.lockedWith).toEqual([undefined])
    expect(location.href).toBe("/")
  })

  it("with no push token to pass (the web, or the portal flag off) calls the deletion as it always did: with nothing", async () => {
    h.confirmingDelete = true
    vi.stubGlobal("window", { location: { href: "/user/settings" } })

    clickOf(PrivacyDataSettings(), "Yes, delete")()
    await Promise.all(h.transitions)

    expect(h.deleteCustomerAccount.mock.calls).toEqual([[]])
    expect(h.deleteCustomerAccount.mock.calls[0]).toHaveLength(0)
  })

  it("asks first: before the confirmation there is nothing to click that deletes", () => {
    const labels = elements(PrivacyDataSettings()).flatMap((element) => [(element.props as { children?: ReactNode }).children].flat())
    expect(labels).toContain("Delete my account")
    expect(labels).not.toContain("Yes, delete")
    expect(h.deleteCustomerAccount).not.toHaveBeenCalled()
  })
})
