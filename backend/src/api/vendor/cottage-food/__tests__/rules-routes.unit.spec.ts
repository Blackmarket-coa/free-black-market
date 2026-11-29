import { randomUUID } from "node:crypto"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { COTTAGE_FOOD_MODULE } from "../../../../modules/cottage-food"
import CottageFoodModuleService from "../../../../modules/cottage-food/service"
import { JURISDICTION_RULES_MODULE } from "../../../../modules/jurisdiction-rules"
import {
  US_SC_HOME_BASED_FOOD_RULES,
  US_SC_LABEL_STATEMENT,
  US_SC_SOURCES,
} from "../../../../modules/jurisdiction-rules/seeds/us-sc-home-based-food"
import { PHASE0_FEATURE_FLAGS } from "../../../../shared/feature-flags"
import { GET as getDisclosures, MAX_DISCLOSURE_PRODUCT_IDS, requestedProductIds } from "../../../store/cottage-food/disclosures/route"
import { GET as getProducerDisclosure } from "../../../store/cottage-food/producers/[handle]/disclosure/route"
import { onboardingChecklist } from "../_checklist"
import { ownedProductId, sanitizeAllergenDetails, sanitizeProfileInput } from "../_helpers"
import { GET as getCompliance } from "../compliance/route"
import { GET as getLabel, PATCH as patchLabel } from "../labels/[id]/route"
import { GET as listLabels, POST as createLabel } from "../labels/route"
import { GET as getOnboarding, POST as postOnboarding } from "../onboarding/route"
import { GET as getProfile, POST as postProfile } from "../profile/route"
import { notCovered, scView } from "../../../../modules/cottage-food/__tests__/sc-rule-view"

/**
 * The cottage-food vendor routes and the two store disclosure routes with
 * the rules read (Plates pilot, Phase 6), handler by handler.
 *
 * The cottage-food module is the real service on its real prototype, with
 * its persistence in memory. The rule store is a double of `getRuleView`
 * built from South Carolina's real seed, which answers drafts only to a
 * caller that asks for them, as the real one does. The seller–product link
 * is a double of the `query` the routes resolve. The container throws on
 * any key the routes are not expected to resolve, so a flag-off request
 * that touches the rule store fails here.
 *
 * On a migrated database, through the real middleware chain:
 * `integration-tests/http/cottage-food-jurisdiction-rules.spec.ts` and
 * `store-cottage-food-disclosures.spec.ts`.
 */
const FLAG = PHASE0_FEATURE_FLAGS.PLATES_V1
type Row = Record<string, any>
/** What Medusa's publishable-key middleware leaves on a store request: a key made up at run time, and its one sales channel. */
const storefrontKeyContext = () => ({ key: ["pk", "test", randomUUID().slice(0, 8)].join("_"), sales_channel_ids: ["sc_1"] })

type TestRes = { statusCode: number; body: Row | undefined; status: (code: number) => TestRes; json: (payload: Row) => TestRes }

const createRes = (): TestRes => {
  const res = { statusCode: 200, body: undefined } as TestRes
  res.status = (code: number) => {
    res.statusCode = code
    return res
  }
  res.json = (payload: Row) => {
    res.body = payload
    return res
  }
  return res
}

/** The rule store's view of South Carolina, as `getRuleView` answers it. */
function storeView(reviewed: "all" | "none", includeDrafts: boolean) {
  const source = (key: string) => {
    const s = US_SC_SOURCES.find((x) => x.key === key)!
    return {
      id: `jsrc_${key}`,
      issuer: s.issuer,
      title: s.title,
      url: s.url,
      document_id: s.document_id,
      document_date: s.document_date,
      document_date_note: s.document_date_note,
      retrieved_at: s.retrieved_at,
      content_sha256: s.content_sha256,
      archive_ref: s.archive_ref,
    }
  }
  const isReviewed = reviewed === "all"
  return {
    jurisdiction_code: "US-SC",
    jurisdiction_name: "South Carolina",
    program: "home_based_food",
    coverage: { status: isReviewed ? "covered" : "draft", required_rule_keys: [], required_keys_not_reviewed: [], status_changed_at: null },
    rules: US_SC_HOME_BASED_FOOD_RULES.map((rule) =>
      !isReviewed && !includeDrafts
        ? { placeholder: true, rule_key: rule.rule_key, reason: "not_reviewed" }
        : {
            placeholder: false,
            id: `jrule_${rule.rule_key}`,
            rule_key: rule.rule_key,
            version: 1,
            kind: rule.kind,
            value: rule.value,
            display_text: rule.display_text,
            citations: rule.citations.map((c) => ({ locator: c.locator, quote: c.quote ?? null, source: source(c.source) })),
            effective_from: null,
            effective_note: rule.effective_note,
            review_status: isReviewed ? "reviewed" : "draft",
            reviewed_at: isReviewed ? new Date("2026-11-28T12:00:00.000Z") : null,
            reviewer_name: isReviewed ? "The Owner" : null,
            content_sha256: "c".repeat(64),
            correction_pending: false,
          }
    ),
  }
}

