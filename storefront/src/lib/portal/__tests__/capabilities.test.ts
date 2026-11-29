import { readFileSync, readdirSync } from "fs"
import path from "path"

import { describe, expect, it } from "vitest"

import {
  BUYER_DESTINATIONS,
  STALL_ACTIONS,
  resolvePortal,
  type CapabilityResolution,
  type PortalResolverInput,
  type SellerSessionState,
} from "../capabilities"
import {
  AVAILABLE_VIA,
  CAPABILITIES,
  CAPABILITY_IDS,
  CAPABILITY_STATES,
  PORTAL_CONTRACT,
  UNAVAILABLE_REASONS,
  type CapabilityId,
} from "../survey-vocabulary"
import type { ApplicationStatus, PortalApplication, PortalContext, PortalStore, StoreStatus } from "../types"

/**
 * The capability resolver against a fixture for every row of the contract's
 * table (docs/contracts/unified-portal-v1.md §9): the plan's nine (shopper;
 * pending; live without a session; live with a same-login session; a seller
 * cookie for another login; removed; closed; unmatched; flag off) and the
 * three its review added (suspended; no password login; needs support).
 *
 * The last block restates the table as an independent rule and checks it
 * over every combination of inputs, so a row cannot be right for its fixture
 * and wrong beside it.
 */

type LiveStore = Extract<PortalStore, { link: "live" }>

const live = (over: Partial<LiveStore> = {}): LiveStore => ({
  link: "live",
  name: "Ada's Garden",
  handle: "adas-garden",
  store_status: "ACTIVE",
  role: "owner",
  playbook: "harvest",
  feature_keys: ["hasProducts", "hasSeasons", "hasHarvests"],
  ...over,
})

const application = (status: ApplicationStatus): PortalApplication => ({
  status,
  submitted_at: "2026-11-20T15:04:05.000Z",
})

const context = (over: Partial<PortalContext> = {}): PortalContext => ({
  contract: PORTAL_CONTRACT,
  login: { email: "ada@example.test" },
  store: { link: "none" },
  application: null,
  build: { draft_revision: 0, applied_version: null, applied_at: null },
  ...over,
})

const resolve = (over: Partial<PortalResolverInput> = {}) =>
  resolvePortal({
    context: context(),
    applied: null,
    sellerSession: "none",
    flags: { unifiedPortal: true },
    ...over,
  })

const stallStates = (portal: ReturnType<typeof resolvePortal>) =>
  Object.fromEntries(STALL_ACTIONS.map((id) => [id, portal.capabilities[id]]))

const NOT_LINKED = { state: "unavailable", reason: "not_linked" } as const
const NEEDS_SUPPORT = { state: "unavailable", reason: "needs_support" } as const
const SUSPENDED = { state: "unavailable", reason: "store_suspended" } as const
const NO_PASSWORD = { state: "unavailable", reason: "no_password_login" } as const
const FLAG_OFF = { state: "unavailable", reason: "flag_off" } as const
const STEP_UP = { state: "needs_step_up" } as const
const VIA_SELLER = { state: "available", via: "seller_session" } as const
const VIA_CUSTOMER = { state: "available", via: "customer" } as const
const DEEP_LINK = { state: "available", via: "deep_link" } as const
const SUGGESTED = { state: "suggested" } as const
const PENDING = { state: "pending" } as const

const SELLING_BUILD = {
  destinations: ["stall.status", "market.browse", "exchanges.buying", "messages", "wishlist", "build"],
  later: ["deliveries.carry"],
} satisfies PortalResolverInput["applied"]

