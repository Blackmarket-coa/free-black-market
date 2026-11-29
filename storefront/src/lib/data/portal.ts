"use server"

import { randomUUID } from "crypto"

import { phase1ModuleFlags } from "../feature-flags"
import { readTokenClaims, type TokenClaims } from "../helpers/seller-token"
import { logger } from "../logger"
import {
  resolvePortal,
  type ResolvedPortal,
  type SellerSessionState,
} from "../portal/capabilities"
import type { UnavailableReason } from "../portal/survey-vocabulary"
import {
  pickPortalAnswers,
  readPortalBuild,
  readPortalContext,
  type PortalAnswers,
  type PortalBuild,
  type PortalContext,
} from "../portal/types"
import { backendRequest, type BackendAnswer } from "./backend-request"
import { getAuthToken, removeAuthToken, removePortalSince } from "./cookies"
import { signInSellerForLogin } from "./seller-sign-in"
import { retrieveSellerSessionState } from "./session"
import { sellerStepUp } from "./vendor-auth"

/**
 * The unified member portal's data layer
 * (docs/contracts/unified-portal-v1.md; plan phase S2).
 *
 * Every function here answers `{ ok: true, ... }` or `{ ok: false, reason,
 * message }` and never throws for something the backend said: a page renders
 * from the reason. `message` is always this module's own sentence, safe to
 * show, except where the contract asks for the backend's own words (a refused
 * stall application), and those are passed through a filter. No result, and
 * no log line, carries a token, a password, a request body or a response
 * body.
 *
 * Behind two flags that both fail closed. With the storefront's
 * `unifiedPortal` off, every function answers `feature_disabled` before it
 * reads a cookie or calls anything. With the API's flag off, the routes
 * answer 404 `feature_disabled` and so does this. Either way the page shows
 * today's `/user`.
 *
 * ONE REQUEST, ONE BEARER. The portal's three routes are called with the
 * customer token, read from `_medusa_jwt`, and nothing else. This module
 * imports no accessor for the seller cookie at all
 * (`__tests__/portal.test.ts` holds it to that). The two seller flows ask for
 * the member's password again and get a seller token from the backend for
 * it: `openStallTools` keeps it (through `sellerStepUp`, same login only),
 * `applyToSell` files one application with it and drops it. Neither sends the
 * customer token to a seller route, or a seller token to a portal route.
 *
 * Only the fields the contract names are ever sent. The backend takes who is
 * asking from the token, so nothing here sends a customer id, a seller id or
 * a store id, and what a page passes in is copied field by field
 * (`pickPortalAnswers`) rather than forwarded.
 *
 * These calls are made from the Next server only, as `vendor-orders.ts` makes
 * its seller calls.
 */

/* ---------------------------------------------------------------------------
 * Results
 * ------------------------------------------------------------------------- */

/** What every portal call can answer besides its own outcomes. */
export type PortalFailureReason =
  /** The storefront's flag is off, or the API answered 404: show today's `/user`. */
  | "feature_disabled"
  /** 403 `portal_not_available`: not open to this account. Show today's `/user`. */
  | "not_available"
  /** No customer session, or the API answered 401: the member signs in again. */
  | "signed_out"
  /** 429: wait `retryAfterSeconds`. */
  | "rate_limited"
  /** 400, or input this module refused to send: a bug in the caller, not something to retry. */
  | "invalid_request"
  /** No answer, a 5xx, or an answer that is not this contract's. The rest of the account still works. */
  | "unavailable"

export type PortalFailure = {
  ok: false
  reason: PortalFailureReason
  /** Safe to show. */
  message: string
  retryAfterSeconds?: number
}

export type PortalContextResult =
  | {
      ok: true
      /** Hand it to `resolvePortal`; pages read capabilities from the resolver, not from this. */
      context: PortalContext
      /** The seller cookie on this device, for the resolver. */
      sellerSession: SellerSessionState
    }
  | PortalFailure

export type PortalBuildResult = { ok: true; build: PortalBuild } | PortalFailure

export type SavePortalDraftResult =
  | { ok: true; build: PortalBuild }
  | {
      ok: false
      /** The draft moved on since `baseRevision` was read (409). Nothing was saved. */
      reason: "revision_conflict"
      message: string
      currentRevision: number | null
      /** The draft as it is now, read again; null when that read failed too. */
      build: PortalBuild | null
    }
  | PortalFailure

