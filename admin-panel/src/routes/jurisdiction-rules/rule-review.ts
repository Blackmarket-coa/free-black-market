/**
 * The rules behind the Jurisdiction rules screens, kept apart from the pages
 * so they are tested on their own (`rule-review.spec.ts`), as
 * `routes/disputes/dispute-rules.ts` is.
 *
 * The backend is the authority on all of it
 * (`backend/src/api/admin/jurisdiction-rules/**` over
 * `backend/src/modules/jurisdiction-rules`). What is here is the panel's copy
 * of its vocabulary, and the checks that stop the screen sending a request it
 * can already see is incomplete. When the backend refuses anyway, its own
 * message is what the admin is shown.
 *
 * Two guards protect a sign-off, and both stay:
 *
 * - **The content hash, against stale approvals.** A sign-off sends the
 *   `content_sha256` of the version the page loaded, taken from that loaded
 *   row. Nothing here recomputes it or fetches it again at click time, so if
 *   the rule moved on after the page loaded (a newer draft, a withdrawal,
 *   someone else's sign-off) the backend answers 409 `stale_review` and
 *   nothing is recorded.
 * - **A typed confirmation, against accidental clicks.** The reviewer types
 *   the name of each document the version cites before the button does
 *   anything.
 *
 * Nothing here decides, or is read to decide, whether a seller may sell. These
 * are records of what FBM's archived sources say and who checked FBM's wording
 * against them.
 */

import type {
  AdminJurisdictionCoverage,
  AdminJurisdictionRule,
  AdminJurisdictionRuleCitationBody,
  AdminJurisdictionRuleDraftBody,
  AdminJurisdictionRuleReviewBody,
  AdminJurisdictionRuleWithdrawBody,
  CoverageStatus,
  FlattenedFieldErrors,
  RuleKind,
  RuleStanding,
} from "@custom-types/jurisdiction-rule"

// ==================== Vocabulary ====================

export const JURISDICTION_PROGRAMS = ["home_based_food"] as const

export const RULE_KINDS: readonly RuleKind[] = ["requirement", "permission", "prohibition", "fact", "not_stated"]

export const RULE_STANDINGS: readonly RuleStanding[] = ["pending_draft", "reviewed_in_force", "superseded", "withdrawn"]

export const COVERAGE_STATUSES: readonly CoverageStatus[] = ["not_covered", "draft", "covered", "withdrawn"]

export const STANDING_LABELS: Record<RuleStanding, string> = {
  pending_draft: "Draft, awaiting review",
  reviewed_in_force: "Reviewed, in force",
  superseded: "Superseded",
  withdrawn: "Withdrawn",
}

export const STANDING_COLORS: Record<RuleStanding, "orange" | "green" | "grey" | "red"> = {
  pending_draft: "orange",
  reviewed_in_force: "green",
  superseded: "grey",
  withdrawn: "red",
}

export const KIND_LABELS: Record<RuleKind, string> = {
  requirement: "Requirement",
  permission: "Permission",
  prohibition: "Prohibition",
  fact: "Fact",
  not_stated: "Not stated in the sources",
}

export const COVERAGE_LABELS: Record<CoverageStatus, string> = {
  not_covered: "Not covered",
  draft: "Draft",
  covered: "Covered",
  withdrawn: "Withdrawn",
}

export const COVERAGE_COLORS: Record<CoverageStatus, "grey" | "orange" | "green" | "red"> = {
  not_covered: "grey",
  draft: "orange",
  covered: "green",
  withdrawn: "red",
}

const PROGRAM_LABELS: Record<string, string> = { home_based_food: "Home-based food" }

export const programLabel = (program: string) => PROGRAM_LABELS[program] ?? program

/** What a reader is shown for a date or document id the source does not print (`NOT_STATED` in the module). */
export const NOT_STATED = "not stated"

/** Still in force: neither replaced by a later version nor withdrawn. Only these can be acted on. */
export const inForce = (standing: RuleStanding) => standing === "pending_draft" || standing === "reviewed_in_force"

// ==================== Documents and dates ====================