describe("the fixtures", () => {
  it("shopper: no store and no application; opening a stall is suggested", () => {
    const portal = resolve()
    expect(stallStates(portal)).toEqual({
      "stall.apply": SUGGESTED,
      "stall.application": NOT_LINKED,
      "stall.open_tools": NOT_LINKED,
      "stall.orders": NOT_LINKED,
      "stall.listings": NOT_LINKED,
    })
    expect(portal.stall.primary).toEqual({ id: "stall.apply", resolution: SUGGESTED })
    expect(portal.stall.reason).toBeNull()
    expect(portal.stall.store).toBeNull()
    expect(portal.stall.application).toBeNull()
    // A buyer: no stall entry, and everything a buyer uses.
    expect(portal.destinations.map((d) => d.id)).toEqual([...BUYER_DESTINATIONS])
    expect(portal.stall.shown).toBe(false)
  })

  it.each(["rejected", "cancelled"] as const)("shopper whose last application was %s may apply again", (status) => {
    const portal = resolve({ context: context({ application: application(status) }) })
    expect(portal.capabilities["stall.apply"]).toEqual(SUGGESTED)
    expect(portal.capabilities["stall.application"]).toEqual(NOT_LINKED)
  })

  it("pending: an application an organizer has not reviewed; buying is untouched", () => {
    const portal = resolve({ context: context({ application: application("pending") }), applied: SELLING_BUILD })
    expect(stallStates(portal)).toEqual({
      "stall.apply": NOT_LINKED,
      "stall.application": PENDING,
      "stall.open_tools": NOT_LINKED,
      "stall.orders": NOT_LINKED,
      "stall.listings": NOT_LINKED,
    })
    expect(portal.stall.primary).toEqual({ id: "stall.application", resolution: PENDING })
    expect(portal.stall.application).toEqual({ status: "pending", submittedAt: "2026-11-20T15:04:05.000Z" })
    expect(portal.capabilities["exchanges.buying"]).toEqual(VIA_CUSTOMER)
    expect(portal.capabilities["market.browse"]).toEqual({ state: "available", via: "publishable_key" })
  })

  it("live without a seller session: the tools need the password once", () => {
    const portal = resolve({ context: context({ store: live(), application: application("accepted") }) })
    expect(stallStates(portal)).toEqual({
      "stall.apply": NOT_LINKED,
      "stall.application": NOT_LINKED,
      "stall.open_tools": STEP_UP,
      "stall.orders": STEP_UP,
      "stall.listings": DEEP_LINK,
    })
    expect(portal.stall.primary).toEqual({ id: "stall.open_tools", resolution: STEP_UP })
    expect(portal.stall.otherSellerSession).toBe(false)
    expect(portal.stall.store).toEqual({
      name: "Ada's Garden",
      handle: "adas-garden",
      status: "ACTIVE",
      role: "owner",
      playbook: "harvest",
      tools: ["hasProducts", "hasSeasons", "hasHarvests"],
    })
  })

  it("live with a same-login seller session: tools and orders are open", () => {
    const portal = resolve({ context: context({ store: live() }), sellerSession: "same_login" })
    expect(stallStates(portal)).toEqual({
      "stall.apply": NOT_LINKED,
      "stall.application": NOT_LINKED,
      "stall.open_tools": VIA_SELLER,
      "stall.orders": VIA_SELLER,
      "stall.listings": DEEP_LINK,
    })
    expect(portal.stall.primary).toEqual({ id: "stall.open_tools", resolution: VIA_SELLER })
    // The member's own session is not "another account" to sign out.
    expect(portal.stall.otherSellerSession).toBe(false)
  })

  it("a seller cookie for another login: ignored for every state, and reported so it can be signed out", () => {
    const withOthers = resolve({ context: context({ store: live() }), sellerSession: "other_login" })
    const without = resolve({ context: context({ store: live() }), sellerSession: "none" })

    expect(withOthers.capabilities).toEqual(without.capabilities)
    expect(withOthers.destinations).toEqual(without.destinations)
    expect(withOthers.stall.primary).toEqual({ id: "stall.open_tools", resolution: STEP_UP })
    expect(withOthers.stall.otherSellerSession).toBe(true)
    expect(without.stall.otherSellerSession).toBe(false)

    // For a shopper with no store, someone else's seller cookie is nobody's stall either.
    const shopper = resolve({ sellerSession: "other_login" })
    expect(shopper.capabilities).toEqual(resolve().capabilities)
    expect(shopper.stall.otherSellerSession).toBe(true)
  })

  it.each([null, "accepted", "completed", "rejected", "cancelled"] as const)(
    "removed (last application: %s): no store, so they may apply like anyone",
    (status) => {
      const portal = resolve({
        context: context({ store: { link: "removed" }, application: status ? application(status) : null }),
      })
      expect(stallStates(portal)).toEqual({
        "stall.apply": SUGGESTED,
        "stall.application": NOT_LINKED,
        "stall.open_tools": NOT_LINKED,
        "stall.orders": NOT_LINKED,
        "stall.listings": NOT_LINKED,
      })
      expect(portal.stall.shown).toBe(false)
    }
  )

  it("removed with a new application pending", () => {
    const portal = resolve({ context: context({ store: { link: "removed" }, application: application("pending") }) })
    expect(portal.capabilities["stall.application"]).toEqual(PENDING)
    expect(portal.capabilities["stall.apply"]).toEqual(NOT_LINKED)
  })

  it("closed: support, for every action, and the card is shown whatever the build says", () => {
    const portal = resolve({ context: context({ store: { link: "closed" }, application: application("accepted") }) })
    for (const id of STALL_ACTIONS) expect({ id, r: portal.capabilities[id] }).toEqual({ id, r: NEEDS_SUPPORT })
    expect(portal.stall.primary).toBeNull()
    expect(portal.stall.reason).toBe("needs_support")
    expect(portal.stall.message).toBeNull()
    expect(portal.stall.shown).toBe(true)
  })

  it("unmatched: support, in the backend's own words", () => {
    const message = "This account's store link needs a look from support."
    const portal = resolve({ context: context({ store: { link: "unmatched", message } }) })
    for (const id of STALL_ACTIONS) expect({ id, r: portal.capabilities[id] }).toEqual({ id, r: NEEDS_SUPPORT })
    expect(portal.stall.reason).toBe("needs_support")
    expect(portal.stall.message).toBe(message)
    expect(portal.stall.shown).toBe(true)
  })

  it("flag off: nothing resolves and nothing is listed, whatever the context says", () => {
    const portal = resolve({
      context: context({ store: live() }),
      applied: SELLING_BUILD,
      sellerSession: "same_login",
      flags: { unifiedPortal: false },
    })
    for (const id of CAPABILITY_IDS) expect({ id, r: portal.capabilities[id] }).toEqual({ id, r: FLAG_OFF })
    expect(portal.destinations).toEqual([])
    expect(portal.later).toEqual([])
    expect(portal.stall.shown).toBe(false)
    expect(portal.stall.primary).toBeNull()
    expect(portal.stall.reason).toBe("flag_off")
  })

  it("flag off: nothing about the login is passed on either, so a page cannot learn from it whether there is a stall", () => {
    // Everything a page could read a fact from, in every state it can be in.
    const stores: PortalStore[] = [
      live(),
      live({ store_status: "SUSPENDED" }),
      { link: "unmatched", message: "This account's store link needs a look from support." },
      { link: "closed" },
      { link: "removed" },
      { link: "none" },
    ]
    const answers = stores.flatMap((store) =>
      (["none", "same_login", "other_login"] as const).map((sellerSession) =>
        resolve({
          context: context({
            store,
            application: application("accepted"),
            build: { draft_revision: 4, applied_version: 2, applied_at: "2026-11-21T09:00:00.000Z" },
          }),
          applied: SELLING_BUILD,
          sellerSession,
          flags: { unifiedPortal: false, off: ["messages"] },
        })
      )
    )

    // One answer, whatever went in.
    for (const answer of answers) expect(answer).toEqual(answers[0])
    expect(answers[0].stall).toEqual({
      shown: false,
      actions: STALL_ACTIONS.map((id) => ({ id, resolution: FLAG_OFF })),
      primary: null,
      reason: "flag_off",
      message: null,
      store: null,
      application: null,
      otherSellerSession: false,
    })
    expect(answers[0].build).toEqual({ draftRevision: 0, appliedVersion: null, appliedAt: null })
    expect(JSON.stringify(answers[0])).not.toMatch(/Ada|adas-garden|harvest|accepted|support|2026/)
  })

  it.each(["SUSPENDED", "INACTIVE"] as const)("suspended (%s): the store's tools are off, with or without a session", (status) => {
    for (const sellerSession of ["none", "same_login", "other_login"] as const) {
      const portal = resolve({ context: context({ store: live({ store_status: status }) }), sellerSession })
      expect(stallStates(portal)).toEqual({
        "stall.apply": NOT_LINKED,
        "stall.application": NOT_LINKED,
        "stall.open_tools": SUSPENDED,
        "stall.orders": SUSPENDED,
        "stall.listings": SUSPENDED,
      })
      expect(portal.stall.primary).toBeNull()
      // The card says why, not "you have no stall".
      expect(portal.stall.reason).toBe("store_suspended")
      expect(portal.stall.shown).toBe(true)
    }
  })

  it("no password login: no stall action, whatever the store or the application", () => {
    const stores: PortalStore[] = [
      { link: "none" },
      { link: "removed" },
      { link: "closed" },
      { link: "unmatched", message: "m" },
      live(),
      live({ store_status: "SUSPENDED" }),
    ]
    for (const store of stores) {
      for (const status of [null, "pending", "accepted"] as const) {
        const portal = resolve({
          context: context({ login: { email: null }, store, application: status ? application(status) : null }),
          sellerSession: "same_login",
        })
        for (const id of STALL_ACTIONS) {
          expect({ link: store.link, status, id, r: portal.capabilities[id] }).toEqual({ link: store.link, status, id, r: NO_PASSWORD })
        }
        expect(portal.stall.reason).toBe("no_password_login")
        // Buying does not need a password login.
        expect(portal.capabilities["exchanges.buying"]).toEqual(VIA_CUSTOMER)
      }
    }
  })

  it.each(["accepted", "completed"] as const)(
    "needs support: an %s application and no store link is not 'pending'",
    (status) => {
      const portal = resolve({ context: context({ application: application(status) }) })
      expect(stallStates(portal)).toEqual({
        "stall.apply": NEEDS_SUPPORT,
        "stall.application": NEEDS_SUPPORT,
        "stall.open_tools": NOT_LINKED,
        "stall.orders": NOT_LINKED,
        "stall.listings": NOT_LINKED,
      })
      expect(portal.stall.primary).toBeNull()
      expect(portal.stall.reason).toBe("needs_support")
    }
  )
})

