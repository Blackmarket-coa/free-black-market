import CottageFoodModuleService from "../service"
import {
  composeLabelLines,
  reviewedNoPermit,
  ruleAdvisories,
  salesAreaForBuyers,
  statementForBuyers,
  type CottageFoodRuleView,
  type LabelFields,
} from "../rules"
import { STATEMENT, notCovered, scRule, scView } from "./sc-rule-view"

/**
 * Cottage food reads the rules (Plates pilot, Phase 6): the service with a
 * rule view passed in, on the real prototype with persistence in memory, and
 * the pure reader behind it. The HTTP twin, on a migrated database with the
 * rule store's real rows, is
 * `integration-tests/http/cottage-food-jurisdiction-rules.spec.ts`.
 */
type Row = Record<string, any>

function service(profiles: Row[], labels: Row[] = []) {
  const svc = Object.create(CottageFoodModuleService.prototype) as CottageFoodModuleService & Record<string, unknown>
  let seq = labels.length
  Object.assign(svc, {
    listCottageFoodProfiles: async (filter: Row = {}) => profiles.filter((p) => p.seller_id === filter.seller_id),
    listCottageFoodSalesEntries: async () => [],
    listCottageFoodLabels: async (filter: Row = {}) => labels.filter((l) => !filter.seller_id || l.seller_id === filter.seller_id),
    retrieveCottageFoodLabel: async (id: string) => labels.find((l) => l.id === id),
    createCottageFoodLabels: async (data: Row) => {
      const row = { id: `label_${++seq}`, ...data }
      labels.push(row)
      return row
    },
  })
  return { svc, labels }
}

const scProfile = (overrides: Row = {}): Row => ({
  id: "prof_sc",
  seller_id: "sel_sc",
  operation_type: "SHELF_STABLE",
  state_code: "South Carolina",
  jurisdiction_code: "US-SC",
  timezone: "America/New_York",
  cap_period_start_month: 1,
  permit_number: null,
  label_business_name: "Lowcountry Pantry",
  label_address: "12 King St, Charleston SC",
  label_disclosure_text: null,
  registration_id: null,
  label_identity: null,
  ...overrides,
})

const PRALINES = {
  product_name: "Pecan Pralines",
  net_weight_text: "8 oz",
  ingredients: [{ name: "Sugar" }, { name: "Pecans" }, { name: "Butter" }],
  allergens: ["tree_nuts", "milk"],
  allergen_details: { tree_nuts: ["pecans"] },
}

const NOW = new Date("2026-11-29T15:00:00.000Z")