function world(opts: { profile?: Row | null; rules?: "all" | "none" | "throws"; owned?: Record<string, string> } = {}) {
  const profiles: Row[] = opts.profile === null ? [] : [{
    id: "prof_1",
    seller_id: "sel_1",
    operation_type: "SHELF_STABLE",
    state_code: "South Carolina",
    jurisdiction_code: "US-SC",
    timezone: "America/New_York",
    cap_period_start_month: 1,
    permit_number: null,
    label_business_name: "Lowcountry Pantry",
    label_address: "12 King St",
    label_disclosure_text: null,
    show_address_publicly: false,
    public_disclosure_opt_in: true,
    allows_pickup: true,
    allows_delivery: false,
    allows_shipping: false,
    registration_id: null,
    label_identity: null,
    show_registration_id_publicly: null,
    ...(opts.profile ?? {}),
  }]
  const labels: Row[] = []
  const calls = { ruleViews: [] as Array<{ code: string; includeDrafts: boolean }>, labelWrites: 0, upserts: [] as Row[] }
  const svc = Object.create(CottageFoodModuleService.prototype) as CottageFoodModuleService & Row
  Object.assign(svc, {
    listCottageFoodProfiles: async (filter: Row = {}) =>
      profiles.filter((p) => (Array.isArray(filter.seller_id) ? filter.seller_id.includes(p.seller_id) : p.seller_id === filter.seller_id)),
    upsertProfileForSeller: async (_seller: string, patch: Row) => {
      calls.upserts.push(patch)
      if (profiles[0]) Object.assign(profiles[0], patch)
    },
    listCottageFoodSalesEntries: async () => [],
    listCottageFoodLabels: async (filter: Row = {}) =>
      labels.filter((l) =>
        Object.entries(filter).every(([k, v]) => (Array.isArray(v) ? v.includes(l[k]) : l[k] === v))
      ),
    retrieveCottageFoodLabel: async (id: string) => labels.find((l) => l.id === id),
    createCottageFoodLabels: async (data: Row) => {
      calls.labelWrites++
      // Every column the model declares, as Postgres answers a row: Phase 6's are there, null, whatever the flag says.
      const row = {
        id: `label_${labels.length + 1}`,
        allergen_details: null,
        registration_id_snapshot: null,
        jurisdiction_code_snapshot: null,
        rule_snapshot: null,
        ...data,
      }
      labels.push(row)
      return row
    },
    updateCottageFoodLabels: async (data: Row) => {
      calls.labelWrites++
      Object.assign(labels.find((l) => l.id === data.id)!, data)
    },
  })
  const rulesStore = {
    getRuleView: async (code: string, _program: string, options: { includeDrafts: boolean }) => {
      calls.ruleViews.push({ code, includeDrafts: options.includeDrafts })
      if (opts.rules === "throws") throw new Error("the rule store is down")
      if (code !== "US-SC") return { jurisdiction_code: code, jurisdiction_name: null, coverage: { status: "not_covered" }, rules: [] }
      return storeView(opts.rules ?? "all", options.includeDrafts)
    },
  }
  const owned: Record<string, string> = { ...(opts.owned ?? { prod_mine: "sel_1", prod_theirs: "sel_2" }) }
  const query = {
    graph: async (args: Row) => {
      if (args.entity === "seller_product") {
        const ids: string[] = args.filters.product_id
        return { data: ids.filter((id) => owned[id]).map((id) => ({ product_id: id, seller_id: owned[id] })) }
      }
      if (args.entity === "sales_channels") return { data: [{ id: "sc_1" }], metadata: { count: 1 } }
      if (args.entity === "product") {
        const ids: string[] = args.filters.id
        return { data: ids.filter((id) => id !== "prod_draft" && (owned[id] || id === "prod_orphan")).map((id) => ({ id })) }
      }
      if (args.entity === "seller") return { data: [{ id: "sel_1" }] }
      throw new Error(`unexpected query entity ${args.entity}`)
    },
  }
  const scope = {
    resolve: (key: string) => {
      if (key === COTTAGE_FOOD_MODULE) return svc
      if (key === JURISDICTION_RULES_MODULE) {
        if (process.env[FLAG] !== "true") throw new Error("a flag-off request reached the rule store")
        return rulesStore
      }
      if (key === ContainerRegistrationKeys.QUERY) return query
      if (key === "foodDistribution") return { listFoodProducers: async () => [] }
      throw new Error(`unexpected container key "${key}"`)
    },
  }
  const req = (body: Row = {}, params: Row = {}, query: Row = {}) =>
    ({ body, params, query, _seller_id: "sel_1", _sellerContextResolved: true, scope, publishable_key_context: storefrontKeyContext() }) as never
  const call = async (handler: (req: never, res: never) => Promise<unknown>, body: Row = {}, params: Row = {}, q: Row = {}) => {
    const res = createRes()
    await handler(req(body, params, q), res as never)
    return res
  }
  return { svc, profiles, labels, calls, call, owned }
}

