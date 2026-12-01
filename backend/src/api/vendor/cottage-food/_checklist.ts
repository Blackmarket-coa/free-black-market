import type { CottageFoodRuleView } from "../../../modules/cottage-food"
import {
  RULE_KEYS,
  allergenDetailsOf,
  allergenKeys,
  idLineLabelOf,
  ingredientNames,
  placeName,
  reviewedRuleFor,
  ruleFor,
  sourcesSay,
  statementTextOf,
  type CottageFoodRule,
  type LabelFields,
} from "../../../modules/cottage-food/rules"

/**
 * The onboarding checklist (not a route file): what a seller might still want
 * to fill in. A prompt, never a gate: every item is optional, and a seller can
 * sell with none of them done.
 *
 * - **No rule view** (FF_PLATES_V1 off): the six items the onboarding route
 *   built before Plates phase 6, word for word.
 * - **A view with no rules** (a state FBM has not read, no state, or the
 *   store unavailable): the same items, worded for a state whose rules FBM
 *   does not know ("if your state issues a permit…"), each with `kind` and
 *   `rule: null`.
 * - **A view with rules** (South Carolina): the items follow the rules, the
 *   seller's view of them, drafts included and marked: the name and address
 *   or the ID, ingredients by weight, allergens and the tree-nut species, the
 *   statement, and two items to read (the foods not allowed, sales within the
 *   state). The permit, cap, food-handler and meal-limit items are dropped
 *   where a rule covers them. `read` items are `done`, so they never count in
 *   `remaining`.
 */

export interface ChecklistItem {
  key: string
  label: string
  done: boolean
  /** Why a home producer would want this filled in. */
  why: string
  /** With a rule view: `fill_in` (something to enter) or `read` (something to know). */
  kind?: "fill_in" | "read"
  /** With a rule view: the rule the item comes from, or null for the module's own prompts. */
  rule?: { rule_key: string; version: number; review_status: "draft" | "reviewed"; is_draft: boolean } | null
}

/** The profile fields the checklist reads. */
export type ChecklistProfile = {
  operation_type?: string | null
  jurisdiction_label?: string | null
  state_code?: string | null
  label_disclosure_text?: string | null
  label_business_name?: string | null
  label_address?: string | null
  permit_number?: string | null
  annual_sales_cap_cents?: unknown
  food_handler_cert_number?: string | null
  daily_meal_cap?: number | null
  weekly_meal_cap?: number | null
  registration_id?: string | null
}

const tracksMealsFor = (profile: ChecklistProfile) =>
  profile.operation_type === "HOME_KITCHEN" || profile.operation_type === "BOTH"

/** The checklist as the onboarding route built it before Plates phase 6. Kept verbatim. */
function checklistBefore(profile: ChecklistProfile): ChecklistItem[] {
  const checklist: ChecklistItem[] = [
    {
      key: "jurisdiction",
      label: "Where you're permitted",
      done: Boolean(profile.jurisdiction_label || profile.state_code),
      why: "Cottage food rules are often set county by county, not just by state.",
    },
    {
      key: "disclosure",
      label: "Your home-kitchen label sentence",
      done: Boolean(profile.label_disclosure_text),
      why: "Most jurisdictions require exact wording on every label. Paste yours once and it goes on every label you generate.",
    },
    {
      key: "permit",
      label: "Permit number and expiry",
      done: Boolean(profile.permit_number),
      why: "Your permit number belongs on your labels, and an expiry date lets FBM remind you before it lapses.",
    },
    {
      key: "annual_cap",
      label: "Your annual sales cap",
      done: Boolean(profile.annual_sales_cap_cents),
      why: "Tracking your own declared cap is the only way to see it coming before you cross it.",
    },
    {
      key: "food_handler",
      label: "Food handler certification",
      done: Boolean(profile.food_handler_cert_number),
      why: "Same reminder logic as the permit.",
    },
  ]

  if (tracksMealsFor(profile)) {
    checklist.push({
      key: "meal_caps",
      label: "Daily and weekly meal limits",
      done: Boolean(profile.daily_meal_cap || profile.weekly_meal_cap),
      why: "Home kitchens selling cooked meals are usually capped per day and per week, not just per year.",
    })
  }
  return checklist
}

/** The same prompts for a state whose rules FBM has not read: nothing assumed about what the state requires. */
const SOFTER: Record<string, { label: string; why: string }> = {
  jurisdiction: {
    label: "Where you sell from",
    why: "Cottage food rules are often set county by county, not just by state. FBM has not read your state's rules, so what you enter is what it goes by.",
  },
  disclosure: {
    label: "Your home-kitchen label sentence, if your state requires one",
    why: "If your state requires exact wording on every label, paste it once and it goes on every label you generate.",
  },
  permit: {
    label: "Permit number and expiry, if your state issues a permit",
    why: "If your state issues a permit, its number belongs on your labels, and an expiry date lets FBM remind you before it lapses.",
  },
  annual_cap: {
    label: "Your annual sales cap, if your state sets one",
    why: "If your state caps sales, tracking the cap you declare is the only way to see it coming before you reach it.",
  },
  food_handler: {
    label: "Food handler certification, if your state asks for one",
    why: "If you hold one, an expiry date lets FBM remind you before it lapses.",
  },
  meal_caps: {
    label: "Daily and weekly meal limits, if your state sets them",
    why: "Where home kitchens selling cooked meals are capped, it is usually per day and per week, not just per year.",
  },
}