/** A document one version cites, from the copy signed with the version. */
export type CitedDocument = {
  source_id: string
  /** What the reviewer types to confirm: the printed document id, or the title when none is printed. */
  name: string
  title: string | null
  issuer: string | null
  document_id: string | null
  document_date: string | null
  document_date_note: string | null
  /** SHA-256 of the archived file, as signed with the citation. */
  sha256: string
}

/** The distinct documents a version cites, in the order it first cites them. */
export function citedDocuments(rule: Pick<AdminJurisdictionRule, "citations">): CitedDocument[] {
  const seen = new Map<string, CitedDocument>()
  for (const citation of rule.citations) {
    if (seen.has(citation.source_id)) continue
    const source = citation.source
    const name = source?.document_id?.trim() || source?.title?.trim() || citation.source_id
    seen.set(citation.source_id, {
      source_id: citation.source_id,
      name,
      title: source?.title ?? null,
      issuer: source?.issuer ?? null,
      document_id: source?.document_id ?? null,
      document_date: source?.document_date ?? null,
      document_date_note: source?.document_date_note ?? null,
      sha256: citation.source_sha256,
    })
  }

  return [...seen.values()]
}

/** A document's printed date, verbatim, or "not stated". Never parsed into a Date. */
export const documentDateText = (date: string | null | undefined) => (date ? date : NOT_STATED)

export const effectiveDateText = (rule: Pick<AdminJurisdictionRule, "effective_from">) =>
  `Effective date: ${rule.effective_from ? rule.effective_from : NOT_STATED}`

/** Who signed a version off, as recorded; null for a version nobody has. */
export function reviewerText(rule: AdminJurisdictionRule): string | null {
  if (rule.review_status !== "reviewed") return null
  const name = rule.reviewer_name?.trim()
  const email = rule.reviewer_email?.trim()
  if (name && email) return `${name} <${email}>`

  return name || email || rule.reviewed_by_user_id || "Not recorded"
}

/** A timestamp as the admin's locale shows it, or the fallback when there is none. */
export function formatTimestamp(value: string | null | undefined, fallback = "—"): string {
  if (!value) return fallback
  const date = new Date(value)

  return Number.isNaN(date.getTime()) ? value : date.toLocaleString()
}

// ==================== Sign-off ====================

/** Case and runs of spaces are not what a typed confirmation is about. */
const normalizeConfirmation = (value: string) => value.trim().replace(/\s+/g, " ").toLowerCase()

export function confirmationMatches(typed: string | undefined, expected: string): boolean {
  if (typeof typed !== "string") return false
  const wanted = normalizeConfirmation(expected)

  return wanted.length > 0 && normalizeConfirmation(typed) === wanted
}

export const REVIEW_NOTE_MAX = 2000
export const WITHDRAW_REASON_MAX = 2000

export type Submission<B> = { body: B | null; problems: string[] }

/**
 * The sign-off request for the version the page loaded, or the reasons it
 * cannot be sent yet. `typed` maps each cited document's `source_id` to what
 * the reviewer typed for it.
 *
 * `expected_content_sha256` is `loaded.content_sha256`: the hash the backend
 * returned with the text on screen. It is never recomputed here, and the
 * caller sends it without fetching the rule again.
 */
export function reviewSubmission(
  loaded: AdminJurisdictionRule,
  typed: Record<string, string>,
  note: string
): Submission<AdminJurisdictionRuleReviewBody> {
  const problems: string[] = []
  if (loaded.standing !== "pending_draft") {
    problems.push(`Only a draft awaiting review can be signed off; this version is ${STANDING_LABELS[loaded.standing].toLowerCase()}`)
  }
  for (const document of citedDocuments(loaded)) {
    if (!confirmationMatches(typed[document.source_id], document.name)) {
      problems.push(`Type "${document.name}" to confirm you checked the rule against it`)
    }
  }
  const trimmed = note.trim()
  if (trimmed.length > REVIEW_NOTE_MAX) problems.push(`The note is longer than ${REVIEW_NOTE_MAX} characters`)
  if (problems.length > 0) return { body: null, problems }

  return {
    body: {
      expected_content_sha256: loaded.content_sha256,
      ...(trimmed ? { note: trimmed } : {}),
    },
    problems,
  }
}

