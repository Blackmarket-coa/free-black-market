import { describe, expect, it } from "vitest"

import type { ApplyToSellResult, OpenStallToolsResult } from "@/lib/data/portal"
import { applyOutcome, stepUpOutcome } from "../stall-outcome"
import { FORBIDDEN_WORDING } from "../survey-vocabulary"

/**
 * Every result the two seller flows can answer, as the stall page says it
 * (lib/portal/stall-outcome.ts): the data layer's own sentence, and only
 * what the member needs beside it.
 */

const said = "The data layer's sentence."

describe("after applying to open a stall", () => {
  it.each<[string, ApplyToSellResult, Record<string, unknown>]>([
    ["a new application (201)", { ok: true, created: true, message: said }, { tone: "success", text: said, detail: "Buying keeps working while you wait. You'll hear back by email.", refresh: true }],
    ["one already waiting (200)", { ok: true, created: false, message: said }, { tone: "success", text: said, detail: "Buying keeps working while you wait. You'll hear back by email.", refresh: true }],
    ["already pending", { ok: false, reason: "already_pending", message: said }, { tone: "info", text: said, refresh: true }],
    ["a wrong password", { ok: false, reason: "wrong_password", message: said }, { tone: "error", text: said, invalid: "password" }],
    ["a different login", { ok: false, reason: "different_login", message: said }, { tone: "error", text: said }],
    ["the route's own 400 about the stall name", { ok: false, reason: "refused", message: said, field: "storeName" }, { tone: "error", text: said, invalid: "storeName" }],
    ["any other refusal, a 400 included", { ok: false, reason: "refused", message: said }, { tone: "error", text: said }],
    ["an outdated build", { ok: false, reason: "build_outdated", message: said }, { tone: "error", text: said, offer: "open_build" }],
    ["not known to have been filed (the route's catch-all 400): read the page again", { ok: false, reason: "unconfirmed", message: said }, { tone: "info", text: said, refresh: true }],
    ["a case for support (403)", { ok: false, reason: "needs_support", message: said }, { tone: "error", text: said }],
    ["missing fields", { ok: false, reason: "invalid_input", message: said }, { tone: "error", text: said }],
    ["no longer suggested, because the stall is suspended", { ok: false, reason: "stall_unavailable", message: said, unavailable: "store_suspended" }, { tone: "error", text: said, detail: "Your stall isn't active right now, so its tools are closed. Contact support to find out why and what happens next.", refresh: true }],
    ["no longer suggested, with no reason", { ok: false, reason: "stall_unavailable", message: said, unavailable: null }, { tone: "error", text: said, refresh: true }],
    ["the sign-in limit (429)", { ok: false, reason: "rate_limited", message: said, retryAfterSeconds: 44 }, { tone: "error", text: said, detail: "You can try again in about 44 seconds." }],
    ["a 429 that gave no wait", { ok: false, reason: "rate_limited", message: said }, { tone: "error", text: said, detail: "Wait a minute, then try again." }],
    ["a session that ended", { ok: false, reason: "signed_out", message: said }, { tone: "error", text: said, offer: "sign_in" }],
    ["the API's flag off", { ok: false, reason: "feature_disabled", message: said }, { tone: "error", text: said }],
    ["not open to the account", { ok: false, reason: "not_available", message: said }, { tone: "error", text: said }],
    ["no usable answer", { ok: false, reason: "unavailable", message: said }, { tone: "error", text: said }],
    ["a request refused as invalid", { ok: false, reason: "invalid_request", message: said }, { tone: "error", text: said }],
  ])("%s", (_label, result, outcome) => {
    expect(applyOutcome(result)).toEqual(outcome)
  })

  it("a refusal marks the stall name only when the backend said it was the name", () => {
    expect(applyOutcome({ ok: false, reason: "refused", message: said, field: "storeName" }).invalid).toBe("storeName")
    expect(applyOutcome({ ok: false, reason: "refused", message: said }).invalid).toBeUndefined()
  })
})

describe("after opening stall tools", () => {
  it.each<[string, OpenStallToolsResult, Record<string, unknown>]>([
    ["opened", { ok: true, alreadyOpen: false }, { tone: "success", text: "Your stall's tools are open on this device.", refresh: true }],
    ["already open, no password spent", { ok: true, alreadyOpen: true }, { tone: "success", text: "Your stall's tools were already open on this device.", refresh: true }],
    ["a wrong password", { ok: false, reason: "wrong_password", message: said }, { tone: "error", text: said, invalid: "password" }],
    ["a different login", { ok: false, reason: "different_login", message: said }, { tone: "error", text: said }],
    ["not a seller", { ok: false, reason: "not_a_seller", message: said }, { tone: "error", text: said, refresh: true }],
    ["another account's seller session", { ok: false, reason: "other_seller_session", message: said }, { tone: "error", text: said, offer: "sign_out_other" }],
    ["missing password", { ok: false, reason: "invalid_input", message: said }, { tone: "error", text: said }],
    ["no longer this login's to open", { ok: false, reason: "stall_unavailable", message: said, unavailable: "needs_support" }, { tone: "error", text: said, detail: "Something about this account's stall needs a person to look at it. Contact support and we'll sort it out.", refresh: true }],
    ["the sign-in limit", { ok: false, reason: "rate_limited", message: said, retryAfterSeconds: 120 }, { tone: "error", text: said, detail: "You can try again in about 2 minutes." }],
    ["a session that ended", { ok: false, reason: "signed_out", message: said }, { tone: "error", text: said, offer: "sign_in" }],
    ["no usable answer", { ok: false, reason: "unavailable", message: said }, { tone: "error", text: said }],
    ["the API's flag off", { ok: false, reason: "feature_disabled", message: said }, { tone: "error", text: said }],
  ])("%s", (_label, result, outcome) => {
    expect(stepUpOutcome(result)).toEqual(outcome)
  })

  it("its own sentences prompt nothing to buy", () => {
    for (const result of [{ ok: true, alreadyOpen: false }, { ok: true, alreadyOpen: true }] as const) {
      expect(FORBIDDEN_WORDING.test(stepUpOutcome(result).text)).toBe(false)
    }
  })
})
