import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { JURISDICTION_RULES_MODULE } from "../../src/modules/jurisdiction-rules"
import type JurisdictionRulesModuleService from "../../src/modules/jurisdiction-rules/service"
import { US_SC_LABEL_STATEMENT } from "../../src/modules/jurisdiction-rules/seeds/us-sc-home-based-food"
import seedJurisdictionRules from "../../src/scripts/seed-jurisdiction-rules"
import { PHASE0_FEATURE_FLAGS } from "../../src/shared/feature-flags"
import { goldenProduct, goldenSeller, goldenStorefront } from "./helpers/cottage-food-goldens"
import { safe } from "./helpers/seller-auth"

jest.setTimeout(300 * 1000)

/**
 * GET /store/cottage-food/disclosures (Plates pilot, Phase 6), on a database
 * built from the migrations, through the store middleware chain (the
 * publishable key, the flag matcher, the per-IP limiter) and the real rule
 * store rows.
 *
 * It is a public read that takes product ids. What a buyer may be shown is
 * pinned here: published products in the key's channels only, the reviewed
 * statement only, an address or ID only when the seller published it, no
 * meter or ledger figure anywhere, and every id that is not one of those
 * left out the same way.
 */
medusaIntegrationTestRunner({
  inApp: true,
  testSuite: ({ api, getContainer }) => {
    const FLAG = PHASE0_FEATURE_FLAGS.PLATES_V1
    const ROUTE = "/store/cottage-food/disclosures"
    type Row = Record<string, any>
    const container = () => getContainer() as { resolve: <T = any>(key: string) => T }
    const rules = () => container().resolve<JurisdictionRulesModuleService>(JURISDICTION_RULES_MODULE)
    const pg = () => container().resolve<{ raw: (sql: string, b?: unknown[]) => Promise<{ rows: Row[] }> }>(ContainerRegistrationKeys.PG_CONNECTION)
    const REVIEWER = { user_id: "user_phase6_reviewer", name: "Phase Six Reviewer", email: "reviewer@example.com" }

    const seed = () => seedJurisdictionRules({ container: getContainer(), args: [] } as never)
    const reviewAll = async () => {
      for (const rule of await rules().listRuleVersions({ jurisdiction_code: "US-SC" })) {
        if (rule.standing === "pending_draft") {
          await rules().markReviewed({ rule_id: rule.id, expected_content_sha256: rule.content_sha256, reviewer: REVIEWER })
        }
      }
    }

    const asSeller = async (name: string) => {
      const seller = await goldenSeller(getContainer(), name)
      const config = { headers: seller.headers }
      return {
        ...seller,
        post: (p: string, body: Row): Promise<{ status: number; data: Row }> => safe(api.post(p, body, config)),
      }
    }

    /**
     * A storefront key, an SC seller (published, address withheld), a Georgia
     * seller (address and ID published), a seller who opted out, and their
     * products: published, draft, in another channel, and one no seller owns.
     */
    async function storefront() {
      const store = await goldenStorefront(getContainer())
      const elsewhere = await container().resolve(Modules.SALES_CHANNEL).createSalesChannels({ name: "Wholesale only" })

      const sc = await asSeller("Disclosure Carolina")
      await sc.post("/vendor/cottage-food/profile", {
        state_code: "South Carolina",
        operation_type: "SHELF_STABLE",
        label_business_name: "Lowcountry Pantry",
        label_address: "12 King St, Charleston SC",
        show_address_publicly: false,
        registration_id: "HBF-1234",
        show_registration_id_publicly: false,
        label_disclosure_text: "Made with love in Charleston.",
        permit_number: "SC-HB-0042",
        permit_type_label: "Home-based",
        annual_sales_cap_cents: 5_000_000,
        daily_meal_cap: 9,
        allows_shipping: true,
      })
      await sc.post("/vendor/cottage-food/sales", { amount_cents: 1_234_500, meal_count: 3 })
      const ga = await asSeller("Disclosure Georgia")
      await ga.post("/vendor/cottage-food/profile", {
        state_code: "GA",
        label_business_name: "Peach Jar",
        label_address: "5 Peachtree St",
        show_address_publicly: true,
        registration_id: "GA-REG-9",
        show_registration_id_publicly: true,
      })
      const shy = await asSeller("Disclosure Opted Out")
      await shy.post("/vendor/cottage-food/profile", { state_code: "SC", public_disclosure_opt_in: false, label_business_name: "Hidden" })
      const plain = await asSeller("Disclosure No Profile")

      const pralines = await goldenProduct(getContainer(), sc.id, "Pecan Pralines", store.channelId)
      const wafers = await goldenProduct(getContainer(), sc.id, "Benne Wafers", store.channelId)
      const preserves = await goldenProduct(getContainer(), ga.id, "Peach Preserves", store.channelId)
      const hidden = await goldenProduct(getContainer(), shy.id, "Hidden Jam", store.channelId)
      const unprofiled = await goldenProduct(getContainer(), plain.id, "Plain Bread", store.channelId)
      const draft = await goldenProduct(getContainer(), sc.id, "Draft Fudge", store.channelId)
      await container().resolve(Modules.PRODUCT).updateProducts(draft.id, { status: "draft" })
      const wholesale = await goldenProduct(getContainer(), sc.id, "Wholesale Pralines", elsewhere.id)
      const [orphan] = await container().resolve(Modules.PRODUCT).createProducts([{ title: "Orphan", status: "published" }])
      await container().resolve(ContainerRegistrationKeys.LINK).create({
        [Modules.PRODUCT]: { product_id: orphan.id },
        [Modules.SALES_CHANNEL]: { sales_channel_id: store.channelId },
      })

      await sc.post("/vendor/cottage-food/labels", {
        product_name: "Pecan Pralines",
        product_id: pralines.id,
        allergens: ["tree_nuts", "milk"],
        allergen_details: { tree_nuts: ["pecans"] },
      })
      await sc.post("/vendor/cottage-food/labels", { product_name: "Pecan Pralines, gift tin", product_id: pralines.id, allergens: ["tree_nuts", "wheat"], allergen_details: { tree_nuts: ["walnuts"] } })
      await sc.post("/vendor/cottage-food/labels", { product_name: "Draft Fudge", product_id: draft.id, allergens: ["milk"] })
      await ga.post("/vendor/cottage-food/labels", { product_name: "Peach Preserves", product_id: preserves.id, allergens: [] })
      // A label of another seller pointed at the SC seller's product, as a
      // label could be before Phase 6 checked the link (written around the routes).
      await pg().raw(
        `INSERT INTO cottage_food_label (id, seller_id, product_id, product_name, allergens) VALUES ('cfl_foreign', ?, ?, 'Borrowed', '["peanuts"]'::jsonb)`,
        [ga.id, wafers.id]
      )
      const get = (ids: string[] | string, headers = store.headers): Promise<{ status: number; data: Row; headers: Row }> =>
        safe(api.get(`${ROUTE}?product_ids=${encodeURIComponent(Array.isArray(ids) ? ids.join(",") : ids)}`, { headers }))
      return { store, sc, ga, shy, plain, products: { pralines, wafers, preserves, hidden, unprofiled, draft, wholesale, orphan }, get }
    }

    afterEach(() => {
      delete process.env[FLAG]
    })

    it("with FF_PLATES_V1 off it is a 404 that counts against no limit", async () => {
      const { products, get } = await storefront()
      const res = await get([products.pralines.id])
      expect(res.status).toBe(404)
      expect(res.data).toEqual({ type: "feature_disabled", message: "Feature flag FF_PLATES_V1 is disabled" })
      expect(res.headers["x-ratelimit-limit"]).toBeUndefined()
    })

    it("published products in the key's channels only; unknown ids, drafts, other channels, unowned, unprofiled and opted-out products are all left out alike", async () => {
      process.env[FLAG] = "true"
      await seed()
      await reviewAll()
      const { sc, ga, products, get } = await storefront()
      const asked = [
        products.pralines.id,
        products.wafers.id,
        products.preserves.id,
        products.hidden.id,
        products.unprofiled.id,
        products.draft.id,
        products.wholesale.id,
        products.orphan.id,
        "prod_01JZZZZZZZZZZZZZZZZZZZZZZZ",
        "not-an-id",
      ]
      const res = await get(asked)
      expect(res.status).toBe(200)
      expect(res.headers["x-ratelimit-limit"]).toBe("120")
      expect(Object.keys(res.data)).toEqual(["products", "sellers"])
      expect(Object.keys(res.data.products)).toEqual([products.pralines.id, products.wafers.id, products.preserves.id])
      expect(Object.keys(res.data.sellers).sort()).toEqual([sc.id, ga.id].sort())

      // Allergens per product, from the product's own seller's labels only, species joined.
      expect(res.data.products[products.pralines.id]).toEqual({
        seller_id: sc.id,
        label_on_file: true,
        allergens: [
          { key: "tree_nuts", label: "Tree nuts", detail: "pecans, walnuts" },
          { key: "milk", label: "Milk", detail: null },
          { key: "wheat", label: "Wheat", detail: null },
        ],
      })
      // The other seller's label pointed at this product is not this product's.
      expect(res.data.products[products.wafers.id]).toEqual({ seller_id: sc.id, label_on_file: false, allergens: [] })
      expect(res.data.products[products.preserves.id]).toEqual({ seller_id: ga.id, label_on_file: true, allergens: [] })

      // Nothing about a left-out id is different from an id that is not a product.
      const one = async (id: string) => (await get([id])).data
      for (const id of [products.hidden.id, products.unprofiled.id, products.draft.id, products.wholesale.id, products.orphan.id, "prod_01JZZZZZZZZZZZZZZZZZZZZZZZ"]) {
        expect(await one(id)).toEqual({ products: {}, sellers: {} })
      }
    })

    it("buyers see reviewed rule text only: drafts give no statement and no sales area; reviewed gives the statement verbatim with its source and date, no reviewer", async () => {
      process.env[FLAG] = "true"
      await seed()
      const { sc, products, get } = await storefront()
      const drafts = await get([products.pralines.id])
      expect(drafts.data.sellers[sc.id].jurisdiction).toEqual({ code: "US-SC", name: "South Carolina", coverage: "draft" })
      expect(drafts.data.sellers[sc.id].statement).toBeNull()
      expect(drafts.data.sellers[sc.id].sales_area).toBeNull()
      expect(JSON.stringify(drafts.data)).not.toContain(US_SC_LABEL_STATEMENT)

      await reviewAll()
      const reviewed = await get([products.pralines.id])
      const seller = reviewed.data.sellers[sc.id]
      expect(seller.jurisdiction).toEqual({ code: "US-SC", name: "South Carolina", coverage: "covered" })
      expect(seller.statement).toEqual({
        text: US_SC_LABEL_STATEMENT,
        source: {
          title: "Home-Based Food Production (Cottage Law)",
          document_id: "CPD Form #2210",
          document_date: "2026-05-01",
          url: "https://agriculture.sc.gov/retail-food-safety",
        },
        reviewed_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
      })
      expect(seller.statement.text).toContain("CAROLINA’S")
      expect(seller.sales_area).toEqual(expect.objectContaining({ within: "US-SC" }))
      expect(seller.seller_wording).toBe("Made with love in Charleston.")
      expect(JSON.stringify(reviewed.data)).not.toContain(REVIEWER.name)
      expect(JSON.stringify(reviewed.data)).not.toContain(REVIEWER.email)
    })

    it("an address and an ID only when the seller published them, and no meter, ledger, cap or permit figure anywhere", async () => {
      process.env[FLAG] = "true"
      await seed()
      await reviewAll()
      const { sc, ga, products, get } = await storefront()
      const res = await get([products.pralines.id, products.preserves.id])
      expect(res.data.sellers[sc.id]).toEqual(expect.objectContaining({ address: null, registration_id: null, business_name: "Lowcountry Pantry" }))
      expect(res.data.sellers[ga.id]).toEqual(expect.objectContaining({ address: "5 Peachtree St", registration_id: "GA-REG-9" }))
      expect(res.data.sellers[ga.id].jurisdiction).toEqual({ code: "US-GA", name: "Georgia", coverage: "not_covered" })
      expect(res.data.sellers[ga.id].statement).toBeNull()
      expect(JSON.stringify(res.data)).not.toContain("12 King St")
      expect(JSON.stringify(res.data)).not.toContain("HBF-1234")

      // One shape for every seller, every key present.
      const keys = ["operation_type", "business_name", "address", "registration_id", "jurisdiction", "statement", "seller_wording", "sales_area", "channels"]
      for (const seller of Object.values(res.data.sellers) as Row[]) expect(Object.keys(seller)).toEqual(keys)

      const everyKey = (value: unknown, out: string[] = []): string[] => {
        if (Array.isArray(value)) value.forEach((v) => everyKey(v, out))
        else if (value && typeof value === "object") for (const [k, v] of Object.entries(value)) (out.push(k), everyKey(v, out))
        return out
      }
      const forbidden = everyKey(res.data).filter((k) => /cap|used|pct|remaining|amount|cents|sales_entr|ledger|meal|permit|expir|on_platform|self_reported|metadata|seller_reviewed/i.test(k))
      expect(forbidden).toEqual([])
      expect(JSON.stringify(res.data)).not.toMatch(/1234500|5000000|SC-HB-0042/)
    })

    it("asks for at most 50 ids: 50 is answered, 51 is a 400, none is a 400", async () => {
      process.env[FLAG] = "true"
      const { products, get } = await storefront()
      const fifty = [products.pralines.id, ...Array.from({ length: 49 }, (_, i) => `prod_unknown_${i}`)]
      expect((await get(fifty)).status).toBe(200)
      const over = await get([...fifty, "prod_unknown_50"])
      expect(over.status).toBe(400)
      expect(over.data).toEqual({ message: "Ask for at most 50 product ids at a time." })
      expect((await safe(api.get(ROUTE, { headers: (await goldenStorefront(getContainer())).headers }))).status).toBe(400)
    })

    it("is limited per IP like the public catalog: 120 a minute, then a 429", async () => {
      process.env[FLAG] = "true"
      const { products, get } = await storefront()
      // The limiter's window is shared with the earlier cases in this run (one
      // app, one memory store, one IP), so read where it stands; start a fresh
      // window if this one ends too soon to spend it.
      let first = await get([products.pralines.id])
      const resetIn = Number(first.headers["x-ratelimit-reset"]) * 1000 - Date.now()
      if (resetIn < 20_000) {
        await new Promise((resolve) => setTimeout(resolve, resetIn + 1_000))
        first = await get([products.pralines.id])
      }
      expect(first.status).toBe(200)
      expect(first.headers["x-ratelimit-limit"]).toBe("120")
      const remaining = Number(first.headers["x-ratelimit-remaining"])
      expect(remaining).toBeGreaterThan(0)
      const statuses: number[] = []
      for (let i = 0; i < remaining; i++) statuses.push((await get([products.pralines.id])).status)
      expect(statuses.every((status) => status === 200)).toBe(true)
      const limited = await get([products.pralines.id])
      expect(limited.status).toBe(429)
      expect(limited.data).toEqual(expect.objectContaining({ type: "rate_limit_exceeded" }))
    })

    it("needs the publishable key every store route needs", async () => {
      process.env[FLAG] = "true"
      const { products } = await storefront()
      const res = await safe(api.get(`${ROUTE}?product_ids=${products.pralines.id}`))
      expect(res.status).toBe(400)
      expect(JSON.stringify(res.data)).toMatch(/publishable/i)
    })

    it("the producer disclosure drops its permit lines for a South Carolina seller once the permit rule is reviewed, and not before", async () => {
      process.env[FLAG] = "true"
      await seed()
      const { sc, store } = await storefront()
      const disclosure = async () =>
        (await safe(api.get(`/store/cottage-food/producers/${sc.handle}/disclosure`, { headers: store.headers }))).data.disclosure
      expect(await disclosure()).toEqual(expect.objectContaining({ permit_number: "SC-HB-0042", permit_type_label: "Home-based" }))
      await reviewAll()
      const reviewed = await disclosure()
      expect(reviewed).toEqual(expect.objectContaining({ permit_number: null, permit_type_label: null, business_name: "Lowcountry Pantry", address: null }))
      expect(Object.keys(reviewed)).toEqual([
        "operation_type",
        "disclosure_text",
        "business_name",
        "address",
        "jurisdiction_label",
        "permit_number",
        "permit_type_label",
        "allergens",
        "channels",
      ])
      delete process.env[FLAG]
      expect(await disclosure()).toEqual(expect.objectContaining({ permit_number: "SC-HB-0042" }))
    })
  },
})