afterEach(() => {
  delete process.env[FLAG]
})

describe("flag off: the rule store is never read and the new fields are never taken", () => {
  it("every vendor route answers without resolving the rule store, with no Phase 6 key", async () => {
    const w = world({ profile: { permit_number: "SC-1" } })
    const created = await w.call(createLabel, {
      product_name: "Pralines",
      allergens: ["tree_nuts"],
      allergen_details: { tree_nuts: ["pecans"] },
      rule_snapshot: { statement: { text: "forged" } },
      registration_id_snapshot: "forged",
    })
    expect(created.statusCode).toBe(201)
    const id = created.body!.label.id
    const answers = [
      created,
      await w.call(getLabel, {}, { id }),
      await w.call(patchLabel, { allergen_details: { tree_nuts: ["walnuts"] }, product_id: "prod_theirs", refresh_profile_snapshot: true }, { id }),
      await w.call(listLabels),
      await w.call(getProfile),
      await w.call(postProfile, { registration_id: "HBF-1", label_identity: "registration_id", show_registration_id_publicly: true }),
      await w.call(getOnboarding),
      await w.call(getCompliance),
    ]
    expect(answers.map((a) => a.statusCode)).toEqual([201, 200, 200, 200, 200, 200, 200, 200])
    expect(w.calls.ruleViews).toEqual([])
    for (const answer of answers) {
      const text = JSON.stringify(answer.body)
      for (const key of ["jurisdiction_code", "registration_id", "label_identity", "allergen_details", "rule_snapshot", "rule_notes", "missing_items", "drift", "\"jurisdiction\":{", "statement", "expires_on"]) {
        expect(text).not.toContain(key)
      }
    }
    // Nothing the body sent was stored: no detail, no snapshot, no ID, and PATCH ignored the product.
    expect(w.labels[0]).toEqual(expect.objectContaining({ allergen_details: null, rule_snapshot: null, registration_id_snapshot: null, product_id: null }))
    expect(w.calls.upserts[0]).toEqual({})
    // The label prints its permit line, as it always did.
    expect(created.body!.text).toContain("Permit #SC-1")
  })

  it("the store disclosures route is a 404, and the producer disclosure keeps its permit lines", async () => {
    const w = world({ profile: { permit_number: "SC-1", permit_type_label: "Home-based" } })
    const res = await w.call(getDisclosures, {}, {}, { product_ids: "prod_mine" })
    expect(res.statusCode).toBe(404)
    expect(res.body).toEqual({ type: "feature_disabled", message: "Feature flag FF_PLATES_V1 is disabled" })
    const producer = await w.call(getProducerDisclosure, {}, { handle: "lowcountry" })
    expect(producer.body!.disclosure.permit_number).toBe("SC-1")
    expect(producer.body!.disclosure.permit_type_label).toBe("Home-based")
    expect(w.calls.ruleViews).toEqual([])
  })
})