// ==================== Withdrawal ====================

export function withdrawSubmission(
  rule: AdminJurisdictionRule,
  reason: string
): Submission<AdminJurisdictionRuleWithdrawBody> {
  const problems: string[] = []
  if (!inForce(rule.standing)) {
    problems.push(`Only a version in force can be withdrawn; this version is ${STANDING_LABELS[rule.standing].toLowerCase()}`)
  }
  const trimmed = reason.trim()
  if (!trimmed) problems.push("Say why this version is being withdrawn")
  else if (trimmed.length > WITHDRAW_REASON_MAX) problems.push(`The reason is longer than ${WITHDRAW_REASON_MAX} characters`)
  if (problems.length > 0) return { body: null, problems }

  return { body: { reason: trimmed }, problems }
}

// ==================== Correction ====================

/** The correction form: the fields of a draft, as text a person edits. */
export type CorrectionForm = {
  kind: RuleKind
  display_text: string
  /** The structured value as JSON text; empty for none. */
  value: string
  effective_from: string
  effective_note: string
  citations: Array<{ source_id: string; locator: string; quote: string }>
}

/** The form, filled in from the version being corrected. */
export function correctionFormFrom(rule: AdminJurisdictionRule): CorrectionForm {
  return {
    kind: rule.kind,
    display_text: rule.display_text,
    value: rule.value === null || rule.value === undefined ? "" : JSON.stringify(rule.value, null, 2),
    effective_from: rule.effective_from ?? "",
    effective_note: rule.effective_note ?? "",
    citations: rule.citations.map((c) => ({ source_id: c.source_id, locator: c.locator, quote: c.quote ?? "" })),
  }
}

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/

const isCalendarDate = (value: string) => {
  if (!ISO_DATE.test(value)) return false
  const parsed = new Date(`${value}T00:00:00Z`)

  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value
}

/** The backend's limits (`CreateDraftBody` in `schema.ts`). */
export const DRAFT_LIMITS = { display_text: 10000, citations: 20, locator: 500, quote: 10000, effective_note: 1000 } as const

/**
 * The draft that corrects `rule`: the same jurisdiction, program and key, so
 * the backend writes it as the next version. What a usable draft needs is the
 * backend's to decide (`ruleDraftProblems`); this asks for the same things
 * first, in the same words where it can, so the common mistakes are caught
 * before the request. Citations are required: a rule with no citation is not
 * a rule.
 */
export function correctionSubmission(
  rule: AdminJurisdictionRule,
  form: CorrectionForm
): Submission<AdminJurisdictionRuleDraftBody> {
  const problems: string[] = []
  const notStated = form.kind === "not_stated"

  const displayText = form.display_text.trim()
  if (!displayText) problems.push("display_text is required")
  else if (displayText.length > DRAFT_LIMITS.display_text) {
    problems.push(`display_text is longer than ${DRAFT_LIMITS.display_text} characters`)
  }

  let value: Record<string, unknown> | null = null
  if (form.value.trim()) {
    try {
      const parsed: unknown = JSON.parse(form.value)
      if (parsed === null) value = null
      else if (typeof parsed !== "object" || Array.isArray(parsed)) problems.push("value must be a JSON object, or left empty")
      else value = parsed as Record<string, unknown>
    } catch {
      problems.push("value is not valid JSON")
    }
  }

  if (form.citations.length === 0) {
    problems.push("a rule needs at least one citation: the source document and where in it to look")
  } else if (form.citations.length > DRAFT_LIMITS.citations) {
    problems.push(`a rule can carry at most ${DRAFT_LIMITS.citations} citations`)
  }
  const citations: AdminJurisdictionRuleCitationBody[] = form.citations.map((citation, index) => {
    const at = `citations[${index}]`
    const locator = citation.locator.trim()
    if (!citation.source_id.trim()) problems.push(`${at}: choose the source document`)
    if (!locator) problems.push(`${at}.locator is required: say where in the document to look`)
    else if (locator.length > DRAFT_LIMITS.locator) problems.push(`${at}.locator is longer than ${DRAFT_LIMITS.locator} characters`)
    if (notStated) {
      return { source_id: citation.source_id, locator }
    }
    // Verbatim: a quote is the source's own words and is not trimmed.
    if (!citation.quote.trim()) problems.push(`${at}.quote is required: the source's own words, verbatim`)
    else if (citation.quote.length > DRAFT_LIMITS.quote) problems.push(`${at}.quote is longer than ${DRAFT_LIMITS.quote} characters`)

    return { source_id: citation.source_id, locator, quote: citation.quote }
  })

  const effectiveFrom = form.effective_from.trim()
  if (effectiveFrom && !isCalendarDate(effectiveFrom)) {
    problems.push("effective_from must be a calendar date as YYYY-MM-DD, or left empty when the source states none")
  }
  const effectiveNote = form.effective_note.trim()
  if (effectiveNote.length > DRAFT_LIMITS.effective_note) {
    problems.push(`effective_note is longer than ${DRAFT_LIMITS.effective_note} characters`)
  }

  if (problems.length > 0) return { body: null, problems }

  return {
    body: {
      jurisdiction_code: rule.jurisdiction_code,
      program: rule.program as AdminJurisdictionRuleDraftBody["program"],
      rule_key: rule.rule_key,
      kind: form.kind,
      value,
      display_text: displayText,
      citations,
      effective_from: effectiveFrom || null,
      effective_note: effectiveNote || null,
    },
    problems,
  }
}

