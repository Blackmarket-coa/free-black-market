/**
 * The jurisdiction-rule store (Plates pilot, phase 2) as the admin routes
 * return it. Taken from the backend, not guessed:
 *
 * - vocabularies and the citation shape:
 *   `backend/src/modules/jurisdiction-rules/types.ts`;
 * - the row shapes, `standing` and the coverage listing:
 *   `backend/src/modules/jurisdiction-rules/service.ts`
 *   (`JurisdictionRuleRecord`, `JurisdictionSourceRecord`,
 *   `RuleVersionStanding`, `listCoverage`, `MarkReviewedResult`);
 * - the request bodies, the responses and the refusals:
 *   `backend/src/api/admin/jurisdiction-rules/**`,
 *   `backend/src/api/admin/jurisdiction-coverage/route.ts` and
 *   `backend/src/api/admin/jurisdiction-sources/route.ts`.
 *
 * `routes/jurisdiction-rules/rule-review.spec.ts` reads those files and fails
 * if the vocabularies or the request fields drift from these.
 *
 * Timestamps arrive as ISO strings. `document_date`, `retrieved_at` and
 * `effective_from` are calendar dates as text (`2026-05-01`), never
 * timestamps: they are shown as stored and never parsed into a `Date`, which
 * would show the day before to anyone west of Greenwich.
 */

export type JurisdictionProgram = "home_based_food"

export type RuleKind = "requirement" | "permission" | "prohibition" | "fact" | "not_stated"

export type RuleReviewStatus = "draft" | "reviewed"

/** Where one version stands in its rule's history (`standingOf` in the service). */
export type RuleStanding = "pending_draft" | "reviewed_in_force" | "superseded" | "withdrawn"

export type CoverageStatus = "not_covered" | "draft" | "covered" | "withdrawn"

/**
 * The details of a cited document, copied into the citation from the source
 * row when the version was written and covered by the version's content hash.
 * This copy is what a reviewer reads, not the live source row.
 */
export type RuleCitationSource = {
  issuer: string
  title: string
  url: string | null
  document_id: string | null
  document_date: string | null
  document_date_note: string | null
  retrieved_at: string
  archive_ref: string
  notes: string | null
}

/** One citation as stored. `quote` is null only on a `not_stated` rule. */
export type RuleCitation = {
  source_id: string
  /** SHA-256 of the archived file the quote is attributed to. */
  source_sha256: string
  /** Null only if the stored JSON lacks it; the service reads it defensively too. */
  source: RuleCitationSource | null
  locator: string
  quote: string | null
}

/** A row of `jurisdiction_rule`, as the service returns it. */
export type AdminJurisdictionRuleVersion = {
  id: string
  jurisdiction_code: string
  program: string
  rule_key: string
  version: number
  kind: RuleKind
  value: unknown
  display_text: string
  citations: RuleCitation[]
  effective_from: string | null
  effective_note: string | null
  /** What a sign-off sends back as `expected_content_sha256`. */
  content_sha256: string
  /** Null only for a version the seed script wrote. */
  proposed_by_user_id: string | null
  review_status: RuleReviewStatus
  reviewed_by_user_id: string | null
  reviewer_name: string | null
  reviewer_email: string | null
  reviewed_at: string | null
  review_note: string | null
  superseded_by_rule_id: string | null
  superseded_at: string | null
  withdrawn_at: string | null
  withdrawn_by_user_id: string | null
  withdrawn_reason: string | null
  created_at: string
  updated_at: string
}

/** A version from `listRuleVersions`: the row plus where it stands. */
export type AdminJurisdictionRule = AdminJurisdictionRuleVersion & { standing: RuleStanding }

/** A row of `jurisdiction_source`: an archived document rules can cite. */
export type AdminJurisdictionSource = {
  id: string
  jurisdiction_code: string
  issuer: string
  title: string
  url: string | null
  document_id: string | null
  document_date: string | null
  document_date_note: string | null
  retrieved_at: string
  content_sha256: string
  archive_ref: string
  notes: string | null
  created_at: string
  updated_at: string
}

