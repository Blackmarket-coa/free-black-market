import { readFileSync } from "fs"
import path from "path"

import { describe, expect, it, vi } from "vitest"

import {
  COVERAGE_STATUSES,
  DRAFT_LIMITS,
  JURISDICTION_PROGRAMS,
  REVIEW_NOTE_MAX,
  RULE_KINDS,
  RULE_STANDINGS,
  WITHDRAW_REASON_MAX,
  citedDocuments,
  confirmationMatches,
  correctionFormFrom,
  correctionPending,
  correctionSubmission,
  currentVersions,
  diffWords,
  effectiveDateText,
  groupRules,
  otherChanges,
  previousVersion,
  refusalOutcome,
  reviewSubmission,
  singleFlight,
  submitRuleAction,
  withdrawSubmission,
} from "./rule-review"
import {
  ALL_RULES,
  FAQ,
  FACT_SHEET_ID,
  FAQ_ID,
  NC_COVERAGE,
  SC_COVERAGE,
  annualCapDraft,
  healthWithdrawn,
  historyOf,
  permitDraft,
  statementV1,
  statementV2,
  statementV3,
} from "@routes/jurisdiction-rules/__fixtures__/rules"

/** What a reviewer types for the permit draft, which cites both documents. */
const bothNamed = {
  [FACT_SHEET_ID]: "CPD Form #2210",
  [FAQ_ID]: "Are you interested in selling food out of your home?",
}

const describeReview = () => ({ title: "Signed off", detail: null })

describe("Mark reviewed: the content hash", () => {
  it("sends the content_sha256 of the version the page loaded, and nothing else", () => {
    const { body, problems } = reviewSubmission(permitDraft, bothNamed, "")
    expect(problems).toEqual([])
    expect(body).toEqual({ expected_content_sha256: permitDraft.content_sha256 })
  })

  /**
   * The row's `content_sha256` is the hash of the text on screen; the other
   * 64-hex values on the page (each cited file's SHA-256) are not. Sending
   * one of those, or anything recomputed, would sign something other than
   * what was read.
   */
  it("takes the hash from the loaded row as it came, not from the files it cites", () => {
    const loaded = { ...statementV3, content_sha256: "c".repeat(64) }
    const body = reviewSubmission(loaded, { [FACT_SHEET_ID]: "CPD Form #2210" }, "").body
    expect(body?.expected_content_sha256).toBe("c".repeat(64))
    expect(body?.expected_content_sha256).not.toBe(loaded.citations[0].source_sha256)
  })

  it("sends a note trimmed, and leaves an empty note out", () => {
    expect(reviewSubmission(permitDraft, bothNamed, "  Read against both PDFs.  ").body).toEqual({
      expected_content_sha256: permitDraft.content_sha256,
      note: "Read against both PDFs.",
    })
    expect(reviewSubmission(permitDraft, bothNamed, "   ").body).not.toHaveProperty("note")
  })

  it("refuses a note longer than the backend accepts", () => {
    const { body, problems } = reviewSubmission(permitDraft, bothNamed, "x".repeat(REVIEW_NOTE_MAX + 1))
    expect(body).toBeNull()
    expect(problems).toEqual([`The note is longer than ${REVIEW_NOTE_MAX} characters`])
  })

  it("offers a sign-off only for a draft awaiting review", () => {
    const named = { [FACT_SHEET_ID]: "CPD Form #2210" }
    for (const rule of [statementV2, statementV1, healthWithdrawn]) {
      const { body, problems } = reviewSubmission(rule, named, "")
      expect(body).toBeNull()
      expect(problems[0]).toMatch(/^Only a draft awaiting review can be signed off/)
    }
  })
})

