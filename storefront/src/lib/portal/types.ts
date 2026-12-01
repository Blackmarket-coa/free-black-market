/**
 * The shapes the unified member portal's routes answer with
 * (docs/contracts/unified-portal-v1.md §3 to §7, and the routes themselves:
 * backend/src/shared/portal-context.ts, backend/src/api/store/portal/_build-body.ts,
 * backend/src/modules/portal-build/{answers,decide,explain}.ts), and the
 * readers that turn an answer's JSON into them.
 *
 * Pure: no fetch, no cookies, no clock.
 *
 * The readers are allowlists. Each builds a new object from the fields this
 * contract names and nothing else, so a field the backend adds later, or one
 * that should never have been sent, does not travel on to a page. They answer
 * `null` for a body that is not this contract's, and the data layer turns
 * that into a failed result: a page never renders from a shape it only
 * hoped for.
 *
 * One thing is read tolerantly: the decision stored with an applied build.
 * It is a snapshot the backend never recomputes, so it can name a kind of
 * stall, a tool or a destination that has since been retired, for as long as
 * the member keeps that build. Reading it strictly would make the member's
 * whole build unreadable, and with it saving, applying and filing. So what
 * it names that this storefront no longer knows is left out, and the paths
 * left out are listed (`applied.dropped`), as the backend does for a stored
 * draft (`draft.dropped`). Everything the storefront SENDS stays strict.
 */

import {
  CAPABILITY_IDS,
  PLAYBOOK_IDS,
  PORTAL_CONTRACT,
  RESOURCE_KEYS,
  UI_FEATURE_KEYS,
  type CapabilityId,
  type GoalId,
  type PlaybookId,
  type ResourceKey,
  type SellingWithId,
  type TimeId,
  type UiFeatureKey,
} from "./survey-vocabulary"

/* ---------------------------------------------------------------------------
 * GET /store/portal/context
 * ------------------------------------------------------------------------- */

export type StoreStatus = "ACTIVE" | "INACTIVE" | "SUSPENDED"
export type MemberRole = "owner" | "admin" | "member"

/** How the login is linked to a store, by the rule both vendor gates apply (SD-144). */
export type PortalStore =
  | { link: "none" }
  | { link: "removed" }
  | { link: "closed" }
  | { link: "unmatched"; message: string }
  | {
      link: "live"
      name: string
      handle: string
      store_status: StoreStatus
      role: MemberRole
      playbook: PlaybookId | null
      /** The tools the store already has. */
      feature_keys: UiFeatureKey[]
    }

export type ApplicationStatus = "pending" | "accepted" | "rejected" | "completed" | "cancelled"

export type PortalApplication = {
  status: ApplicationStatus
  /** ISO 8601. */
  submitted_at: string
}

export type PortalContext = {
  contract: typeof PORTAL_CONTRACT
  /** The login's own email-and-password address; null for a login with none (Blackout MAS). */
  login: { email: string | null }
  store: PortalStore
  /** The login's newest seller application, or null. */
  application: PortalApplication | null
  build: {
    draft_revision: number
    applied_version: number | null
    applied_at: string | null
  }
}

/* ---------------------------------------------------------------------------
 * The build: draft answers, the preview's decision, the applied version
 * ------------------------------------------------------------------------- */

/** The survey's draft answers. Every field is optional: a member can stop anywhere. */
export type PortalAnswers = {
  goals?: { main?: GoalId; others?: GoalId[] }
  resources?: { selected?: ResourceKey[]; unsure?: boolean }
  participation?: { time?: TimeId; selling_with?: SellingWithId }
  stall?: { playbook: PlaybookId; roles?: PlaybookId[] }
  display_name?: string
}

/** Exactly the survey fields `POST /auth/seller/register-request` takes, named as it names them. */
export type PortalFiling = {
  playbook: PlaybookId
  roles: PlaybookId[]
  recommended_playbook: PlaybookId
  resources: ResourceKey[]
}