// ==================== Outcomes ====================

export type RuleAction = "review" | "withdraw" | "propose"

export type RuleActionOutcome =
  | { ok: true; action: RuleAction; title: string; detail: string | null; ruleId: string | null }
  | {
      ok: false
      action: RuleAction
      title: string
      /** The backend's own message, verbatim. */
      message: string
      /** The backend's list of reasons, when it sent one. */
      errors: string[]
      status: number | null
      type: string | null
      /** The rule moved on after the page loaded it; it must be read again. */
      stale: boolean
      /**
       * No answer the screen can read came back (a dropped connection, a
       * gateway's 5xx, a reply that is not JSON): the write may or may not
       * have been recorded, and the page must be checked, not trusted.
       */
      unknown: boolean
      advice: string | null
    }

const NOT_DONE: Record<RuleAction, string> = {
  review: "Not signed off",
  withdraw: "Not withdrawn",
  propose: "Draft not saved",
}

/** What to check when the outcome of a write is not known. */
const CHECK_WHEN_UNKNOWN: Record<RuleAction, string> = {
  review:
    "The sign-off may or may not have been recorded. The page now shows where the rule stands: check whether it reads Reviewed, in force before signing anything off again.",
  withdraw:
    "The withdrawal may or may not have been recorded. The page now shows where the rule stands: check whether it reads Withdrawn before withdrawing it again.",
  propose:
    "The draft may or may not have been saved. Check this rule's version history for a new draft before proposing it again.",
}

/** The type `postRuleAction` gives a 2xx whose body could not be read as JSON. */
export const UNREADABLE_RESPONSE = "unreadable_response"

/** A write whose outcome the screen cannot know: say so, and what to check. */
export function unknownOutcome(action: RuleAction, why: string, message: string, status: number | null, type: string | null): RuleActionOutcome {
  return {
    ok: false,
    action,
    title: `Outcome unknown: ${why}`,
    message,
    errors: [],
    status,
    type,
    stale: false,
    unknown: true,
    advice: CHECK_WHEN_UNKNOWN[action],
  }
}

/** `errors` as a refusal carries it: the module's list, or zod's flattened errors. */
export function refusalDetails(errors: unknown): string[] {
  if (Array.isArray(errors)) return errors.filter((e): e is string => typeof e === "string")
  if (errors && typeof errors === "object") {
    const flat = errors as Partial<FlattenedFieldErrors>
    const form = Array.isArray(flat.formErrors) ? flat.formErrors.filter((e) => typeof e === "string") : []
    const fields = Object.entries(flat.fieldErrors ?? {}).flatMap(([field, messages]) =>
      (Array.isArray(messages) ? messages : []).map((m) => `${field}: ${m}`)
    )

    return [...form, ...fields]
  }

  return []
}

