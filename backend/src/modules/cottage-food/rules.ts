import { ALLERGEN_LABELS, MAJOR_ALLERGENS, type MajorAllergen } from "./models"

/**
 * Reading a state's reviewed rules into cottage-food output (Plates pilot,
 * Phase 6; docs/PLATES_SC_PILOT_PLAN.md).
 *
 * Pure: nothing here reads a database, a flag or the clock. Every function
 * takes the rule view it reads as an argument. The view is built in the route
 * layer (`api/vendor/cottage-food/_rules.ts`) from the jurisdiction-rule
 * store, and only with FF_PLATES_V1 on. This module never resolves that
 * store and never imports it: what a seller declared and what a document says
 * stay in two modules, and the cottage-food module stays usable, unchanged,
 * by every caller that passes no view.
 *
 * **Rules are information.** Nothing here answers "may this be sold", and
 * nothing a rule says refuses a save, a label, a listing or a sale. A rule
 * shapes what a label prints (the reviewed statement, no permit line), what a
 * seller is prompted to fill in, and plain-language advisories.
 *
 * Who sees which rules (section 2 of the plan):
 *
 *  - **Printed and buyer-facing output follows reviewed rules only.** A label's
 *    text, the statement printed on it, and everything the store routes send
 *    read `reviewedRuleFor`. A draft never reaches a label or a buyer.
 *  - **A seller is shown drafts, marked as drafts.** The missing list, the
 *    checklist, advisories and the statement offered for copying read
 *    `ruleFor`, and each says when its rule is a draft.
 */

/** How the seller's label names who made it, where a reviewed rule offers a choice. */
export const LABEL_IDENTITIES = ["name_address", "registration_id"] as const
export type LabelIdentity = (typeof LABEL_IDENTITIES)[number]

/**
 * How far FBM's reading of a state's sources has got: the rule store's
 * coverage as it computes it, or `unavailable` when the store could not be
 * read (never a guess, and never a refusal).
 */
export type RuleCoverage = "not_covered" | "draft" | "covered" | "withdrawn" | "unavailable"

/** A cited document as a reader is shown it (the copy signed with the rule version). */
export type CottageFoodRuleSource = {
  title: string
  issuer: string
  document_id: string | null
  document_date: string | null
  url: string | null
}

/** One rule version a reader is shown. Placeholders (withdrawn, not reviewed, unavailable) are left out of a view. */
export type CottageFoodRule = {
  rule_key: string
  rule_id: string
  version: number
  kind: string
  review_status: "draft" | "reviewed"
  content_sha256: string
  display_text: string
  value: unknown
  reviewed_at: string | null
  sources: CottageFoodRuleSource[]
}

export type CottageFoodRuleView = {
  /** Who it was built for: a seller's view includes drafts, a buyer's holds reviewed rules only. */
  audience: "seller" | "buyer"
  jurisdiction: { code: string | null; name: string | null; coverage: RuleCoverage }
  rules: CottageFoodRule[]
}

/** The rule keys this module reads, as the South Carolina seed names them. */
export const RULE_KEYS = {
  permit: "permit.retail_food_permit",
  identity: "label.producer_identity",
  productName: "label.product_name",
  ingredients: "label.ingredients",
  statement: "label.statement",
  allergens: "allergens.declaration",
  treeNutType: "allergens.tree_nut_type",
  foodsNotAllowed: "foods.not_allowed",
  salesArea: "sales.area",
  tcs: "tcs.permit_path",
  annualCap: "sales.annual_cap",
  foodHandler: "food_handler.certificate",
} as const

/** The keys whose rules decide what a label must carry. A view with none of them leaves the label as it is today. */
const LABEL_RULE_KEYS: string[] = [
  RULE_KEYS.identity,
  RULE_KEYS.productName,
  RULE_KEYS.ingredients,
  RULE_KEYS.statement,
  RULE_KEYS.treeNutType,
]

