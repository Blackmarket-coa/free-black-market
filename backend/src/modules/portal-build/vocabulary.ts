/**
 * The unified member portal's vocabulary (docs/contracts/unified-portal-v1.md,
 * "Vocabulary"): the survey's answer ids and their labels, the capability ids
 * a build can list, and the states and reasons the storefront's resolver may
 * give them.
 *
 * This file is the canonical list. The storefront's copy
 * (`storefront/src/lib/portal/survey-vocabulary.ts`, plan phase S3) is to be
 * held to it by a parity spec that reads that file, as
 * `playbook/__tests__/hours-framing.unit.spec.ts` reads its storefront twin;
 * that spec cannot exist until the storefront file does.
 *
 * Pure data. Imported by `decide.ts`, `explain.ts` and `answers.ts`, never by
 * the module index, so a spec can load it without a container.
 *
 * Wording rules (owner's answers, docs/UNIFIED_MEMBER_PORTAL_R1_PLAN.md §10):
 * no purchase, upgrade or subscription wording, no XP or levels, and nothing
 * that assumes a group's size or how it decides. `vocabulary.unit.spec.ts`
 * holds every label here to that.
 */

import { RESOURCE_KEYS, type ResourceKey } from "../playbook/recommend-from-resources"
import { UI_FEATURE_KEYS, type UiFeatureKey } from "../../shared/extension-keys"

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

/**
 * The goals that mean "I want to sell". Any of them, main or other, puts the
 * stall in the build and asks the playbook recommender for a suggestion.
 * `organize` and `help_others` are not here: neither says the member sells,
 * and R1 has no organizing or mutual-aid destination to give them (an open
 * question in the contract).
 */
export const SELLING_GOAL_IDS = ["grow_or_make", "offer_services", "trade_goods"] as const satisfies readonly GoalId[]

export const GOAL_LABELS: Record<GoalId, string> = {
  get_needs_met: "Get what I need",
  grow_or_make: "Grow or make things",
  offer_services: "Offer a service",
  trade_goods: "Trade or sell goods",
  organize: "Organize with others",
  help_others: "Help others",
}

/**
 * The thirteen resource keys are the playbook module's (`RESOURCE_KEYS`, the
 * list registration and `POST /vendor/playbook/assign` accept), so a filed
 * application carries exactly what the survey asked. Only the labels are the
 * portal's own: friendlier than the vendor panel's quiz.
 */
export const PORTAL_RESOURCE_KEYS = RESOURCE_KEYS
export type PortalResourceKey = ResourceKey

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

/** How much time the member has. Collected; R1's decision does not read it. */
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
 * Plain-language names for the vendor panel's dashboard feature keys, used
 * when a preview says which tools a stall would start with. The vendor panel
 * calls `hasSubscriptions` "Subscriptions"; it is the tool for offering
 * recurring orders, and is named for that here, without subscription wording.
 */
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

export const PORTAL_FEATURE_KEYS = UI_FEATURE_KEYS

/**
 * Every capability a v1 build or the storefront's resolver may name.
 *
 * - `destination`: an entry in `/user`, listed by a build in the order the
 *   build sets.
 * - `action`: what a destination offers next, chosen by the storefront's
 *   resolver from the live portal context (never stored in a build).
 * - `later`: named by a build because the member's answers point at it, and
 *   always resolved `unavailable` with reason `later` in v1.
 *
 * `acquisition` is `free` (anyone signed in) or `owned` (the store the
 * member's login already acts for). There is no third value: R1 never sells or
 * prompts a purchase (owner's answers), and the type makes that a build error.
 *
 * Deliberately absent: cottage food, nursery, farm, costing, quests, XP and
 * node-operator tools. R1 hides them (plan §5); adding one is a contract
 * change.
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

/** The states the storefront's resolver gives a capability (contract, "Capability states"). */
export const CAPABILITY_STATES = ["available", "needs_step_up", "pending", "suggested", "unavailable"] as const
export type CapabilityState = (typeof CAPABILITY_STATES)[number]

/** Through which credential an `available` capability is reached. */
export const AVAILABLE_VIA = ["publishable_key", "customer", "seller_session", "deep_link"] as const
export type AvailableVia = (typeof AVAILABLE_VIA)[number]

/**
 * Why a capability is `unavailable`. The first five are the plan's (§5);
 * `blocked_by_ledger` is reserved for the hidden tools and no v1 capability
 * resolves to it. `no_password_login` is a login with no email-and-password
 * identity (Blackout MAS), which cannot sign in as a seller. `later` is a
 * `later` capability.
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

/**
 * Words no label or reason may contain: purchase and upgrade prompts,
 * subscription wording, XP and levels (owner's answers), and the social-form
 * assumptions the playbook recommenders' own reasons make ("You said solo and
 * you decide") although the resource survey asks neither (plan §1 item 8).
 */
export const FORBIDDEN_WORDING =
  /subscri|upgrade|premium|free trial|\btrial\b|unlock|purchase|per month|\/mo\b|\bxp\b|experience points|level up|\blevels?\b|karma|\bpoints\b|\bsolo\b|you decide|governance|elected|sociocratic|\bcircles\b|co-?op/i
