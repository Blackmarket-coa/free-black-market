import * as React from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { beforeEach, describe, expect, it, vi } from "vitest"

/**
 * The configured `/user` home (components/sections/Portal/PortalHome.tsx),
 * rendered from what the resolver makes of real contract bodies
 * (lib/portal/__tests__/fixtures.ts): the destinations in the build's order,
 * each `available` one with its live data or an honest empty state, the
 * stall card in each of the resolver's states, `unavailable` entries only
 * when the build lists them, and the page standing when the context or the
 * build could not be read.
 */
const h = await vi.hoisted(async () => {
  ;(globalThis as { React?: unknown }).React = await import("react")
  return {
    flags: { unifiedPortal: true } as Record<string, boolean>,
    chat: { isConfigured: false, unreadCount: 0, connectionState: "idle" },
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
}))
vi.mock("@/providers/MatrixChatProvider", () => ({ useMatrixChat: () => h.chat }))
vi.mock("@/lib/data/customer", () => ({ signout: vi.fn() }))
vi.mock("@/lib/data/vendor-auth", () => ({ sellerLogout: vi.fn() }))
vi.mock("@/lib/config", () => ({ medusaFetch: vi.fn(() => new Promise(() => {})), sdk: {} }))

import { PortalHome, type PortalHomeProps } from "@/components/sections/Portal/PortalHome"
import { resolvePortal, type ResolvedPortal } from "@/lib/portal/capabilities"
import { FORBIDDEN_WORDING, type CapabilityId } from "@/lib/portal/survey-vocabulary"
import { readPortalBuild, readPortalContext, type PortalBuild, type PortalDecision } from "@/lib/portal/types"
import {
  appliedBuildBody,
  buildBody,
  buyerDecisionBody,
  contextBody,
  decisionBody,
  shopperContextBody,
} from "@/lib/portal/__tests__/fixtures"
import { attributeValues, elementWith, textOf } from "./support/html"

type Json = Record<string, unknown>

const context = (body: Json) => {
  const read = readPortalContext(body)
  if (!read) throw new Error("fixture is not a context")
  return read
}
const build = (body: unknown): PortalBuild => {
  const read = readPortalBuild(body)
  if (!read) throw new Error("fixture is not a build")
  return read
}

/** A build with `decision` applied. */
const appliedWith = (decision: Json): PortalBuild =>
  build(
    appliedBuildBody({
      applied: { version: 2, applied_at: "2026-11-22T10:05:00.000Z", draft_revision: 3, answers: { goals: { main: "grow_or_make" } }, decision },
    })
  )

const SELLING = () => appliedWith(decisionBody())
const BUYING = () => appliedWith(buyerDecisionBody())
const UNBUILT = () => build(buildBody())

function portal(
  contextJson: Json,
  applied: PortalBuild | null,
  sellerSession: "none" | "same_login" | "other_login" = "none",
  off: CapabilityId[] = []
): ResolvedPortal {
  return resolvePortal({
    context: context(contextJson),
    applied: applied?.applied?.decision ?? null,
    sellerSession,
    flags: { unifiedPortal: true, off },
  })
}

const LIVE: PortalHomeProps["live"] = {
  orders: { ok: true, count: 1, latestAt: "2026-11-24T12:00:00.000Z" },
  wishlist: { ok: true, count: 3 },
}

function render(props: Partial<PortalHomeProps> & { portal: ResolvedPortal | null }): string {
  return renderToStaticMarkup(
    <PortalHome
      greetingName="Ada"
      contextNotice={null}
      build={UNBUILT()}
      buildNotice={null}
      live={LIVE}
      {...props}
    />
  )
}

/** The destinations, in the order the page lists them. */
const listed = (html: string) => attributeValues(elementWith(html, "data-testid", "portal-destinations") ?? "", "data-capability")
const card = (html: string, id: CapabilityId) => elementWith(html, "data-capability", id)
const stallCard = (html: string) => card(html, "stall.status")