describe("the backend's facts are not overridden", () => {
  it("a same-login seller session opens nothing unless the context says the store is live and active", () => {
    const notLive: PortalStore[] = [
      { link: "none" },
      { link: "removed" },
      { link: "closed" },
      { link: "unmatched", message: "m" },
      live({ store_status: "SUSPENDED" }),
      live({ store_status: "INACTIVE" }),
    ]
    for (const store of notLive) {
      const withSession = resolve({ context: context({ store }), sellerSession: "same_login" })
      const without = resolve({ context: context({ store }), sellerSession: "none" })
      // The session changes nothing at all here.
      expect({ link: store.link, capabilities: withSession.capabilities }).toEqual({
        link: store.link,
        capabilities: without.capabilities,
      })
      for (const id of CAPABILITY_IDS) {
        const r = withSession.capabilities[id]
        expect(r.state === "available" && r.via === "seller_session").toBe(false)
        expect(r.state).not.toBe("needs_step_up")
      }
    }
  })

  it("a live store's member cannot apply for another one from here", () => {
    for (const status of [null, "pending", "rejected", "accepted"] as const) {
      const portal = resolve({ context: context({ store: live(), application: status ? application(status) : null }) })
      expect(portal.capabilities["stall.apply"]).toEqual(NOT_LINKED)
      expect(portal.capabilities["stall.application"]).toEqual(NOT_LINKED)
    }
  })

  it("the store's tools are the context's list, passed on as it is", () => {
    const portal = resolve({ context: context({ store: live({ feature_keys: [], playbook: null, role: "member" }) }) })
    expect(portal.stall.store).toMatchObject({ tools: [], playbook: null, role: "member" })
  })

  it("the build summary is the context's", () => {
    const portal = resolve({
      context: context({ build: { draft_revision: 4, applied_version: 2, applied_at: "2026-11-21T09:00:00.000Z" } }),
    })
    expect(portal.build).toEqual({ draftRevision: 4, appliedVersion: 2, appliedAt: "2026-11-21T09:00:00.000Z" })
  })
})