describe("flag on, South Carolina", () => {
  beforeEach(() => {
    process.env[FLAG] = "true"
  })

  it("reviewed: the label prints the statement and no permit line; the seller's view asked for drafts, the store's did not", async () => {
    const w = world({ profile: { permit_number: "SC-1" } })
    const created = await w.call(createLabel, { product_name: "Pralines", allergens: ["tree_nuts"], allergen_details: { tree_nuts: ["pecans", " pecans ", 3] } })
    expect(created.statusCode).toBe(201)
    expect(created.body!.text.split("\n")).toEqual(["Pralines", "CONTAINS: Tree nuts (pecans).", "Lowcountry Pantry", "12 King St", US_SC_LABEL_STATEMENT])
    expect(w.calls.ruleViews).toEqual([{ code: "US-SC", includeDrafts: true }])
    expect(created.body!.label.allergen_details).toEqual({ tree_nuts: ["pecans"] })

    const producer = await w.call(getProducerDisclosure, {}, { handle: "lowcountry" })
    expect(producer.body!.disclosure.permit_number).toBeNull()
    expect(producer.body!.disclosure.permit_type_label).toBeNull()
    expect(w.calls.ruleViews.at(-1)).toEqual({ code: "US-SC", includeDrafts: false })
  })

  it("drafts: nothing a draft says is printed or shown to a buyer", async () => {
    const w = world({ rules: "none", profile: { permit_number: "SC-1", permit_type_label: "Home-based" } })
    const created = await w.call(createLabel, { product_name: "Pralines" })
    expect(created.body!.text).not.toContain(US_SC_LABEL_STATEMENT)
    expect(created.body!.text).toContain("Permit #SC-1")
    expect(created.body!.statement).toEqual(expect.objectContaining({ is_draft: true, printed: false }))
    const producer = await w.call(getProducerDisclosure, {}, { handle: "lowcountry" })
    expect(producer.body!.disclosure.permit_number).toBe("SC-1")
  })

  it("the checklist follows the rules, drafts marked; the advisories say what the sources say", async () => {
    const w = world({ rules: "none", profile: { operation_type: "BOTH", allows_out_of_state: true } })
    const onboarding = await w.call(getOnboarding)
    const checklist = onboarding.body!.checklist as Row[]
    expect(checklist.map((item) => item.key)).toEqual([
      "jurisdiction",
      "producer_identity",
      "ingredients_by_weight",
      "allergens",
      "statement",
      "foods_not_allowed",
      "sales_area",
    ])
    expect(checklist.filter((item) => item.rule).every((item) => item.rule.is_draft)).toBe(true)
    expect(onboarding.body!.remaining).toBe(checklist.filter((item) => !item.done).length)
    expect(onboarding.body!.jurisdiction).toEqual({ code: "US-SC", name: "South Carolina", coverage: "draft" })

    const compliance = await w.call(getCompliance)
    expect(compliance.body!.advisories).toEqual([
      expect.stringMatching(/^You told FBM you sell cooked meals\. What FBM's South Carolina sources say \(draft wording, not yet reviewed by FBM\): /),
      expect.stringMatching(/^You have out-of-state sales switched on\. /),
    ])
    expect(compliance.body!.rule_notes.annual_cap).toEqual(expect.objectContaining({ is_draft: true }))
  })

  it("the profile answer carries the state and the statement on file, marked", async () => {
    const draft = await world({ rules: "none" }).call(getProfile)
    expect(draft.body!.statement).toEqual(expect.objectContaining({ text: US_SC_LABEL_STATEMENT, is_draft: true, printed: false }))
    const reviewed = await world().call(getProfile)
    expect(reviewed.body!.statement).toEqual(expect.objectContaining({ is_draft: false }))
    expect(Object.keys(reviewed.body!)).toEqual(["profile", "jurisdiction", "statement"])
  })
})

describe("no rule refuses a save, a label or a page", () => {
  it.each(["all", "none", "throws"] as const)("rules %s: a seller who declared everything the sources list against gets 200 and 201 everywhere", async (rules) => {
    process.env[FLAG] = "true"
    const w = world({ rules, profile: { operation_type: "HOME_KITCHEN", allows_out_of_state: true, permit_number: "P-1" } })
    const created = await w.call(createLabel, { product_name: "Shrimp Supper", allergens: ["fish", "crustacean_shellfish"] })
    const id = created.body?.label?.id
    const statuses = [
      created.statusCode,
      (await w.call(patchLabel, { allergens: ["fish"], refresh_profile_snapshot: true, reviewed: true }, { id })).statusCode,
      (await w.call(getLabel, {}, { id })).statusCode,
      (await w.call(listLabels)).statusCode,
      (await w.call(postProfile, { operation_type: "BOTH", allows_out_of_state: true, permit_number: "P-2", timezone: "" })).statusCode,
      (await w.call(postOnboarding, { operation_type: "BOTH" })).statusCode,
      (await w.call(getOnboarding)).statusCode,
      (await w.call(getCompliance)).statusCode,
      (await w.call(getProfile)).statusCode,
    ]
    expect(statuses).toEqual([201, 200, 200, 200, 200, 201, 200, 200, 200])
    expect(w.labels).toHaveLength(1)
    if (rules === "throws") {
      // An unreadable store is shown as such, and the label is made as it would be with no rules.
      expect(created.body!.jurisdiction).toEqual({ code: "US-SC", name: "South Carolina", coverage: "unavailable" })
      expect(created.body!.text).toContain("Permit #P-1")
    }
  })
})

describe("product_id: a product of the caller's store, or 404", () => {
  it.each(["", "true"])("POST, flag %p: another store's product, no such product and a non-string are 404 and write nothing", async (flag) => {
    process.env[FLAG] = flag
    const w = world()
    for (const product_id of ["prod_theirs", "prod_nope", 42, { $ne: null }, ["prod_mine"]]) {
      const res = await w.call(createLabel, { product_name: "Borrowed", product_id })
      expect(res.statusCode).toBe(404)
      expect(res.body).toEqual({ message: "Product not found" })
    }
    expect(w.calls.labelWrites).toBe(0)
    const mine = await w.call(createLabel, { product_name: "Mine", product_id: "prod_mine" })
    expect(mine.statusCode).toBe(201)
    expect(mine.body!.label.product_id).toBe("prod_mine")
    for (const blank of ["", "   ", null]) {
      const res = await w.call(createLabel, { product_name: "Unlinked", product_id: blank })
      expect(res.statusCode).toBe(201)
      expect(res.body!.label.product_id).toBeNull()
    }
  })

  it("the store is the caller's: a body naming another seller changes nothing", async () => {
    const w = world()
    const res = await w.call(createLabel, { product_name: "Mine", product_id: "prod_theirs", seller_id: "sel_2" })
    expect(res.statusCode).toBe(404)
    const ok = await w.call(createLabel, { product_name: "Mine", seller_id: "sel_2" })
    expect(ok.body!.label.seller_id).toBe("sel_1")
  })

  it("PATCH, flag on: links your own product, unlinks with null, and refuses another store's with 404 and no write", async () => {
    process.env[FLAG] = "true"
    const w = world()
    const id = (await w.call(createLabel, { product_name: "Jam" })).body!.label.id
    const writes = w.calls.labelWrites
    const theirs = await w.call(patchLabel, { product_id: "prod_theirs", net_weight_text: "9 oz" }, { id })
    expect(theirs.statusCode).toBe(404)
    expect(w.calls.labelWrites).toBe(writes)
    expect(w.labels[0].net_weight_text).toBeNull()
    expect((await w.call(patchLabel, { product_id: "prod_mine" }, { id })).body!.label.product_id).toBe("prod_mine")
    expect((await w.call(patchLabel, { product_id: null }, { id })).body!.label.product_id).toBeNull()
  })

  it("ownedProductId asks the seller–product link with the caller's store", async () => {
    const scope = { resolve: () => ({ graph: async () => ({ data: [{ product_id: "prod_x", seller_id: "sel_1" }] }) }) } as never
    expect(await ownedProductId(scope, "sel_1", " prod_x ")).toEqual({ ok: true, value: "prod_x" })
    expect(await ownedProductId(scope, "sel_2", "prod_x")).toEqual({ ok: false })
  })
})

describe("the checklist", () => {
  const profile = { operation_type: "HOME_KITCHEN", state_code: "GA", label_disclosure_text: null, permit_number: null }

  it("with no view is the six items the route built before, word for word", () => {
    expect(onboardingChecklist(profile)).toEqual([
      { key: "jurisdiction", label: "Where you're permitted", done: true, why: "Cottage food rules are often set county by county, not just by state." },
      {
        key: "disclosure",
        label: "Your home-kitchen label sentence",
        done: false,
        why: "Most jurisdictions require exact wording on every label. Paste yours once and it goes on every label you generate.",
      },
      {
        key: "permit",
        label: "Permit number and expiry",
        done: false,
        why: "Your permit number belongs on your labels, and an expiry date lets FBM remind you before it lapses.",
      },
      { key: "annual_cap", label: "Your annual sales cap", done: false, why: "Tracking your own declared cap is the only way to see it coming before you cross it." },
      { key: "food_handler", label: "Food handler certification", done: false, why: "Same reminder logic as the permit." },
      {
        key: "meal_caps",
        label: "Daily and weekly meal limits",
        done: false,
        why: "Home kitchens selling cooked meals are usually capped per day and per week, not just per year.",
      },
    ])
  })

  it("for a state FBM has not read: the same items and keys, worded softer", () => {
    const soft = onboardingChecklist(profile, notCovered())
    expect(soft.map((item) => [item.key, item.done, item.kind, item.rule])).toEqual(
      onboardingChecklist(profile).map((item) => [item.key, item.done, "fill_in", null])
    )
    expect(soft.find((item) => item.key === "permit")!.why).toBe(
      "If your state issues a permit, its number belongs on your labels, and an expiry date lets FBM remind you before it lapses."
    )
  })

  it("for South Carolina, reviewed: no permit, cap, food-handler or meal-limit items; the statement is done because FBM prints it", () => {
    const items = onboardingChecklist({ ...profile, label_business_name: "A", label_address: "B" }, scView("all"), [
      { product_name: "Pralines", ingredients: ["Sugar"], allergens: ["tree_nuts"], allergen_details: { tree_nuts: ["pecans"] } },
    ])
    expect(items.map((item) => [item.key, item.done, item.kind])).toEqual([
      ["jurisdiction", true, "fill_in"],
      ["producer_identity", true, "fill_in"],
      ["ingredients_by_weight", true, "fill_in"],
      ["allergens", true, "fill_in"],
      ["statement", true, "fill_in"],
      ["foods_not_allowed", true, "read"],
      ["sales_area", true, "read"],
    ])
    expect(items.find((item) => item.key === "producer_identity")!.label).toBe("Your name and address, or your SCDA Home-based Food ID number")
    // A tree nut with no species, and a label with no ingredients, are not done.
    const undone = onboardingChecklist(profile, scView("all"), [{ product_name: "Mix", allergens: ["tree_nuts"] }])
    expect(undone.filter((item) => !item.done).map((item) => item.key)).toEqual(["producer_identity", "ingredients_by_weight", "allergens"])
  })
})

describe("input", () => {
  it("a blank or null timezone is dropped whatever the flag says; one Intl cannot read is dropped with the flag on", () => {
    for (const plates of [false, true]) {
      expect(sanitizeProfileInput({ timezone: "", permit_number: "1" }, { plates })).toEqual({ permit_number: "1" })
      expect(sanitizeProfileInput({ timezone: "   " }, { plates })).toEqual({})
      expect(sanitizeProfileInput({ timezone: null }, { plates })).toEqual({})
      expect(sanitizeProfileInput({ timezone: "America/Chicago" }, { plates })).toEqual({ timezone: "America/Chicago" })
    }
    expect(sanitizeProfileInput({ timezone: "Mars/Olympus" })).toEqual({ timezone: "Mars/Olympus" })
    expect(sanitizeProfileInput({ timezone: "Mars/Olympus" }, { plates: true })).toEqual({})
    expect(sanitizeProfileInput({ timezone: "Eastern" }, { plates: true })).toEqual({})
  })

  it("the Phase 6 profile fields are read only with the flag on, and only as they can be", () => {
    const body = { registration_id: "  HBF-1  ", label_identity: "registration_id", show_registration_id_publicly: true }
    expect(sanitizeProfileInput(body)).toEqual({})
    expect(sanitizeProfileInput(body, { plates: true })).toEqual({ registration_id: "HBF-1", label_identity: "registration_id", show_registration_id_publicly: true })
    expect(sanitizeProfileInput({ label_identity: "permit", show_registration_id_publicly: "yes" }, { plates: true })).toEqual({})
    expect(sanitizeProfileInput({ registration_id: "", label_identity: null, show_registration_id_publicly: null }, { plates: true })).toEqual({
      registration_id: null,
      label_identity: null,
      show_registration_id_publicly: null,
    })
    expect((sanitizeProfileInput({ registration_id: "x".repeat(500) }, { plates: true }).registration_id as string).length).toBe(100)
  })

  it("allergen details: known allergens, short text, de-duplicated; null clears", () => {
    expect(sanitizeAllergenDetails({ tree_nuts: [" pecans ", "pecans", "", 7, "walnuts"], unicorn: ["x"], milk: "cream" })).toEqual({ tree_nuts: ["pecans", "walnuts"] })
    expect(sanitizeAllergenDetails(null)).toBeNull()
    expect(sanitizeAllergenDetails({})).toBeNull()
    expect(sanitizeAllergenDetails("pecans")).toBeUndefined()
    expect(sanitizeAllergenDetails(["pecans"])).toBeUndefined()
  })
})

describe("GET /store/cottage-food/disclosures, handler", () => {
  beforeEach(() => {
    process.env[FLAG] = "true"
  })

  it("reads ids as a list, a comma list or repeated, trimmed and de-duplicated", () => {
    expect(requestedProductIds({ product_ids: "a, b,,a" })).toEqual(["a", "b"])
    expect(requestedProductIds({ product_ids: ["a", "b,c"] })).toEqual(["a", "b", "c"])
    expect(requestedProductIds({ product_ids: " , " })).toBeNull()
    expect(requestedProductIds({})).toBeNull()
    expect(requestedProductIds({ product_ids: { $ne: 1 } })).toBeNull()
  })

  it("at most 50 ids: 51 distinct is a 400; none is a 400", async () => {
    const w = world()
    const fifty = Array.from({ length: MAX_DISCLOSURE_PRODUCT_IDS }, (_, i) => `prod_${i}`)
    expect((await w.call(getDisclosures, {}, {}, { product_ids: fifty.join(",") })).statusCode).toBe(200)
    const over = await w.call(getDisclosures, {}, {}, { product_ids: [...fifty, "prod_50"].join(",") })
    expect(over.statusCode).toBe(400)
    expect(over.body).toEqual({ message: "Ask for at most 50 product ids at a time." })
    expect((await w.call(getDisclosures, {}, {}, { product_ids: [...fifty, "prod_0"].join(",") })).statusCode).toBe(200)
    expect((await w.call(getDisclosures, {}, {}, {})).statusCode).toBe(400)
  })

  it("answers the stable shape, reviewed text only, the address withheld, unknown ids left out", async () => {
    const w = world({ profile: { show_address_publicly: false, label_disclosure_text: "Made at home.", registration_id: "HBF-1" } })
    await w.call(createLabel, { product_name: "Pralines", product_id: "prod_mine", allergens: ["tree_nuts", "milk"], allergen_details: { tree_nuts: ["pecans"] } })
    // Another seller's label pointed at this seller's product (as one could before Phase 6): ignored.
    w.labels.push({ id: "foreign", seller_id: "sel_2", product_id: "prod_mine", product_name: "x", allergens: ["sesame"] })
    w.calls.ruleViews.length = 0
    const res = await w.call(getDisclosures, {}, {}, { product_ids: "prod_mine,prod_unknown,prod_draft,prod_orphan" })
    expect(res.statusCode).toBe(200)
    expect(res.body).toEqual({
      products: {
        prod_mine: {
          seller_id: "sel_1",
          label_on_file: true,
          allergens: [
            { key: "tree_nuts", label: "Tree nuts", detail: "pecans" },
            { key: "milk", label: "Milk", detail: null },
          ],
        },
      },
      sellers: {
        sel_1: {
          operation_type: "SHELF_STABLE",
          business_name: "Lowcountry Pantry",
          address: null,
          registration_id: null,
          jurisdiction: { code: "US-SC", name: "South Carolina", coverage: "covered" },
          statement: {
            text: US_SC_LABEL_STATEMENT,
            source: {
              title: "Home-Based Food Production (Cottage Law)",
              document_id: "CPD Form #2210",
              document_date: "2026-05-01",
              url: "https://agriculture.sc.gov/retail-food-safety",
            },
            reviewed_at: "2026-11-28T12:00:00.000Z",
          },
          seller_wording: "Made at home.",
          sales_area: expect.objectContaining({ within: "US-SC" }),
          channels: { pickup: true, delivery: false, shipping: false },
        },
      },
    })
    expect(JSON.stringify(res.body)).not.toContain("The Owner")
    expect(w.calls.ruleViews).toEqual([{ code: "US-SC", includeDrafts: false }])

    const drafts = world({ rules: "none" })
    const draftRes = await drafts.call(getDisclosures, {}, {}, { product_ids: "prod_mine" })
    expect(draftRes.body!.sellers.sel_1.statement).toBeNull()
    expect(draftRes.body!.sellers.sel_1.sales_area).toBeNull()
    expect(draftRes.body!.products.prod_mine).toEqual({ seller_id: "sel_1", label_on_file: false, allergens: [] })
  })

  it("leaves a seller out who has not opted in, and shows the address and ID only when published", async () => {
    const out = world({ profile: { public_disclosure_opt_in: false } })
    expect((await out.call(getDisclosures, {}, {}, { product_ids: "prod_mine" })).body).toEqual({ products: {}, sellers: {} })
    const open = world({ profile: { show_address_publicly: true, registration_id: "HBF-1", show_registration_id_publicly: true } })
    const seller = (await open.call(getDisclosures, {}, {}, { product_ids: "prod_mine" })).body!.sellers.sel_1
    expect(seller.address).toBe("12 King St")
    expect(seller.registration_id).toBe("HBF-1")
  })
})

describe("after review", () => {
  beforeEach(() => {
    process.env[FLAG] = "true"
  })

  it("only a refresh rewrites: a rename and every other plain PATCH leave the snapshot and the copied lines as they were", async () => {
    const w = world({ profile: { registration_id: "HBF-1", permit_number: "SC-1" } })
    const id = (await w.call(createLabel, { product_name: "Pralines", allergens: ["tree_nuts"], allergen_details: { tree_nuts: ["pecans"] } })).body!.label.id
    const SNAPSHOT_KEYS = [
      "rule_snapshot",
      "registration_id_snapshot",
      "jurisdiction_code_snapshot",
      "disclosure_text_snapshot",
      "business_name_snapshot",
      "address_snapshot",
      "permit_number_snapshot",
    ]
    const snapshotOf = () => JSON.stringify(SNAPSHOT_KEYS.map((key) => [key, w.labels[0][key]]))
    const before = snapshotOf()
    // The profile changes, so a refresh would copy something new.
    Object.assign(w.profiles[0], { label_business_name: "Renamed Pantry", label_address: "1 New St", registration_id: "HBF-2" })
    for (const body of [
      { product_name: "Pecan Pralines" },
      { net_weight_text: "9 oz" },
      { reviewed: true },
      { allergens: ["tree_nuts", "milk"] },
      { allergen_details: { tree_nuts: ["walnuts"] } },
      { ingredients: ["Sugar"] },
      { product_id: "prod_mine" },
      { refresh_profile_snapshot: false },
    ]) {
      const res = await w.call(patchLabel, body, { id })
      expect(res.statusCode).toBe(200)
      expect(snapshotOf()).toBe(before)
    }
    // The refresh is what changes it.
    await w.call(patchLabel, { refresh_profile_snapshot: true }, { id })
    expect(snapshotOf()).not.toBe(before)
    expect(w.labels[0].business_name_snapshot).toBe("Renamed Pantry")
  })

  it("a PATCH that sends the label's current product back is no change, even once the product has left the store; a different one is checked", async () => {
    const w = world()
    const id = (await w.call(createLabel, { product_name: "Jam", product_id: "prod_mine" })).body!.label.id
    // The product is no longer linked to this store.
    delete w.owned.prod_mine
    for (const product_id of ["prod_mine", "  prod_mine "]) {
      const res = await w.call(patchLabel, { product_id, net_weight_text: "9 oz" }, { id })
      expect(res.statusCode).toBe(200)
      expect(w.labels[0].product_id).toBe("prod_mine")
      expect(w.labels[0].net_weight_text).toBe("9 oz")
    }
    const writes = w.calls.labelWrites
    expect((await w.call(patchLabel, { product_id: "prod_theirs", net_weight_text: "1 lb" }, { id })).statusCode).toBe(404)
    expect(w.calls.labelWrites).toBe(writes)
    // Unlinking is always allowed; sending null to an unlinked label is no change either.
    expect((await w.call(patchLabel, { product_id: null }, { id })).body!.label.product_id).toBeNull()
    expect((await w.call(patchLabel, { product_id: "" }, { id })).statusCode).toBe(200)
    // And relinking it now that it is not the store's is refused.
    expect((await w.call(patchLabel, { product_id: "prod_mine" }, { id })).statusCode).toBe(404)
  })

  it("the product id shapes the reviewer measured: a padded own id is trimmed; whitespace is no product; true, false, 0, an object and an array are 404", async () => {
    for (const flag of ["", "true"]) {
      process.env[FLAG] = flag
      const w = world()
      expect((await w.call(createLabel, { product_name: "Padded", product_id: "  prod_mine  " })).body!.label.product_id).toBe("prod_mine")
      expect((await w.call(createLabel, { product_name: "Blank", product_id: " \t " })).body!.label.product_id).toBeNull()
      for (const product_id of [true, false, 0, 1, { id: "prod_mine" }, ["prod_mine"]]) {
        expect((await w.call(createLabel, { product_name: "Odd", product_id })).statusCode).toBe(404)
      }
      expect(w.labels).toHaveLength(2)
    }
  })

  it("a label whose stored snapshot is not well formed is answered, flag on or off: list, detail, edit", async () => {
    for (const flag of ["", "true"]) {
      process.env[FLAG] = flag
      const w = world({ profile: { permit_number: "SC-1" } })
      w.labels.push({
        id: "odd",
        seller_id: "sel_1",
        product_name: "Odd Jam",
        product_id: null,
        business_name_snapshot: "Lowcountry Pantry",
        permit_number_snapshot: "SC-1",
        allergen_details: null,
        registration_id_snapshot: null,
        jurisdiction_code_snapshot: "US-SC",
        rule_snapshot: { taken_at: "2026-11-29T00:00:00.000Z", rules: [], statement: null, permit_line: false },
      })
      const detail = await w.call(getLabel, {}, { id: "odd" })
      expect(detail.statusCode).toBe(200)
      // Read as no snapshot: the permit line prints, as on a label made before Phase 6.
      expect(detail.body!.text).toBe("Odd Jam\nLowcountry Pantry\nPermit #SC-1")
      expect((await w.call(patchLabel, { reviewed: true }, { id: "odd" })).statusCode).toBe(200)
      expect((await w.call(listLabels)).statusCode).toBe(200)
    }
  })
})

describe("after review, three readings the Postgres specs held and the unit specs did not", () => {
  beforeEach(() => {
    process.env[FLAG] = "true"
  })

  it("disclosures for sellers in two states: each seller is shown its own state's rules", async () => {
    const w = world()
    w.profiles.push({ ...w.profiles[0], id: "prof_2", seller_id: "sel_2", state_code: "GA", jurisdiction_code: "US-GA", label_business_name: "Peach Jar" })
    const res = await w.call(getDisclosures, {}, {}, { product_ids: "prod_theirs,prod_mine" })
    expect(res.body!.sellers.sel_1.jurisdiction).toEqual({ code: "US-SC", name: "South Carolina", coverage: "covered" })
    expect(res.body!.sellers.sel_1.statement?.text).toBe(US_SC_LABEL_STATEMENT)
    expect(res.body!.sellers.sel_2.jurisdiction).toEqual({ code: "US-GA", name: null, coverage: "not_covered" })
    expect(res.body!.sellers.sel_2.statement).toBeNull()
    expect(w.calls.ruleViews.map((v) => v.code).sort()).toEqual(["US-GA", "US-SC"])
  })

  it("the producer disclosure drops the permit lines for every operation type once the permit rule is reviewed, and for none while it is a draft", async () => {
    for (const operation_type of ["SHELF_STABLE", "HOME_KITCHEN", "BOTH"]) {
      for (const [rules, expected] of [
        ["all", [null, null]],
        ["none", ["SC-1", "Home-based"]],
      ] as const) {
        const w = world({ rules, profile: { operation_type, permit_number: "SC-1", permit_type_label: "Home-based" } })
        const disclosure = (await w.call(getProducerDisclosure, {}, { handle: "lowcountry" })).body!.disclosure
        expect([disclosure.permit_number, disclosure.permit_type_label]).toEqual(expected)
      }
    }
  })

  it("a label prints the ID line only when the seller chose it, not merely because an ID is on the profile", async () => {
    const w = world({ profile: { registration_id: "HBF-1", label_identity: null } })
    const created = await w.call(createLabel, { product_name: "Pralines" })
    expect(created.body!.text).not.toContain("HBF-1")
    expect(created.body!.text).toContain("12 King St")
    expect(w.labels[0].rule_snapshot.identity.printed).toBe("name_address")
    const chose = world({ profile: { registration_id: "HBF-1", label_identity: "registration_id" } })
    expect((await chose.call(createLabel, { product_name: "Pralines" })).body!.text).toContain("SCDA Home-based Food ID number: HBF-1")
  })
})