export type ApplyPortalBuildResult =
  | {
      ok: true
      /** True for a new version (201); false for a replay of the same request (200). */
      created: boolean
      replayed: boolean
      /** The version this request wrote or replayed. */
      version: number
      build: PortalBuild
      /** The key this action was sent with. */
      idempotencyKey: string
    }
  | {
      ok: false
      /**
       * 409. In each case the build was read again and is returned: show it
       * and let the member act on it afresh, under a NEW idempotency key.
       */
      reason: "revision_conflict" | "preview_changed" | "idempotency_key_reused"
      message: string
      currentRevision: number | null
      build: PortalBuild | null
    }
  | {
      ok: false
      /** 422: the draft does not yet say what apply needs. */
      reason: "draft_incomplete"
      message: string
      /** Field paths, e.g. `goals.main`. */
      missing: string[]
    }
  | (PortalFailure & {
      /** Present when the same action may be retried: pass it back so the retry is the same request. */
      idempotencyKey?: string
    })

export type StallUnavailable = {
  ok: false
  /** The resolver does not offer this to the login as it stands. */
  reason: "stall_unavailable"
  message: string
  unavailable: UnavailableReason | null
}

export type OpenStallToolsResult =
  | { ok: true; /** A seller session of this login was already on the device; no password was spent. */ alreadyOpen: boolean }
  | StallUnavailable
  | {
      ok: false
      reason:
        | "invalid_input"
        | "wrong_password"
        /** The backend answered a token for another login. Not stored. */
        | "different_login"
        /** The login is not a seller. Not stored. */
        | "not_a_seller"
        /** Another login's seller session is on this device; sign it out first. */
        | "other_seller_session"
      message: string
    }
  | PortalFailure

export type ApplyToSellResult =
  | {
      ok: true
      /** True for a new application (201); false when one was already waiting (200). */
      created: boolean
      message: string
    }
  | StallUnavailable
  | {
      ok: false
      reason:
        | "invalid_input"
        /** An application is already waiting for an organizer. */
        | "already_pending"
        | "wrong_password"
        | "different_login"
        /** 409 or 400 from the filing: `message` is the backend's own. */
        | "refused"
        /** 403 from the filing: a case for support. */
        | "needs_support"
      message: string
    }
  | PortalFailure

/* ---------------------------------------------------------------------------
 * Messages. This module's own, so nothing a backend sends is shown unread.
 * ------------------------------------------------------------------------- */

/**
 * Two sentences kept apart from the table below, so that no entry whose name
 * holds a word like "password" or "key" has a literal beside it: secret
 * scanners read that shape as a credential.
 */
const TYPED_WRONG = "That password is not right."
const ALREADY_USED = "That request was already used for an earlier change. Check your build and try again."

const MESSAGES = {
  feature_disabled: "This part of your account is not available yet.",
  not_available: "This part of your account is not available for your account yet.",
  signed_out: "Your session has ended. Sign in again to continue.",
  rate_limited: "Too many requests just now. Wait a moment and try again.",
  invalid_request: "That could not be sent as it was. Reload the page and try again.",
  unavailable:
    "We couldn't load this part of your account just now. Shopping, orders and messages still work; try again in a moment.",
  revision_conflict:
    "Your build changed since you opened it, perhaps on another device. This is how it stands now.",
  preview_changed: "Your starting build has changed since you accepted it. Look at it again and accept it once more.",
  idempotency_key_reused: ALREADY_USED,
  draft_incomplete: "Choose your main goal before you enter the market.",
  stall_unavailable: "That isn't available for your account right now.",
  already_pending: "Your application is already with an organizer. You'll hear back by email.",
  invalid_input: "Fill in every field and try again.",
  wrong_password: TYPED_WRONG,
  different_login: "That sign-in belongs to a different account, so it was not used.",
  not_a_seller: "This account does not have an approved stall yet.",
  other_seller_session: "Another vendor account is signed in on this device. Sign that account out first.",
  refused: "Your application could not be accepted as it is. Check the stall name and try again.",
  needs_support: "We couldn't file your application for this account. Contact support and we'll sort it out.",
  application_received: "Application received; an organizer reviews new stalls.",
  sign_in_rate_limited: "Too many sign-in attempts just now. Wait a minute and try again.",
} as const

const failure = (reason: PortalFailureReason, retryAfterSeconds?: number | null): PortalFailure => ({
  ok: false,
  reason,
  message: MESSAGES[reason],
  ...(typeof retryAfterSeconds === "number" ? { retryAfterSeconds } : {}),
})