const shopper = (over: Json = {}) => shopperContextBody(over)
const live = (over: Json = {}) => contextBody({ application: null, ...over })
const liveStore = (over: Json = {}) => ({ ...(contextBody().store as Json), ...over })

beforeEach(() => {
  h.flags.unifiedPortal = true
  h.chat = { isConfigured: false, unreadCount: 0, connectionState: "idle" }
})

describe("the destinations, in the order the applied build set", () => {
  it("a selling build: the stall first, as the build put it, then what was suggested for later", () => {
    const applied = SELLING()
    const html = render({ portal: portal(shopper(), applied), build: applied })
    expect(listed(html)).toEqual(["stall.status", "market.browse", "exchanges.buying", "messages", "wishlist", "build"])
    expect(attributeValues(elementWith(html, "data-testid", "portal-later") ?? "", "data-capability")).toEqual(["deliveries.carry"])
    expect(textOf(elementWith(html, "data-testid", "portal-later") ?? "")).toContain("Carry deliveries. Coming later. Nothing is set up for it now.")
  })

  it("whatever order the build sets is the order shown", () => {
    const order: CapabilityId[] = ["wishlist", "build", "messages", "market.browse", "exchanges.buying"]
    const applied = appliedWith(buyerDecisionBody({ destinations: order }))
    expect(listed(render({ portal: portal(shopper(), applied), build: applied }))).toEqual(order)
  })

  it("with no build applied, the buyer build's places", () => {
    expect(listed(render({ portal: portal(shopper(), null) }))).toEqual([
      "market.browse",
      "exchanges.buying",
      "messages",
      "wishlist",
      "build",
    ])
  })

  it("a store the login already has is listed, after buying, though the build is a buyer's", () => {
    const applied = BUYING()
    expect(listed(render({ portal: portal(live(), applied), build: applied }))).toEqual([
      "market.browse",
      "exchanges.buying",
      "stall.status",
      "messages",
      "wishlist",
      "build",
    ])
  })

  it("a buyer's build with no store lists no stall at all", () => {
    const applied = BUYING()
    const html = render({ portal: portal(shopper(), applied), build: applied })
    expect(listed(html)).not.toContain("stall.status")
    expect(stallCard(html)).toBeNull()
  })
})

describe("unavailable entries are shown only when the build asked for them", () => {
  it("a destination switched off that the build lists is shown, saying so, with nowhere to go", () => {
    const applied = BUYING()
    const html = render({ portal: portal(shopper(), applied, "none", ["wishlist"]), build: applied })
    const wishlist = card(html, "wishlist") ?? ""
    expect(attributeValues(wishlist, "data-state")).toEqual(["unavailable"])
    expect(textOf(wishlist)).toBe("Wishlist This isn't switched on yet.")
    expect(wishlist).not.toContain("href=")
  })

  it("one the build did not ask for is not shown at all: the stall of a live store whose destination is switched off", () => {
    const applied = BUYING()
    const html = render({ portal: portal(live(), applied, "none", ["stall.status"]), build: applied })
    expect(listed(html)).toEqual(["market.browse", "exchanges.buying", "messages", "wishlist", "build"])
    expect(html).not.toContain("Ada&#x27;s Garden")
  })
})

