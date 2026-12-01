/**
 * Test data for the Jurisdiction rules specs, shaped as the admin routes
 * return it (`GET /admin/jurisdiction-rules`, `/:id`, `/admin/jurisdiction-coverage`).
 * The two documents and the quotes are South Carolina's, as seeded by
 * `backend/src/modules/jurisdiction-rules/seeds/us-sc-home-based-food.ts`.
 * Imported only by specs.
 */

import type {
  AdminJurisdictionCoverage,
  AdminJurisdictionRule,
  RuleCitation,
  RuleCitationSource,
} from "@custom-types/jurisdiction-rule"

export const FACT_SHEET_ID = "jsrc_fact_sheet"
export const FAQ_ID = "jsrc_faq"

export const FACT_SHEET: RuleCitationSource = {
  issuer: "South Carolina Department of Agriculture",
  title: "Home-Based Food Production (Cottage Law)",
  url: "https://agriculture.sc.gov/retail-food-safety",
  document_id: "CPD Form #2210",
  document_date: "2026-05-01",
  document_date_note: "Printed in the footer as 5/1/26.",
  retrieved_at: "2026-11-17",
  archive_ref: "docs/sources/us-sc/scda-cpd-2210-home-based-food-production-2026-05-01.pdf",
  notes: "One-page fact sheet.",
}
export const FACT_SHEET_SHA = "b19c9924721c9219b54f6c859e4733b97e8ad86caa7b29c13df0d8647fe7712c"

export const FAQ: RuleCitationSource = {
  issuer: "South Carolina Department of Agriculture",
  title: "Are you interested in selling food out of your home?",
  url: "https://agriculture.sc.gov/wp-content/uploads/2025/07/RF_SellingFoodFromHomeFAQ2025.pdf",
  document_id: null,
  document_date: null,
  document_date_note: "No date or form number is printed on the document.",
  retrieved_at: "2026-11-17",
  archive_ref: "docs/sources/us-sc/scda-selling-food-from-home-faq-2025.pdf",
  notes: null,
}
export const FAQ_SHA = "f1f6d6f95464188b0cbf261731f562422823dced8eda993fd7a7faeb34a3ef61"

export const LABEL_STATEMENT =
  "PROCESSED AND PREPARED BY A HOME-BASED FOOD PRODUCTION OPERATION THAT IS NOT SUBJECT TO SOUTH CAROLINA’S FOOD SAFETY REGULATIONS."

const factSheet = (locator: string, quote: string | null): RuleCitation => ({
  source_id: FACT_SHEET_ID,
  source_sha256: FACT_SHEET_SHA,
  source: FACT_SHEET,
  locator,
  quote,
})

const faq = (locator: string, quote: string | null): RuleCitation => ({
  source_id: FAQ_ID,
  source_sha256: FAQ_SHA,
  source: FAQ,
  locator,
  quote,
})

const hash = (digit: string) => digit.repeat(64)

const base = {
  jurisdiction_code: "US-SC",
  program: "home_based_food",
  value: null,
  effective_from: null,
  effective_note: "Neither source states when this took effect.",
  proposed_by_user_id: null,
  reviewed_by_user_id: null,
  reviewer_name: null,
  reviewer_email: null,
  reviewed_at: null,
  review_note: null,
  superseded_by_rule_id: null,
  superseded_at: null,
  withdrawn_at: null,
  withdrawn_by_user_id: null,
  withdrawn_reason: null,
  created_at: "2026-11-18T15:00:00.000Z",
  updated_at: "2026-11-18T15:00:00.000Z",
} as const

const reviewed = {
  review_status: "reviewed",
  reviewed_by_user_id: "user_owner",
  reviewer_name: "Pat Owner",
  reviewer_email: "owner@example.test",
  reviewed_at: "2026-11-20T17:30:00.000Z",
} as const

const statementCitation = factSheet(
  'Section "Labeling", item 4',
  "A statement printed in all capital letters and in a color that provides a clear contrast to the background that reads: " +
    LABEL_STATEMENT
)

/** label.statement v1: reviewed, then superseded by v2's sign-off. */
export const statementV1: AdminJurisdictionRule = {
  ...base,
  ...reviewed,
  id: "jrule_statement_v1",
  rule_key: "label.statement",
  version: 1,
  kind: "requirement",
  display_text: "The label must carry this statement: " + LABEL_STATEMENT,
  citations: [statementCitation],
  content_sha256: hash("1"),
  reviewed_at: "2026-11-19T10:00:00.000Z",
  superseded_by_rule_id: "jrule_statement_v2",
  superseded_at: "2026-11-20T17:30:00.000Z",
  standing: "superseded",
}

