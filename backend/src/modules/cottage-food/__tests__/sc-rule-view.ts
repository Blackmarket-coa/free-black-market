import {
  US_SC_HOME_BASED_FOOD_RULES,
  US_SC_LABEL_STATEMENT,
  US_SC_SOURCES,
} from "../../jurisdiction-rules/seeds/us-sc-home-based-food"
import type { CottageFoodRule, CottageFoodRuleView } from "../rules"

/**
 * A rule view built from South Carolina's real seed (the sixteen rules as
 * phase 2 wrote them), for the cottage-food module's unit specs. Not a spec.
 *
 * `reviewed` says which keys are signed off; every other key is a draft, as
 * a seller is shown it. A buyer's view (`audience: "buyer"`) leaves the
 * drafts out, as `api/vendor/cottage-food/_rules.ts` builds it.
 */
export const STATEMENT = US_SC_LABEL_STATEMENT

export function scRule(key: string, reviewed: boolean, version = 1, overrides: Partial<CottageFoodRule> = {}): CottageFoodRule {
  const seed = US_SC_HOME_BASED_FOOD_RULES.find((rule) => rule.rule_key === key)
  if (!seed) throw new Error(`no seeded rule ${key}`)
  const sources = [...new Set(seed.citations.map((c) => c.source))].map((k) => {
    const source = US_SC_SOURCES.find((s) => s.key === k)!
    return { title: source.title, issuer: source.issuer, document_id: source.document_id, document_date: source.document_date, url: source.url }
  })
  return {
    rule_key: key,
    rule_id: `rule_${key.replace(/\W/g, "_")}_v${version}`,
    version,
    kind: seed.kind,
    review_status: reviewed ? "reviewed" : "draft",
    content_sha256: `${"0".repeat(63)}${version}`,
    display_text: seed.display_text,
    value: seed.value,
    reviewed_at: reviewed ? "2026-11-28T12:00:00.000Z" : null,
    sources,
    ...overrides,
  }
}

export function scView(
  reviewed: "all" | "none" | string[],
  audience: "seller" | "buyer" = "seller",
  only?: string[]
): CottageFoodRuleView {
  const keys = only ?? US_SC_HOME_BASED_FOOD_RULES.map((rule) => rule.rule_key)
  const isReviewed = (key: string) => reviewed === "all" || (Array.isArray(reviewed) && reviewed.includes(key))
  const rules = keys.map((key) => scRule(key, isReviewed(key))).filter((rule) => audience === "seller" || rule.review_status === "reviewed")
  const all = keys.every(isReviewed)
  return {
    audience,
    jurisdiction: { code: "US-SC", name: "South Carolina", coverage: all ? "covered" : "draft" },
    rules,
  }
}

export const notCovered = (code: string | null = "US-GA", name: string | null = "Georgia"): CottageFoodRuleView => ({
  audience: "seller",
  jurisdiction: { code, name: code ? name : null, coverage: "not_covered" },
  rules: [],
})
