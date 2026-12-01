/**
 * The capability resolver: the storefront's ONE reading of the backend's
 * portal context (docs/contracts/unified-portal-v1.md §9).
 *
 * Pure. Its inputs are everything it knows: the context the backend answered,
 * the applied build's destinations, whether a seller session of the same
 * login is on the device, and the storefront's flags. No fetch, no cookies,
 * no clock. Every page that shows a capability asks this, so no page decides
 * one for itself from `store.link` or an application's status.
 *
 * It does not re-decide what the backend decided. Who a login acts for is the
 * context's `store.link` (SD-144's rule, the same one both vendor gates
 * apply); nothing here turns a capability on that the context does not
 * support. In particular a seller session on the device never makes a stall
 * capability available on its own: without a `live`, `ACTIVE` store in the
 * context it changes nothing, and another login's seller session changes
 * nothing at all.
 *
 * R1 offers only what is free or already the member's (`acquisition` is
 * `free` or `owned`). There is no state here for something that would have to
 * be bought, so there is nothing a page could render as a purchase or an
 * upgrade.
 *
 * The rows of §9's table are evaluated top to bottom; the first match wins.
 * Each is marked below with its number in that table.
 */

import type { SellerSessionState } from "../helpers/seller-token"
import {
  CAPABILITIES,
  CAPABILITY_IDS,
  type AvailableVia,
  type CapabilityId,
  type UiFeatureKey,
  type PlaybookId,
  type UnavailableReason,
} from "./survey-vocabulary"
import type {
  ApplicationStatus,
  MemberRole,
  PortalContext,
  PortalDecision,
  StoreStatus,
} from "./types"

export type { SellerSessionState }

export type CapabilityResolution =
  /** Usable now, through this credential. */
  | { state: "available"; via: AvailableVia }
  /** The member's own, once they confirm their password ("Open stall tools"). */
  | { state: "needs_step_up" }
  /** Waiting on someone else (an organizer reviewing an application). */
  | { state: "pending" }
  /** Open to the member: needs an action from them, such as applying. */
  | { state: "suggested" }
  | { state: "unavailable"; reason: UnavailableReason }

export type ResolvedCapability = { id: CapabilityId; resolution: CapabilityResolution }

export type PortalResolverInput = {
  /** `GET /store/portal/context`, as `readPortalContext` returned it. */
  context: PortalContext
  /**
   * The applied build's decision (`build.applied.decision` from
   * `GET /store/portal/build`), or null when no build is applied.
   */
  applied: Pick<PortalDecision, "destinations" | "later"> | null
  /** The seller cookie on this device (`retrieveSellerSessionState`). */
  sellerSession: SellerSessionState
  flags: {
    /** The storefront's `unifiedPortal` flag. Off, nothing resolves and nothing about the login is passed on. */
    unifiedPortal: boolean
    /** Destinations this storefront has switched off by a flag of their own. */
    off?: readonly CapabilityId[]
  }
}

/** The five things the "Your stall" card can offer, in the order it considers them. */
export const STALL_ACTIONS = [
  "stall.apply",
  "stall.application",
  "stall.open_tools",
  "stall.orders",
  "stall.listings",
] as const satisfies readonly CapabilityId[]

export type ResolvedPortal = {
  /** Every capability's state. */
  capabilities: Record<CapabilityId, CapabilityResolution>
  /** The `/user` entries to render, in order. */
  destinations: ResolvedCapability[]
  /** What the build names that v1 does not offer yet; each is `unavailable`. */
  later: ResolvedCapability[]
  stall: {
    /** Whether `stall.status` is among `destinations`. */
    shown: boolean
    /** All five actions, in order. */
    actions: ResolvedCapability[]
    /** The card's action: the first that is not `unavailable`. Null when none is. */
    primary: ResolvedCapability | null
    /** Why, when there is no action to offer. */
    reason: UnavailableReason | null
    /** The backend's own words for a link that needs support (`unmatched`). */
    message: string | null
    /** The store the login acts for, when it is live. */
    store: {
      name: string
      handle: string
      status: StoreStatus
      role: MemberRole
      playbook: PlaybookId | null
      /** The tools the store already has. */
      tools: UiFeatureKey[]
    } | null
    application: { status: ApplicationStatus; submittedAt: string } | null
    /**
     * A seller session of ANOTHER login is on this device. It is ignored for
     * every state above; the page offers to sign that account out.
     */
    otherSellerSession: boolean
  }
  build: {
    draftRevision: number
    appliedVersion: number | null
    appliedAt: string | null
  }
}