describe("the stall card, in each of the resolver's states", () => {
  it.each<[string, Json, "none" | "same_login" | "other_login", string, string[], string[]]>([
    ["no store, no application: apply (suggested)", shopper(), "none", "suggested", ["Apply to open a stall here."], ["/us/user/stall"]],
    ["an application with an organizer (pending)", shopper({ application: { status: "pending", submitted_at: "2026-11-20T15:04:05.000Z" } }), "none", "pending", ["Your application is with an organizer, sent Nov 20, 2026.", "Buying keeps working while you wait."], ["/us/user/stall"]],
    ["a removed member applies again (suggested)", shopper({ store: { link: "removed" }, application: { status: "accepted", submitted_at: "2026-11-20T15:04:05.000Z" } }), "none", "suggested", ["Apply to open a stall here."], ["/us/user/stall"]],
    ["a rejected application: apply again (suggested)", shopper({ application: { status: "rejected", submitted_at: "2026-11-20T15:04:05.000Z" } }), "none", "suggested", ["Apply to open a stall here."], ["/us/user/stall"]],
    ["a live store, no seller session (needs_step_up)", live(), "none", "needs_step_up", ["Ada's Garden", "Open · Harvest", "You own this stall.", "Its tools: Product listings, Seasons, Harvest records.", "Confirm your password to open your stall's tools on this device."], ["/us/user/stall", "https://"]],
    ["a live store, this login's seller session (available)", live(), "same_login", "available", ["Your stall's tools are open on this device.", "Orders to fulfil", "Listings and settings"], ["/us/vendor/orders", "https://"]],
    ["a live store, another login's seller session (needs_step_up)", live(), "other_login", "needs_step_up", ["Confirm your password"], ["/us/user/stall"]],
    ["a suspended store (unavailable)", live({ store: liveStore({ store_status: "SUSPENDED" }) }), "same_login", "unavailable", ["Suspended", "Your stall isn't active right now"], []],
    ["a closed store (unavailable, needs support)", shopper({ store: { link: "closed" } }), "none", "unavailable", ["Something about this account's stall needs a person to look at it."], []],
    ["an approved application whose link has gone (needs support)", shopper({ application: { status: "accepted", submitted_at: "2026-11-20T15:04:05.000Z" } }), "none", "unavailable", ["needs a person to look at it"], []],
    ["no password login (unavailable)", shopper({ login: { email: null } }), "none", "unavailable", ["Stall tools need a sign-in with an email and a password"], []],
  ])("%s", (_label, contextJson, seller, state, says, links) => {
    const applied = SELLING()
    const html = render({ portal: portal(contextJson, applied, seller), build: applied })
    const stall = stallCard(html) ?? ""
    // The destination is there for anyone signed in; its action is the resolver's state.
    expect(attributeValues(stall, "data-state")[0]).toBe("available")
    expect(attributeValues(stall, "data-stall-state")).toEqual([state])
    for (const words of says) expect(textOf(stall)).toContain(words)
    const hrefs = attributeValues(stall, "href")
    for (const link of links) expect(hrefs.some((href) => href.startsWith(link))).toBe(true)
    if (links.length === 0) expect(hrefs).toEqual([])
  })

  it("an unmatched link shows the backend's own words, and offers nothing", () => {
    const message = "This login's link to its store needs a person to check it. Contact support."
    const html = render({ portal: portal(live({ store: { link: "unmatched", message } }), BUYING()), build: BUYING() })
    const stall = stallCard(html) ?? ""
    expect(textOf(stall)).toContain(message)
    expect(textOf(stall)).toContain("needs a person to look at it")
    expect(attributeValues(stall, "href")).toEqual([])
  })

  it("another login's seller session is offered a sign-out, and changes nothing else", () => {
    const html = render({ portal: portal(live(), SELLING(), "other_login"), build: SELLING() })
    expect(textOf(elementWith(html, "data-testid", "other-seller-session") ?? "")).toContain("Sign that account out")
    expect(render({ portal: portal(live(), SELLING(), "same_login"), build: SELLING() })).not.toContain("other-seller-session")
  })
})