describe("labels for a state FBM has not read: what they printed before", () => {
  it("golden: the text and the missing list are today's, flag on or off", async () => {
    // The same label the existing renderLabel spec pins, for a Texas seller.
    const before = [
      "Sourdough Loaf",
      "INGREDIENTS: Flour, Water, Salt.",
      "CONTAINS: Wheat, Sesame.",
      "Made in a kitchen that also handles nuts.",
      "NET WT 24 oz",
      "Ruth's Kitchen",
      "12 Elm St, Austin TX",
      "Permit #CF-4482",
      "Made in a home kitchen that is not inspected by the Department of State Health Services.",
    ]
    const profile = {
      ...scProfile(),
      jurisdiction_code: "US-TX",
      label_business_name: "Ruth's Kitchen",
      label_address: "12 Elm St, Austin TX",
      permit_number: "CF-4482",
      label_disclosure_text: "Made in a home kitchen that is not inspected by the Department of State Health Services.",
    }
    for (const view of [undefined, notCovered("US-TX", "Texas"), notCovered(null), { ...notCovered("US-TX", "Texas"), jurisdiction: { code: "US-TX", name: "Texas", coverage: "unavailable" as const } }]) {
      const { svc } = service([profile])
      const label = (await svc.createLabelForSeller(
        "sel_sc",
        {
          product_name: "Sourdough Loaf",
          net_weight_text: "24 oz",
          ingredients: [{ name: "Flour" }, { name: "Water" }, { name: "Salt" }],
          allergens: ["wheat", "sesame"],
          allergen_cross_contact_note: "Made in a kitchen that also handles nuts.",
        },
        view,
        NOW
      )) as Row
      const rendered: Row = await svc.renderLabel(label.id, view, NOW)
      expect(rendered.text.split("\n")).toEqual(before)
      expect(rendered.missing).toEqual([])

      const bare = (await svc.createLabelForSeller("sel_sc", { product_name: "Plum Jam" }, view, NOW)) as Row
      const bareRendered: Row = await svc.renderLabel(bare.id, view, NOW)
      expect(bareRendered.missing).toEqual(["ingredients", "net weight"])
      expect(bareRendered.text).toBe("Plum Jam\nRuth's Kitchen\n12 Elm St, Austin TX\nPermit #CF-4482\nMade in a home kitchen that is not inspected by the Department of State Health Services.")
    }
  })

  it("composeLabelLines with no snapshot and no details is the pre-Phase-6 composition, line for line", () => {
    const label: LabelFields = {
      product_name: "Plum Jam",
      ingredients: ["Plums", { name: "Sugar" }, { name: "  " }],
      allergens: ["unicorn", "milk"],
      business_name_snapshot: "Jam Co",
      permit_number_snapshot: "7",
      disclosure_text_snapshot: "Home made.",
    }
    expect(composeLabelLines(label, null)).toEqual(["Plum Jam", "INGREDIENTS: Plums, Sugar.", "CONTAINS: Milk.", "Jam Co", "Permit #7", "Home made."])
  })
})