export type PortalStallDecision = {
  recommended_playbook: PlaybookId
  alternatives: PlaybookId[]
  playbook: PlaybookId
  roles: PlaybookId[]
  overridden: boolean
  /** The tools approval turns on for these roles. */
  feature_keys: UiFeatureKey[]
  /**
   * Null only in a stored applied decision whose filing names something
   * since retired (`applied.dropped` then lists `stall.filing`). A preview's
   * always has one.
   */
  filing: PortalFiling | null
}

export type PortalReason = {
  /** One of `PORTAL_REASON_CODES`; kept as text so a reason this storefront does not know still shows its `text`. */
  code: string
  params: Record<string, string | string[]>
  /** The English default. */
  text: string
}

export type PortalDecision = {
  version: number
  scope: "member"
  selling: boolean
  /** `/user` destinations, in the order the build sets. */
  destinations: CapabilityId[]
  /** Capabilities the answers point at that v1 does not offer yet. */
  later: CapabilityId[]
  /** Null for a build with no selling goal. */
  stall: PortalStallDecision | null
  reasons: PortalReason[]
}

export type PortalBuild = {
  scope: "member"
  draft: {
    /** 0 with no draft yet. `PUT` with this as `base_revision`. */
    revision: number
    answers: PortalAnswers
    /** Field paths of stored answers the vocabulary no longer has. Never values. */
    dropped: string[]
    updated_at: string | null
  }
  /** Computed by the backend from the draft, on every read. */
  preview: {
    /** What apply must be sent back. */
    digest: string
    apply_ready: boolean
    /** Field paths apply still needs, e.g. `goals.main`. */
    missing: string[]
    decision: PortalDecision
  }
  /** The version last applied, as stored then; never recomputed. */
  applied: null | {
    version: number
    applied_at: string | null
    draft_revision: number
    answers: PortalAnswers
    decision: PortalDecision
    /**
     * Paths in the stored decision that named something this storefront no
     * longer has, and were left out: `destinations`, `later`, `stall` (the
     * kind of stall itself is retired, so `decision.stall` is null),
     * `stall.alternatives`, `stall.roles`, `stall.feature_keys`,
     * `stall.filing`. Empty for a build that reads whole. Never values.
     * When it is not empty the member's build is out of date: saving and
     * applying it again gives a current one.
     */
    dropped: string[]
  }
}

/* ---------------------------------------------------------------------------
 * Readers
 * ------------------------------------------------------------------------- */

type Json = Record<string, unknown>

const isRecord = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value)

const text = (value: unknown, max: number): string | null =>
  typeof value === "string" && value.length <= max ? value : null

const texts = (value: unknown, maxItems: number, maxLength = 200): string[] | null =>
  Array.isArray(value) &&
  value.length <= maxItems &&
  value.every((item) => typeof item === "string" && item.length <= maxLength)
    ? [...(value as string[])]
    : null

const whole = (value: unknown): number | null =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null

const oneOf = <T extends string>(allowed: readonly T[], value: unknown): T | null =>
  typeof value === "string" && (allowed as readonly string[]).includes(value) ? (value as T) : null

/** Every item must be one of `allowed`, or the whole list is refused. */
const allOf = <T extends string>(allowed: readonly T[], value: unknown): T[] | null => {
  const items = texts(value, allowed.length)
  return items && items.every((item) => (allowed as readonly string[]).includes(item))
    ? (items as T[])
    : null
}

/** A timestamp as the backend writes it, or null. `undefined` when it is neither. */
const timestampOrNull = (value: unknown): string | null | undefined =>
  value === null ? null : text(value, 64) ?? undefined

const STORE_STATUSES = ["ACTIVE", "INACTIVE", "SUSPENDED"] as const
const MEMBER_ROLES = ["owner", "admin", "member"] as const
const APPLICATION_STATUSES = ["pending", "accepted", "rejected", "completed", "cancelled"] as const

