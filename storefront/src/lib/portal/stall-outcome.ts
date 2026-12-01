/**
 * What the "Open your stall" page says after each attempt: every result the
 * data layer's two seller flows can answer (`applyToSell` and
 * `openStallTools`, lib/data/portal.ts), as a sentence a member understands,
 * and what to offer beside it. Pure.
 *
 * The sentence is the data layer's own `message`, which is always safe to
 * show (a 409's is the registration route's sentence for the applicant; the
 * rest are the storefront's). This adds only what the member needs next: how
 * long to wait, why the stall is not available, which field to look at
 * again, and a way out (sign another account out, open the build, sign in).
 *
 * A field is marked only when the backend said which one: a wrong password,
 * or the registration route's own 400 about the stall name (`field`). Any
 * other refusal, a 400 included, may be the route failing on its own side,
 * and marks nothing.
 */

import type { ApplyToSellResult, OpenStallToolsResult } from "../data/portal"
import { UNAVAILABLE_SENTENCES, waitSentence } from "./presentation"
import type { UnavailableReason } from "./survey-vocabulary"

export type StallFormOutcome = {
  tone: "success" | "info" | "error"
  text: string
  /** A second sentence: how long to wait, or why the stall is not available now. */
  detail?: string
  /** The field to look at again. */
  invalid?: "storeName" | "password"
  /** What to offer beside the sentence. */
  offer?: "sign_out_other" | "open_build" | "sign_in"
  /** What the backend holds has changed, or was not what the page showed: show the page afresh. */
  refresh?: boolean
}

/** The server action itself could not be reached (the network, a deploy). Nothing is known to have happened. */
export const NO_ANSWER_OUTCOME: StallFormOutcome = {
  tone: "error",
  text: "We couldn't reach the server just now. Try again in a moment.",
}

/** What every failure of either flow carries, as far as these sentences read it. */
type AnyFailure = {
  ok: false
  reason: string
  message: string
  retryAfterSeconds?: number
  unavailable?: UnavailableReason | null
}

/** The reasons both flows can answer alike. */
function shared(result: AnyFailure): StallFormOutcome | null {
  switch (result.reason) {
    case "rate_limited":
      return { tone: "error", text: result.message, detail: waitSentence(result.retryAfterSeconds) }
    case "signed_out":
      return { tone: "error", text: result.message, offer: "sign_in" }
    case "stall_unavailable": {
      const why = result.unavailable ? UNAVAILABLE_SENTENCES[result.unavailable] : undefined
      return { tone: "error", text: result.message, ...(why ? { detail: why } : {}), refresh: true }
    }
    case "wrong_password":
      return { tone: "error", text: result.message, invalid: "password" }
    case "different_login":
    case "invalid_input":
    case "feature_disabled":
    case "not_available":
    case "unavailable":
    case "invalid_request":
      return { tone: "error", text: result.message }
    default:
      return null
  }
}

/** After "Apply to open your stall". */
export function applyOutcome(result: ApplyToSellResult): StallFormOutcome {
  if (result.ok) {
    return {
      tone: "success",
      text: result.message,
      detail: "Buying keeps working while you wait. You'll hear back by email.",
      refresh: true,
    }
  }
  switch (result.reason) {
    case "already_pending":
      return { tone: "info", text: result.message, refresh: true }
    case "refused":
      // Only the route's own sentence about the stall name says which field.
      return { tone: "error", text: result.message, ...(result.field === "storeName" ? { invalid: "storeName" as const } : {}) }
    case "build_outdated":
      return { tone: "error", text: result.message, offer: "open_build" }
    case "unconfirmed":
      // It may have been filed: read the page again, which shows a filed
      // application as pending; if it was not, the form is still here.
      return { tone: "info", text: result.message, refresh: true }
    case "needs_support":
      return { tone: "error", text: result.message }
    default:
      return shared(result) ?? { tone: "error", text: result.message }
  }
}

/** After "Open stall tools". */
export function stepUpOutcome(result: OpenStallToolsResult): StallFormOutcome {
  if (result.ok) {
    return {
      tone: "success",
      text: result.alreadyOpen
        ? "Your stall's tools were already open on this device."
        : "Your stall's tools are open on this device.",
      refresh: true,
    }
  }
  switch (result.reason) {
    case "other_seller_session":
      return { tone: "error", text: result.message, offer: "sign_out_other" }
    case "not_a_seller":
      return { tone: "error", text: result.message, refresh: true }
    default:
      return shared(result) ?? { tone: "error", text: result.message }
  }
}

/**
 * Where focus goes after an attempt that did not succeed (a refusal, or an
 * outcome that is not known): the field to look at again, or the notice that
 * says what happened. Nowhere after a success, which the notice announces as
 * a status. Without this, focus fell to the page's body
 * after every failed submit (measured in review).
 */
export function focusTargetFor(outcome: StallFormOutcome | null): "storeName" | "password" | "notice" | null {
  if (!outcome || outcome.tone === "success") return null
  return outcome.invalid ?? "notice"
}
