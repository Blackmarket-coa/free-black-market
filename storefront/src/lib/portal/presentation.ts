/**
 * What the portal's pages say and link to, for each capability, state and
 * reason (docs/contracts/unified-portal-v1.md §9). Pure: no fetch, no
 * cookies, no clock.
 *
 * Nothing here decides a capability. The resolver (capabilities.ts) does
 * that; this only turns its answer into words and a place to go.
 *
 * No sentence here may prompt a purchase or an upgrade, or mention XP or
 * levels (owner's answers). `FORBIDDEN_WORDING` holds every one of them to
 * that in presentation.test.ts.
 */

import { BUYER_DESTINATIONS } from "./capabilities"
import {
  CAPABILITIES,
  FEATURE_LABELS,
  GOAL_LABELS,
  PLAYBOOK_LABELS,
  RESOURCE_LABELS,
  type CapabilityId,
  type PlaybookId,
  type UiFeatureKey,
  type UnavailableReason,
} from "./survey-vocabulary"
import type { PortalDecision } from "./types"

/** The `/user` destinations a page can link to, and where each goes. */
export const DESTINATION_HREFS = {
  "market.browse": "/categories",
  "exchanges.buying": "/user/orders",
  messages: "/user/messages",
  wishlist: "/user/wishlist",
  build: "/user/build",
  "stall.status": "/user/stall",
} as const satisfies Partial<Record<CapabilityId, string>>

export type DestinationId = keyof typeof DESTINATION_HREFS

export const isDestinationId = (id: CapabilityId): id is DestinationId => id in DESTINATION_HREFS

/** The in-app seller inbox, reached with the seller session (`stall.orders`). */
export const SELLER_INBOX_HREF = "/vendor/orders"

/** One line under each destination's name, saying what it is for. */
export const DESTINATION_BLURBS: Record<DestinationId, string> = {
  "market.browse": "Browse what local sellers and neighbours have.",
  "exchanges.buying": "What you have bought, and where it is.",
  messages: "Your conversations with sellers.",
  wishlist: "Things you saved to come back to.",
  build: "The answers your portal is built from.",
  "stall.status": "Selling here, and how your stall stands.",
}

/**
 * Why something is not available, in words a member can act on. Each says
 * what is true, not what to buy.
 */
export const UNAVAILABLE_SENTENCES: Record<UnavailableReason, string> = {
  flag_off: "This isn't switched on yet.",
  not_linked: "This account doesn't have a stall.",
  store_suspended:
    "Your stall isn't active right now, so its tools are closed. Contact support to find out why and what happens next.",
  needs_support:
    "Something about this account's stall needs a person to look at it. Contact support and we'll sort it out.",
  blocked_by_ledger: "This isn't available yet.",
  no_password_login:
    "Stall tools need a sign-in with an email and a password, and this account signs in another way. Contact support to add one.",
  later: "Coming later. Nothing is set up for it now.",
}

/**
 * What a list of retired paths in a STORED applied decision means
 * (`build.applied.dropped`, lib/portal/types.ts). Never values: only which
 * part of the build was left out.
 */
const APPLIED_DROPPED_PARTS: Record<string, string> = Object.fromEntries([
  ["destinations", "some places your portal listed"],
  ["later", "something your build had for later"],
  ["stall", "the kind of stall you chose"],
  ["stall.alternatives", "some of the other kinds of stall suggested to you"],
  ["stall.roles", "some of your stall's roles"],
  ["stall.feature_keys", "some of your stall's starting tools"],
  ["stall.filing", "what your stall application would carry"],
])

/** What a list of retired answers in the DRAFT means (`build.draft.dropped`, the backend's paths). */
const DRAFT_DROPPED_PARTS: Record<string, string> = {
  goals: "your direction",
  "goals.main": "your main goal",
  "goals.others": "some of your other goals",
  resources: "your resources",
  "resources.selected": "some of the resources you chose",
  participation: "how you'll take part",
  "participation.time": "how much time you have",
  "participation.selling_with": "who you'll sell with",
  stall: "the kind of stall you chose",
  "stall.playbook": "the kind of stall you chose",
  "stall.roles": "some of your stall's roles",
  display_name: "your name for the market",
}