/**
 * The ID a rule lets a label carry instead of the name and address, by the
 * token the rule's value names, and the words the label prints before it.
 * The words are the source's own ("SCDA Home-based Food ID number").
 */
const ID_LINE_LABELS: Record<string, string> = {
  scda_home_based_food_id: "SCDA Home-based Food ID number",
}

type Obj = Record<string, unknown>
const asObj = (value: unknown): Obj => (value && typeof value === "object" && !Array.isArray(value) ? (value as Obj) : {})
const asArray = (value: unknown): unknown[] => (Array.isArray(value) ? value : [])
const filled = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0
/** Whether `key` is one of `table`'s own keys: never an inherited name such as "toString" or "constructor". */
const ownKey = (table: object, key: unknown): key is string =>
  typeof key === "string" && Object.prototype.hasOwnProperty.call(table, key)

/** The rule a seller is shown for `key`: reviewed, or a draft (marked). Null when the view has none. */
export function ruleFor(view: CottageFoodRuleView | undefined, key: string): CottageFoodRule | null {
  return view?.rules.find((rule) => rule.rule_key === key) ?? null
}

/** The reviewed rule for `key`, or null. What a label prints and what a buyer is shown read only this. */
export function reviewedRuleFor(view: CottageFoodRuleView | undefined, key: string): CottageFoodRule | null {
  const rule = ruleFor(view, key)
  return rule && rule.review_status === "reviewed" ? rule : null
}

/** Whether the view holds any rule that decides what a label carries. */
export function labelRulesOnFile(view: CottageFoodRuleView | undefined): boolean {
  return Boolean(view?.rules.some((rule) => LABEL_RULE_KEYS.includes(rule.rule_key)))
}

/** "South Carolina", or the code, or "your state" when the view names neither. */
export function placeName(view: CottageFoodRuleView | undefined): string {
  return view?.jurisdiction.name ?? view?.jurisdiction.code ?? "your state"
}

/** A rule as a seller reads it in an advisory or a checklist: draft wording says so. */
export function sourcesSay(view: CottageFoodRuleView | undefined, rule: CottageFoodRule): string {
  const draft = rule.review_status === "reviewed" ? "" : " (draft wording, not yet reviewed by FBM)"
  return `What FBM's ${placeName(view)} sources say${draft}: ${rule.display_text}`
}

/** The statement text a statement rule carries, verbatim, or null. */
export function statementTextOf(rule: CottageFoodRule | null): string | null {
  const text = asObj(rule?.value).text
  return filled(text) ? text : null
}

/** The label line a producer-identity rule offers in place of the name and address, or null when it offers none. */
export function idLineLabelOf(rule: CottageFoodRule | null): string | null {
  for (const option of asArray(asObj(rule?.value).one_of)) {
    if (ownKey(ID_LINE_LABELS, option)) return ID_LINE_LABELS[option]
  }
  return null
}

/** Whether a reviewed rule says this state's home-based food needs no retail food permit: then nothing prints a permit line. */
export function reviewedNoPermit(view: CottageFoodRuleView | undefined): boolean {
  return asObj(reviewedRuleFor(view, RULE_KEYS.permit)?.value).retail_food_permit_required === false
}

// ---------------------------------------------------------------- labels

/** What a label was made under: kept on the label (`rule_snapshot`) and read whenever it is rendered. */
export type LabelRuleSnapshot = {
  taken_at: string
  jurisdiction: { code: string | null; name: string | null; coverage: RuleCoverage }
  /** Every rule the seller's view held when the label was made, as it stood then. */
  rules: Array<{ rule_key: string; rule_id: string; version: number; review_status: "draft" | "reviewed"; content_sha256: string }>
  /** The reviewed statement printed on this label, verbatim. Never a draft. */
  statement: { text: string; rule_id: string; version: number } | null
  /** False when a reviewed rule said no permit is required: the label prints no "Permit #" line. */
  permit_line: boolean
  /** Which producer identity the label prints, and the words before the ID when it prints one. */
  identity: { printed: LabelIdentity; id_line_label: string | null }
}