describe("Mark reviewed: the typed confirmation", () => {
  it("names each cited document once, by its printed id, or by its title when none is printed", () => {
    expect(citedDocuments(permitDraft).map((d) => d.name)).toEqual([
      "CPD Form #2210",
      "Are you interested in selling food out of your home?",
    ])
    expect(citedDocuments(statementV3).map((d) => d.source_id)).toEqual([FACT_SHEET_ID])
    expect(citedDocuments(permitDraft)[1].title).toBe(FAQ.title)
  })

  it("sends nothing until every cited document is named", async () => {
    const send = vi.fn().mockResolvedValue({})
    const attempts: Array<Record<string, string>> = [
      {},
      { [FACT_SHEET_ID]: "CPD Form #2210" },
      { [FAQ_ID]: "Are you interested in selling food out of your home?" },
      { ...bothNamed, [FACT_SHEET_ID]: "CPD Form #2211" },
      { ...bothNamed, [FAQ_ID]: "Are you interested in selling food" },
    ]
    for (const typed of attempts) {
      const submission = reviewSubmission(permitDraft, typed, "")
      expect(submission.body).toBeNull()
      expect(await submitRuleAction("review", submission, send, describeReview)).toBeNull()
    }
    expect(send).not.toHaveBeenCalled()

    const ready = reviewSubmission(permitDraft, bothNamed, "")
    await submitRuleAction("review", ready, send, describeReview)
    expect(send).toHaveBeenCalledTimes(1)
    expect(send).toHaveBeenCalledWith({ expected_content_sha256: permitDraft.content_sha256 })
  })

  it("says which documents are still to be named", () => {
    expect(reviewSubmission(permitDraft, { [FACT_SHEET_ID]: "CPD Form #2210" }, "").problems).toEqual([
      'Type "Are you interested in selling food out of your home?" to confirm you checked the rule against it',
    ])
  })

  it("is about the name, not its case or spacing", () => {
    expect(confirmationMatches("  cpd   form #2210 ", "CPD Form #2210")).toBe(true)
    expect(confirmationMatches("CPD Form 2210", "CPD Form #2210")).toBe(false)
    // Runs of spaces collapse; the spaces between words are still part of the name.
    expect(confirmationMatches("cpdform#2210", "CPD Form #2210")).toBe(false)
    expect(confirmationMatches("Areyouinterestedinsellingfoodoutofyourhome?", FAQ.title)).toBe(false)
    expect(confirmationMatches("", "CPD Form #2210")).toBe(false)
    expect(confirmationMatches(undefined, "CPD Form #2210")).toBe(false)
    expect(confirmationMatches("", "")).toBe(false)
  })

  it("asks a not-stated rule to name both documents it says were read in full", () => {
    expect(reviewSubmission(annualCapDraft, {}, "").problems).toHaveLength(2)
    expect(reviewSubmission(annualCapDraft, bothNamed, "").body).toEqual({
      expected_content_sha256: annualCapDraft.content_sha256,
    })
  })
})

describe("Withdraw: the reason", () => {
  it("is required: no request without one", async () => {
    const send = vi.fn().mockResolvedValue({})
    for (const reason of ["", "   ", "\n\t"]) {
      const submission = withdrawSubmission(statementV2, reason)
      expect(submission).toEqual({ body: null, problems: ["Say why this version is being withdrawn"] })
      expect(await submitRuleAction("withdraw", submission, send, describeReview)).toBeNull()
    }
    expect(send).not.toHaveBeenCalled()
  })

  it("is sent trimmed", () => {
    expect(withdrawSubmission(permitDraft, "  The FAQ quote is from page 2.  ").body).toEqual({
      reason: "The FAQ quote is from page 2.",
    })
  })

  it("applies only to a version in force", () => {
    expect(withdrawSubmission(statementV1, "Old").body).toBeNull()
    expect(withdrawSubmission(healthWithdrawn, "Again").body).toBeNull()
    expect(withdrawSubmission(statementV2, "x".repeat(WITHDRAW_REASON_MAX + 1)).problems).toEqual([
      `The reason is longer than ${WITHDRAW_REASON_MAX} characters`,
    ])
  })
})

