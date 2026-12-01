/**
 * The unified member portal's vocabulary, as the storefront holds it
 * (docs/contracts/unified-portal-v1.md §6, §9).
 *
 * A COPY. The canonical lists are the backend's:
 *
 *   backend/src/modules/portal-build/vocabulary.ts   goals, time, selling-with,
 *                                                    labels, capabilities,
 *                                                    states, reasons, wording
 *   backend/src/modules/playbook/recommend-from-resources.ts   RESOURCE_KEYS
 *   backend/src/modules/playbook/recipes/                      playbook ids and names
 *   backend/src/shared/extension-keys.ts                       UI_FEATURE_KEYS
 *   backend/src/modules/portal-build/explain.ts                PORTAL_REASON_CODES
 *   backend/src/modules/portal-build/answers.ts                DISPLAY_NAME_MAX
 *
 * `__tests__/survey-vocabulary.test.ts` reads those files and fails when this
 * copy differs from them, so change the backend first and this to match. The
 * storefront cannot import them: it is its own workspace and its image is
 * built from `storefront/` alone.
 *
 * Pure data. No decision is made here: which playbook a member's answers
 * suggest, and which tools it starts with, come back from the backend in the
 * build's preview (plan §4: "no third copy of the recommender").
 *
 * The labels are English defaults; a page may translate them. None may use
 * purchase, upgrade or subscription wording, XP or levels (owner's answers),
 * and `FORBIDDEN_WORDING` is what holds them to that.
 */

export const PORTAL_CONTRACT = "unified-portal-v1"

/** What the member came to do. One main goal, optional others. */
export const GOAL_IDS = [
  "get_needs_met",
  "grow_or_make",
  "offer_services",
  "trade_goods",
  "organize",
  "help_others",
] as const
export type GoalId = (typeof GOAL_IDS)[number]

/** The goals that mean "I want to sell": any of them puts the stall in the build. */
export const SELLING_GOAL_IDS = ["grow_or_make", "offer_services", "trade_goods"] as const satisfies readonly GoalId[]

export const GOAL_LABELS: Record<GoalId, string> = {
  get_needs_met: "Get what I need",
  grow_or_make: "Grow or make things",
  offer_services: "Offer a service",
  trade_goods: "Trade or sell goods",
  organize: "Organize with others",
  help_others: "Help others",
}

/** The thirteen resource keys registration and `POST /vendor/playbook/assign` accept. */
export const RESOURCE_KEYS = [
  "land",
  "time",
  "transportation",
  "materials_skills",
  "equipment",
  "audience",
  "network",
  "organization",
  "manufacturing",
  "marketing",
  "goods",
  "creativity",
  "capital",
] as const
export type ResourceKey = (typeof RESOURCE_KEYS)[number]

export const RESOURCE_LABELS: Record<ResourceKey, string> = {
  land: "Kitchen, land or growing space",
  time: "Time to give",
  transportation: "A vehicle or a way to move things",
  materials_skills: "Materials or a skill",
  equipment: "Tools or equipment",
  audience: "People who follow your work",
  network: "Connections in your community",
  organization: "A group or organization behind you",
  manufacturing: "A way to make things in quantity",
  marketing: "A way to get the word out",
  goods: "Goods to sell or trade",
  creativity: "Creative work",
  capital: "Money to put into your work",
}

/** How much time the member has. Collected; the v1 decision does not read it. */
export const TIME_IDS = ["little", "some", "lots", "unsure"] as const
export type TimeId = (typeof TIME_IDS)[number]

export const TIME_LABELS: Record<TimeId, string> = {
  little: "A little",
  some: "Some",
  lots: "A lot",
  unsure: "Not sure yet",
}

/** Asked only when a selling goal is chosen. */
export const SELLING_WITH_IDS = ["solo", "with_others"] as const
export type SellingWithId = (typeof SELLING_WITH_IDS)[number]

export const SELLING_WITH_LABELS: Record<SellingWithId, string> = {
  solo: "On my own",
  with_others: "With other people",
}

/**
 * The eleven kinds of stall. Not `PlaybookSignature`'s list
 * (components/atoms/PlaybookSignature/signatures.ts), which has ten and no
 * `creator`.
 */
export const PLAYBOOK_IDS = [
  "stall",
  "atelier",
  "grove",
  "workshop",
  "commons",
  "cycle",
  "kitchen",
  "harvest",
  "hub",
  "service",
  "creator",
] as const
export type PlaybookId = (typeof PLAYBOOK_IDS)[number]

/** Each recipe's `display_name`. */
export const PLAYBOOK_LABELS: Record<PlaybookId, string> = {
  stall: "Stall",
  atelier: "Atelier",
  grove: "Grove",
  workshop: "Workshop",
  commons: "Commons",
  cycle: "Cycle",
  kitchen: "Kitchen",
  harvest: "Harvest",
  hub: "Hub",
  service: "Service",
  creator: "Creator",
}

/** The vendor panel's dashboard feature keys: the tools a stall has. */
export const UI_FEATURE_KEYS = [
  "hasProducts",
  "hasInventory",
  "hasSeasons",
  "hasVolunteers",
  "hasMenu",
  "hasDeliveryZones",
  "hasDonations",
  "hasSubscriptions",
  "hasSupport",
  "hasHarvests",
  "hasPlots",
  "hasRequests",
  "hasFarm",
  "hasShows",
] as const
export type UiFeatureKey = (typeof UI_FEATURE_KEYS)[number]