/** The profile fields a label snapshot reads. */
export type LabelProfileFields = {
  label_identity?: string | null
  registration_id?: string | null
  label_disclosure_text?: string | null
  label_business_name?: string | null
  label_address?: string | null
  permit_number?: string | null
}

/**
 * The profile lines a label copies when it is made and again on a refresh,
 * as the label's columns. The one place they are mapped: the service writes
 * these (`labelSnapshotFields`), and `labelDrift` composes what a refresh
 * would print from them.
 */
export function labelProfileLines(profile: LabelProfileFields | null | undefined) {
  return {
    disclosure_text_snapshot: profile?.label_disclosure_text ?? null,
    business_name_snapshot: profile?.label_business_name ?? null,
    address_snapshot: profile?.label_address ?? null,
    permit_number_snapshot: profile?.permit_number ?? null,
  }
}

/**
 * The rule part of a label's snapshot, from the view at the moment the label
 * is made (or the seller asks for it to be refreshed). Only reviewed rules
 * decide what it prints; every rule in the view is recorded, so a later
 * render can say what has changed since.
 */
export function takeLabelRuleSnapshot(
  view: CottageFoodRuleView,
  profile: LabelProfileFields | null,
  now: Date
): LabelRuleSnapshot {
  const statementRule = reviewedRuleFor(view, RULE_KEYS.statement)
  const statementText = statementTextOf(statementRule)
  const idLine = idLineLabelOf(reviewedRuleFor(view, RULE_KEYS.identity))
  const printsId = Boolean(idLine && profile?.label_identity === "registration_id" && filled(profile?.registration_id))
  return {
    taken_at: now.toISOString(),
    jurisdiction: { ...view.jurisdiction },
    rules: view.rules.map((rule) => ({
      rule_key: rule.rule_key,
      rule_id: rule.rule_id,
      version: rule.version,
      review_status: rule.review_status,
      content_sha256: rule.content_sha256,
    })),
    statement: statementRule && statementText ? { text: statementText, rule_id: statementRule.rule_id, version: statementRule.version } : null,
    permit_line: !reviewedNoPermit(view),
    identity: { printed: printsId ? "registration_id" : "name_address", id_line_label: idLine },
  }
}

/** The label fields composition reads. */
export type LabelFields = {
  product_name: string
  net_weight_text?: string | null
  ingredients?: unknown
  allergens?: unknown
  allergen_details?: unknown
  allergen_cross_contact_note?: string | null
  disclosure_text_snapshot?: string | null
  business_name_snapshot?: string | null
  address_snapshot?: string | null
  permit_number_snapshot?: string | null
  registration_id_snapshot?: string | null
  rule_snapshot?: unknown
}

export function ingredientNames(label: LabelFields): string[] {
  return asArray(label.ingredients)
    .map((i) => (typeof i === "string" ? i : (i as { name?: string } | null)?.name))
    .filter((n): n is string => Boolean(n && n.trim()))
}

export function allergenKeys(label: LabelFields): MajorAllergen[] {
  return asArray(label.allergens).filter((a): a is MajorAllergen => ownKey(ALLERGEN_LABELS, a))
}

/** The seller's own detail for each allergen (`{ tree_nuts: ["pecans"] }`), cleaned: known keys, text only. */
export function allergenDetailsOf(label: LabelFields): Partial<Record<MajorAllergen, string[]>> {
  const out: Partial<Record<MajorAllergen, string[]>> = {}
  for (const [key, list] of Object.entries(asObj(label.allergen_details))) {
    if (!(MAJOR_ALLERGENS as readonly string[]).includes(key)) continue
    const items = asArray(list).filter(filled).map((s) => s.trim())
    if (items.length) out[key as MajorAllergen] = items
  }
  return out
}