/* ---------------------------------------------------------------------------
 * Reading an answer
 * ------------------------------------------------------------------------- */

type Json = Record<string, unknown>

const isRecord = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value)

/** The body's `type`, when it is shaped like one of the contract's codes. */
const typeOf = (body: unknown): string | null =>
  isRecord(body) && typeof body.type === "string" && /^[a-z_]{1,48}$/.test(body.type) ? body.type : null

const wholeOrNull = (value: unknown): number | null =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null

/** How long a 429 says to wait: the body's `retry_after`, else the header. Never more than an hour. */
const retryAfterOf = (answer: BackendAnswer): number | null => {
  const fromBody = isRecord(answer.body) ? wholeOrNull(answer.body.retry_after) : null
  const seconds = fromBody ?? answer.retryAfter
  return seconds === null ? null : Math.min(seconds, 3600)
}

/**
 * The customer session is over (contract §2, both 401s): drop it. In a
 * Server Component render cookies are sealed and this is a no-op; the page
 * sends the member to sign in either way.
 */
async function dropCustomerSession(): Promise<void> {
  try {
    await removeAuthToken()
    await removePortalSince()
  } catch {
    // Read during a render: nothing can be written here.
  }
}

/** The statuses every portal route shares (contract §2). Anything unexpected is `unavailable`. */
async function sharedFailure(operation: string, answer: BackendAnswer): Promise<PortalFailure> {
  switch (answer.status) {
    case 401:
      await dropCustomerSession()
      return failure("signed_out")
    case 403:
      return failure("not_available")
    case 404:
      // The flag's 404, and equally a backend that does not have the route
      // yet: either way there is no portal to show.
      return failure("feature_disabled")
    case 429:
      return failure("rate_limited", retryAfterOf(answer))
    case 400:
      // A bug on this side. The status and the code only: a body is never logged.
      logger.error(`[portal] ${operation}: the request was refused as invalid`, {
        status: 400,
        type: typeOf(answer.body),
      })
      return failure("invalid_request")
    default:
      logger.warn(`[portal] ${operation}: no usable answer`, {
        status: answer.status,
        type: typeOf(answer.body),
      })
      return failure("unavailable")
  }
}

type CustomerSession = { ok: true; token: string; claims: TokenClaims }

/**
 * The member's customer token, to send as the bearer. Refused here, before
 * anything is sent, unless it is shaped like a customer's: the backend
 * verifies it, this only declines to send something that cannot be one.
 */
async function customerSession(): Promise<CustomerSession | PortalFailure> {
  if (!phase1ModuleFlags.unifiedPortal) return failure("feature_disabled")
  const token = await getAuthToken()
  const claims = readTokenClaims(token)
  if (
    !token ||
    !claims ||
    claims.actor_type !== "customer" ||
    !claims.actor_id ||
    !claims.auth_identity_id
  ) {
    return failure("signed_out")
  }
  return { ok: true, token, claims }
}

async function loadContext(
  session: CustomerSession
): Promise<{ ok: true; context: PortalContext } | PortalFailure> {
  const answer = await backendRequest("/store/portal/context", {
    method: "GET",
    bearer: session.token,
  })
  if (answer.status !== 200) return sharedFailure("context", answer)
  const context = readPortalContext(answer.body)
  if (!context) {
    logger.error("[portal] context: the answer is not this contract's")
    return failure("unavailable")
  }
  return { ok: true, context }
}

async function loadBuild(session: CustomerSession): Promise<PortalBuildResult> {
  const answer = await backendRequest("/store/portal/build", {
    method: "GET",
    bearer: session.token,
  })
  if (answer.status !== 200) return sharedFailure("build", answer)
  const build = isRecord(answer.body) ? readPortalBuild(answer.body.build) : null
  if (!build) {
    logger.error("[portal] build: the answer is not this contract's")
    return failure("unavailable")
  }
  return { ok: true, build }
}

/** The context, and what the resolver makes of it for this device. */
async function loadPortal(
  session: CustomerSession
): Promise<{ ok: true; context: PortalContext; portal: ResolvedPortal } | PortalFailure> {
  const loaded = await loadContext(session)
  if (!loaded.ok) return loaded
  const portal = resolvePortal({
    context: loaded.context,
    applied: null,
    sellerSession: await retrieveSellerSessionState(),
    flags: { unifiedPortal: true },
  })
  return { ok: true, context: loaded.context, portal }
}