describe("Propose correction", () => {
  it("proposes the next version of the same rule, carrying its citations", () => {
    const form = { ...correctionFormFrom(permitDraft), display_text: "Corrected wording." }
    const { body, problems } = correctionSubmission(permitDraft, form)
    expect(problems).toEqual([])
    expect(body).toEqual({
      jurisdiction_code: "US-SC",
      program: "home_based_food",
      rule_key: "permit.retail_food_permit",
      kind: "fact",
      value: { retail_food_permit_required: false },
      display_text: "Corrected wording.",
      citations: permitDraft.citations.map((c) => ({ source_id: c.source_id, locator: c.locator, quote: c.quote })),
      effective_from: null,
      effective_note: "Neither source states when this took effect.",
    })
  })

  it("requires a citation, a locator and, except for not stated, the quote", () => {
    const form = correctionFormFrom(permitDraft)
    expect(correctionSubmission(permitDraft, { ...form, citations: [] }).problems).toEqual([
      "a rule needs at least one citation: the source document and where in it to look",
    ])
    const blank = { ...form, citations: [{ source_id: FACT_SHEET_ID, locator: " ", quote: "  " }] }
    expect(correctionSubmission(permitDraft, blank).problems).toEqual([
      "citations[0].locator is required: say where in the document to look",
      "citations[0].quote is required: the source's own words, verbatim",
    ])
  })

  it("leaves the quote out of a not-stated rule, as the backend requires", () => {
    const { body } = correctionSubmission(annualCapDraft, correctionFormFrom(annualCapDraft))
    expect(body?.citations).toEqual([
      { source_id: FACT_SHEET_ID, locator: "Whole document (1 page), read in full" },
      { source_id: FAQ_ID, locator: "Whole document (2 pages), read in full" },
    ])
  })

  it("keeps a quote verbatim, typographic apostrophe and all", () => {
    const { body } = correctionSubmission(statementV3, correctionFormFrom(statementV3))
    expect(body?.citations[0].quote).toBe(statementV3.citations[0].quote)
    expect(body?.citations[0].quote).toContain("CAROLINA’S")
  })

  it("refuses a value that is not a JSON object, and a date that is not a calendar date", () => {
    const form = correctionFormFrom(permitDraft)
    expect(correctionSubmission(permitDraft, { ...form, value: "[1]" }).problems).toEqual([
      "value must be a JSON object, or left empty",
    ])
    expect(correctionSubmission(permitDraft, { ...form, value: "{" }).problems).toEqual(["value is not valid JSON"])
    expect(correctionSubmission(permitDraft, { ...form, value: "" }).body?.value).toBeNull()
    expect(correctionSubmission(permitDraft, { ...form, effective_from: "2026-02-30" }).problems).toEqual([
      "effective_from must be a calendar date as YYYY-MM-DD, or left empty when the source states none",
    ])
    expect(correctionSubmission(permitDraft, { ...form, effective_from: "2026-05-01" }).body?.effective_from).toBe(
      "2026-05-01"
    )
  })
})

describe("refusals are shown in the backend's words", () => {
  const STALE =
    "Not marked reviewed: this version was replaced by a later one. Reload the rule."

  it("409 stale_review: the backend's message, marked stale, and not a success", async () => {
    const send = vi.fn().mockRejectedValue({ status: 409, type: "stale_review", message: STALE })
    const outcome = await submitRuleAction("review", reviewSubmission(permitDraft, bothNamed, ""), send, describeReview)
    expect(outcome).toMatchObject({ ok: false, status: 409, type: "stale_review", message: STALE, stale: true })
    expect(outcome?.title).toBe("Not signed off: the rule changed after this page loaded it")
    expect(outcome?.ok === false && outcome.advice).toMatch(/^Nothing was signed\. .*read it again/)
  })

  it("409 content_hash_mismatch: the backend's message, which says what to do", () => {
    const message =
      "Not marked reviewed: this version's stored text no longer matches its stored hash, so it is not the text that was written. Withdraw it and propose the wording again."
    const outcome = refusalOutcome("review", { status: 409, type: "content_hash_mismatch", message })
    expect(outcome).toMatchObject({ ok: false, message, stale: false, advice: null })
    expect(outcome.title).toBe("Not signed off: the stored text no longer matches its hash")
  })

  it("403: the not-a-reviewer message, as sent", () => {
    const message =
      "Your admin login is not on the reviewer list (JURISDICTION_RULE_REVIEWER_USER_IDS, matched by admin user id)."
    const outcome = refusalOutcome("review", { status: 403, type: "not_a_reviewer", message })
    expect(outcome).toMatchObject({ ok: false, status: 403, type: "not_a_reviewer", message })
    expect(outcome.title).toBe("Not signed off: your login is not accepted as a reviewer")
  })

  it("400: the module's reasons and zod's field errors both come through", () => {
    const listed = refusalOutcome("propose", {
      status: 400,
      type: "invalid_request",
      message: "A rule can only cite a source on file for its jurisdiction.",
      errors: ["citation source jsrc_x is not on file"],
    })
    expect(listed).toMatchObject({
      message: "A rule can only cite a source on file for its jurisdiction.",
      errors: ["citation source jsrc_x is not on file"],
    })
    const flattened = refusalOutcome("withdraw", {
      status: 400,
      message: "Invalid request",
      errors: { formErrors: [], fieldErrors: { reason: ["say why this version is being withdrawn"] } },
    })
    expect(flattened.ok === false && flattened.errors).toEqual(["reason: say why this version is being withdrawn"])
  })

  it("an SDK FetchError (message and status only) keeps its message", () => {
    expect(refusalOutcome("review", Object.assign(new Error("No such rule version."), { status: 404 }))).toMatchObject({
      message: "No such rule version.",
      title: "Not signed off: this rule version was not found",
      unknown: false,
    })
  })
})