/**
 * A refused write, in the backend's words. The message is passed through
 * as the server sent it; the title says what did not happen, and for a stale
 * page what to do next. Nothing here reads a refusal as success.
 */
export function refusalOutcome(action: RuleAction, error: unknown): RuleActionOutcome {
  const e = (error ?? {}) as { status?: unknown; type?: unknown; message?: unknown; errors?: unknown; jsonBody?: unknown }
  const status = typeof e.status === "number" ? e.status : null
  const type = typeof e.type === "string" ? e.type : null
  const message =
    typeof e.message === "string" && e.message.trim()
      ? e.message
      : `The server sent no message${status ? ` (HTTP ${status})` : ""}.`
  const errors = refusalDetails(e.errors)

  // No status: the request never got an answer (a dropped connection, a
  // timeout). The server may have recorded it all the same.
  if (status === null) return unknownOutcome(action, "no answer came back from the server", message, null, type)
  if (type === UNREADABLE_RESPONSE) return unknownOutcome(action, "the server's answer could not be read", message, status, type)
  if (status >= 500) return unknownOutcome(action, `the server failed (HTTP ${status})`, message, status, type)
  // A timeout (408) or a closed connection (499, nginx's own code), from the
  // server or from something in front of it, says nothing certain about
  // whether the write was made before it was sent.
  if (status === 408 || status === 499) {
    return unknownOutcome(action, `the request timed out or its connection was closed (HTTP ${status})`, message, status, type)
  }

  // Every refusal these routes send is JSON. Anything else (a proxy's or a
  // firewall's page) is not the backend's answer and is not read as one.
  const fromBackend = e.jsonBody !== false
  const stale = fromBackend && status === 409 && (type === "stale_review" || type === "conflict")
  let reason: string | null = null
  let advice: string | null = null
  if (status === 429) {
    // A rate limit refuses before anything is processed, wherever it sits.
    reason = "too many requests (HTTP 429); nothing was recorded"
    advice = "Wait a moment, then try again."
  } else if (status === 425) {
    // "Too Early": the server would not risk processing a request that could be replayed.
    reason = "the server would not process the request yet (HTTP 425); nothing was recorded"
    advice = "Try again."
  } else if (!fromBackend) {
    reason = `refused by something in front of the server (HTTP ${status})`
  } else if (stale) {
    reason = "the rule changed after this page loaded it"
    advice =
      action === "review"
        ? "Nothing was signed. The page now shows the rule as it stands: read it again, against its sources, before signing anything off."
        : "Nothing was changed. The page now shows the rule as it stands: read it again before acting on it."
  } else if (status === 409 && type === "content_hash_mismatch") {
    reason = "the stored text no longer matches its hash"
  } else if (status === 403) {
    // Only the backend's own reviewer refusal says this. Its other 403s (an
    // API key on a write, the CSRF guard's cross-site refusal) are not about
    // reviewers, and their message says what they are.
    reason = action === "review" && type === "not_a_reviewer" ? "your login is not accepted as a reviewer" : "the server refused the request (HTTP 403)"
  } else if (status === 404) {
    reason = "this rule version was not found"
  } else if (status === 400) {
    reason = "the server refused the request"
  } else if (status === 401) {
    reason = "your session has ended; sign in again"
  }

  return {
    ok: false,
    action,
    title: reason ? `${NOT_DONE[action]}: ${reason}` : NOT_DONE[action],
    message,
    errors,
    status,
    type,
    stale,
    unknown: false,
    advice,
  }
}

/**
 * Send a write the screen has checked, and say what happened. Sends nothing,
 * and returns null, while `submission.body` is null: an incomplete
 * confirmation, reason or draft never reaches the server. A refusal comes
 * back as an outcome with `ok: false`, never as success.
 */
export async function submitRuleAction<B, R>(
  action: RuleAction,
  submission: Submission<B>,
  send: (body: B) => Promise<R>,
  describe: (result: R) => { title: string; detail: string | null; ruleId?: string | null }
): Promise<RuleActionOutcome | null> {
  if (submission.body === null) return null
  let result: R
  try {
    result = await send(submission.body)
  } catch (error) {
    return refusalOutcome(action, error)
  }

  // A 2xx the screen cannot describe (a body of the wrong shape) is not a
  // success it can report: whether the write landed is not known.
  let described: ReturnType<typeof describe>
  try {
    described = describe(result)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)

    return unknownOutcome(action, "the server's answer could not be read", message, null, UNREADABLE_RESPONSE)
  }
  const { title, detail, ruleId = null } = described

  return { ok: true, action, title, detail, ruleId }
}