/** `hasSubscriptions` is the tool for recurring orders, and is named for that. */
export const FEATURE_LABELS: Record<UiFeatureKey, string> = {
  hasProducts: "Product listings",
  hasInventory: "Stock tracking",
  hasSeasons: "Seasons",
  hasVolunteers: "Volunteer sign-ups",
  hasMenu: "Menus",
  hasDeliveryZones: "Delivery areas",
  hasDonations: "Donations",
  hasSubscriptions: "Recurring orders",
  hasSupport: "Customer support",
  hasHarvests: "Harvest records",
  hasPlots: "Garden plots",
  hasRequests: "Incoming requests",
  hasFarm: "Farm profile",
  hasShows: "Events and shows",
}

/**
 * Every capability a v1 build or the resolver may name.
 *
 * - `destination`: an entry in `/user`, listed by a build in the order it sets.
 * - `action`: what a destination offers next, chosen by the resolver from the
 *   live portal context.
 * - `later`: named by a build because the answers point at it; always
 *   `unavailable` with reason `later` in v1.
 *
 * `acquisition` is `free` (anyone signed in) or `owned` (the store the login
 * already acts for). There is no third value, so a capability that would
 * have to be bought cannot be written down here.
 */
export const CAPABILITY_IDS = [
  "market.browse",
  "exchanges.buying",
  "messages",
  "wishlist",
  "build",
  "stall.status",
  "stall.apply",
  "stall.application",
  "stall.open_tools",
  "stall.orders",
  "stall.listings",
  "deliveries.carry",
] as const
export type CapabilityId = (typeof CAPABILITY_IDS)[number]

export type CapabilityKind = "destination" | "action" | "later"
export type CapabilityAcquisition = "free" | "owned"

export type CapabilityDefinition = {
  kind: CapabilityKind
  acquisition: CapabilityAcquisition
  /** For an action: the destination that offers it. */
  of?: CapabilityId
  label: string
}

export const CAPABILITIES: Record<CapabilityId, CapabilityDefinition> = {
  "market.browse": { kind: "destination", acquisition: "free", label: "Market" },
  "exchanges.buying": { kind: "destination", acquisition: "free", label: "Buying and your orders" },
  messages: { kind: "destination", acquisition: "free", label: "Messages" },
  wishlist: { kind: "destination", acquisition: "free", label: "Wishlist" },
  build: { kind: "destination", acquisition: "free", label: "Your build" },
  "stall.status": { kind: "destination", acquisition: "free", label: "Your stall" },
  "stall.apply": { kind: "action", acquisition: "free", of: "stall.status", label: "Open your stall" },
  "stall.application": { kind: "action", acquisition: "free", of: "stall.status", label: "Your stall application" },
  "stall.open_tools": { kind: "action", acquisition: "owned", of: "stall.status", label: "Open stall tools" },
  "stall.orders": { kind: "action", acquisition: "owned", of: "stall.status", label: "Orders to fulfil" },
  "stall.listings": { kind: "action", acquisition: "owned", of: "stall.status", label: "Listings and settings" },
  "deliveries.carry": { kind: "later", acquisition: "free", label: "Carry deliveries" },
}

/** The states the resolver gives a capability. */
export const CAPABILITY_STATES = ["available", "needs_step_up", "pending", "suggested", "unavailable"] as const
export type CapabilityState = (typeof CAPABILITY_STATES)[number]

/** Through which credential an `available` capability is reached. */
export const AVAILABLE_VIA = ["publishable_key", "customer", "seller_session", "deep_link"] as const
export type AvailableVia = (typeof AVAILABLE_VIA)[number]

/**
 * Why a capability is `unavailable`. `blocked_by_ledger` is reserved: no v1
 * capability resolves to it.
 */
export const UNAVAILABLE_REASONS = [
  "flag_off",
  "not_linked",
  "store_suspended",
  "needs_support",
  "blocked_by_ledger",
  "no_password_login",
  "later",
] as const
export type UnavailableReason = (typeof UNAVAILABLE_REASONS)[number]

/** The reasons a preview gives, in the order it gives them. */
export const PORTAL_REASON_CODES = [
  "no_answers",
  "main_goal",
  "selling_goal",
  "buyer_only",
  "resources_none",
  "resources_unsure",
  "resources_match",
  "chosen_playbook",
  "starting_tools",
  "selling_with_others",
  "deliveries_later",
] as const
export type PortalReasonCode = (typeof PORTAL_REASON_CODES)[number]

/** Longest display name, in characters after trimming. */
export const DISPLAY_NAME_MAX = 40

/**
 * Words no label or reason may contain: purchase and upgrade prompts,
 * subscription wording, XP and levels (owner's answers), and assumptions
 * about a group's size or how it decides.
 */
export const FORBIDDEN_WORDING =
  /subscri|upgrade|premium|free trial|\btrial\b|unlock|purchase|per month|\/mo\b|\bxp\b|experience points|level up|\blevels?\b|karma|\bpoints\b|\bsolo\b|you decide|governance|elected|sociocratic|\bcircles\b|co-?op/i