/**
 * The server may have recorded a write whose answer never arrived, or
 * arrived unreadable. "Not signed off" would then be false: the screen says
 * the outcome is unknown and what to check.
 */
describe("an outcome the screen cannot know", () => {
  it("a dropped connection: outcome unknown, never 'not signed off', and what to check", () => {
    const outcome = refusalOutcome("review", new TypeError("Failed to fetch"))
    expect(outcome).toMatchObject({ ok: false, unknown: true, status: null, message: "Failed to fetch", stale: false })
    expect(outcome.title).toBe("Outcome unknown: no answer came back from the server")
    expect(outcome.title).not.toMatch(/Not signed off/)
    expect(outcome.ok === false && outcome.advice).toMatch(/may or may not have been recorded.*Reviewed, in force/)
    expect(refusalOutcome("withdraw", new TypeError("x"))).toMatchObject({ advice: expect.stringMatching(/reads Withdrawn/) })
    expect(refusalOutcome("propose", new TypeError("x"))).toMatchObject({ advice: expect.stringMatching(/version history/) })
  })

  it("a gateway's 5xx and an unreadable 2xx are unknown too; a 4xx is a refusal", () => {
    expect(refusalOutcome("review", { status: 502, message: "Bad Gateway" })).toMatchObject({
      unknown: true,
      title: "Outcome unknown: the server failed (HTTP 502)",
    })
    expect(refusalOutcome("review", { status: 200, type: "unreadable_response", message: "not JSON" })).toMatchObject({
      unknown: true,
      title: "Outcome unknown: the server's answer could not be read",
    })
    for (const status of [400, 401, 403, 404, 409]) {
      expect(refusalOutcome("review", { status, message: "x" })).toMatchObject({ unknown: false })
    }
  })

  /**
   * Decided per status from what the backend and a proxy mean by it. A
   * timeout (408) or a closed connection (499) can come after the server
   * acted: unknown. A rate limit (429, the backend's own limiter answers
   * before any handler runs) and "too early" (425) are sent instead of
   * processing the request: nothing was recorded, try again.
   */
  it("408 and 499 are unknown; 425 and 429 say nothing was recorded and to try again", () => {
    for (const status of [408, 499]) {
      const outcome = refusalOutcome("review", { status, message: "Request Timeout", jsonBody: false })
      expect(outcome).toMatchObject({ unknown: true, title: `Outcome unknown: the request timed out or its connection was closed (HTTP ${status})` })
      expect(outcome.title).not.toMatch(/Not signed off/)
    }
    expect(refusalOutcome("review", { status: 429, type: "rate_limit_exceeded", message: "Too many requests, please try again later" })).toMatchObject({
      unknown: false,
      title: "Not signed off: too many requests (HTTP 429); nothing was recorded",
      message: "Too many requests, please try again later",
      advice: "Wait a moment, then try again.",
    })
    expect(refusalOutcome("review", { status: 425, message: "Too Early", jsonBody: false })).toMatchObject({
      unknown: false,
      title: "Not signed off: the server would not process the request yet (HTTP 425); nothing was recorded",
      advice: "Try again.",
    })
  })

  it("only the backend's own refusal is read as one: a proxy's 403 page is not 'not a reviewer'", () => {
    const proxy = refusalOutcome("review", { status: 403, type: null, message: "Forbidden", jsonBody: false })
    expect(proxy.title).toBe("Not signed off: refused by something in front of the server (HTTP 403)")
    expect(proxy.title).not.toMatch(/reviewer/)
    // A 409 page from a proxy is not the backend saying the rule moved on.
    expect(refusalOutcome("review", { status: 409, message: "Conflict", jsonBody: false })).toMatchObject({
      stale: false,
      title: "Not signed off: refused by something in front of the server (HTTP 409)",
    })
    // The backend's 403s: the reviewer refusal, and the API-key refusal, which is not about reviewers.
    expect(refusalOutcome("review", { status: 403, type: "not_a_reviewer", message: "x", jsonBody: true }).title).toBe(
      "Not signed off: your login is not accepted as a reviewer"
    )
    expect(refusalOutcome("withdraw", { status: 403, type: "forbidden", message: "x", jsonBody: true }).title).toBe(
      "Not withdrawn: the server refused the request (HTTP 403)"
    )
    // The CSRF guard (backend/src/shared/csrf-guard.ts) answers a cookie-authenticated sign-off from a
    // foreign origin with its own 403: not a statement about reviewers.
    const csrf = refusalOutcome("review", {
      status: 403,
      type: "forbidden",
      message: "Cross-site request blocked: missing or disallowed Origin.",
      jsonBody: true,
    })
    expect(csrf).toMatchObject({
      title: "Not signed off: the server refused the request (HTTP 403)",
      message: "Cross-site request blocked: missing or disallowed Origin.",
    })
  })

  it("a 2xx the screen cannot describe is not reported as success", async () => {
    const send = vi.fn().mockResolvedValue(null)
    const outcome = await submitRuleAction(
      "review",
      reviewSubmission(permitDraft, bothNamed, ""),
      send,
      (result: { rule: { rule_key: string } } | null) => ({ title: `Signed off: ${result!.rule.rule_key}`, detail: null })
    )
    expect(outcome).toMatchObject({ ok: false, unknown: true, title: "Outcome unknown: the server's answer could not be read" })
  })
})