const COVERAGES: readonly string[] = ["not_covered", "draft", "covered", "withdrawn", "unavailable"]
const REVIEW_STATUSES: readonly string[] = ["draft", "reviewed"]
const textOrNull = (value: unknown) => value === null || typeof value === "string"
const isVersion = (value: unknown) => typeof value === "number" && Number.isInteger(value) && value > 0

/** Every part of a stored snapshot composition and drift read, in the shape `takeLabelRuleSnapshot` writes. */
function wellFormedSnapshot(value: unknown): value is LabelRuleSnapshot {
  const snap = asObj(value)
  const jurisdiction = asObj(snap.jurisdiction)
  const identity = asObj(snap.identity)
  const statement = snap.statement
  return (
    typeof snap.taken_at === "string" &&
    Array.isArray(snap.rules) &&
    snap.rules.every((rule) => {
      const r = asObj(rule)
      return (
        typeof r.rule_key === "string" &&
        typeof r.rule_id === "string" &&
        isVersion(r.version) &&
        REVIEW_STATUSES.includes(r.review_status as string) &&
        typeof r.content_sha256 === "string"
      )
    }) &&
    textOrNull(jurisdiction.code) &&
    textOrNull(jurisdiction.name) &&
    COVERAGES.includes(jurisdiction.coverage as string) &&
    (statement === null ||
      (typeof asObj(statement).text === "string" &&
        typeof asObj(statement).rule_id === "string" &&
        isVersion(asObj(statement).version))) &&
    typeof snap.permit_line === "boolean" &&
    (LABEL_IDENTITIES as readonly string[]).includes(identity.printed as string) &&
    textOrNull(identity.id_line_label)
  )
}

/**
 * A stored snapshot, or null: for a label made before rules were read (or
 * with the flag off), and for one whose stored snapshot is not the shape
 * `takeLabelRuleSnapshot` writes (written around the routes, or by some later
 * version). A malformed snapshot is read as none, never a 500: the label then
 * composes from its own columns, as one made before Phase 6 does.
 */
export function ruleSnapshotOf(label: LabelFields): LabelRuleSnapshot | null {
  return wellFormedSnapshot(label.rule_snapshot) ? label.rule_snapshot : null
}

const sameWords = (a: string, b: string) => a.replace(/\s+/g, " ").trim() === b.replace(/\s+/g, " ").trim()

/**
 * The text a label prints, from what is stored on it: its own fields, the
 * profile lines copied onto it, and the rule snapshot taken when it was made.
 * Never from the rules as they stand now, so a printed label keeps reading as
 * printed when a rule changes or is withdrawn.
 *
 * A label with no snapshot and no allergen details (every label that can be
 * made with FF_PLATES_V1 off) composes, line for line, to the text the module
 * composed before Phase 6.
 */
export function composeLabelLines(label: LabelFields, snapshot: LabelRuleSnapshot | null): string[] {
  const ingredients = ingredientNames(label)
  const details = allergenDetailsOf(label)
  const allergens = allergenKeys(label).map((key) =>
    details[key]?.length ? `${ALLERGEN_LABELS[key]} (${details[key]!.join(", ")})` : ALLERGEN_LABELS[key]
  )

  const lines: string[] = [label.product_name]
  if (ingredients.length) lines.push(`INGREDIENTS: ${ingredients.join(", ")}.`)
  if (allergens.length) lines.push(`CONTAINS: ${allergens.join(", ")}.`)
  if (label.allergen_cross_contact_note) lines.push(label.allergen_cross_contact_note)
  if (label.net_weight_text) lines.push(`NET WT ${label.net_weight_text}`)
  if (label.business_name_snapshot) lines.push(label.business_name_snapshot)

  const printsId = snapshot?.identity.printed === "registration_id" && filled(label.registration_id_snapshot)
  if (printsId) lines.push(`${snapshot!.identity.id_line_label ?? "ID number"}: ${label.registration_id_snapshot}`)
  else if (label.address_snapshot) lines.push(label.address_snapshot)

  if ((snapshot ? snapshot.permit_line : true) && label.permit_number_snapshot) {
    lines.push(`Permit #${label.permit_number_snapshot}`)
  }

  const statement = snapshot?.statement?.text ?? null
  const own = label.disclosure_text_snapshot
  if (own && !(statement && sameWords(own, statement))) lines.push(own)
  if (statement) lines.push(statement)
  return lines
}