/** What `/user` lists with no applied build: the buyer build's destinations. */
export const BUYER_DESTINATIONS = [
  "market.browse",
  "exchanges.buying",
  "messages",
  "wishlist",
  "build",
] as const satisfies readonly CapabilityId[]

const available = (via: AvailableVia): CapabilityResolution => ({ state: "available", via })
const unavailable = (reason: UnavailableReason): CapabilityResolution => ({ state: "unavailable", reason })

type StallAction = (typeof STALL_ACTIONS)[number]

/** Rows 4 to 13: the stall's actions, from the context and the seller session. */
function resolveStallAction(
  id: StallAction,
  context: PortalContext,
  sellerSession: SellerSessionState
): CapabilityResolution {
  const { store } = context
  const application = context.application?.status ?? null

  // Row 4. No email-and-password login: nothing here can sign in as a seller.
  if (context.login.email === null) return unavailable("no_password_login")

  // Row 5.
  if (
    id === "stall.application" &&
    (store.link === "none" || store.link === "removed") &&
    application === "pending"
  ) {
    return { state: "pending" }
  }

  // Row 6. A removed member applies like anyone with no store, whatever their
  // last application said: it was that store's.
  if (id === "stall.apply") {
    if (store.link === "removed" && application !== "pending") return { state: "suggested" }
    if (
      store.link === "none" &&
      (application === null || application === "rejected" || application === "cancelled")
    ) {
      return { state: "suggested" }
    }
  }

  // Row 7. Approved, yet no link: support must look, not "pending".
  if (
    (id === "stall.apply" || id === "stall.application") &&
    store.link === "none" &&
    (application === "accepted" || application === "completed")
  ) {
    return unavailable("needs_support")
  }

  if (
    store.link === "live" &&
    (id === "stall.open_tools" || id === "stall.orders" || id === "stall.listings")
  ) {
    // Row 8.
    if (store.store_status !== "ACTIVE") return unavailable("store_suspended")
    // Row 11. The vendor panel signs in on its own.
    if (id === "stall.listings") return available("deep_link")
    // Rows 9 and 10. Only this login's own seller session counts; no session
    // and another login's are the same here.
    return sellerSession === "same_login" ? available("seller_session") : { state: "needs_step_up" }
  }

  // Row 12.
  if (store.link === "unmatched" || store.link === "closed") return unavailable("needs_support")

  // Row 13.
  return unavailable("not_linked")
}

function resolveCapability(id: CapabilityId, input: PortalResolverInput): CapabilityResolution {
  const definition = CAPABILITIES[id]

  // Row 1. The portal's own flag is `resolvePortal`'s first line; here, the
  // flag of the destination (an action is offered by its destination, so it
  // goes dark with it).
  const off = input.flags.off ?? []
  if (off.includes(id) || (definition.of !== undefined && off.includes(definition.of))) {
    return unavailable("flag_off")
  }

  switch (id) {
    // Row 2.
    case "market.browse":
      return available("publishable_key")
    // Row 3. None of these waits on the context.
    case "exchanges.buying":
    case "messages":
    case "wishlist":
    case "build":
    case "stall.status":
      return available("customer")
    case "stall.apply":
    case "stall.application":
    case "stall.open_tools":
    case "stall.orders":
    case "stall.listings":
      return resolveStallAction(id, input.context, input.sellerSession)
    // Row 14.
    case "deliveries.carry":
      return unavailable("later")
  }
}