describe("a double click sends once", () => {
  it("drops a second call while the first is running, and runs again once it settles", async () => {
    let release: () => void = () => {}
    const action = vi.fn(() => new Promise<void>((resolve) => (release = resolve)))
    const guarded = singleFlight(action)
    const first = guarded()
    const second = guarded()
    expect(action).toHaveBeenCalledTimes(1)
    release()
    await Promise.all([first, second])
    const third = guarded()
    expect(action).toHaveBeenCalledTimes(2)
    release()
    await third
  })

  it("releases after a failure", async () => {
    const action = vi.fn().mockRejectedValueOnce(new Error("boom")).mockResolvedValue(undefined)
    const guarded = singleFlight(action)
    await expect(guarded()).rejects.toThrow("boom")
    await guarded()
    expect(action).toHaveBeenCalledTimes(2)
  })

  it("two clicks on Mark reviewed send one sign-off", async () => {
    let settle: (value: unknown) => void = () => {}
    const send = vi.fn(() => new Promise((resolve) => (settle = resolve)))
    const submission = reviewSubmission(permitDraft, bothNamed, "")
    const click = singleFlight(async () => {
      await submitRuleAction("review", submission, send, describeReview)
    })
    const clicks = [click(), click()]
    settle({})
    await Promise.all(clicks)
    expect(send).toHaveBeenCalledTimes(1)
  })
})