function readStore(value: unknown): PortalStore | null {
  if (!isRecord(value)) return null
  switch (value.link) {
    case "none":
    case "removed":
    case "closed":
      return { link: value.link }
    case "unmatched": {
      const message = text(value.message, 1000)
      return message ? { link: "unmatched", message } : null
    }
    case "live": {
      const name = text(value.name, 500)
      const handle = text(value.handle, 500)
      const store_status = oneOf(STORE_STATUSES, value.store_status)
      const role = oneOf(MEMBER_ROLES, value.role)
      const keys = texts(value.feature_keys, 64)
      if (name === null || handle === null || !store_status || !role || !keys) return null
      if (value.playbook !== null && typeof value.playbook !== "string") return null
      return {
        link: "live",
        name,
        handle,
        store_status,
        role,
        // A playbook or a tool this storefront has no name for is not shown.
        playbook: oneOf(PLAYBOOK_IDS, value.playbook),
        feature_keys: UI_FEATURE_KEYS.filter((key) => keys.includes(key)),
      }
    }
    default:
      // A link kind this contract does not have: nothing is guessed from it.
      return null
  }
}

function readApplication(value: unknown): PortalApplication | null | undefined {
  if (value === null) return null
  if (!isRecord(value)) return undefined
  const status = oneOf(APPLICATION_STATUSES, value.status)
  const submitted_at = text(value.submitted_at, 64)
  return status && submitted_at ? { status, submitted_at } : undefined
}

/** The body of `GET /store/portal/context`, or null when it is not this contract's. */
export function readPortalContext(body: unknown): PortalContext | null {
  if (!isRecord(body) || body.contract !== PORTAL_CONTRACT) return null
  if (!isRecord(body.login) || !isRecord(body.build)) return null

  const rawEmail = body.login.email
  const email = rawEmail === null ? null : text(rawEmail, 320)
  if (rawEmail !== null && !email) return null

  const store = readStore(body.store)
  const application = readApplication(body.application)
  const draft_revision = whole(body.build.draft_revision)
  const rawApplied = body.build.applied_version
  const applied_version = rawApplied === null ? null : whole(rawApplied)
  const applied_at = timestampOrNull(body.build.applied_at)
  if (
    !store ||
    application === undefined ||
    draft_revision === null ||
    (rawApplied !== null && applied_version === null) ||
    applied_at === undefined
  ) {
    return null
  }

  return {
    contract: PORTAL_CONTRACT,
    login: { email },
    store,
    application,
    build: { draft_revision, applied_version, applied_at },
  }
}

/**
 * Draft answers, copied field by field: only the fields the contract names
 * (§6), each only when it is of the right kind. Used both ways: on what the
 * backend answers, and on what a page hands the data layer to save, so that
 * nothing but these fields can be sent.
 *
 * Shapes only. Whether an id is in the vocabulary is the backend's check
 * (it refuses with a 400), and an id this copy of the vocabulary does not
 * have yet is kept rather than silently lost on the next save.
 */
export function pickPortalAnswers(input: unknown): PortalAnswers {
  const out: PortalAnswers = {}
  if (!isRecord(input)) return out

  if (isRecord(input.goals)) {
    const goals: NonNullable<PortalAnswers["goals"]> = {}
    const main = text(input.goals.main, 100)
    const others = texts(input.goals.others, 32, 100)
    if (main) goals.main = main as GoalId
    if (others) goals.others = others as GoalId[]
    out.goals = goals
  }
  if (isRecord(input.resources)) {
    const resources: NonNullable<PortalAnswers["resources"]> = {}
    const selected = texts(input.resources.selected, 64, 100)
    if (selected) resources.selected = selected as ResourceKey[]
    if (typeof input.resources.unsure === "boolean") resources.unsure = input.resources.unsure
    out.resources = resources
  }
  if (isRecord(input.participation)) {
    const participation: NonNullable<PortalAnswers["participation"]> = {}
    const time = text(input.participation.time, 100)
    const sellingWith = text(input.participation.selling_with, 100)
    if (time) participation.time = time as TimeId
    if (sellingWith) participation.selling_with = sellingWith as SellingWithId
    out.participation = participation
  }
  if (isRecord(input.stall)) {
    const playbook = text(input.stall.playbook, 100)
    const roles = texts(input.stall.roles, 32, 100)
    // The schema requires the playbook when `stall` is there at all.
    if (playbook) {
      out.stall = { playbook: playbook as PlaybookId, ...(roles ? { roles: roles as PlaybookId[] } : {}) }
    }
  }
  const displayName = text(input.display_name, 400)
  if (displayName !== null) out.display_name = displayName

  return out
}