describe("live data, or an honest empty state", () => {
  it("buying: the latest order, none yet, or that it could not be read", () => {
    const at = (orders: PortalHomeProps["live"]["orders"]) =>
      textOf(card(render({ portal: portal(shopper(), null), live: { ...LIVE, orders } }), "exchanges.buying") ?? "")
    expect(at({ ok: true, count: 1, latestAt: "2026-11-24T12:00:00.000Z" })).toContain("Your latest order was placed on Nov 24, 2026.")
    expect(at({ ok: true, count: 0 })).toContain("No orders yet. What you buy shows up here.")
    expect(at({ ok: false })).toContain("We couldn't load your orders just now.")
    // The way to the orders page is there in every case.
    for (const orders of [{ ok: false } as const, { ok: true, count: 0 } as const]) {
      const html = card(render({ portal: portal(shopper(), null), live: { ...LIVE, orders } }), "exchanges.buying") ?? ""
      expect(attributeValues(html, "href")).toEqual(["/us/user/orders"])
    }
  })

  it("the wishlist: how many are saved, none, or that it could not be read", () => {
    const at = (wishlist: PortalHomeProps["live"]["wishlist"]) =>
      textOf(card(render({ portal: portal(shopper(), null), live: { ...LIVE, wishlist } }), "wishlist") ?? "")
    expect(at({ ok: true, count: 3 })).toContain("3 saved.")
    expect(at({ ok: true, count: 0 })).toContain("Nothing saved yet.")
    expect(at({ ok: false })).toContain("We couldn't load your wishlist just now.")
  })

  it("messages: the unread count once chat is connected, and what the place is for until then", () => {
    expect(textOf(card(render({ portal: portal(shopper(), null) }), "messages") ?? "")).toContain("Your conversations with sellers.")
    h.chat = { isConfigured: true, unreadCount: 2, connectionState: "connected" }
    expect(textOf(card(render({ portal: portal(shopper(), null) }), "messages") ?? "")).toContain("2 unread messages.")
    h.chat = { isConfigured: true, unreadCount: 0, connectionState: "connected" }
    expect(textOf(card(render({ portal: portal(shopper(), null) }), "messages") ?? "")).toContain("No unread messages.")
  })

  it("the build: applied, or not built yet", () => {
    const applied = SELLING()
    expect(textOf(card(render({ portal: portal(shopper(), applied), build: applied }), "build") ?? "")).toContain("Applied on Nov 22, 2026.")
    const unbuilt = card(render({ portal: portal(shopper(), null) }), "build") ?? ""
    expect(textOf(unbuilt)).toContain("Not built yet.")
    expect(textOf(unbuilt)).toContain("Build your portal")
  })
})

describe("the character card", () => {
  it("greets the member, names the build, and the market name they chose", () => {
    const applied = build(appliedBuildBody())
    const text = textOf(elementWith(render({ portal: portal(shopper(), applied), build: applied }), "data-testid", "character-card") ?? "")
    expect(text).toContain("Welcome Ada")
    expect(text).toContain("In the market you go by Okra Queen.")
    expect(text).toContain("around buying and a Harvest stall")
    expect(text).toContain("Change your build")
  })

  it("the market name is the applied build's, not a draft's that was never accepted", () => {
    const body = appliedBuildBody()
    const drafted = build({ ...body, draft: { ...(body.draft as Record<string, unknown>), answers: { goals: { main: "grow_or_make" }, display_name: "Unaccepted Name" } } })
    const text = textOf(elementWith(render({ portal: portal(shopper(), drafted), build: drafted }), "data-testid", "character-card") ?? "")
    expect(text).toContain("In the market you go by Okra Queen.")
    expect(text).not.toContain("Unaccepted Name")
  })

  it("before any build, invites one", () => {
    const text = textOf(elementWith(render({ portal: portal(shopper(), null), greetingName: null }), "data-testid", "character-card") ?? "")
    expect(text).toContain("Welcome")
    expect(text).not.toContain("Welcome Ada")
    expect(text).toContain("Build your portal")
  })
})