export type MissingItem = {
  key: string
  text: string
  /** The rule the prompt comes from, or null for the prompts the module made before rules were read. */
  rule: { rule_key: string; version: number; review_status: "draft" | "reviewed"; is_draft: boolean } | null
}

const ruleRef = (rule: CottageFoodRule) => ({
  rule_key: rule.rule_key,
  version: rule.version,
  review_status: rule.review_status,
  is_draft: rule.review_status !== "reviewed",
})

/**
 * What a label still lacks, as prompts for the seller and never as a reason
 * to refuse it. With no label rule in the view it is the list the module made
 * before Phase 6. With rules on file it is built from them (drafts included,
 * marked): the name and address or the ID, ingredients by weight, the
 * statement, and the specific tree nut.
 */
export function missingFromLabel(label: LabelFields, snapshot: LabelRuleSnapshot | null, view: CottageFoodRuleView | undefined): MissingItem[] {
  const out: MissingItem[] = []
  const ingredients = ingredientNames(label)
  if (!labelRulesOnFile(view)) {
    if (!ingredients.length) out.push({ key: "ingredients", text: "ingredients", rule: null })
    if (!label.net_weight_text) out.push({ key: "net_weight", text: "net weight", rule: null })
    if (!label.business_name_snapshot) out.push({ key: "business_name", text: "business name", rule: null })
    if (!label.disclosure_text_snapshot) out.push({ key: "disclosure", text: "home-kitchen disclosure", rule: null })
    return out
  }

  const identity = ruleFor(view, RULE_KEYS.identity)
  if (identity) {
    const idLine = idLineLabelOf(identity)
    const hasNameAndAddress = filled(label.business_name_snapshot) && filled(label.address_snapshot)
    const hasId = Boolean(idLine && filled(label.registration_id_snapshot))
    if (!hasNameAndAddress && !hasId) {
      out.push({
        key: "producer_identity",
        text: idLine ? `name and address, or ${idLine}` : "name and address",
        rule: ruleRef(identity),
      })
    }
  } else if (!label.business_name_snapshot) {
    out.push({ key: "business_name", text: "business name", rule: null })
  }

  const ingredientsRule = ruleFor(view, RULE_KEYS.ingredients)
  if (!ingredients.length) {
    out.push({
      key: "ingredients",
      text: ingredientsRule ? "ingredients, in descending order of predominance by weight" : "ingredients",
      rule: ingredientsRule ? ruleRef(ingredientsRule) : null,
    })
  }

  const statementRule = ruleFor(view, RULE_KEYS.statement)
  const statementText = statementTextOf(statementRule)
  if (statementRule && statementText) {
    const printed = Boolean(snapshot?.statement)
    const inOwnWords = filled(label.disclosure_text_snapshot) && label.disclosure_text_snapshot!.includes(statementText)
    if (!printed && !inOwnWords) out.push({ key: "statement", text: "the home-based food statement", rule: ruleRef(statementRule) })
  } else if (!label.disclosure_text_snapshot) {
    out.push({ key: "disclosure", text: "home-kitchen disclosure", rule: null })
  }

  const treeNut = ruleFor(view, RULE_KEYS.treeNutType)
  if (treeNut && allergenKeys(label).includes("tree_nuts") && !allergenDetailsOf(label).tree_nuts?.length) {
    out.push({ key: "tree_nut_type", text: "the specific tree nut", rule: ruleRef(treeNut) })
  }
  return out
}