/** label.statement v2: the reviewed version in force. */
export const statementV2: AdminJurisdictionRule = {
  ...base,
  ...reviewed,
  id: "jrule_statement_v2",
  rule_key: "label.statement",
  version: 2,
  kind: "requirement",
  display_text:
    "The label must carry this statement, printed in all capital letters and in a color that clearly contrasts with the background: " +
    LABEL_STATEMENT,
  citations: [statementCitation],
  content_sha256: hash("2"),
  proposed_by_user_id: "user_editor",
  review_note: "Checked against the fact sheet.",
  standing: "reviewed_in_force",
}

/** label.statement v3: a correction to v2, waiting for review. */
export const statementV3: AdminJurisdictionRule = {
  ...base,
  review_status: "draft",
  id: "jrule_statement_v3",
  rule_key: "label.statement",
  version: 3,
  kind: "requirement",
  display_text:
    "The label must carry this statement, in all capital letters and in a color that clearly contrasts with its background: " +
    LABEL_STATEMENT,
  citations: [statementCitation],
  content_sha256: hash("3"),
  proposed_by_user_id: "user_editor",
  created_at: "2026-11-21T09:00:00.000Z",
  standing: "pending_draft",
}

/** permit.retail_food_permit v1: a seeded draft citing both documents. */
export const permitDraft: AdminJurisdictionRule = {
  ...base,
  review_status: "draft",
  id: "jrule_permit_v1",
  rule_key: "permit.retail_food_permit",
  version: 1,
  kind: "fact",
  value: { retail_food_permit_required: false },
  display_text:
    "A home-based food producer is not required to obtain a retail food permit from the South Carolina Department of Agriculture (SCDA).",
  citations: [
    factSheet(
      'Section "What is home-based food production?", second sentence',
      "Home-based food producers are not required to obtain a retail food permit from the South Carolina Department of Agriculture."
    ),
    faq(
      "Page 1, answer to the first question, fourth paragraph",
      "The Home-based Food Production Law, also commonly referred to as the “Cottage Law” allows for certain foods that do not require time or temperature control to be sold without inspection or a permit."
    ),
  ],
  content_sha256: hash("4"),
  standing: "pending_draft",
}

/** sales.annual_cap v1: a not_stated draft, both documents read in full. */
export const annualCapDraft: AdminJurisdictionRule = {
  ...base,
  review_status: "draft",
  id: "jrule_cap_v1",
  rule_key: "sales.annual_cap",
  version: 1,
  kind: "not_stated",
  display_text: "Neither source names an annual sales cap.",
  citations: [
    factSheet("Whole document (1 page), read in full", null),
    faq("Whole document (2 pages), read in full", null),
  ],
  content_sha256: hash("5"),
  standing: "pending_draft",
}

/** claims.health v1: withdrawn while still a draft; nothing in force for the key. */
export const healthWithdrawn: AdminJurisdictionRule = {
  ...base,
  review_status: "draft",
  id: "jrule_health_v1",
  rule_key: "claims.health",
  version: 1,
  kind: "prohibition",
  display_text: "No health claims may be made about food produced in a home-based food operation.",
  citations: [
    factSheet(
      'Section "Labeling", closing sentence',
      "No health claims may be made in association with foods produced in a home-based food operation."
    ),
  ],
  content_sha256: hash("6"),
  withdrawn_at: "2026-11-21T12:00:00.000Z",
  withdrawn_by_user_id: "user_editor",
  withdrawn_reason: "Wording to be checked against the fact sheet again.",
  standing: "withdrawn",
}

/** Every version, in the backend's list order: code, program, key, newest version first. */
export const ALL_RULES: AdminJurisdictionRule[] = [
  healthWithdrawn,
  statementV3,
  statementV2,
  statementV1,
  permitDraft,
  annualCapDraft,
]

export const SC_COVERAGE: AdminJurisdictionCoverage = {
  jurisdiction_code: "US-SC",
  jurisdiction_name: "South Carolina",
  program: "home_based_food",
  opened: true,
  status: "draft",
  status_changed_at: "2026-11-18T15:00:00.000Z",
  required_rule_keys: ["permit.retail_food_permit", "label.statement", "claims.health", "sales.annual_cap"],
  required_keys_not_reviewed: ["permit.retail_food_permit", "claims.health", "sales.annual_cap"],
}

export const NC_COVERAGE: AdminJurisdictionCoverage = {
  jurisdiction_code: "US-NC",
  jurisdiction_name: "North Carolina",
  program: "home_based_food",
  opened: false,
  status: "not_covered",
  status_changed_at: null,
  required_rule_keys: [],
  required_keys_not_reviewed: [],
}

/** The versions of one rule, newest first, as `GET /admin/jurisdiction-rules/:id` returns its `history`. */
export const historyOf = (rule: AdminJurisdictionRule) =>
  ALL_RULES.filter((r) => r.rule_key === rule.rule_key).sort((a, b) => b.version - a.version)
