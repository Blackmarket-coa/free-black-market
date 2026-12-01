/**
 * Bodies as the portal's routes answer them, taken from the contract's own
 * examples (docs/contracts/unified-portal-v1.md §3, §4, §7): the real output
 * of `decide` for the §4 draft, digest included.
 *
 * Each builder returns a fresh object, so a spec can change one without
 * reaching the next.
 */

type Json = Record<string, unknown>

/** `GET /store/portal/context` (§3): a live owner whose application was accepted. */
export const contextBody = (over: Json = {}): Json => ({
  contract: "unified-portal-v1",
  login: { email: "ada@example.com" },
  store: {
    link: "live",
    name: "Ada's Garden",
    handle: "adas-garden",
    store_status: "ACTIVE",
    role: "owner",
    playbook: "harvest",
    feature_keys: ["hasProducts", "hasSeasons", "hasHarvests"],
  },
  application: { status: "accepted", submitted_at: "2026-11-20T15:04:05.000Z" },
  build: { draft_revision: 3, applied_version: 1, applied_at: "2026-11-21T09:00:00.000Z" },
  ...over,
})

/** A shopper: no store, no application, no build. */
export const shopperContextBody = (over: Json = {}): Json =>
  contextBody({
    store: { link: "none" },
    application: null,
    build: { draft_revision: 0, applied_version: null, applied_at: null },
    ...over,
  })

export const FILING = {
  playbook: "harvest",
  roles: ["harvest"],
  recommended_playbook: "harvest",
  resources: ["land", "time", "transportation"],
}

/** The decision of §7, for a member who grows or makes things. */
export const decisionBody = (over: Json = {}) => ({
  version: 1,
  scope: "member",
  selling: true,
  destinations: ["stall.status", "market.browse", "exchanges.buying", "messages", "wishlist", "build"],
  later: ["deliveries.carry"],
  stall: {
    recommended_playbook: "harvest",
    alternatives: ["service", "cycle", "grove"],
    playbook: "harvest",
    roles: ["harvest"],
    overridden: false,
    feature_keys: [
      "hasProducts",
      "hasSeasons",
      "hasVolunteers",
      "hasDonations",
      "hasSubscriptions",
      "hasSupport",
      "hasHarvests",
      "hasPlots",
      "hasFarm",
    ],
    filing: { ...FILING, roles: [...FILING.roles], resources: [...FILING.resources] },
  },
  reasons: [
    { code: "main_goal", params: { goal: "grow_or_make", goal_label: "Grow or make things" }, text: "You want to grow or make things." },
    {
      code: "selling_goal",
      params: {},
      text: "Because you want to sell, your portal includes your stall. Opening one is an application that an organizer reviews; buying keeps working while you wait.",
    },
    {
      code: "resources_match",
      params: { playbook: "harvest", resources: ["land", "time", "transportation"] },
      text: "You listed kitchen, land or growing space; time to give; and a vehicle or a way to move things. Of the 11 kinds of stall, Harvest makes the most of that.",
    },
    { code: "deliveries_later", params: { capability: "deliveries.carry" }, text: "You have a way to move things. Carrying deliveries for others comes later; nothing is set up for it now." },
  ],
  ...over,
})

/** The decision for a member who chose only "Get what I need". */
export const buyerDecisionBody = (over: Json = {}) => ({
  version: 1,
  scope: "member",
  selling: false,
  destinations: ["market.browse", "exchanges.buying", "messages", "wishlist", "build"],
  later: [],
  stall: null,
  reasons: [
    { code: "main_goal", params: { goal: "get_needs_met", goal_label: "Get what I need" }, text: "You want to get what you need from local sellers and neighbours." },
    { code: "buyer_only", params: {}, text: "Your portal starts with the market and your orders." },
  ],
  ...over,
})

export const DIGEST = "cbd0dd6576e252c4d9e1683af29c6c4e13fcb1089c91499ef97f8c6822c5cfa1"

export const ANSWERS = {
  goals: { main: "grow_or_make", others: ["get_needs_met"] },
  resources: { selected: ["land", "time", "transportation"] },
  participation: { time: "some", selling_with: "with_others" },
  display_name: "Okra Queen",
}

/** The `build` object of `GET /store/portal/build` (§4): a draft at revision 3, nothing applied. */
export const buildBody = (over: Json = {}) => ({
  scope: "member",
  draft: {
    revision: 3,
    answers: structuredClone(ANSWERS),
    dropped: [] as string[],
    updated_at: "2026-11-22T10:00:00.000Z" as string | null,
  },
  preview: {
    digest: DIGEST,
    apply_ready: true,
    missing: [] as string[],
    decision: decisionBody(),
  },
  applied: null as null | Json,
  ...over,
})

/** The same build after version 1 was applied from revision 3. */
export const appliedBuildBody = (over: Json = {}) =>
  buildBody({
    applied: {
      version: 1,
      applied_at: "2026-11-22T10:05:00.000Z",
      draft_revision: 3,
      answers: structuredClone(ANSWERS),
      decision: decisionBody(),
    },
    ...over,
  })

/**
 * A build body as `readPortalBuild` returns it: the same, with the list of
 * what was left out of the stored applied decision (nothing, for these).
 */
export const asRead = <T extends { applied: null | Json }>(build: T) =>
  build.applied ? { ...build, applied: { ...build.applied, dropped: [] as string[] } } : build