/**
 * The four fields a seller application takes from a build, or null unless
 * every value is one this storefront's vocabulary has. Strict, unlike the
 * answers: this object is forwarded into an application an organizer reads.
 */
export function readPortalFiling(value: unknown): PortalFiling | null {
  if (!isRecord(value)) return null
  const playbook = oneOf(PLAYBOOK_IDS, value.playbook)
  const roles = allOf(PLAYBOOK_IDS, value.roles)
  const recommended_playbook = oneOf(PLAYBOOK_IDS, value.recommended_playbook)
  const resources = allOf(RESOURCE_KEYS, value.resources)
  if (!playbook || !roles || !recommended_playbook || !resources) return null
  return { playbook, roles, recommended_playbook, resources }
}

/** A list of ids with the ones this storefront does not know left out, and whether any were. */
const knownOf = <T extends string>(
  allowed: readonly T[],
  value: unknown
): { kept: T[]; lost: boolean } | null => {
  const items = texts(value, 64)
  if (!items) return null
  const kept = items.filter((item): item is T => (allowed as readonly string[]).includes(item))
  return { kept, lost: kept.length !== items.length }
}

/**
 * A decision's stall. Strict for a preview, which the backend computed just
 * now from its current vocabulary: anything unknown there means this is not
 * the contract this storefront was built for. Tolerant for a stored one
 * (`dropped` given): see the note at the top of this file.
 *
 * `undefined` means the value is not a stall at all (a wrong type, a missing
 * field), in either mode. `null` means a stored stall whose kind is retired.
 */
function readStallDecision(value: unknown, dropped?: string[]): PortalStallDecision | null | undefined {
  if (!isRecord(value)) return undefined
  if (
    typeof value.recommended_playbook !== "string" ||
    typeof value.playbook !== "string" ||
    typeof value.overridden !== "boolean"
  ) {
    return undefined
  }
  const recommended_playbook = oneOf(PLAYBOOK_IDS, value.recommended_playbook)
  const playbook = oneOf(PLAYBOOK_IDS, value.playbook)
  const alternatives = knownOf(PLAYBOOK_IDS, value.alternatives)
  const roles = knownOf(PLAYBOOK_IDS, value.roles)
  const feature_keys = knownOf(UI_FEATURE_KEYS, value.feature_keys)
  const filing = readPortalFiling(value.filing)
  if (!alternatives || !roles || !feature_keys) return undefined

  if (!dropped) {
    const whole =
      recommended_playbook && playbook && filing && !alternatives.lost && !roles.lost && !feature_keys.lost
    return whole
      ? {
          recommended_playbook,
          alternatives: alternatives.kept,
          playbook,
          roles: roles.kept,
          overridden: value.overridden,
          feature_keys: feature_keys.kept,
          filing,
        }
      : undefined
  }

  // Stored. A stall of a kind that no longer exists cannot be shown as one.
  if (!recommended_playbook || !playbook) {
    dropped.push("stall")
    return null
  }
  if (alternatives.lost) dropped.push("stall.alternatives")
  if (roles.lost) dropped.push("stall.roles")
  if (feature_keys.lost) dropped.push("stall.feature_keys")
  if (!filing) dropped.push("stall.filing")
  return {
    recommended_playbook,
    alternatives: alternatives.kept,
    playbook,
    roles: roles.kept,
    overridden: value.overridden,
    feature_keys: feature_keys.kept,
    filing,
  }
}