/* ---------------------------------------------------------------------------
 * The portal's three routes
 * ------------------------------------------------------------------------- */

/**
 * `GET /store/portal/context`: the facts about the signed-in login, with the
 * seller cookie's state beside them, for `resolvePortal`.
 *
 * Read-only and safe in a Server Component render. Buying, orders, messages
 * and settings never wait on it: when it fails, the page renders with a
 * notice.
 */
export async function retrievePortalContext(): Promise<PortalContextResult> {
  const session = await customerSession()
  if (!session.ok) return session
  const loaded = await loadContext(session)
  if (!loaded.ok) return loaded
  return {
    ok: true,
    context: loaded.context,
    sellerSession: await retrieveSellerSessionState(),
  }
}

/**
 * `GET /store/portal/build`: the member's private draft, the preview the
 * backend computed from it now, and the version last applied.
 */
export async function retrievePortalBuild(): Promise<PortalBuildResult> {
  const session = await customerSession()
  if (!session.ok) return session
  return loadBuild(session)
}

/**
 * `PUT /store/portal/build`: replace the whole draft, if it is still at
 * `baseRevision` (the `draft.revision` last read; 0 with no draft).
 *
 * On a 409 the draft has moved on, on another device or in another tab. The
 * answers are NOT sent again over the newer draft: the build is read once
 * more and handed back with `revision_conflict`, and the member redoes the
 * step on what is there now.
 */
export async function savePortalDraft(input: {
  baseRevision: number
  answers: PortalAnswers
}): Promise<SavePortalDraftResult> {
  const session = await customerSession()
  if (!session.ok) return session

  const baseRevision = wholeOrNull(input?.baseRevision)
  if (baseRevision === null || !isRecord(input?.answers)) return failure("invalid_request")

  const answer = await backendRequest("/store/portal/build", {
    method: "PUT",
    bearer: session.token,
    body: { base_revision: baseRevision, answers: pickPortalAnswers(input.answers) },
  })

  if (answer.status === 200) {
    const build = isRecord(answer.body) ? readPortalBuild(answer.body.build) : null
    if (!build) {
      logger.error("[portal] save draft: the answer is not this contract's")
      return failure("unavailable")
    }
    return { ok: true, build }
  }

  if (answer.status === 409) {
    const current = await loadBuild(session)
    const build = current.ok ? current.build : null
    return {
      ok: false,
      reason: "revision_conflict",
      message: MESSAGES.revision_conflict,
      currentRevision:
        build?.draft.revision ?? (isRecord(answer.body) ? wholeOrNull(answer.body.current_revision) : null),
      build,
    }
  }

  return sharedFailure("save draft", answer)
}

const IDEMPOTENCY_KEY = /^[A-Za-z0-9_-]{16,128}$/
const DIGEST = /^[0-9a-f]{64}$/
const FIELD_PATH = /^[a-z_]+(\.[a-z_]+)*$/

/**
 * `POST /store/portal/build/apply`: save the previewed draft as the member's
 * next build version.
 *
 * `revision` and `previewDigest` are the `draft.revision` and
 * `preview.digest` the member was shown. One idempotency key per member
 * action: leave `idempotencyKey` out for a new action and one is made; pass
 * back the key a failed attempt returned to retry that same action, which
 * the backend then answers once however often it arrives.
 */