describe("when the portal could not be read", () => {
  const NOTICE = "We couldn't load this part of your account just now. Shopping, orders and messages still work; try again in a moment."

  it("the context failed: a notice, and buying, messages and the rest still there, in the build's order, with no stall", () => {
    const applied = SELLING()
    const html = render({ portal: null, contextNotice: NOTICE, build: applied })
    expect(textOf(elementWith(html, "data-testid", "context-notice") ?? "")).toBe(NOTICE)
    expect(listed(html)).toEqual(["market.browse", "exchanges.buying", "messages", "wishlist", "build"])
    expect(stallCard(html)).toBeNull()
    expect(attributeValues(card(html, "exchanges.buying") ?? "", "href")).toEqual(["/us/user/orders"])
    expect(attributeValues(card(html, "messages") ?? "", "href")).toEqual(["/us/user/messages"])
    // Settings are in the navigation either way.
    expect(attributeValues(html, "href")).toContain("/us/user/settings")
    // What the build has for later does not depend on the context.
    expect(attributeValues(elementWith(html, "data-testid", "portal-later") ?? "", "data-capability")).toEqual(["deliveries.carry"])
  })

  it("the session over (a context 401): the notice offers a real way to sign in again, by signing out first", () => {
    const html = render({ portal: null, contextNotice: "Your session has ended. Sign in again to continue.", contextSignedOut: true })
    const notice = elementWith(html, "data-testid", "context-notice") ?? ""
    expect(notice).toContain('data-testid="portal-sign-out"')
    expect(textOf(notice)).toContain("Sign out, then sign in again")
    // Any other failure offers no sign-in: the member is signed in.
    const other = elementWith(render({ portal: null, contextNotice: "We couldn't load this part of your account just now." }), "data-testid", "context-notice") ?? ""
    expect(other).not.toContain("portal-sign-out")
  })

  it("the build failed: a notice, the starting places, and nothing said about a build", () => {
    const html = render({
      portal: portal(shopper(), null),
      build: null,
      buildNotice: "We couldn't load your build just now, so your portal shows its starting places. Try again in a moment.",
    })
    expect(textOf(elementWith(html, "data-testid", "build-notice") ?? "")).toContain("starting places")
    expect(textOf(card(html, "build") ?? "")).toContain("We couldn't load your build just now.")
    expect(textOf(elementWith(html, "data-testid", "character-card") ?? "")).not.toContain("Build your portal")
  })

  it("an applied build that names something retired says what was left out, and what to do", () => {
    const applied = SELLING()
    const dropped = { ...applied, applied: { ...applied.applied!, dropped: ["stall.feature_keys"] } }
    const html = render({ portal: portal(shopper(), dropped), build: dropped })
    expect(textOf(elementWith(html, "data-testid", "applied-dropped") ?? "")).toBe(
      "Part of your build is no longer offered, so it was left out: some of your stall's starting tools. Open your build and accept it again to bring it up to date."
    )
  })
})

describe("nothing to buy, no XP", () => {
  it("no state of the home prompts a purchase or an upgrade, or mentions XP, levels or points", () => {
    const renders = [
      render({ portal: portal(shopper(), null) }),
      render({ portal: portal(shopper(), SELLING()), build: SELLING() }),
      render({ portal: portal(live(), SELLING(), "same_login"), build: SELLING() }),
      render({ portal: portal(live(), SELLING(), "other_login"), build: SELLING() }),
      render({ portal: portal(shopper({ application: { status: "pending", submitted_at: "2026-11-20T15:04:05.000Z" } }), SELLING()), build: SELLING() }),
      render({ portal: portal(live({ store: liveStore({ store_status: "INACTIVE" }) }), BUYING()), build: BUYING() }),
      render({ portal: null, contextNotice: "Could not load.", build: SELLING() }),
    ]
    for (const html of renders) {
      // The navigation's "Report a bug" and the like are not the portal's words; the portal's are.
      const main = textOf(html)
      expect(FORBIDDEN_WORDING.exec(main)?.[0] ?? null).toBeNull()
    }
  })
})

// A decision type check: the fixtures are the contract's shapes.
const _decision: PortalDecision | null = SELLING().applied?.decision ?? null
void _decision