function readReasons(value: unknown): PortalReason[] | null {
  if (!Array.isArray(value) || value.length > 32) return null
  const reasons: PortalReason[] = []
  for (const item of value) {
    if (!isRecord(item)) return null
    const code = text(item.code, 100)
    const body = text(item.text, 2000)
    if (!code || body === null || !isRecord(item.params)) return null
    const params: PortalReason["params"] = {}
    for (const [key, param] of Object.entries(item.params)) {
      const single = text(param, 500)
      const many = texts(param, 64)
      if (single !== null) params[key] = single
      else if (many) params[key] = many
      else return null
    }
    reasons.push({ code, params, text: body })
  }
  return reasons
}

/**
 * Capability ids in the order the build lists them, once each, without the
 * ones this contract does not have. With `dropped` (a stored decision), a
 * list that lost one is recorded under `path`.
 */
const knownCapabilities = (value: unknown, path: string, dropped?: string[]): CapabilityId[] | null => {
  const ids = texts(value, 64)
  if (!ids) return null
  const kept = CAPABILITY_IDS.filter((id) => ids.includes(id)).sort((a, b) => ids.indexOf(a) - ids.indexOf(b))
  if (dropped && ids.some((id) => !(CAPABILITY_IDS as readonly string[]).includes(id))) dropped.push(path)
  return kept
}

/** A decision: a preview's read strictly, a stored one (`dropped` given) tolerantly. */
function readDecision(value: unknown, dropped?: string[]): PortalDecision | null {
  if (!isRecord(value)) return null
  const version = whole(value.version)
  const destinations = knownCapabilities(value.destinations, "destinations", dropped)
  const later = knownCapabilities(value.later, "later", dropped)
  const reasons = readReasons(value.reasons)
  const stall = value.stall === null ? null : readStallDecision(value.stall, dropped)
  if (
    version === null ||
    value.scope !== "member" ||
    typeof value.selling !== "boolean" ||
    !destinations ||
    !later ||
    !reasons ||
    stall === undefined
  ) {
    return null
  }
  return { version, scope: "member", selling: value.selling, destinations, later, stall, reasons }
}

/**
 * The `build` object the build routes answer with (`{ build }` on GET and
 * PUT, beside `applied` on apply), or null when it is not this contract's.
 */
export function readPortalBuild(value: unknown): PortalBuild | null {
  if (!isRecord(value) || value.scope !== "member") return null
  const { draft, preview, applied } = value
  if (!isRecord(draft) || !isRecord(preview)) return null

  const revision = whole(draft.revision)
  const dropped = texts(draft.dropped, 64)
  const updated_at = timestampOrNull(draft.updated_at)
  const digest = text(preview.digest, 64)
  const missing = texts(preview.missing, 64)
  const decision = readDecision(preview.decision)
  if (
    revision === null ||
    !isRecord(draft.answers) ||
    !dropped ||
    updated_at === undefined ||
    !digest ||
    !/^[0-9a-f]{64}$/.test(digest) ||
    typeof preview.apply_ready !== "boolean" ||
    !missing ||
    !decision
  ) {
    return null
  }

  let appliedVersion: PortalBuild["applied"] = null
  if (applied !== null) {
    if (!isRecord(applied)) return null
    const version = whole(applied.version)
    const applied_at = timestampOrNull(applied.applied_at)
    const draft_revision = whole(applied.draft_revision)
    const dropped: string[] = []
    const appliedDecision = readDecision(applied.decision, dropped)
    if (
      version === null ||
      applied_at === undefined ||
      draft_revision === null ||
      !isRecord(applied.answers) ||
      !appliedDecision
    ) {
      return null
    }
    appliedVersion = {
      version,
      applied_at,
      draft_revision,
      answers: pickPortalAnswers(applied.answers),
      decision: appliedDecision,
      dropped,
    }
  }

  return {
    scope: "member",
    draft: { revision, answers: pickPortalAnswers(draft.answers), dropped, updated_at },
    preview: { digest, apply_ready: preview.apply_ready, missing, decision },
    applied: appliedVersion,
  }
}