describe("what /user lists", () => {
  const ids = (portal: ReturnType<typeof resolvePortal>) => portal.destinations.map((d) => d.id)

  it("the applied build's destinations, in the build's order", () => {
    expect(ids(resolve({ applied: SELLING_BUILD }))).toEqual(SELLING_BUILD.destinations)
    const sellingSecond = {
      destinations: ["market.browse", "exchanges.buying", "stall.status", "messages", "wishlist", "build"],
      later: [],
    } satisfies PortalResolverInput["applied"]
    expect(ids(resolve({ applied: sellingSecond }))).toEqual(sellingSecond.destinations)
  })

  it("with no applied build, the buyer build's", () => {
    expect(ids(resolve())).toEqual(["market.browse", "exchanges.buying", "messages", "wishlist", "build"])
    // A build that lists nothing this storefront can render is treated the same way.
    expect(ids(resolve({ applied: { destinations: [], later: [] } }))).toEqual([...BUYER_DESTINATIONS])
  })

  it("a stall the build lists is shown for a shopper too, with opening one as its action", () => {
    const portal = resolve({ applied: SELLING_BUILD })
    expect(portal.stall.shown).toBe(true)
    expect(portal.destinations[0]).toEqual({ id: "stall.status", resolution: VIA_CUSTOMER })
    expect(portal.stall.primary?.id).toBe("stall.apply")
  })

  it.each([
    ["live", live()],
    ["unmatched", { link: "unmatched", message: "m" }],
    ["closed", { link: "closed" }],
  ] as Array<[string, PortalStore]>)("the stall follows the login: a %s link lists it right after buying, though the build does not", (_label, store) => {
    const buyerBuild = { destinations: [...BUYER_DESTINATIONS], later: [] }
    for (const applied of [null, buyerBuild]) {
      expect(ids(resolve({ context: context({ store }), applied }))).toEqual([
        "market.browse",
        "exchanges.buying",
        "stall.status",
        "messages",
        "wishlist",
        "build",
      ])
    }
    // Where the build puts it, when the build lists it.
    expect(ids(resolve({ context: context({ store }), applied: SELLING_BUILD }))).toEqual(SELLING_BUILD.destinations)
  })

  it.each([
    ["none", { link: "none" }],
    ["removed", { link: "removed" }],
  ] as Array<[string, PortalStore]>)("a %s link adds no stall entry the build did not ask for", (_label, store) => {
    for (const status of [null, "pending", "accepted"] as const) {
      const portal = resolve({ context: context({ store, application: status ? application(status) : null }) })
      expect(ids(portal)).toEqual([...BUYER_DESTINATIONS])
      expect(portal.stall.shown).toBe(false)
    }
  })

  it("later: what the build names and v1 does not offer, never as a destination", () => {
    const portal = resolve({ applied: SELLING_BUILD })
    expect(portal.later).toEqual([{ id: "deliveries.carry", resolution: { state: "unavailable", reason: "later" } }])
    expect(ids(portal)).not.toContain("deliveries.carry")
    expect(resolve().later).toEqual([])
  })

  it("lists only destinations, once each, and only ids it knows", () => {
    const messy = {
      destinations: [
        "exchanges.buying",
        "stall.apply",
        "deliveries.carry",
        "exchanges.buying",
        "quests.board",
        "build",
      ],
      later: ["deliveries.carry", "deliveries.carry", "market.browse", "xp.levels"],
    } as unknown as PortalResolverInput["applied"]
    const portal = resolve({ applied: messy })
    expect(ids(portal)).toEqual(["exchanges.buying", "build"])
    expect(portal.later.map((l) => l.id)).toEqual(["deliveries.carry"])
  })

  it("a destination whose own flag is off shows as unavailable when the build lists it, and is hidden when it does not", () => {
    const flags = { unifiedPortal: true, off: ["messages"] as CapabilityId[] }
    const listed = resolve({ applied: SELLING_BUILD, flags })
    expect(listed.destinations.find((d) => d.id === "messages")).toEqual({ id: "messages", resolution: FLAG_OFF })
    expect(listed.capabilities.wishlist).toEqual(VIA_CUSTOMER)

    const notListed = resolve({ flags })
    expect(ids(notListed)).toEqual(["market.browse", "exchanges.buying", "wishlist", "build"])
  })

  it("the stall's flag takes its actions with it, and a stall entry the build did not list is not added", () => {
    const flags = { unifiedPortal: true, off: ["stall.status"] as CapabilityId[] }
    const portal = resolve({ context: context({ store: live() }), sellerSession: "same_login", flags })
    expect(portal.capabilities["stall.status"]).toEqual(FLAG_OFF)
    for (const id of STALL_ACTIONS) expect({ id, r: portal.capabilities[id] }).toEqual({ id, r: FLAG_OFF })
    expect(ids(portal)).toEqual([...BUYER_DESTINATIONS])
    expect(portal.stall.shown).toBe(false)
    // Buying is not behind the stall's flag.
    expect(portal.capabilities["exchanges.buying"]).toEqual(VIA_CUSTOMER)
  })
})