export async function applyPortalBuild(input: {
  revision: number
  previewDigest: string
  idempotencyKey?: string
}): Promise<ApplyPortalBuildResult> {
  const session = await customerSession()
  if (!session.ok) return session

  const revision = wholeOrNull(input?.revision)
  const previewDigest = input?.previewDigest
  const given = input?.idempotencyKey
  if (
    revision === null ||
    revision < 1 ||
    typeof previewDigest !== "string" ||
    !DIGEST.test(previewDigest) ||
    (given !== undefined && (typeof given !== "string" || !IDEMPOTENCY_KEY.test(given)))
  ) {
    return failure("invalid_request")
  }
  const idempotencyKey = given ?? randomUUID()

  const answer = await backendRequest("/store/portal/build/apply", {
    method: "POST",
    bearer: session.token,
    body: { revision, preview_digest: previewDigest },
    idempotencyKey,
  })
  const body = isRecord(answer.body) ? answer.body : {}

  if (answer.status === 201 || answer.status === 200) {
    const build = readPortalBuild(body.build)
    const applied = isRecord(body.applied) ? body.applied : {}
    const version = wholeOrNull(applied.version)
    if (!build || version === null || typeof applied.replayed !== "boolean") {
      // It may well have been applied. Retrying with the same key reads the
      // same answer again rather than applying twice.
      logger.error("[portal] apply: the answer is not this contract's", { status: answer.status })
      return { ...failure("unavailable"), idempotencyKey }
    }
    return {
      ok: true,
      created: answer.status === 201,
      replayed: applied.replayed,
      version,
      build,
      idempotencyKey,
    }
  }

  if (answer.status === 409) {
    const type = typeOf(body)
    const reason =
      type === "preview_changed" || type === "idempotency_key_reused" ? type : "revision_conflict"
    const current = await loadBuild(session)
    const build = current.ok ? current.build : null
    return {
      ok: false,
      reason,
      message: MESSAGES[reason],
      currentRevision: build?.draft.revision ?? wholeOrNull(body.current_revision),
      build,
    }
  }

  if (answer.status === 422) {
    const missing = Array.isArray(body.missing)
      ? body.missing.filter(
          (path): path is string => typeof path === "string" && path.length <= 64 && FIELD_PATH.test(path)
        )
      : []
    return { ok: false, reason: "draft_incomplete", message: MESSAGES.draft_incomplete, missing }
  }

  const failed = await sharedFailure("apply", answer)
  const retryable =
    failed.reason === "rate_limited" || failed.reason === "unavailable" || failed.reason === "signed_out"
  return retryable ? { ...failed, idempotencyKey } : failed
}

/* ---------------------------------------------------------------------------
 * The two seller flows
 * ------------------------------------------------------------------------- */

const stallUnavailable = (portal: ResolvedPortal, id: "stall.open_tools" | "stall.apply"): StallUnavailable => {
  const resolution = portal.capabilities[id]
  return {
    ok: false,
    reason: "stall_unavailable",
    message: MESSAGES.stall_unavailable,
    unavailable: resolution.state === "unavailable" ? resolution.reason : null,
  }
}

/**
 * "Open stall tools": a seller session for the member's own login, for the
 * password typed again.
 *
 * It asks the backend first (the context), and goes on only when the
 * resolver says the tools are this login's to open: a live, active store and
 * an email-and-password login. The address the sign-in uses is the context's
 * (`login.email`), never one a page passes in. `sellerStepUp` then stores the
 * token only if it is the same login's and names a seller.
 *
 * Spends one sign-in from the limit all visitors share (SD-58), and none when
 * a seller session of this login is already on the device.
 */
export async function openStallTools(input: { password: string }): Promise<OpenStallToolsResult> {
  const session = await customerSession()
  if (!session.ok) return session

  const password = textOrEmpty(input?.password)
  if (!password) return { ok: false, reason: "invalid_input", message: MESSAGES.invalid_input }

  const loaded = await loadPortal(session)
  if (!loaded.ok) return loaded
  const { context, portal } = loaded

  const tools = portal.capabilities["stall.open_tools"]
  if (tools.state === "available") return { ok: true, alreadyOpen: true }
  if (tools.state !== "needs_step_up" || context.login.email === null) {
    return stallUnavailable(portal, "stall.open_tools")
  }

  const result = await sellerStepUp({ email: context.login.email, password })
  if (result.ok) return { ok: true, alreadyOpen: false }

  switch (result.reason) {
    case "feature_disabled":
    case "signed_out":
    case "unavailable":
      return failure(result.reason)
    case "rate_limited":
      return { ...failure("rate_limited", result.retryAfterSeconds), message: MESSAGES.sign_in_rate_limited }
    default:
      return { ok: false, reason: result.reason, message: MESSAGES[result.reason] }
  }
}

/** What was typed, exactly as typed; empty when nothing usable was given. */
const textOrEmpty = (value: unknown): string => (typeof value === "string" ? value : "")

/** One line of a member's text, trimmed; null when empty or too long to be a name. */
const oneLine = (value: unknown, max: number): string | null => {
  if (typeof value !== "string") return null
  const text = value.replace(/\s+/g, " ").trim()
  return text && [...text].length <= max ? text : null
}

/**
 * The backend's own sentence for a refused application (contract §10: "409
 * or 400: the backend's own message"), or null when it is not one a member
 * should be shown. Those refusals are written for the applicant (a taken
 * stall name, a closed store). The same route's catch-all also answers 400
 * with whatever an internal error said, so anything that reads like one, or
 * like a credential, is replaced by this module's own sentence.
 */