/** The statement a seller is shown beside a label: reviewed (printed on new labels) or a draft (only ever copied by the seller). */
export function statementForSeller(view: CottageFoodRuleView | undefined, snapshot: LabelRuleSnapshot | null, ownWording: string | null | undefined) {
  const rule = ruleFor(view, RULE_KEYS.statement)
  const text = statementTextOf(rule)
  if (!rule || !text) return null
  const value = asObj(rule.value)
  return {
    rule_key: rule.rule_key,
    version: rule.version,
    review_status: rule.review_status,
    is_draft: rule.review_status !== "reviewed",
    text,
    /** Whether this exact wording is printed on this label. A draft never is. */
    printed: snapshot?.statement?.text === text,
    /** Whether the seller's own label wording already carries it. */
    in_your_wording: filled(ownWording) && ownWording!.includes(text),
    /** A draft is never printed for the seller; they may copy it into their own wording (`label_disclosure_text`). */
    copy_to: "label_disclosure_text" as const,
    print: { all_capitals: value.all_capitals === true, contrasting_color: value.contrasting_color === true },
  }
}

export type LabelDriftChange = {
  rule_key: string
  /** As it stood when the label was made. */
  made_under: { rule_id: string; version: number; review_status: "draft" | "reviewed" } | null
  /** As the seller's view holds it now, or null when nothing is shown for it now. */
  now: { rule_id: string; version: number; review_status: "draft" | "reviewed" } | null
  change: "new_version" | "reviewed" | "no_longer_shown" | "added"
}

/**
 * How the rules have moved since a label was made. It reports; it does not
 * rewrite. The label keeps printing what it printed until the seller asks
 * for its snapshot to be refreshed.
 */
export function labelDrift(label: LabelFields, snapshot: LabelRuleSnapshot | null, view: CottageFoodRuleView, profile: LabelProfileFields | null, now: Date) {
  const changes: LabelDriftChange[] = []
  const before = new Map((snapshot?.rules ?? []).map((rule) => [rule.rule_key, rule]))
  for (const [key, was] of before) {
    const current = ruleFor(view, key)
    const madeUnder = { rule_id: was.rule_id, version: was.version, review_status: was.review_status }
    if (!current) changes.push({ rule_key: key, made_under: madeUnder, now: null, change: "no_longer_shown" })
    else if (current.rule_id !== was.rule_id) {
      changes.push({ rule_key: key, made_under: madeUnder, now: refOf(current), change: "new_version" })
    } else if (current.review_status !== was.review_status) {
      changes.push({ rule_key: key, made_under: madeUnder, now: refOf(current), change: "reviewed" })
    }
  }
  for (const rule of view.rules) {
    if (!before.has(rule.rule_key)) changes.push({ rule_key: rule.rule_key, made_under: null, now: refOf(rule), change: "added" })
  }
  // What a refresh would print: the profile lines it would copy
  // (`labelProfileLines`, the ID), with the snapshot it would take.
  const asPrinted = composeLabelLines(label, snapshot).join("\n")
  const refreshedLabel: LabelFields = {
    ...label,
    ...labelProfileLines(profile),
    registration_id_snapshot: profile?.registration_id ?? null,
  }
  const refreshed = composeLabelLines(refreshedLabel, takeLabelRuleSnapshot(view, profile, now)).join("\n")
  return {
    made_under: snapshot ? { taken_at: snapshot.taken_at, coverage: snapshot.jurisdiction.coverage } : null,
    /** Whether a rule has moved since the label was made. A profile edit is not a rule change: see the next key. */
    changed: changes.length > 0,
    changes,
    /**
     * Whether refreshing the label now would change what it prints: a rule's
     * new version or withdrawal, or a profile edit a refresh would copy (the
     * name, the address, the ID or the choice to print it, the seller's own
     * wording, the permit number).
     */
    printed_text_would_change: asPrinted !== refreshed,
  }
}

const refOf = (rule: CottageFoodRule) => ({ rule_id: rule.rule_id, version: rule.version, review_status: rule.review_status })

// ---------------------------------------------------------------- compliance

