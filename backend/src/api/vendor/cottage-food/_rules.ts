import type { MedusaContainer } from "@medusajs/framework/types"
import type { CottageFoodRule, CottageFoodRuleSource, CottageFoodRuleView } from "../../../modules/cottage-food"
import { JURISDICTION_RULES_MODULE, usJurisdictionName } from "../../../modules/jurisdiction-rules"
import type { RuleViewEntry } from "../../../modules/jurisdiction-rules"
import type JurisdictionRulesModuleService from "../../../modules/jurisdiction-rules/service"
import { createLogger } from "../../../shared/logger"
import { platesOn } from "./_helpers"

const log = createLogger("api/vendor/cottage-food/_rules")

/**
 * The one place the cottage-food routes read the jurisdiction-rule store
 * (Plates pilot, Phase 6; not a route file).
 *
 * It turns the seller's state (the profile's derived code) into the rule view
 * the cottage-food module is handed: `modules/cottage-food/rules.ts` reads
 * whatever it is given and never resolves the store itself. Used by the
 * vendor cottage-food routes and by the two store disclosure routes.
 *
 * - **Only with FF_PLATES_V1 on.** Off, every function here answers
 *   `undefined` without touching the store, and the module answers what it
 *   answered before Phase 6.
 * - **A seller's view holds drafts, marked; a buyer's holds reviewed rules
 *   only.** The buyer view asks the store for no drafts and drops any that
 *   come back, so a draft cannot reach a store response through here.
 * - **Never a refusal.** A profile with no state, or a state FBM has not
 *   read, gets a view with `coverage: "not_covered"` and no rules; a store
 *   that cannot be read gets `"unavailable"` and no rules, and the save, the
 *   label or the page goes ahead as it would without rules.
 *
 * `modules/jurisdiction-rules/__tests__/information-only.unit.spec.ts` lists
 * this file as a reader of the store, and the cottage-food guard
 * (`modules/cottage-food/__tests__/jurisdiction-information-only.unit.spec.ts`)
 * lists it as a reader of the profile's code; both pin who imports it.
 */

/** The program the cottage-food routes read. The pilot has one. */
export const COTTAGE_FOOD_RULE_PROGRAM = "home_based_food"

type HasCode = { jurisdiction_code?: string | null } | null | undefined
type Loader = () => Promise<HasCode>

/**
 * The seller's view of the rules for their own state, or `undefined` with the
 * flag off. The profile is loaded only when the flag is on, so a flag-off
 * request reads nothing it did not read before.
 */
export async function sellerRuleView(scope: MedusaContainer, loadProfile: Loader): Promise<CottageFoodRuleView | undefined> {
  if (!platesOn()) return undefined
  return readView(scope, (await loadProfile())?.jurisdiction_code ?? null, "seller")
}

/** What a buyer is shown for one seller's state: reviewed rules only. `undefined` with the flag off. */
export async function buyerRuleView(scope: MedusaContainer, profile: HasCode): Promise<CottageFoodRuleView | undefined> {
  if (!platesOn()) return undefined
  return readView(scope, profile?.jurisdiction_code ?? null, "buyer")
}

/**
 * Buyer views for many sellers, one store read per state. Keyed by the
 * profile object passed in. Empty with the flag off.
 */
export async function buyerRuleViews<P extends object>(
  scope: MedusaContainer,
  profiles: P[]
): Promise<Map<P, CottageFoodRuleView>> {
  const out = new Map<P, CottageFoodRuleView>()
  if (!platesOn()) return out
  const codeOf = (profile: P) => (profile as NonNullable<HasCode>).jurisdiction_code ?? null
  const byState = new Map<string | null, Promise<CottageFoodRuleView>>()
  for (const profile of profiles) {
    const code = codeOf(profile)
    if (!byState.has(code)) byState.set(code, readView(scope, code, "buyer"))
  }
  for (const profile of profiles) out.set(profile, await byState.get(codeOf(profile))!)
  return out
}

async function readView(
  scope: MedusaContainer,
  code: string | null,
  audience: CottageFoodRuleView["audience"]
): Promise<CottageFoodRuleView> {
  if (!code) return { audience, jurisdiction: { code: null, name: null, coverage: "not_covered" }, rules: [] }
  try {
    const store = scope.resolve<JurisdictionRulesModuleService>(JURISDICTION_RULES_MODULE)
    const view = await store.getRuleView(code, COTTAGE_FOOD_RULE_PROGRAM, { includeDrafts: audience === "seller" })
    const rules = view.rules
      .filter((item): item is RuleViewEntry => !item.placeholder)
      .filter((rule) => audience === "seller" || rule.review_status === "reviewed")
      .map(toRule)
    return { audience, jurisdiction: { code, name: view.jurisdiction_name, coverage: view.coverage.status }, rules }
  } catch (error) {
    // Information only: a rule store that cannot be read is shown as such and
    // refuses nothing. The caller answers as it would with no rules on file.
    log.warn("[cottage-food rules] the jurisdiction-rule store could not be read; answering without rules", {
      jurisdiction: code,
      error: error instanceof Error ? error.message : String(error),
    })
    return { audience, jurisdiction: { code, name: usJurisdictionName(code), coverage: "unavailable" }, rules: [] }
  }
}

const iso = (value: unknown): string | null => {
  if (value === null || value === undefined) return null
  const date = value instanceof Date ? value : new Date(String(value))
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
}

function toRule(entry: RuleViewEntry): CottageFoodRule {
  const sources: CottageFoodRuleSource[] = []
  const seen = new Set<string>()
  for (const citation of entry.citations) {
    const source = citation.source
    if (!source || seen.has(source.id)) continue
    seen.add(source.id)
    sources.push({
      title: source.title,
      issuer: source.issuer,
      document_id: source.document_id,
      document_date: source.document_date,
      url: source.url,
    })
  }
  return {
    rule_key: entry.rule_key,
    rule_id: entry.id,
    version: entry.version,
    kind: entry.kind,
    review_status: entry.review_status,
    content_sha256: entry.content_sha256,
    display_text: entry.display_text,
    value: entry.value,
    reviewed_at: iso(entry.reviewed_at),
    sources,
  }
}