/** One state or DC from `GET /admin/jurisdiction-coverage` (`listCoverage`). */
export type AdminJurisdictionCoverage = {
  jurisdiction_code: string
  jurisdiction_name: string
  program: string
  /** Whether a seed has opened it. False for every state no seed has opened. */
  opened: boolean
  status: CoverageStatus
  status_changed_at: string | null
  required_rule_keys: string[]
  required_keys_not_reviewed: string[]
}

/** A row of `jurisdiction_coverage`, as the write routes return it. */
export type AdminJurisdictionCoverageRecord = {
  id: string
  jurisdiction_code: string
  program: string
  status: CoverageStatus
  required_rule_keys: string[]
  status_changed_at: string
}

export type AdminJurisdictionRuleListParams = {
  jurisdiction_code?: string
  program?: JurisdictionProgram
  rule_key?: string
}

/** `GET /admin/jurisdiction-rules`: every version on file, history included. */
export type AdminJurisdictionRuleListResponse = { rules: AdminJurisdictionRule[]; count: number }

/**
 * `GET /admin/jurisdiction-rules/:id`: the version, every version of the same
 * rule (newest first, this one included), and the live rows of the sources
 * this version cites.
 */
export type AdminJurisdictionRuleResponse = {
  rule: AdminJurisdictionRule
  history: AdminJurisdictionRule[]
  sources: AdminJurisdictionSource[]
}

export type AdminJurisdictionCoverageResponse = {
  program: string
  jurisdictions: AdminJurisdictionCoverage[]
  count: number
}

export type AdminJurisdictionSourceListParams = { jurisdiction_code?: string }

export type AdminJurisdictionSourceListResponse = { sources: AdminJurisdictionSource[]; count: number }

/**
 * `POST /admin/jurisdiction-rules/:id/review` (`ReviewBody`). The reviewer is
 * the logged-in admin; nothing in the body names one.
 */
export type AdminJurisdictionRuleReviewBody = {
  expected_content_sha256: string
  note?: string | null
}

export type AdminJurisdictionRuleReviewResponse = {
  rule: AdminJurisdictionRuleVersion
  /** The reviewed version this one replaced, if there was one. */
  superseded_rule_id: string | null
  coverage: AdminJurisdictionCoverageRecord
}

/** `POST /admin/jurisdiction-rules/:id/withdraw` (`WithdrawBody`). */
export type AdminJurisdictionRuleWithdrawBody = { reason: string }

export type AdminJurisdictionRuleWithdrawResponse = {
  rule: AdminJurisdictionRuleVersion
  coverage: AdminJurisdictionCoverageRecord
}

/** One citation as a draft proposes it. The service copies in the source's hash and details. */
export type AdminJurisdictionRuleCitationBody = {
  source_id: string
  locator: string
  /** Left out on a `not_stated` rule. */
  quote?: string | null
}

/**
 * `POST /admin/jurisdiction-rules` (`CreateDraftBody`, strict: any other key
 * is a 400). A later version of an existing key is how a correction is
 * proposed.
 */
export type AdminJurisdictionRuleDraftBody = {
  jurisdiction_code: string
  program?: JurisdictionProgram
  rule_key: string
  kind: RuleKind
  value?: Record<string, unknown> | null
  display_text: string
  citations: AdminJurisdictionRuleCitationBody[]
  effective_from?: string | null
  effective_note?: string | null
}

export type AdminJurisdictionRuleDraftResponse = {
  rule: AdminJurisdictionRuleVersion
  superseded_draft_id: string | null
  coverage: AdminJurisdictionCoverageRecord
}

/** zod's `flattenError`, as `rejectBody` sends it. */
export type FlattenedFieldErrors = {
  formErrors: string[]
  fieldErrors: Record<string, string[] | undefined>
}

/**
 * Every refusal these routes send: `{ type, message }`, with `errors` either
 * the module's list of problems (`sendRuleError`) or zod's flattened errors
 * (`rejectBody`).
 */
export type AdminJurisdictionRuleErrorBody = {
  type?: string
  message?: string
  errors?: string[] | FlattenedFieldErrors
}