/** The profile fields the rule advisories read. */
export type AdvisoryProfileFields = {
  operation_type?: string | null
  allows_out_of_state?: boolean | null
  permit_number?: string | null
}

/**
 * Plain-language notes from the rules, for the seller. Each says what the
 * sources say about something the seller declared, and none tells them to
 * stop selling: cooked meals or other TCS foods, the out-of-state toggle, fish
 * or shellfish on a label, and a permit number entered.
 */
export function ruleAdvisories(
  view: CottageFoodRuleView | undefined,
  profile: AdvisoryProfileFields | null,
  labels: LabelFields[]
): string[] {
  if (!view || !profile) return []
  const out: string[] = []

  const tcs = ruleFor(view, RULE_KEYS.tcs) ?? ruleFor(view, RULE_KEYS.foodsNotAllowed)
  if (tcs && (profile.operation_type === "HOME_KITCHEN" || profile.operation_type === "BOTH")) {
    out.push(`You told FBM you sell cooked meals. ${sourcesSay(view, tcs)}`)
  }

  const area = ruleFor(view, RULE_KEYS.salesArea)
  if (area && profile.allows_out_of_state) {
    out.push(`You have out-of-state sales switched on. ${sourcesSay(view, area)}`)
  }

  const notAllowed = ruleFor(view, RULE_KEYS.foodsNotAllowed)
  if (notAllowed) {
    const listed = new Set(labels.flatMap((label) => allergenKeys(label)))
    const named = (["fish", "crustacean_shellfish"] as const).filter((key) => listed.has(key)).map((key) => ALLERGEN_LABELS[key].toLowerCase())
    if (named.length) out.push(`One or more of your labels lists ${named.join(" and ")}. ${sourcesSay(view, notAllowed)}`)
  }

  const permit = ruleFor(view, RULE_KEYS.permit)
  if (permit && filled(profile.permit_number)) {
    const idLine = idLineLabelOf(ruleFor(view, RULE_KEYS.identity))
    const hint = idLine ? ` If the number you entered is your ${idLine}, it belongs in the ID field on your profile.` : ""
    out.push(`You entered a permit number. ${sourcesSay(view, permit)}${hint}`)
  }
  return out
}

/** A dashboard row the rules fill in: what the sources say about the cap or a food handler card. */
export function ruleNote(view: CottageFoodRuleView | undefined, key: string) {
  const rule = ruleFor(view, key)
  if (!rule) return null
  return {
    rule_key: rule.rule_key,
    kind: rule.kind,
    version: rule.version,
    review_status: rule.review_status,
    is_draft: rule.review_status !== "reviewed",
    summary: rule.kind === "not_stated" ? `Not stated by FBM's ${placeName(view)} sources.` : rule.display_text,
    text: rule.display_text,
    sources: rule.sources,
  }
}

// ---------------------------------------------------------------- buyers

/** The reviewed statement a buyer is shown, with its source and review date (no reviewer name), or null. */
export function statementForBuyers(view: CottageFoodRuleView | undefined) {
  const rule = reviewedRuleFor(view, RULE_KEYS.statement)
  const text = statementTextOf(rule)
  if (!rule || !text) return null
  const source = rule.sources[0] ?? null
  return {
    text,
    source: source ? { title: source.title, document_id: source.document_id, document_date: source.document_date, url: source.url } : null,
    reviewed_at: rule.reviewed_at,
  }
}

/** Where a reviewed rule says home-based food is sold (`US-SC`), with its wording, or null. */
export function salesAreaForBuyers(view: CottageFoodRuleView | undefined) {
  const rule = reviewedRuleFor(view, RULE_KEYS.salesArea)
  if (!rule) return null
  const within = asObj(rule.value).defined_as_sales_within
  const source = rule.sources[0] ?? null
  return {
    within: typeof within === "string" ? within : null,
    text: rule.display_text,
    source: source ? { title: source.title, document_id: source.document_id, document_date: source.document_date, url: source.url } : null,
    reviewed_at: rule.reviewed_at,
  }
}