describe("the list", () => {
  it("shows the versions in force by default, and a withdrawn rule's newest version", () => {
    const ids = currentVersions(ALL_RULES).map((r) => r.id)
    expect(ids).toEqual(expect.arrayContaining([statementV2.id, statementV3.id, permitDraft.id, annualCapDraft.id, healthWithdrawn.id]))
    expect(ids).not.toContain(statementV1.id)
    expect(ids).toHaveLength(5)
  })

  it("groups by jurisdiction and program, in the order coverage requires the keys", () => {
    const [group, ...rest] = groupRules(ALL_RULES, [SC_COVERAGE, NC_COVERAGE], { history: false })
    expect(rest).toEqual([])
    expect(group).toMatchObject({ jurisdiction_code: "US-SC", jurisdiction_name: "South Carolina", program: "home_based_food" })
    expect(group.rows.map((r) => `${r.rule_key} v${r.version}`)).toEqual([
      "permit.retail_food_permit v1",
      "label.statement v3",
      "label.statement v2",
      "claims.health v1",
      "sales.annual_cap v1",
    ])
  })

  it("puts every version on file in the history view", () => {
    const [group] = groupRules(ALL_RULES, [SC_COVERAGE], { history: true })
    expect(group.rows.map((r) => r.id)).toContain(statementV1.id)
    expect(group.rows).toHaveLength(ALL_RULES.length)
  })

  it("marks a reviewed version with a correction waiting", () => {
    expect(correctionPending(statementV2, ALL_RULES)).toBe(true)
    expect(correctionPending(statementV3, ALL_RULES)).toBe(false)
    expect(correctionPending(permitDraft, ALL_RULES)).toBe(false)
  })
})

describe("history and diff", () => {
  it("compares a version with the one before it", () => {
    expect(previousVersion(statementV3, historyOf(statementV3))?.id).toBe(statementV2.id)
    expect(previousVersion(statementV1, historyOf(statementV1))).toBeNull()
  })

  it("a word diff gives back both texts and marks only what changed", () => {
    const before = "printed in all capital letters and in a color"
    const after = "in all capital letters and in a bright color"
    const parts = diffWords(before, after)
    expect(parts.filter((p) => p.kind !== "added").map((p) => p.text).join("")).toBe(before)
    expect(parts.filter((p) => p.kind !== "removed").map((p) => p.text).join("")).toBe(after)
    expect(parts.filter((p) => p.kind === "removed").map((p) => p.text.trim())).toEqual(["printed"])
    expect(parts.filter((p) => p.kind === "added").map((p) => p.text.trim())).toEqual(["bright"])
  })

  it("names what else changed besides the text", () => {
    expect(otherChanges(statementV2, statementV3)).toEqual([])
    expect(otherChanges(permitDraft, { ...permitDraft, kind: "requirement", effective_from: "2026-05-01" })).toEqual([
      "kind",
      "effective date",
    ])
    // Key order is not a change: JSONB does not keep it.
    expect(otherChanges(permitDraft, { ...permitDraft, value: { retail_food_permit_required: false } })).toEqual([])
  })

  /** Each would otherwise read "Nothing else changed" above a version that did change. */
  it("names a dropped citation, a changed locator or quote, and a changed effective note", () => {
    expect(otherChanges(permitDraft, { ...permitDraft, citations: permitDraft.citations.slice(0, 1) })).toEqual(["citations"])
    const [first, second] = permitDraft.citations
    expect(otherChanges(permitDraft, { ...permitDraft, citations: [{ ...first, locator: "Page 2" }, second] })).toEqual(["citations"])
    expect(otherChanges(permitDraft, { ...permitDraft, citations: [{ ...first, quote: first.quote + " " }, second] })).toEqual(["citations"])
    expect(otherChanges(permitDraft, { ...permitDraft, effective_note: "Effective 2026-07-01." })).toEqual(["effective note"])
    expect(otherChanges(permitDraft, { ...permitDraft, effective_note: null })).toEqual(["effective note"])
  })

  it("the word diff is exact: case and a typographic apostrophe are changes", () => {
    expect(diffWords("Label", "label")).toEqual([
      { kind: "removed", text: "Label" },
      { kind: "added", text: "label" },
    ])
    expect(diffWords("CAROLINA’S", "CAROLINA'S").filter((p) => p.kind !== "same")).toHaveLength(2)
  })

  it("says 'not stated' when the sources give no effective date, and shows a date verbatim", () => {
    expect(effectiveDateText(permitDraft)).toBe("Effective date: not stated")
    expect(effectiveDateText({ effective_from: "2026-05-01" })).toBe("Effective date: 2026-05-01")
  })
})