/**
 * Wrap an async action so that a second call while the first is still
 * running does nothing. A double click on Mark reviewed sends one request:
 * React's `disabled` lands only after a re-render, and TanStack Query
 * publishes `isPending` on a timer, so neither alone stops a fast second
 * click.
 */
export function singleFlight<A extends unknown[]>(action: (...args: A) => Promise<void>): (...args: A) => Promise<void> {
  let running = false

  return async (...args: A) => {
    if (running) return
    running = true
    try {
      await action(...args)
    } finally {
      running = false
    }
  }
}

// ==================== The list ====================

/** Whether a reviewed version has a draft correcting it, waiting for review. */
export const correctionPending = (rule: AdminJurisdictionRule, all: AdminJurisdictionRule[]) =>
  rule.standing === "reviewed_in_force" &&
  all.some((other) => sameRule(other, rule) && other.standing === "pending_draft")

const sameRule = (a: AdminJurisdictionRule, b: AdminJurisdictionRule) =>
  a.jurisdiction_code === b.jurisdiction_code && a.program === b.program && a.rule_key === b.rule_key

const ruleId = (r: Pick<AdminJurisdictionRule, "jurisdiction_code" | "program" | "rule_key">) =>
  `${r.jurisdiction_code}\u0000${r.program}\u0000${r.rule_key}`

/**
 * The versions a reader of the rules needs by default: per rule, the ones in
 * force (the reviewed version, and a draft waiting for review, which may sit
 * beside it as a correction). A rule with nothing in force (every version
 * withdrawn) shows its newest version, so it does not vanish from the list.
 * Superseded versions, and withdrawn ones a later version replaced, are
 * history.
 */
export function currentVersions(rules: AdminJurisdictionRule[]): AdminJurisdictionRule[] {
  const byRule = new Map<string, AdminJurisdictionRule[]>()
  for (const rule of rules) {
    const key = ruleId(rule)
    byRule.set(key, [...(byRule.get(key) ?? []), rule])
  }
  const out: AdminJurisdictionRule[] = []
  for (const versions of byRule.values()) {
    const live = versions.filter((v) => inForce(v.standing))
    if (live.length > 0) out.push(...live)
    else out.push(versions.reduce((newest, v) => (v.version > newest.version ? v : newest)))
  }

  return out
}

export type RuleGroup = {
  jurisdiction_code: string
  jurisdiction_name: string | null
  program: string
  coverage: AdminJurisdictionCoverage | null
  rows: AdminJurisdictionRule[]
}

/**
 * The list, grouped by jurisdiction and program. Rows follow the order
 * coverage requires its keys in (the order of the sources), then any other key
 * alphabetically; versions of one rule newest first. Every opened
 * jurisdiction gets a group, with or without rules on file.
 */
export function groupRules(
  rules: AdminJurisdictionRule[],
  coverage: AdminJurisdictionCoverage[],
  options: { history: boolean }
): RuleGroup[] {
  const shown = options.history ? rules : currentVersions(rules)
  const groups = new Map<string, RuleGroup>()
  const groupKey = (code: string, program: string) => `${code}\u0000${program}`
  const coverageOf = (code: string, program: string) =>
    coverage.find((c) => c.jurisdiction_code === code && c.program === program) ?? null

  for (const c of coverage) {
    if (!c.opened) continue
    groups.set(groupKey(c.jurisdiction_code, c.program), {
      jurisdiction_code: c.jurisdiction_code,
      jurisdiction_name: c.jurisdiction_name,
      program: c.program,
      coverage: c,
      rows: [],
    })
  }
  for (const rule of shown) {
    const key = groupKey(rule.jurisdiction_code, rule.program)
    let group = groups.get(key)
    if (!group) {
      const c = coverageOf(rule.jurisdiction_code, rule.program)
      group = {
        jurisdiction_code: rule.jurisdiction_code,
        jurisdiction_name: c?.jurisdiction_name ?? null,
        program: rule.program,
        coverage: c,
        rows: [],
      }
      groups.set(key, group)
    }
    group.rows.push(rule)
  }

  for (const group of groups.values()) {
    const required = group.coverage?.required_rule_keys ?? []
    const rank = (key: string) => {
      const at = required.indexOf(key)

      return at === -1 ? required.length : at
    }
    group.rows.sort(
      (a, b) => rank(a.rule_key) - rank(b.rule_key) || a.rule_key.localeCompare(b.rule_key) || b.version - a.version
    )
  }

  return [...groups.values()].sort(
    (a, b) => a.jurisdiction_code.localeCompare(b.jurisdiction_code) || a.program.localeCompare(b.program)
  )
}