function applicantMessage(body: unknown): string | null {
  if (!isRecord(body) || typeof body.message !== "string") return null
  const text = body.message.replace(/\s+/g, " ").trim()
  if (!text || text.length > 400) return null
  const internal =
    /eyJ[A-Za-z0-9_-]{6,}\.|\bbearer\s+\S|\bselect\b.+\bfrom\b|\binsert\s+into\b|\bupdate\b.+\bset\b|\bdelete\s+from\b|violates|constraint|relation\s+"|column\s+"|\bat\s.+:\d+:\d+|ECONN|errno|\w*(Error|Exception):|\bundefined\b|\bnull\b|is not a function|Cannot\s|[{}<>]/i
  return internal.test(text) ? null : text
}

/**
 * "Open your stall": file a seller application for the member's own login.
 *
 * The member gives a stall name, their name and their password. The server
 * then, in order:
 *
 *   1. reads the context and goes on only if the resolver suggests applying;
 *   2. reads the build, for the four fields an applied build gives an
 *      application (`applied.decision.stall.filing`). With no applied build,
 *      or a buyer's, the application carries none of them;
 *   3. signs in as seller with the context's address and the password, and
 *      requires the token to be the same login's;
 *   4. files `POST /auth/seller/register-request` with that token as the one
 *      bearer, sending `name`, `member { name, email }` and the filing
 *      fields, and nothing else: no vendor type, no delivery opt-in, no
 *      goals, no ids;
 *   5. lets the token go. It is a local variable of this call: it is never
 *      stored, whether or not the login turned out to be a seller already.
 *
 * Spends two requests from the limit all visitors share (SD-58).
 */
export async function applyToSell(input: {
  storeName: string
  memberName: string
  password: string
}): Promise<ApplyToSellResult> {
  const session = await customerSession()
  if (!session.ok) return session

  const storeName = oneLine(input?.storeName, 120)
  const memberName = oneLine(input?.memberName, 120)
  const password = textOrEmpty(input?.password)
  if (!storeName || !memberName || !password) {
    return { ok: false, reason: "invalid_input", message: MESSAGES.invalid_input }
  }

  const loaded = await loadPortal(session)
  if (!loaded.ok) return loaded
  const { context, portal } = loaded

  if (portal.capabilities["stall.apply"].state !== "suggested" || context.login.email === null) {
    if (portal.capabilities["stall.application"].state === "pending") {
      return { ok: false, reason: "already_pending", message: MESSAGES.already_pending }
    }
    return stallUnavailable(portal, "stall.apply")
  }
  const email = context.login.email

  // A build that could not be read is a failure, not "no build": filing
  // without it would drop what the member chose without telling them.
  const built = await loadBuild(session)
  if (!built.ok) return built
  const filing = built.build.applied?.decision.stall?.filing ?? null

  const signIn = await signInSellerForLogin({ email, password, customer: session.claims })
  if (!signIn.ok) {
    switch (signIn.reason) {
      case "wrong_password":
      case "different_login":
        return { ok: false, reason: signIn.reason, message: MESSAGES[signIn.reason] }
      case "rate_limited":
        return { ...failure("rate_limited", signIn.retryAfterSeconds), message: MESSAGES.sign_in_rate_limited }
      default:
        return failure("unavailable")
    }
  }

  const answer = await backendRequest("/auth/seller/register-request", {
    method: "POST",
    // The seller token the password was just answered with, and only it.
    bearer: signIn.token,
    body: {
      name: storeName,
      member: { name: memberName, email },
      ...(filing
        ? {
            playbook: filing.playbook,
            roles: [...filing.roles],
            recommended_playbook: filing.recommended_playbook,
            resources: [...filing.resources],
          }
        : {}),
    },
  })

  switch (answer.status) {
    case 201:
      return { ok: true, created: true, message: MESSAGES.application_received }
    case 200:
      return { ok: true, created: false, message: MESSAGES.application_received }
    case 409:
    case 400:
      return { ok: false, reason: "refused", message: applicantMessage(answer.body) ?? MESSAGES.refused }
    case 403:
      return { ok: false, reason: "needs_support", message: MESSAGES.needs_support }
    case 429:
      return { ...failure("rate_limited", retryAfterOf(answer)), message: MESSAGES.sign_in_rate_limited }
    default:
      logger.warn("[portal] apply to sell: no usable answer", {
        status: answer.status,
        type: typeOf(answer.body),
      })
      return failure("unavailable")
  }
}