describe("over every combination of inputs", () => {
  const stores: PortalStore[] = [
    { link: "none" },
    { link: "removed" },
    { link: "closed" },
    { link: "unmatched", message: "m" },
    ...(["ACTIVE", "INACTIVE", "SUSPENDED"] as StoreStatus[]).map((store_status) => live({ store_status })),
  ]
  const applications = [null, "pending", "accepted", "rejected", "completed", "cancelled"] as const
  const emails = ["ada@example.test", null]
  const sessions: SellerSessionState[] = ["none", "same_login", "other_login"]
  const builds = [null, SELLING_BUILD]

  const combinations = stores.flatMap((store) =>
    applications.flatMap((status) =>
      emails.flatMap((email) =>
        sessions.flatMap((sellerSession) =>
          builds.map((applied) => ({
            store,
            status,
            email,
            sellerSession,
            applied,
            portal: resolve({
              context: context({ store, login: { email }, application: status ? application(status) : null }),
              sellerSession,
              applied,
            }),
          }))
        )
      )
    )
  )

  it("covers the whole space", () => {
    expect(combinations).toHaveLength(7 * 6 * 2 * 3 * 2)
  })

  it("every state, credential and reason is one the contract has; nothing is ever to be bought", () => {
    for (const { portal } of combinations) {
      for (const id of CAPABILITY_IDS) {
        const r: CapabilityResolution = portal.capabilities[id]
        expect(CAPABILITY_STATES).toContain(r.state)
        if (r.state === "available") expect(AVAILABLE_VIA).toContain(r.via)
        if (r.state === "unavailable") {
          expect(UNAVAILABLE_REASONS).toContain(r.reason)
          expect(r.reason).not.toBe("blocked_by_ledger")
        }
        expect(Object.keys(r).sort()).toEqual(
          r.state === "available" ? ["state", "via"] : r.state === "unavailable" ? ["reason", "state"] : ["state"]
        )
      }
    }
    for (const id of CAPABILITY_IDS) expect(["free", "owned"]).toContain(CAPABILITIES[id].acquisition)
  })

  it("buying, messages, the wishlist, the build and the market never wait on the context", () => {
    for (const { portal } of combinations) {
      expect(portal.capabilities["market.browse"]).toEqual({ state: "available", via: "publishable_key" })
      for (const id of ["exchanges.buying", "messages", "wishlist", "build", "stall.status"] as const) {
        expect(portal.capabilities[id]).toEqual(VIA_CUSTOMER)
      }
      expect(portal.capabilities["deliveries.carry"]).toEqual({ state: "unavailable", reason: "later" })
    }
  })

  it("an owned capability is open only for a live, active store of a password login", () => {
    for (const { store, email, sellerSession, portal } of combinations) {
      const ownedOpen = store.link === "live" && store.store_status === "ACTIVE" && email !== null
      for (const id of ["stall.open_tools", "stall.orders"] as const) {
        const want: CapabilityResolution | null = ownedOpen
          ? sellerSession === "same_login"
            ? VIA_SELLER
            : STEP_UP
          : null
        const got = portal.capabilities[id]
        if (want) expect(got).toEqual(want)
        else expect(got.state).toBe("unavailable")
      }
      const listings = portal.capabilities["stall.listings"]
      if (ownedOpen) expect(listings).toEqual(DEEP_LINK)
      else expect(listings.state).toBe("unavailable")
    }
  })

  it("applying is suggested only to a password login with no store, and pending only for a pending application", () => {
    for (const { store, status, email, portal } of combinations) {
      const noStore = store.link === "none" || store.link === "removed"
      const mayApply =
        email !== null &&
        ((store.link === "removed" && status !== "pending") ||
          (store.link === "none" && (status === null || status === "rejected" || status === "cancelled")))
      expect(portal.capabilities["stall.apply"].state).toBe(mayApply ? "suggested" : "unavailable")
      const isPending = email !== null && noStore && status === "pending"
      expect(portal.capabilities["stall.application"].state).toBe(isPending ? "pending" : "unavailable")
      // Never both: nobody is asked to apply while an application waits.
      expect(mayApply && isPending).toBe(false)
    }
  })

  it("the card offers its first open action, or one reason", () => {
    for (const { portal } of combinations) {
      const open = portal.stall.actions.filter((a) => a.resolution.state !== "unavailable")
      expect(portal.stall.primary).toEqual(open[0] ?? null)
      expect(portal.stall.reason === null).toBe(open.length > 0)
      expect(portal.stall.actions.map((a) => a.id)).toEqual([...STALL_ACTIONS])
    }
  })

  it("every listed entry is a destination, and the stall is listed exactly when the build or the login asks", () => {
    for (const { store, applied, portal } of combinations) {
      for (const entry of portal.destinations) expect(CAPABILITIES[entry.id].kind).toBe("destination")
      const followsLogin = store.link === "live" || store.link === "unmatched" || store.link === "closed"
      expect(portal.stall.shown).toBe(applied !== null || followsLogin)
    }
  })

  it("another login's seller session is the same as none, for every capability", () => {
    for (const a of combinations.filter((c) => c.sellerSession === "other_login")) {
      const b = combinations.find(
        (c) =>
          c.sellerSession === "none" &&
          c.store === a.store &&
          c.status === a.status &&
          c.email === a.email &&
          c.applied === a.applied
      )
      expect(b).toBeDefined()
      expect(a.portal.capabilities).toEqual(b?.portal.capabilities)
      expect(a.portal.destinations).toEqual(b?.portal.destinations)
      expect(a.portal.stall.otherSellerSession).toBe(true)
    }
    // And only another login's session is offered for signing out.
    for (const c of combinations) {
      expect(c.portal.stall.otherSellerSession).toBe(c.sellerSession === "other_login")
    }
  })
})