const listOf = (parts: string[]): string =>
  parts.length <= 1 ? (parts[0] ?? "") : `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`

const partsOf = (paths: readonly string[], names: Record<string, string>, otherwise: string): string[] => {
  const parts: string[] = []
  for (const path of paths) {
    const part = names[path] ?? otherwise
    if (!parts.includes(part)) parts.push(part)
  }
  return parts
}

/**
 * The sentence for an applied build that names things this storefront no
 * longer offers, or null when it reads whole. Says what was left out and
 * why, and what to do: apply the build again.
 */
export function appliedDroppedSentence(dropped: readonly string[]): string | null {
  if (dropped.length === 0) return null
  const parts = partsOf(dropped, APPLIED_DROPPED_PARTS, "something it named")
  return `Part of your build is no longer offered, so it was left out: ${listOf(parts)}. Open your build and accept it again to bring it up to date.`
}

/** The sentence for a draft whose saved answers lost something the vocabulary no longer has, or null. */
export function draftDroppedSentence(dropped: readonly string[]): string | null {
  if (dropped.length === 0) return null
  const parts = partsOf(dropped, DRAFT_DROPPED_PARTS, "one of your answers")
  return `Some of your saved answers no longer apply and were left out: ${listOf(parts)}. Check this step and save again.`
}

/**
 * How long a member is asked to wait after a 429, in words. Rounded up, so
 * a member who waits as long as it says is not refused again.
 */
export function waitSentence(seconds: number | undefined): string {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) {
    return "Wait a minute, then try again."
  }
  if (seconds < 90) {
    const whole = Math.ceil(seconds)
    return `You can try again in about ${whole} second${whole === 1 ? "" : "s"}.`
  }
  const minutes = Math.ceil(seconds / 60)
  return `You can try again in about ${minutes} minute${minutes === 1 ? "" : "s"}.`
}

/**
 * The destinations `/user` can still list when the portal's context could
 * not be read: the ones the resolver gives `available` whatever the context
 * says (contract §9, rows 2 and 3), in the applied build's order, or the
 * buyer build's. `stall.status` is left out: nothing about the stall can be
 * said without the context. Buying, orders, messages and settings never wait
 * on it.
 */
export function destinationsWithoutContext(
  applied: Pick<PortalDecision, "destinations"> | null
): DestinationId[] {
  const fromBuild = (applied?.destinations ?? []).filter(
    (id, index, all): id is DestinationId =>
      isDestinationId(id) && id !== "stall.status" && all.indexOf(id) === index
  )
  // Every buyer destination is listed, in the build's order where it set one.
  const listed: DestinationId[] = [...fromBuild]
  for (const id of BUYER_DESTINATIONS) if (!listed.includes(id)) listed.push(id)
  return listed
}

const DAY = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeZone: "UTC" })

/**
 * A backend timestamp as a day ("Nov 20, 2026"), or null when there is none
 * or it is not a date. In UTC, so the server's render and the browser's
 * agree whatever either's time zone.
 */
export function formatDay(iso: string | null | undefined): string | null {
  if (!iso) return null
  const time = Date.parse(iso)
  return Number.isNaN(time) ? null : DAY.format(time)
}

/** A capability's name, as the vocabulary has it. */
export const capabilityLabel = (id: CapabilityId): string => CAPABILITIES[id].label

export const playbookLabel = (id: PlaybookId): string => PLAYBOOK_LABELS[id]

export const featureLabels = (keys: readonly UiFeatureKey[]): string[] => keys.map((key) => FEATURE_LABELS[key])

export { GOAL_LABELS, RESOURCE_LABELS }

/** The survey step a path that apply still needs (`draft_incomplete`'s `missing`) is answered on. */
export const MISSING_STEP: Record<string, { step: "direction"; sentence: string }> = {
  "goals.main": { step: "direction", sentence: "Your direction: choose your main goal." },
}

/** What a missing path means, for one the storefront does not know yet. */
export const missingSentence = (path: string): string =>
  MISSING_STEP[path]?.sentence ?? "One of your answers still needs to be given."
