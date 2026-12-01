/**
 * Survey answers → the member's starting build (contract, "The decision").
 *
 * Pure and deterministic: the same canonical answers always give the same
 * decision, byte for byte, and `decisionDigest` of it is what a preview shows
 * and apply checks. Nothing here reads the database, the clock, the store the
 * login acts for or any flag: a build is a function of what the member said.
 * Whether each capability can be used right now (a live store, a seller
 * session, a flag) is the storefront resolver's job, from the portal context.
 *
 * Reuse, not a third recommender (plan §4): the stall suggestion is
 * `recommendPlaybookFromResources` exactly as registration and the vendor
 * panel's quiz use it, and the starting tools are `unionFeatureKeys` of the
 * chosen roles, exactly what approval writes for a seller with several roles
 * (`shared/seller-approval-service.ts` `playbookAssignmentFor`). Both are
 * imported from their files, not the playbook module index, which would pull
 * in the module's service.
 */

import { createHash } from "crypto"
import { recommendPlaybookFromResources } from "../playbook/recommend-from-resources"
import { unionFeatureKeys } from "../playbook/features"
import type { PlaybookId } from "../playbook/recipes/types"
import type { UiFeatureKey } from "../../shared/extension-keys"
import type { PortalAnswers } from "./answers"
import { explain, type PortalReason } from "./explain"
import {
  PORTAL_FEATURE_KEYS,
  SELLING_GOAL_IDS,
  type CapabilityId,
  type GoalId,
  type PortalResourceKey,
} from "./vocabulary"

/** Bumped when the decision's shape changes; stored inside every decision. */
export const PORTAL_DECISION_VERSION = 1

/**
 * The fields `POST /auth/seller/register-request` takes from a build
 * (`api/vendor/register/validators.ts`), named as it names them, so the
 * storefront forwards this object unchanged and nothing is asked twice. Goals,
 * participation and the display name never leave the portal.
 */
export type PortalFiling = {
  playbook: PlaybookId
  roles: PlaybookId[]
  recommended_playbook: PlaybookId
  resources: PortalResourceKey[]
}

export type PortalStallDecision = {
  /** `recommendPlaybookFromResources(selected).playbook`, unchanged. */
  recommended_playbook: PlaybookId
  /** Its next three, as it ranks them. */
  alternatives: PlaybookId[]
  /** The member's choice (`answers.stall.playbook`) or the recommendation. */
  playbook: PlaybookId
  /** `playbook` first, then any other chosen roles in playbook-id order. */
  roles: PlaybookId[]
  /** True when the member chose a playbook other than the recommendation. */
  overridden: boolean
  /** `unionFeatureKeys(roles)`, in the vendor panel's feature-key order. */
  feature_keys: UiFeatureKey[]
  filing: PortalFiling
}

export type PortalDecision = {
  version: typeof PORTAL_DECISION_VERSION
  /** v1 builds belong to one member (one per customer). */
  scope: "member"
  /** Whether any goal, main or other, is a selling goal. */
  selling: boolean
  /** `/user` destinations, in the order the build sets. */
  destinations: CapabilityId[]
  /** Capabilities the answers point at that v1 does not offer yet. */
  later: CapabilityId[]
  /** Null for a build with no selling goal. */
  stall: PortalStallDecision | null
  /** Plain-language reasons, from `explain`. */
  reasons: PortalReason[]
}

/** Everything but the reasons: what `explain` reads. */
export type PortalDecisionCore = Omit<PortalDecision, "reasons">

const SELLING = new Set<GoalId>(SELLING_GOAL_IDS)

const goalsOf = (answers: PortalAnswers): GoalId[] => [
  ...(answers.goals?.main ? [answers.goals.main] : []),
  ...(answers.goals?.others ?? []),
]

function stallDecision(answers: PortalAnswers): PortalStallDecision {
  const resources = answers.resources?.selected ?? []
  const recommendation = recommendPlaybookFromResources(resources)
  const playbook = answers.stall?.playbook ?? recommendation.playbook
  // Canonical answers hold roles in playbook-id order already, so the primary
  // goes first and the rest keep that order.
  const roles = [playbook, ...(answers.stall?.roles ?? []).filter((r) => r !== playbook)]
  const union = new Set(unionFeatureKeys(roles))
  const feature_keys = PORTAL_FEATURE_KEYS.filter((key) => union.has(key))
  return {
    recommended_playbook: recommendation.playbook,
    alternatives: recommendation.alternatives,
    playbook,
    roles,
    overridden: playbook !== recommendation.playbook,
    feature_keys,
    filing: {
      playbook,
      roles,
      recommended_playbook: recommendation.playbook,
      resources: [...resources],
    },
  }
}

/**
 * The destinations, in order. Everyone gets the market, buying and orders,
 * messages, the wishlist and the build itself. A selling build adds the stall:
 * first when the main goal is a selling goal, after buying when selling is
 * only one of the other goals.
 */
function destinationsFor(answers: PortalAnswers, selling: boolean): CapabilityId[] {
  const core: CapabilityId[] = ["market.browse", "exchanges.buying", "messages", "wishlist", "build"]
  if (!selling) return core
  const main = answers.goals?.main
  if (main && SELLING.has(main)) return ["stall.status", ...core]
  return ["market.browse", "exchanges.buying", "stall.status", "messages", "wishlist", "build"]
}

/**
 * Decide the build for canonical answers: what `parsePortalAnswers` returns.
 * It relies on their canonical order (resources and roles in vocabulary
 * order) for a byte-identical result, so every caller parses first, stored
 * answers included (`service.ts` re-parses the draft before it decides).
 */
export function decide(answers: PortalAnswers): PortalDecision {
  const selling = goalsOf(answers).some((goal) => SELLING.has(goal))
  const core: PortalDecisionCore = {
    version: PORTAL_DECISION_VERSION,
    scope: "member",
    selling,
    destinations: destinationsFor(answers, selling),
    // A transportation answer names delivery carrying as later. Nothing is
    // enrolled or sent: the opt-in stays in the vendor panel's Settings.
    later: (answers.resources?.selected ?? []).includes("transportation") ? ["deliveries.carry"] : [],
    stall: selling ? stallDecision(answers) : null,
  }
  return { ...core, reasons: explain(answers, core) }
}

/** JSON with object keys sorted, so equal values serialise identically. */
export function canonicalJson(value: unknown): string {
  const sort = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(sort)
    if (v && typeof v === "object") {
      return Object.fromEntries(
        Object.keys(v as Record<string, unknown>)
          .sort()
          .map((k) => [k, sort((v as Record<string, unknown>)[k])])
      )
    }
    return v
  }
  return JSON.stringify(sort(value))
}

const sha256Hex = (text: string): string => createHash("sha256").update(text).digest("hex")

/**
 * The preview digest: SHA-256 of the decision's canonical JSON, lowercase
 * hex. The storefront sends back the digest of the preview it showed, and
 * apply refuses one that is not the digest of the decision it recomputes.
 */
export function decisionDigest(decision: PortalDecision): string {
  return sha256Hex(canonicalJson(decision))
}

/**
 * An apply request's fingerprint (ADR-0002): SHA-256 of the canonical JSON of
 * the fields that make it distinct. The same idempotency key with the same
 * fingerprint replays; with another it is refused.
 */
export function applyFingerprint(request: { revision: number; preview_digest: string }): string {
  return sha256Hex(canonicalJson({ preview_digest: request.preview_digest, revision: request.revision }))
}