describe("South Carolina with every rule reviewed", () => {
  it("prints the reviewed statement verbatim, the name and address, the tree-nut species, and no permit line", async () => {
    const { svc, labels } = service([scProfile({ permit_number: "SC-HB-0042" })])
    const view = scView("all")
    const label = (await svc.createLabelForSeller("sel_sc", { ...PRALINES }, view, NOW)) as Row
    const rendered: Row = await svc.renderLabel(label.id, view, NOW)

    expect(rendered.text.split("\n")).toEqual([
      "Pecan Pralines",
      "INGREDIENTS: Sugar, Pecans, Butter.",
      "CONTAINS: Tree nuts (pecans), Milk.",
      "NET WT 8 oz",
      "Lowcountry Pantry",
      "12 King St, Charleston SC",
      STATEMENT,
    ])
    // Verbatim: the typographic apostrophe the fact sheet prints.
    expect(rendered.text).toContain("CAROLINA’S")
    expect(rendered.text).not.toMatch(/Permit #/)
    expect(rendered.missing).toEqual([])

    // What it was made under is stored on it.
    const stored = labels[0]
    expect(stored.registration_id_snapshot).toBeNull()
    expect(stored.jurisdiction_code_snapshot).toBe("US-SC")
    expect(stored.rule_snapshot.statement).toEqual({ text: STATEMENT, rule_id: "rule_label_statement_v1", version: 1 })
    expect(stored.rule_snapshot.permit_line).toBe(false)
    expect(stored.rule_snapshot.rules).toHaveLength(16)
    expect(rendered.statement).toEqual(expect.objectContaining({ text: STATEMENT, is_draft: false, printed: true, print: { all_capitals: true, contrasting_color: true } }))
  })

  it("prints the SCDA ID line instead of the address when the seller chose it, and keeps the brand name", async () => {
    const { svc } = service([scProfile({ registration_id: "HBF-1234", label_identity: "registration_id" })])
    const view = scView("all")
    const label = (await svc.createLabelForSeller("sel_sc", { ...PRALINES }, view, NOW)) as Row
    const rendered: Row = await svc.renderLabel(label.id, view, NOW)
    expect(rendered.text.split("\n").slice(4)).toEqual(["Lowcountry Pantry", "SCDA Home-based Food ID number: HBF-1234", STATEMENT])
    expect(rendered.text).not.toContain("King St")
  })

  it("the missing list follows the rules: name and address or the ID, ingredients by weight, the species", async () => {
    const { svc } = service([scProfile({ label_address: null })])
    const view = scView("all")
    const label = (await svc.createLabelForSeller("sel_sc", { product_name: "Pralines", allergens: ["tree_nuts"] }, view, NOW)) as Row
    const rendered: Row = await svc.renderLabel(label.id, view, NOW)
    expect(rendered.missing).toEqual([
      "name and address, or SCDA Home-based Food ID number",
      "ingredients, in descending order of predominance by weight",
      "the specific tree nut",
    ])
    expect(rendered.missing_items.map((item: Row) => [item.key, item.rule?.rule_key, item.rule?.is_draft])).toEqual([
      ["producer_identity", "label.producer_identity", false],
      ["ingredients", "label.ingredients", false],
      ["tree_nut_type", "allergens.tree_nut_type", false],
    ])
    // Net weight is not among the South Carolina rules, so it is not asked for.
    expect(rendered.missing).not.toContain("net weight")
  })

  it("a rule refuses nothing: a seller who declared everything the sources list against still gets the label", async () => {
    const { svc, labels } = service([scProfile({ operation_type: "BOTH", permit_number: "1", allows_out_of_state: true })])
    const label = (await svc.createLabelForSeller(
      "sel_sc",
      { product_name: "Shrimp and Grits", allergens: ["crustacean_shellfish", "fish"], ingredients: [{ name: "Shrimp" }] },
      scView("all"),
      NOW
    )) as Row
    expect(labels).toHaveLength(1)
    const rendered: Row = await svc.renderLabel(label.id, scView("all"), NOW)
    expect(rendered.text).toContain("CONTAINS: Crustacean shellfish, Fish.")
    for (const verdict of ["blocked", "allowed", "can_sell", "status", "compliant"]) expect(rendered).not.toHaveProperty(verdict)
  })
})

describe("South Carolina with the statement still a draft", () => {
  it("never prints a draft statement; it is offered for the seller to copy, and is printed only as their own wording", async () => {
    const view = scView("none")
    const { svc, labels } = service([scProfile()])
    const label = (await svc.createLabelForSeller("sel_sc", { ...PRALINES }, view, NOW)) as Row
    const rendered: Row = await svc.renderLabel(label.id, view, NOW)
    expect(rendered.text).not.toContain(STATEMENT)
    expect(labels[0].rule_snapshot.statement).toBeNull()
    // Drafts decide nothing that prints: the permit line and the address stay as declared.
    expect(labels[0].rule_snapshot.permit_line).toBe(true)
    expect(rendered.statement).toEqual(
      expect.objectContaining({ text: STATEMENT, review_status: "draft", is_draft: true, printed: false, in_your_wording: false, copy_to: "label_disclosure_text" })
    )
    expect(rendered.missing).toContain("the home-based food statement")
    expect(rendered.missing_items.find((item: Row) => item.key === "statement").rule.is_draft).toBe(true)

    // The seller copies it into their own wording: then it prints, as theirs, once.
    const copied = service([scProfile({ label_disclosure_text: STATEMENT })])
    const own = (await copied.svc.createLabelForSeller("sel_sc", { ...PRALINES }, view, NOW)) as Row
    const ownRendered = await copied.svc.renderLabel(own.id, view, NOW)
    expect(ownRendered.text.split("\n").filter((line: string) => line === STATEMENT)).toHaveLength(1)
    expect(ownRendered.statement).toEqual(expect.objectContaining({ printed: false, in_your_wording: true }))
    expect(ownRendered.missing).not.toContain("the home-based food statement")
  })

  it("a reviewed statement and a seller's identical wording print once", async () => {
    const { svc } = service([scProfile({ label_disclosure_text: `  ${STATEMENT} ` })])
    const label = (await svc.createLabelForSeller("sel_sc", { ...PRALINES }, scView("all"), NOW)) as Row
    const rendered: Row = await svc.renderLabel(label.id, scView("all"), NOW)
    expect(rendered.text.split("\n").filter((line: string) => line.trim() === STATEMENT)).toHaveLength(1)
  })
})

describe("a printed label keeps reading as printed", () => {
  const V2 = "PROCESSED AND PREPARED BY A HOME-BASED FOOD PRODUCTION OPERATION (VERSION TWO WORDING)."
  const withStatement = (statement: ReturnType<typeof scRule> | null): CottageFoodRuleView => {
    const view = scView("all")
    const rules = view.rules.filter((rule) => rule.rule_key !== "label.statement")
    return { ...view, rules: statement ? [...rules, statement] : rules, jurisdiction: { ...view.jurisdiction, coverage: statement ? "covered" : "draft" } }
  }

  it("across a new reviewed version of the statement: the text is v1's, the drift says v2", async () => {
    const { svc, labels } = service([scProfile()])
    const label = (await svc.createLabelForSeller("sel_sc", { ...PRALINES }, scView("all"), NOW)) as Row
    const printed = (await svc.renderLabel(label.id, scView("all"), NOW)).text

    const v2 = withStatement(scRule("label.statement", true, 2, { value: { text: V2, all_capitals: true, contrasting_color: true } }))
    const later: Row = await svc.renderLabel(label.id, v2, NOW)
    expect(later.text).toBe(printed)
    expect(later.text).toContain(STATEMENT)
    expect(later.text).not.toContain(V2)
    expect(later.drift.changed).toBe(true)
    expect(later.drift.changes).toEqual([
      {
        rule_key: "label.statement",
        made_under: { rule_id: "rule_label_statement_v1", version: 1, review_status: "reviewed" },
        now: { rule_id: "rule_label_statement_v2", version: 2, review_status: "reviewed" },
        change: "new_version",
      },
    ])
    expect(later.drift.printed_text_would_change).toBe(true)
    // The seller is shown the new wording beside the label, as not printed on it.
    expect(later.statement).toEqual(expect.objectContaining({ text: V2, printed: false }))
    // Nothing was written: rendering reports, it does not rewrite.
    expect(labels[0].rule_snapshot.statement.text).toBe(STATEMENT)
  })

  it("across a withdrawal: the text is unchanged, the drift says the rule is no longer shown", async () => {
    const { svc } = service([scProfile()])
    const label = (await svc.createLabelForSeller("sel_sc", { ...PRALINES }, scView("all"), NOW)) as Row
    const printed = (await svc.renderLabel(label.id, scView("all"), NOW)).text

    const withdrawn: Row = await svc.renderLabel(label.id, withStatement(null), NOW)
    expect(withdrawn.text).toBe(printed)
    expect(withdrawn.drift.changes).toEqual([
      expect.objectContaining({ rule_key: "label.statement", now: null, change: "no_longer_shown" }),
    ])
    expect(withdrawn.statement).toBeNull()
  })

  it("and with the flag off again (no view): the same text, from the label's own snapshot", async () => {
    const { svc } = service([scProfile()])
    const label = (await svc.createLabelForSeller("sel_sc", { ...PRALINES }, scView("all"), NOW)) as Row
    const printed = (await svc.renderLabel(label.id, scView("all"), NOW)).text
    const off: Row = await svc.renderLabel(label.id, undefined, NOW)
    expect(off.text).toBe(printed)
    expect(Object.keys(off)).toEqual(["label", "ingredients", "allergens", "text", "missing"])
  })

  it("a refresh is what changes it: the snapshot is re-taken from the view as it is now", async () => {
    const { svc } = service([scProfile()])
    const v2 = withStatement(scRule("label.statement", true, 2, { value: { text: V2 } }))
    const fields = await svc.labelSnapshotFields("sel_sc", v2, NOW)
    expect((fields.rule_snapshot as Row).statement).toEqual({ text: V2, rule_id: "rule_label_statement_v2", version: 2 })
    // Without a view it is the four lines the module always copied.
    expect(Object.keys(await svc.labelSnapshotFields("sel_sc"))).toEqual([
      "disclosure_text_snapshot",
      "business_name_snapshot",
      "address_snapshot",
      "permit_number_snapshot",
    ])
  })

  it("a label made before rules were read is reported as such, and keeps its text", async () => {
    const { svc } = service([scProfile({ permit_number: "9" })], [
      { id: "old", seller_id: "sel_sc", product_name: "Old Jam", business_name_snapshot: "Lowcountry Pantry", permit_number_snapshot: "9", rule_snapshot: null },
    ])
    const rendered: Row = await svc.renderLabel("old", scView("all"), NOW)
    expect(rendered.text).toBe("Old Jam\nLowcountry Pantry\nPermit #9")
    expect(rendered.drift.made_under).toBeNull()
    expect(rendered.drift.changes).toHaveLength(16)
    expect(rendered.drift.changes.every((change: Row) => change.change === "added")).toBe(true)
    expect(rendered.drift.printed_text_would_change).toBe(true)
  })
})

describe("compliance advisories from the rules", () => {
  const labels: LabelFields[] = [{ product_name: "Fish Pie", allergens: ["fish", "crustacean_shellfish", "wheat"] }]

  it("cooked meals, the out-of-state toggle, fish or shellfish on a label, and a permit number, each as the sources say", () => {
    const out = ruleAdvisories(scView("all"), { operation_type: "BOTH", allows_out_of_state: true, permit_number: "SC-1" }, labels)
    expect(out).toHaveLength(4)
    expect(out[0]).toMatch(/^You told FBM you sell cooked meals\. What FBM's South Carolina sources say: Time\/temperature controlled/)
    expect(out[1]).toMatch(/^You have out-of-state sales switched on\. What FBM's South Carolina sources say: The fact sheet defines/)
    expect(out[2]).toMatch(/^One or more of your labels lists fish and crustacean shellfish\. What FBM's South Carolina sources say: The fact sheet lists these foods as not allowed/)
    expect(out[3]).toMatch(/^You entered a permit number\. What FBM's South Carolina sources say: A home-based food producer is not required/)
    expect(out[3]).toMatch(/If the number you entered is your SCDA Home-based Food ID number, it belongs in the ID field on your profile\.$/)
    for (const advisory of out) {
      expect(typeof advisory).toBe("string")
      expect(advisory).not.toMatch(/\b(must stop|cannot sell|not allowed to sell|blocked|refused)\b/i)
    }
  })

  it("marks draft wording as a draft, and says nothing a seller did not declare", () => {
    const drafts = ruleAdvisories(scView("none"), { operation_type: "HOME_KITCHEN", allows_out_of_state: false, permit_number: null }, [])
    expect(drafts).toEqual([expect.stringContaining("(draft wording, not yet reviewed by FBM)")])
    expect(ruleAdvisories(scView("all"), { operation_type: "SHELF_STABLE", allows_out_of_state: false, permit_number: "  " }, [])).toEqual([])
    expect(ruleAdvisories(notCovered(), { operation_type: "BOTH", allows_out_of_state: true, permit_number: "1" }, labels)).toEqual([])
    expect(ruleAdvisories(undefined, { operation_type: "BOTH" }, labels)).toEqual([])
  })

  it("the snapshot adds them after the declared-limit advisories, with the cap and food-handler rows 'not stated'", async () => {
    const { svc } = service([scProfile({ operation_type: "BOTH", permit_number: "SC-1" })], [{ id: "l", seller_id: "sel_sc", product_name: "Fish Pie", allergens: ["fish"] }])
    const snap = await svc.getComplianceSnapshot("sel_sc", NOW, scView("all"))
    expect(snap.advisories).toHaveLength(3)
    expect(snap.jurisdiction).toEqual({ code: "US-SC", name: "South Carolina", coverage: "covered" })
    expect(snap.rule_notes?.annual_cap).toEqual(
      expect.objectContaining({
        rule_key: "sales.annual_cap",
        kind: "not_stated",
        is_draft: false,
        summary: "Not stated by FBM's South Carolina sources.",
        sources: [expect.objectContaining({ title: "Home-Based Food Production (Cottage Law)", document_id: "CPD Form #2210", document_date: "2026-05-01" }), expect.objectContaining({ document_id: null, document_date: null })],
      })
    )
    expect(snap.rule_notes?.food_handler).toEqual(expect.objectContaining({ rule_key: "food_handler.certificate", summary: "Not stated by FBM's South Carolina sources." }))
    // For a state FBM has not read: the jurisdiction, and no rows.
    const ga = await service([scProfile({ jurisdiction_code: "US-GA" })]).svc.getComplianceSnapshot("sel_sc", NOW, notCovered())
    expect(ga.rule_notes).toEqual({ annual_cap: null, food_handler: null })
    expect(ga.jurisdiction?.coverage).toBe("not_covered")
    expect(ga.advisories).toEqual([])
  })
})

describe("what a buyer is shown reads reviewed rules only, whatever view it is handed", () => {
  // The buyer view (`_rules.ts`) already holds no drafts; these are the
  // second layer, so a seller's view passed by mistake still shows a buyer nothing a draft says.
  it("a seller's view with every rule a draft gives no statement, no sales area and keeps the permit lines", () => {
    const drafts = scView("none", "seller")
    expect(drafts.rules).toHaveLength(16)
    expect(statementForBuyers(drafts)).toBeNull()
    expect(salesAreaForBuyers(drafts)).toBeNull()
    expect(reviewedNoPermit(drafts)).toBe(false)
  })

  it("reviewed: the statement verbatim with the fact sheet as its source and the review date, no reviewer; the sales area within US-SC", () => {
    const view = scView("all", "buyer")
    expect(statementForBuyers(view)).toEqual({
      text: STATEMENT,
      source: {
        title: "Home-Based Food Production (Cottage Law)",
        document_id: "CPD Form #2210",
        document_date: "2026-05-01",
        url: "https://agriculture.sc.gov/retail-food-safety",
      },
      reviewed_at: "2026-11-28T12:00:00.000Z",
    })
    expect(salesAreaForBuyers(view)).toEqual(expect.objectContaining({ within: "US-SC", reviewed_at: "2026-11-28T12:00:00.000Z" }))
    expect(reviewedNoPermit(view)).toBe(true)
    // Only the statement reviewed: the permit lines stay.
    expect(reviewedNoPermit(scView(["label.statement"], "seller"))).toBe(false)
  })
})

describe("after review: the ID line, drift from a profile edit, a stored snapshot that is not well formed", () => {
  it("a draft identity rule never offers the ID line: the label prints the address, as declared", async () => {
    const profile = scProfile({ registration_id: "HBF-SECRET", label_identity: "registration_id" })
    for (const view of [scView("none"), scView(["label.statement", "permit.retail_food_permit"])]) {
      const { svc, labels } = service([profile])
      const label = (await svc.createLabelForSeller("sel_sc", { ...PRALINES }, view, NOW)) as Row
      const rendered: Row = await svc.renderLabel(label.id, view, NOW)
      expect(rendered.text).not.toContain("HBF-SECRET")
      expect(rendered.text).not.toMatch(/ID number/)
      expect(rendered.text).toContain("12 King St, Charleston SC")
      expect(labels[0].rule_snapshot.identity).toEqual({ printed: "name_address", id_line_label: null })
      // The ID is still copied onto the label, for a refresh once the rule is reviewed.
      expect(labels[0].registration_id_snapshot).toBe("HBF-SECRET")
    }
  })

  it("drift says a refresh would change the text when the profile lines it copies have changed, and the refresh prints them", async () => {
    const profiles = [scProfile()]
    const { svc } = service(profiles)
    const label = (await svc.createLabelForSeller("sel_sc", { ...PRALINES }, scView("all"), NOW)) as Row
    const unchanged: Row = await svc.renderLabel(label.id, scView("all"), NOW)
    expect(unchanged.drift).toEqual(expect.objectContaining({ changed: false, printed_text_would_change: false }))

    const edits: Row[] = [
      { label_business_name: "New Pantry" },
      { label_address: "99 Meeting St" },
      { registration_id: "HBF-NEW", label_identity: "registration_id" },
      { label_disclosure_text: "New own words." },
    ]
    for (const edit of edits) {
      Object.assign(profiles[0], scProfile(), edit)
      const rendered: Row = await svc.renderLabel(label.id, scView("all"), NOW)
      // No rule moved; the profile did, and a refresh would print it.
      expect(rendered.drift.changed).toBe(false)
      expect(rendered.drift.printed_text_would_change).toBe(true)
      // The label itself still reads as printed.
      expect(rendered.text).toBe(unchanged.text)
    }

    // All at once: the refresh prints exactly what drift said it would differ by.
    Object.assign(profiles[0], ...edits)
    const fields = await svc.labelSnapshotFields("sel_sc", scView("all"), NOW)
    const refreshed = composeLabelLines({ ...label, ...fields } as LabelFields, fields.rule_snapshot as never)
    expect(refreshed.slice(4)).toEqual(["New Pantry", "SCDA Home-based Food ID number: HBF-NEW", "New own words.", STATEMENT])
    // A permit number is not printed for South Carolina, so changing it changes nothing a refresh would print.
    Object.assign(profiles[0], scProfile(), { permit_number: "CHANGED" })
    expect(((await svc.renderLabel(label.id, scView("all"), NOW)) as Row).drift.printed_text_would_change).toBe(false)
  })

  it("a stored snapshot that is not the shape the service writes is read as none: no throw, flag on or off", async () => {
    const good = (await service([scProfile()]).svc.labelSnapshotFields("sel_sc", scView("all"), NOW)).rule_snapshot as Row
    const broken: unknown[] = [
      { ...good, identity: undefined },
      { ...good, identity: { printed: "permit" } },
      { ...good, identity: "name_address" },
      { ...good, statement: { text: 5 } },
      { ...good, statement: "PROCESSED" },
      { ...good, permit_line: "no" },
      { ...good, jurisdiction: null },
      { ...good, jurisdiction: { code: "US-SC", coverage: "maybe" } },
      { ...good, rules: [{ rule_key: "label.statement" }] },
      { ...good, rules: "all" },
      { ...good, taken_at: 7 },
      [],
      "snapshot",
      42,
    ]
    for (const rule_snapshot of broken) {
      const { svc } = service([scProfile({ permit_number: "9" })], [
        { id: "odd", seller_id: "sel_sc", product_name: "Odd Jam", business_name_snapshot: "Lowcountry Pantry", permit_number_snapshot: "9", rule_snapshot },
      ])
      for (const view of [undefined, scView("all")]) {
        const rendered: Row = await svc.renderLabel("odd", view, NOW)
        expect(rendered.text).toBe("Odd Jam\nLowcountry Pantry\nPermit #9")
        if (view) expect(rendered.drift.made_under).toBeNull()
      }
    }
    // The well-formed one still reads.
    const { svc } = service([scProfile()], [{ id: "ok", seller_id: "sel_sc", product_name: "Ok Jam", rule_snapshot: good }])
    expect(((await svc.renderLabel("ok", undefined, NOW)) as Row).text).toBe(`Ok Jam\n${STATEMENT}`)
  })

  it("an inherited name is never an allergen or an ID token: own keys only", () => {
    const label: LabelFields = { product_name: "Odd", allergens: ["toString", "constructor", "__proto__", "milk"] }
    expect(composeLabelLines(label, null)).toEqual(["Odd", "CONTAINS: Milk."])
    const view = scView("all")
    const identity = view.rules.find((rule) => rule.rule_key === "label.producer_identity")!
    identity.value = { one_of: ["toString", "hasOwnProperty", "constructor"] }
    const { svc } = service([scProfile({ registration_id: "HBF-1", label_identity: "registration_id" })])
    return svc.labelSnapshotFields("sel_sc", view, NOW).then((fields) => {
      expect((fields.rule_snapshot as Row).identity).toEqual({ printed: "name_address", id_line_label: null })
    })
  })
})