/**
 * The panel's copy of the rule store's vocabulary and request shapes against
 * the backend's own, read as text as `dispute-rules.spec.ts` does: the backend
 * is a separate workspace. If one side changes, these fail rather than the
 * screen silently sending what the server refuses or hiding what it signs.
 */
describe("parity with backend/src/modules/jurisdiction-rules and its admin routes", () => {
  const backend = (relative: string) => readFileSync(path.join(__dirname, "../../../../backend/src", relative), "utf8")
  const types = backend("modules/jurisdiction-rules/types.ts")
  const service = backend("modules/jurisdiction-rules/service.ts")
  const schema = backend("api/admin/jurisdiction-rules/schema.ts")
  const reviewers = backend("api/admin/jurisdiction-rules/reviewers.ts")

  const constList = (source: string, name: string) => {
    const block = source.match(new RegExp(`export const ${name}\\b[^=]*=\\s*\\[([\\s\\S]*?)\\]`))
    if (!block) throw new Error(`Could not find ${name}`)

    return [...block[1].matchAll(/"([^"]+)"/g)].map((m) => m[1])
  }
  const zodKeys = (name: string) => {
    const block = schema.match(new RegExp(`export const ${name} = z\\s*\\.object\\(\\{([\\s\\S]*?)\\n\\s*\\}\\)`))
    if (!block) throw new Error(`Could not find ${name} in schema.ts`)

    return [...block[1].matchAll(/^\s{2,4}(\w+):/gm)].map((m) => m[1])
  }

  it("knows exactly the backend's kinds, coverage statuses and programs", () => {
    expect([...RULE_KINDS]).toEqual(constList(types, "RULE_KINDS"))
    expect([...COVERAGE_STATUSES]).toEqual(constList(types, "COVERAGE_STATUSES"))
    expect([...JURISDICTION_PROGRAMS]).toEqual(constList(types, "JURISDICTION_PROGRAMS"))
  })

  it("knows exactly the backend's standings", () => {
    const union = service.match(/export type RuleVersionStanding = ([^\n]+)/)
    expect(union).not.toBeNull()
    expect([...RULE_STANDINGS]).toEqual([...union![1].matchAll(/"(\w+)"/g)].map((m) => m[1]))
  })

  it("sends only fields the request schemas name", () => {
    expect(zodKeys("ReviewBody").sort()).toEqual(["expected_content_sha256", "note"])
    expect(zodKeys("WithdrawBody")).toEqual(["reason"])

    // CreateDraftBody is strict: a key it does not name is a 400.
    const draftKeys = zodKeys("CreateDraftBody")
    const draft = correctionSubmission(permitDraft, correctionFormFrom(permitDraft)).body!
    for (const key of Object.keys(draft)) expect(draftKeys).toContain(key)
    const citationKeys = schema.match(/const CitationBody = z\s*\.object\(\{([\s\S]*?)\}\)/)
    expect(citationKeys).not.toBeNull()
    const named = [...citationKeys![1].matchAll(/^\s+(\w+):/gm)].map((m) => m[1])
    for (const key of Object.keys(draft.citations[0])) expect(named).toContain(key)
  })

  it("holds a draft, a note and a reason to the backend's limits", () => {
    expect(schema).toMatch(new RegExp(`note: z\\.string\\(\\)\\.trim\\(\\)\\.max\\(${REVIEW_NOTE_MAX}\\)`))
    expect(schema).toMatch(new RegExp(`reason: z\\.string\\(\\)\\.trim\\(\\)\\.min\\(1, [^)]*\\)\\.max\\(${WITHDRAW_REASON_MAX}\\)`))
    expect(schema).toMatch(new RegExp(`display_text: z\\.string\\(\\)\\.trim\\(\\)\\.min\\(1\\)\\.max\\(${DRAFT_LIMITS.display_text}\\)`))
    expect(schema).toMatch(new RegExp(`citations: z\\.array\\(CitationBody\\)\\.max\\(${DRAFT_LIMITS.citations}\\)`))
    expect(schema).toMatch(new RegExp(`locator: z\\.string\\(\\)\\.trim\\(\\)\\.min\\(1\\)\\.max\\(${DRAFT_LIMITS.locator}\\)`))
    expect(schema).toMatch(new RegExp(`quote: z\\.string\\(\\)\\.min\\(1\\)\\.max\\(${DRAFT_LIMITS.quote}\\)`))
    expect(schema).toMatch(new RegExp(`effective_note: z\\.string\\(\\)\\.trim\\(\\)\\.max\\(${DRAFT_LIMITS.effective_note}\\)`))
  })

  it("reads the refusal types the backend sends", () => {
    expect(schema).toMatch(/stale: \{ status: 409, type: "stale_review" \}/)
    expect(schema).toMatch(/integrity: \{ status: 409, type: "content_hash_mismatch" \}/)
    expect(schema).toMatch(/conflict: \{ status: 409, type: "conflict" \}/)
    expect(schema).toMatch(/invalid: \{ status: 400, type: "invalid_request" \}/)
    expect(reviewers).toMatch(/status: 403,\s*type: "not_a_reviewer"/)
  })

  it("calls routes the backend defines, with the methods they export", () => {
    const hooks = readFileSync(path.join(__dirname, "../../hooks/api/jurisdiction-rules.tsx"), "utf8")
    const routes: Array<[string, string, RegExp]> = [
      ["api/admin/jurisdiction-rules/route.ts", "GET", /"\/admin\/jurisdiction-rules", \{ query: params \}/],
      ["api/admin/jurisdiction-rules/route.ts", "POST", /postRuleAction<AdminJurisdictionRuleDraftResponse>\("\/admin\/jurisdiction-rules", body\)/],
      ["api/admin/jurisdiction-rules/[id]/route.ts", "GET", /`\/admin\/jurisdiction-rules\/\$\{encodeURIComponent\(id\)\}/],
      ["api/admin/jurisdiction-rules/[id]/review/route.ts", "POST", /rulePath\(id, "review"\)/],
      ["api/admin/jurisdiction-rules/[id]/withdraw/route.ts", "POST", /rulePath\(id, "withdraw"\)/],
      ["api/admin/jurisdiction-coverage/route.ts", "GET", /"\/admin\/jurisdiction-coverage"/],
      ["api/admin/jurisdiction-sources/route.ts", "GET", /"\/admin\/jurisdiction-sources"/],
    ]
    for (const [file, method, call] of routes) {
      expect(backend(file)).toMatch(new RegExp(`export async function ${method}\\(`))
      expect(hooks).toMatch(call)
    }
  })
})

/**
 * Read as text: the route map pulls in the whole app, which this runner
 * cannot render. Removing either entry fails here.
 */
describe("wiring", () => {
  const src = (relative: string) => readFileSync(path.join(__dirname, "../..", relative), "utf8")

  it("registers the list and detail routes", () => {
    const routes = src("dashboard-app/routes/get-route.map.tsx")
    const block = routes.match(/path: "\/jurisdiction-rules",[\s\S]*?\n {12}\},/)
    expect(block).not.toBeNull()
    expect(block![0]).toContain('import("@routes/jurisdiction-rules/rule-list")')
    expect(block![0]).toMatch(/path: ":id",\s*lazy: \(\) => import\("@routes\/jurisdiction-rules\/rule-detail"\)/)
  })

  it('puts "Jurisdiction rules" in the main menu', () => {
    expect(src("components/layout/main-layout/main-layout.tsx")).toMatch(
      /label: "Jurisdiction rules",\s*to: "\/jurisdiction-rules"/
    )
  })

  it("each route module exports the Component the router loads", () => {
    expect(src("routes/jurisdiction-rules/rule-list/index.ts")).toMatch(/as Component\b/)
    expect(src("routes/jurisdiction-rules/rule-detail/index.ts")).toMatch(/as Component\b/)
  })
})