/**
 * The destinations `/user` lists (§9, render rules): the applied build's, in
 * its order, or the buyer build's with none applied. `stall.status` follows
 * the login, not only the build: a store the login already has, or a link
 * that needs support, is a fact about the login, so it is listed whatever the
 * member answered in the survey.
 */
function listDestinations(input: PortalResolverInput): CapabilityId[] {
  const fromBuild = (input.applied?.destinations ?? []).filter(
    (id, index, all) => CAPABILITIES[id]?.kind === "destination" && all.indexOf(id) === index
  )
  const listed: CapabilityId[] = fromBuild.length > 0 ? fromBuild : [...BUYER_DESTINATIONS]

  const link = input.context.store.link
  if ((link === "live" || link === "unmatched" || link === "closed") && !listed.includes("stall.status")) {
    const afterBuying = listed.indexOf("exchanges.buying") + 1
    listed.splice(afterBuying, 0, "stall.status")
  }
  return listed
}

/**
 * What the resolver answers with the portal flag off: nothing. Every
 * capability is `flag_off`, nothing is listed, and no fact about the login
 * (its store, its application, its build, another account's seller session)
 * is passed on, whatever the context says. A page branches on the flag; it
 * cannot learn from this whether the member has a stall.
 */
function nothingResolved(): ResolvedPortal {
  const off = unavailable("flag_off")
  return {
    capabilities: Object.fromEntries(CAPABILITY_IDS.map((id) => [id, off])) as Record<
      CapabilityId,
      CapabilityResolution
    >,
    destinations: [],
    later: [],
    stall: {
      shown: false,
      actions: STALL_ACTIONS.map((id) => ({ id, resolution: off })),
      primary: null,
      reason: "flag_off",
      message: null,
      store: null,
      application: null,
      otherSellerSession: false,
    },
    build: { draftRevision: 0, appliedVersion: null, appliedAt: null },
  }
}

export function resolvePortal(input: PortalResolverInput): ResolvedPortal {
  if (!input.flags.unifiedPortal) return nothingResolved()

  const capabilities = Object.fromEntries(
    CAPABILITY_IDS.map((id) => [id, resolveCapability(id, input)])
  ) as Record<CapabilityId, CapabilityResolution>
  const resolved = (id: CapabilityId): ResolvedCapability => ({ id, resolution: capabilities[id] })

  const { context } = input
  const buildListed = new Set<CapabilityId>(input.applied?.destinations ?? [])

  // An unavailable entry shows only when the build itself lists it (a
  // destination whose flag is off). One this function added is left out.
  const destinations = listDestinations(input)
    .filter((id) => capabilities[id].state !== "unavailable" || buildListed.has(id))
    .map(resolved)
  const later = (input.applied?.later ?? [])
    .filter((id, index, all) => CAPABILITIES[id]?.kind === "later" && all.indexOf(id) === index)
    .map(resolved)

  const actions = STALL_ACTIONS.map(resolved)
  const primary = actions.find((action) => action.resolution.state !== "unavailable") ?? null
  // With nothing to offer, say the most telling reason: "you have no stall"
  // (`not_linked`) only when no action has more to say than that.
  const reasons = actions.flatMap((action) =>
    action.resolution.state === "unavailable" ? [action.resolution.reason] : []
  )
  const reason = primary ? null : reasons.find((r) => r !== "not_linked") ?? "not_linked"

  return {
    capabilities,
    destinations,
    later,
    stall: {
      shown: destinations.some((entry) => entry.id === "stall.status"),
      actions,
      primary,
      reason,
      message: context.store.link === "unmatched" ? context.store.message : null,
      store:
        context.store.link === "live"
          ? {
              name: context.store.name,
              handle: context.store.handle,
              status: context.store.store_status,
              role: context.store.role,
              playbook: context.store.playbook,
              tools: [...context.store.feature_keys],
            }
          : null,
      application: context.application
        ? { status: context.application.status, submittedAt: context.application.submitted_at }
        : null,
      otherSellerSession: input.sellerSession === "other_login",
    },
    build: {
      draftRevision: context.build.draft_revision,
      appliedVersion: context.build.applied_version,
      appliedAt: context.build.applied_at,
    },
  }
}