// ==================== History and diff ====================

/** The version before this one in its rule's history, if the history has it. */
export function previousVersion(
  rule: AdminJurisdictionRule,
  history: AdminJurisdictionRule[]
): AdminJurisdictionRule | null {
  let previous: AdminJurisdictionRule | null = null
  for (const v of history) {
    if (!sameRule(v, rule) || v.version >= rule.version) continue
    if (!previous || v.version > previous.version) previous = v
  }

  return previous
}

export type DiffPart = { kind: "same" | "added" | "removed"; text: string }

/** Past this many token pairs the diff gives up on alignment and shows the whole text replaced. */
const DIFF_CELL_LIMIT = 4_000_000

/**
 * A word-level diff of two texts (words and the whitespace between them are
 * tokens; a longest common subsequence aligns them). Concatenating the `same`
 * and `removed` parts gives `before` back; `same` and `added` give `after`.
 */
export function diffWords(before: string, after: string): DiffPart[] {
  const a = before.match(/\s+|\S+/g) ?? []
  const b = after.match(/\s+|\S+/g) ?? []
  const parts: DiffPart[] = []
  const push = (kind: DiffPart["kind"], text: string) => {
    if (!text) return
    const last = parts[parts.length - 1]
    if (last && last.kind === kind) last.text += text
    else parts.push({ kind, text })
  }

  if (a.length * b.length > DIFF_CELL_LIMIT) {
    push("removed", before)
    push("added", after)

    return parts
  }

  // lcs[i][j]: length of the longest common subsequence of a[i..] and b[j..].
  const width = b.length + 1
  const lcs = new Uint32Array((a.length + 1) * width)
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      lcs[i * width + j] =
        a[i] === b[j] ? lcs[(i + 1) * width + j + 1] + 1 : Math.max(lcs[(i + 1) * width + j], lcs[i * width + j + 1])
    }
  }
  let i = 0
  let j = 0
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      push("same", a[i])
      i++
      j++
    } else if (lcs[(i + 1) * width + j] >= lcs[i * width + j + 1]) {
      push("removed", a[i])
      i++
    } else {
      push("added", b[j])
      j++
    }
  }
  while (i < a.length) push("removed", a[i++])
  while (j < b.length) push("added", b[j++])

  return parts
}

/** JSON with object keys sorted, so two values that differ only in key order (as JSONB returns them) compare equal. */
function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null"
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`
  const record = value as Record<string, unknown>

  return `{${Object.keys(record)
    .filter((k) => record[k] !== undefined)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableJson(record[k])}`)
    .join(",")}}`
}

/** What else differs from the previous version, besides the display text. */
export function otherChanges(previous: AdminJurisdictionRule, rule: AdminJurisdictionRule): string[] {
  const changes: string[] = []
  if (previous.kind !== rule.kind) changes.push("kind")
  if (stableJson(previous.value ?? null) !== stableJson(rule.value ?? null)) changes.push("structured value")
  if (stableJson(previous.citations) !== stableJson(rule.citations)) changes.push("citations")
  if ((previous.effective_from ?? null) !== (rule.effective_from ?? null)) changes.push("effective date")
  if ((previous.effective_note ?? null) !== (rule.effective_note ?? null)) changes.push("effective note")

  return changes
}