const ruleRef = (rule: CottageFoodRule) => ({
  rule_key: rule.rule_key,
  version: rule.version,
  review_status: rule.review_status,
  is_draft: rule.review_status !== "reviewed",
})

const softened = (item: ChecklistItem): ChecklistItem => ({ ...item, ...SOFTER[item.key], kind: "fill_in", rule: null })

/**
 * The checklist for a profile. `labels` are the seller's labels, read by the
 * route only when the view has rules (the per-label items need them).
 */
export function onboardingChecklist(
  profile: ChecklistProfile,
  view?: CottageFoodRuleView,
  labels: LabelFields[] = []
): ChecklistItem[] {
  const before = checklistBefore(profile)
  if (!view) return before
  if (!view.rules.length) return before.map(softened)

  const byKey = new Map(before.map((item) => [item.key, item]))
  const place = placeName(view)
  const out: ChecklistItem[] = []
  const fromRule = (rule: CottageFoodRule, item: Omit<ChecklistItem, "rule" | "why"> & { why?: string }) =>
    out.push({ why: sourcesSay(view, rule), ...item, rule: ruleRef(rule) })
  const fallback = (key: string) => {
    const item = byKey.get(key)
    if (item) out.push(softened(item))
  }

  out.push({
    key: "jurisdiction",
    label: "Your state",
    done: Boolean(profile.jurisdiction_label || profile.state_code),
    why: `FBM shows you what its ${place} sources say because of the state on your profile. If that is not where you make and sell your food, change it.`,
    kind: "fill_in",
    rule: null,
  })

  const identity = ruleFor(view, RULE_KEYS.identity)
  if (identity) {
    const idLine = idLineLabelOf(identity)
    fromRule(identity, {
      key: "producer_identity",
      label: idLine ? `Your name and address, or your ${idLine}` : "Your name and address",
      done: Boolean((profile.label_business_name && profile.label_address) || (idLine && profile.registration_id)),
      kind: "fill_in",
    })
  }

  const ingredients = ruleFor(view, RULE_KEYS.ingredients)
  if (ingredients) {
    fromRule(ingredients, {
      key: "ingredients_by_weight",
      label: "Ingredients, heaviest first, on every label",
      done: labels.length > 0 && labels.every((label) => ingredientNames(label).length > 0),
      kind: "fill_in",
    })
  }

  const allergens = ruleFor(view, RULE_KEYS.treeNutType) ?? ruleFor(view, RULE_KEYS.allergens)
  if (allergens) {
    fromRule(allergens, {
      key: "allergens",
      label: "Allergens on every label, naming the specific tree nut",
      done:
        labels.length > 0 &&
        labels.every((label) => !allergenKeys(label).includes("tree_nuts") || Boolean(allergenDetailsOf(label).tree_nuts?.length)),
      kind: "fill_in",
    })
  }

  const statement = ruleFor(view, RULE_KEYS.statement)
  const statementText = statementTextOf(statement)
  if (statement && statementText) {
    const reviewed = Boolean(reviewedRuleFor(view, RULE_KEYS.statement))
    fromRule(statement, {
      key: "statement",
      label: "The home-based food statement",
      done: reviewed || Boolean(profile.label_disclosure_text?.includes(statementText)),
      why: reviewed
        ? `FBM prints this statement, word for word, on every label you make from now on: ${statementText}`
        : `This wording is a draft FBM has not reviewed yet, so it is not printed on your labels. You can copy it into your own label wording: ${statementText}`,
      kind: "fill_in",
    })
  } else {
    fallback("disclosure")
  }

  const notAllowed = ruleFor(view, RULE_KEYS.foodsNotAllowed)
  if (notAllowed) {
    fromRule(notAllowed, { key: "foods_not_allowed", label: `Foods ${place}'s sources list as not allowed`, done: true, kind: "read" })
  }
  const area = ruleFor(view, RULE_KEYS.salesArea)
  if (area) fromRule(area, { key: "sales_area", label: `Where ${place}'s sources say home-based food is sold`, done: true, kind: "read" })

  if (!ruleFor(view, RULE_KEYS.permit)) fallback("permit")
  if (!ruleFor(view, RULE_KEYS.annualCap)) fallback("annual_cap")
  if (!ruleFor(view, RULE_KEYS.foodHandler)) fallback("food_handler")
  if (!ruleFor(view, RULE_KEYS.tcs)) fallback("meal_caps")
  return out
}