describe("purity", () => {
  const deepFreeze = <T>(value: T): T => {
    if (value && typeof value === "object") {
      for (const key of Object.keys(value)) deepFreeze((value as Record<string, unknown>)[key])
      Object.freeze(value)
    }
    return value
  }

  it("the same input gives the same answer, and the input is not changed", () => {
    const input = deepFreeze({
      context: context({ store: live(), application: application("accepted") }),
      applied: { destinations: [...BUYER_DESTINATIONS], later: ["deliveries.carry" as CapabilityId] },
      sellerSession: "same_login" as const,
      flags: { unifiedPortal: true, off: ["wishlist" as CapabilityId] },
    })
    const first = resolvePortal(input)
    expect(resolvePortal(input)).toEqual(first)
    // What it hands back is its own: changing it does not reach the input.
    first.stall.store?.tools.push("hasFarm")
    expect(input.context.store).toMatchObject({ feature_keys: ["hasProducts", "hasSeasons", "hasHarvests"] })
  })

  it("lib/portal reads nothing from outside its arguments: no fetch, cookies, clock, environment or data layer", () => {
    const dir = path.join(__dirname, "..")
    const files = readdirSync(dir).filter((file) => file.endsWith(".ts"))
    // The resolver and the contract's shapes (S3), and the pages' pure
    // modules (S4): their words and links, the survey's state and steps, the
    // stall forms' outcomes, and the registration route's one sentence.
    expect(files.sort()).toEqual([
      "capabilities.ts",
      "presentation.ts",
      "registration-text.ts",
      "stall-outcome.ts",
      "survey-vocabulary.ts",
      "survey.ts",
      "types.ts",
    ])
    for (const file of files) {
      // Comments say what the code does not do; only the code is checked.
      const code = readFileSync(path.join(dir, file), "utf8")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/^\s*\/\/.*$/gm, "")
      expect({ file, hit: code.match(/\bfetch\s*\(|Date\.now|new Date|process\.env|next\/|server-only|"use server"|cookies|Math\.random|getRandomValues|randomUUID/)?.[0] ?? null }).toEqual({ file, hit: null })
      const imports = [...code.matchAll(/(import\s+type\s+[^;]*?|import\s+[^;]*?|export\s+[^;]*?)from\s+"([^"]+)"/g)].map((m) => ({
        typeOnly: /^import\s+type\s/.test(m[1]),
        source: m[2],
      }))
      for (const { typeOnly, source } of imports) {
        if (typeOnly && source === "../data/portal") continue // the data layer's result types: erased, nothing runs
        expect(["./survey-vocabulary", "./types", "../helpers/seller-token", "./capabilities", "./presentation"]).toContain(source)
      }
    }
  })
})
