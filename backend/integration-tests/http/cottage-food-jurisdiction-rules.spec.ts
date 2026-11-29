import { readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { SELLER_MODULE } from "@mercurjs/b2c-core/modules/seller"
import type { Configuration } from "@mikro-orm/core"
import type { AbstractSqlDriver } from "@mikro-orm/knex"
import { Migration20261130AddCottageFoodRuleColumns } from "../../src/modules/cottage-food/migrations/Migration20261130AddCottageFoodRuleColumns"
import { JURISDICTION_RULES_MODULE } from "../../src/modules/jurisdiction-rules"
import type JurisdictionRulesModuleService from "../../src/modules/jurisdiction-rules/service"
import { US_SC_LABEL_STATEMENT } from "../../src/modules/jurisdiction-rules/seeds/us-sc-home-based-food"
import seedJurisdictionRules from "../../src/scripts/seed-jurisdiction-rules"
import { PHASE0_FEATURE_FLAGS } from "../../src/shared/feature-flags"
import {
  dayFrom,
  goldenProduct,
  goldenSeller,
  goldenStorefront,
  runFlagOffScenario,
  type GoldenAnswer,
} from "./helpers/cottage-food-goldens"
import { safe } from "./helpers/seller-auth"

jest.setTimeout(300 * 1000)

/**
 * Cottage food reads the rules (Plates pilot, Phase 6), on a database built
 * from the migrations, through the real seller authentication, vendor routes
 * and store routes, with the rule store's real rows (the seed, signed off
 * through the service the admin route calls).
 *
 * What only this shows:
 *
 * - With FF_PLATES_V1 off every answer is byte for byte what it was at
 *   aaecebf2 (`fixtures/cottage-food-flag-off-goldens.json`, captured there
 *   before any change), with South Carolina's rules drafts and reviewed.
 * - What Postgres holds after a label is made: the snapshot is read with SQL.
 * - A label keeps reading as printed across a real supersede and a real
 *   withdrawal of the statement rule.
 * - The migration's columns on a table with rows, and what a deploy that
 *   skipped it answers.
 *
 * Nothing here is refused because of a rule: the only 404s asserted are a
 * product that is not the caller's and the flag-off store route, and the only
 * 400 is a malformed request.
 */
medusaIntegrationTestRunner({
  inApp: true,
  testSuite: ({ api, getContainer }) => {
    const FLAG = PHASE0_FEATURE_FLAGS.PLATES_V1
    const GOLDENS = path.join(__dirname, "fixtures", "cottage-food-flag-off-goldens.json")
    const CAPTURE = process.env.CAPTURE_COTTAGE_FOOD_GOLDENS === "1"
    /** The goldens captured at aaecebf2. One read, which fails the test with the reason when the file is missing or unreadable. */
    const readGoldens = <T>(): T => {
      try {
        return JSON.parse(readFileSync(GOLDENS, "utf8")) as T
      } catch (error) {
        throw new Error(`the flag-off goldens (${GOLDENS}) could not be read: ${error instanceof Error ? error.message : String(error)}`)
      }
    }

    const container = () => getContainer() as { resolve: <T = unknown>(key: string) => T }
    const rules = () => container().resolve<JurisdictionRulesModuleService>(JURISDICTION_RULES_MODULE)
    const seed = () => seedJurisdictionRules({ container: getContainer(), args: [] } as never)
    const REVIEWER = { user_id: "user_phase6_reviewer", name: "Phase Six Reviewer", email: "reviewer@example.com" }

    /** Seed South Carolina's sixteen drafts and, for "reviewed", sign every one off. */
    async function sc(state: "drafts" | "reviewed") {
      await seed()
      if (state === "drafts") return
      for (const rule of await rules().listRuleVersions({ jurisdiction_code: "US-SC" })) {
        await rules().markReviewed({ rule_id: rule.id, expected_content_sha256: rule.content_sha256, reviewer: REVIEWER })
      }
      const view = await rules().getRuleView("US-SC", "home_based_food", { includeDrafts: false })
      expect(view.coverage.status).toBe("covered")
    }

    type Row = Record<string, any>
    const pg = () =>
      container().resolve<{ raw: (sql: string, bindings?: unknown[]) => Promise<{ rows: Row[] }> }>(ContainerRegistrationKeys.PG_CONNECTION)
    const rows = async (sql: string, bindings: unknown[] = []) => (await pg().raw(sql, bindings)).rows

    /** A seller with a token, made without the rate-limited auth routes. */
    const asSeller = async (name: string) => {
      const seller = await goldenSeller(getContainer(), name)
      const config = { headers: seller.headers }
      return {
        ...seller,
        get: (p: string): Promise<{ status: number; data: Row }> => safe(api.get(p, config)),
        post: (p: string, body: Row): Promise<{ status: number; data: Row }> => safe(api.post(p, body, config)),
        patch: (p: string, body: Row): Promise<{ status: number; data: Row }> => safe(api.patch(p, body, config)),
      }
    }
    const LABELS = "/vendor/cottage-food/labels"
    const PRALINES = {
      product_name: "Pecan Pralines",
      net_weight_text: "8 oz",
      ingredients: [{ name: "Sugar" }, { name: "Pecans" }, { name: "Butter" }],
      allergens: ["tree_nuts", "milk"],
      allergen_details: { tree_nuts: ["pecans"] },
    }
    const SC_PROFILE = {
      operation_type: "SHELF_STABLE",
      state_code: "South Carolina",
      jurisdiction_label: "Charleston County",
      label_business_name: "Lowcountry Pantry",
      label_address: "12 King St, Charleston SC",
      permit_number: "SC-HB-0042",
      timezone: "America/New_York",
    }
    const statementRule = async () =>
      (await rules().listRuleVersions({ jurisdiction_code: "US-SC", rule_key: "label.statement" })).find((r) => r.standing === "reviewed_in_force")!

    afterEach(() => {
      delete process.env[FLAG]
    })

    describe("FF_PLATES_V1 off: every answer byte for byte as at aaecebf2", () => {
      type Goldens = { captured_at: string; captured_on: string; compared: GoldenAnswer[]; today_only: GoldenAnswer[] }
      const captured: Partial<Record<"drafts" | "reviewed", { compared: GoldenAnswer[]; todayOnly: GoldenAnswer[] }>> = {}

      for (const state of ["drafts", "reviewed"] as const) {
        it(`with South Carolina's rules ${state === "drafts" ? "seeded as drafts" : "all reviewed"}`, async () => {
          delete process.env[FLAG]
          await sc(state)
          const run = await runFlagOffScenario(api, getContainer())

          if (CAPTURE) {
            captured[state] = run
            if (state === "reviewed") {
              // The commit this ran at reads no rule, so both states must give one golden.
              expect(captured.reviewed!.compared).toEqual(captured.drafts!.compared)
              expect(captured.reviewed!.todayOnly).toEqual(captured.drafts!.todayOnly)
              const goldens: Goldens = {
                captured_at: process.env.CAPTURE_COMMIT ?? "unknown",
                captured_on: new Date().toISOString().slice(0, 10),
                compared: run.compared,
                today_only: run.todayOnly,
              }
              writeFileSync(GOLDENS, JSON.stringify(goldens, null, 2) + "\n")
            }
            return
          }

          const goldens = readGoldens<Goldens>()
          expect(goldens.captured_at).toBe("aaecebf2")
          expect(run.compared.map((a) => a.name)).toEqual(goldens.compared.map((a) => a.name))
          for (const [i, answer] of run.compared.entries()) {
            expect({ name: answer.name, status: answer.status, content_type: answer.content_type, body: answer.body }).toEqual({
              name: goldens.compared[i].name,
              status: goldens.compared[i].status,
              content_type: goldens.compared[i].content_type,
              body: goldens.compared[i].body,
            })
          }
        })
      }
    })

    describe("FF_PLATES_V1 off: what Phase 6 changes whatever the flag says, against what aaecebf2 answered", () => {
      it("a blank timezone saves the rest of the edit (500 before); a foreign, missing or non-string product id is 404 (201 before)", async () => {
        const goldens = readGoldens<{ today_only: GoldenAnswer[] }>()
        const before = Object.fromEntries(goldens.today_only.map((a) => [a.name, a]))
        expect(before["sc:profile, blank timezone"].status).toBe(500)
        expect(before["sc:label create, another store's product"].status).toBe(201)
        expect(before["sc:label create, no such product"].status).toBe(201)
        expect(before["sc:label create, numeric product id"].status).toBe(201)
        expect(before["sc:label create, numeric product id"].body).toContain('"product_id":"42"')
        expect(before["sc:label create, blank product id"].body).toContain('"product_id":""')
        expect(before["store:disclosures route before it existed"].content_type).toBe("text/html; charset=utf-8")

        await sc("reviewed")
        const store = await goldenStorefront(getContainer())
        const seller = await asSeller("Edge Carolina")
        const other = await asSeller("Edge Georgia")
        const theirs = await goldenProduct(getContainer(), other.id, "Their Jam", store.channelId)
        expect((await seller.post("/vendor/cottage-food/profile", { ...SC_PROFILE })).status).toBe(200)

        const blank = await seller.post("/vendor/cottage-food/profile", { timezone: "", permit_number: "SC-HB-0043" })
        expect(blank.status).toBe(200)
        expect(blank.data.profile).toEqual(expect.objectContaining({ timezone: "America/New_York", permit_number: "SC-HB-0043" }))
        for (const timezone of [null, "   "]) {
          const res = await seller.patch("/vendor/cottage-food/profile", { timezone, permit_number: "SC-HB-0044" })
          expect(res.status).toBe(200)
          expect(res.data.profile).toEqual(expect.objectContaining({ timezone: "America/New_York", permit_number: "SC-HB-0044" }))
        }

        for (const product_id of [theirs.id, "prod_01JZZZZZZZZZZZZZZZZZZZZZZZ", 42]) {
          const res = await seller.post(LABELS, { product_name: "Borrowed", product_id })
          expect(res.status).toBe(404)
          expect(res.data).toEqual({ message: "Product not found" })
        }
        expect(await rows(`SELECT id FROM cottage_food_label WHERE seller_id = ?`, [seller.id])).toEqual([])
        const blankId = await seller.post(LABELS, { product_name: "Blank Jam", product_id: "" })
        expect(blankId.status).toBe(201)
        expect(blankId.data.label.product_id).toBeNull()

        const route = await safe(api.get(`/store/cottage-food/disclosures?product_ids=${theirs.id}`, { headers: store.headers }))
        expect(route.status).toBe(404)
        expect(route.data).toEqual({ type: "feature_disabled", message: "Feature flag FF_PLATES_V1 is disabled" })
      })
    })

    describe("FF_PLATES_V1 on, South Carolina with every rule reviewed", () => {
      it("a label prints the reviewed statement verbatim, name and address, the species, no permit line; Postgres holds what it was made under", async () => {
        await sc("reviewed")
        process.env[FLAG] = "true"
        const seller = await asSeller("Rules Carolina")
        const saved = await seller.post("/vendor/cottage-food/profile", { ...SC_PROFILE, registration_id: "HBF-1234", show_registration_id_publicly: false })
        expect(saved.status).toBe(200)
        expect(saved.data.jurisdiction).toEqual({ code: "US-SC", name: "South Carolina", coverage: "covered" })
        expect(saved.data.statement).toEqual(expect.objectContaining({ text: US_SC_LABEL_STATEMENT, is_draft: false, review_status: "reviewed" }))
        expect(saved.data.profile).toEqual(expect.objectContaining({ registration_id: "HBF-1234", label_identity: null, show_registration_id_publicly: false, jurisdiction_code: "US-SC" }))

        const created = await seller.post(LABELS, { ...PRALINES })
        expect(created.status).toBe(201)
        expect(created.data.text.split("\n")).toEqual([
          "Pecan Pralines",
          "INGREDIENTS: Sugar, Pecans, Butter.",
          "CONTAINS: Tree nuts (pecans), Milk.",
          "NET WT 8 oz",
          "Lowcountry Pantry",
          "12 King St, Charleston SC",
          US_SC_LABEL_STATEMENT,
        ])
        expect(created.data.text).toContain("CAROLINA\u2019S")
        expect(created.data.missing).toEqual([])
        expect(created.data.drift).toEqual(expect.objectContaining({ changed: false, changes: [], printed_text_would_change: false }))

        const [stored] = await rows(`SELECT * FROM cottage_food_label WHERE id = ?`, [created.data.label.id])
        const statement = await statementRule()
        expect(stored.jurisdiction_code_snapshot).toBe("US-SC")
        expect(stored.registration_id_snapshot).toBe("HBF-1234")
        expect(stored.allergen_details).toEqual({ tree_nuts: ["pecans"] })
        expect(stored.rule_snapshot.statement).toEqual({ text: US_SC_LABEL_STATEMENT, rule_id: statement.id, version: 1 })
        expect(stored.rule_snapshot.permit_line).toBe(false)
        expect(stored.rule_snapshot.identity).toEqual({ printed: "name_address", id_line_label: "SCDA Home-based Food ID number" })
        expect(stored.rule_snapshot.rules).toHaveLength(16)
        expect(stored.rule_snapshot.rules.every((r: Row) => r.review_status === "reviewed")).toBe(true)

        // Only a refresh rewrites: plain edits, with the profile changed under them, leave every snapshot column as Postgres held it.
        const SNAPSHOT_COLUMNS = `"rule_snapshot"::text AS rule_snapshot, "registration_id_snapshot", "jurisdiction_code_snapshot", "disclosure_text_snapshot", "business_name_snapshot", "address_snapshot", "permit_number_snapshot"`
        const snapshotRow = async () => (await rows(`SELECT ${SNAPSHOT_COLUMNS} FROM cottage_food_label WHERE id = ?`, [created.data.label.id]))[0]
        const asMade = await snapshotRow()
        await seller.post("/vendor/cottage-food/profile", { label_identity: "registration_id" })
        for (const body of [{ product_name: "Pecan Pralines, renamed" }, { reviewed: true }, { net_weight_text: "9 oz" }, { allergens: ["tree_nuts"] }]) {
          expect((await seller.patch(`${LABELS}/${created.data.label.id}`, body)).status).toBe(200)
          expect(await snapshotRow()).toEqual(asMade)
        }
        // The profile edit is not a rule change, and a refresh would print it.
        const drifted = await seller.get(`${LABELS}/${created.data.label.id}`)
        expect(drifted.data.drift).toEqual(expect.objectContaining({ changed: false, printed_text_would_change: true }))
        expect(drifted.data.text).toContain("12 King St, Charleston SC")

        // The seller chose the ID: a refreshed label prints it in place of the address.
        const refreshed = await seller.patch(`${LABELS}/${created.data.label.id}`, { refresh_profile_snapshot: true })
        expect(refreshed.status).toBe(200)
        expect(refreshed.data.text.split("\n").slice(4)).toEqual(["Lowcountry Pantry", "SCDA Home-based Food ID number: HBF-1234", US_SC_LABEL_STATEMENT])
        expect(await snapshotRow()).not.toEqual(asMade)
        expect(refreshed.data.drift.printed_text_would_change).toBe(false)
      })

      it("the checklist, the compliance view and expiry follow the rules and the seller's timezone", async () => {
        await sc("reviewed")
        process.env[FLAG] = "true"
        const seller = await asSeller("Checklist Carolina")
        const today = new Date()
        await seller.post("/vendor/cottage-food/onboarding", {
          ...SC_PROFILE,
          operation_type: "BOTH",
          allows_out_of_state: true,
          permit_expires_at: dayFrom(today, 10),
        })
        await seller.post(LABELS, { product_name: "Fish Pie", allergens: ["fish"] })

        const onboarding = await seller.get("/vendor/cottage-food/onboarding")
        expect(onboarding.status).toBe(200)
        expect(onboarding.data.checklist.map((item: Row) => item.key)).toEqual([
          "jurisdiction",
          "producer_identity",
          "ingredients_by_weight",
          "allergens",
          "statement",
          "foods_not_allowed",
          "sales_area",
        ])
        expect(onboarding.data.checklist.find((item: Row) => item.key === "statement")).toEqual(
          expect.objectContaining({ done: true, rule: expect.objectContaining({ rule_key: "label.statement", is_draft: false }) })
        )

        const compliance = await seller.get("/vendor/cottage-food/compliance")
        expect(compliance.status).toBe(200)
        expect(compliance.data.jurisdiction).toEqual({ code: "US-SC", name: "South Carolina", coverage: "covered" })
        expect(compliance.data.rule_notes.annual_cap).toEqual(expect.objectContaining({ kind: "not_stated", summary: "Not stated by FBM's South Carolina sources." }))
        expect(compliance.data.rule_notes.food_handler).toEqual(expect.objectContaining({ kind: "not_stated", is_draft: false }))
        expect(compliance.data.advisories).toEqual([
          expect.stringMatching(/^Your permit expires in \d+ days\.$/),
          expect.stringMatching(/^You told FBM you sell cooked meals\./),
          expect.stringMatching(/^You have out-of-state sales switched on\./),
          expect.stringMatching(/^One or more of your labels lists fish\./),
          expect.stringMatching(/^You entered a permit number\./),
        ])
        // Calendar days from today in New York to the date entered.
        const nyToday = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date())
        const expected = Math.round((Date.parse(`${dayFrom(today, 10)}T00:00:00Z`) - Date.parse(`${nyToday}T00:00:00Z`)) / 86_400_000)
        expect(compliance.data.permit).toEqual({
          status: "expiring_soon",
          expires_at: `${dayFrom(today, 10)}T00:00:00.000Z`,
          days_until: expected,
          expires_on: dayFrom(today, 10),
        })

        // A timezone Intl cannot read is dropped with the flag on; the save goes through.
        const bad = await seller.post("/vendor/cottage-food/profile", { timezone: "Mars/Olympus", label_address: "14 King St" })
        expect(bad.status).toBe(200)
        expect(bad.data.profile).toEqual(expect.objectContaining({ timezone: "America/New_York", label_address: "14 King St" }))
        // One stored before the flag (written around the routes) still answers, read as UTC.
        await pg().raw(`UPDATE cottage_food_profile SET timezone = 'Mars/Olympus' WHERE seller_id = ?`, [seller.id])
        const utc = await seller.get("/vendor/cottage-food/compliance")
        expect(utc.status).toBe(200)
        expect(utc.data.permit.expires_on).toBe(dayFrom(today, 10))
      })
    })

    describe("FF_PLATES_V1 on, South Carolina with the rules still drafts", () => {
      it("a draft statement is never printed; the seller is offered it to copy, and every rule-driven prompt says draft", async () => {
        await sc("drafts")
        process.env[FLAG] = "true"
        const seller = await asSeller("Draft Carolina")
        await seller.post("/vendor/cottage-food/profile", { ...SC_PROFILE, registration_id: "HBF-SECRET", label_identity: "registration_id" })
        const created = await seller.post(LABELS, { ...PRALINES })
        expect(created.status).toBe(201)
        expect(created.data.text).not.toContain(US_SC_LABEL_STATEMENT)
        // A draft identity rule never offers the ID line: the address prints, as declared.
        expect(created.data.text).not.toContain("HBF-SECRET")
        expect(created.data.text).toContain("12 King St, Charleston SC")
        // Drafts decide nothing that prints: the permit line stays as declared.
        expect(created.data.text).toContain("Permit #SC-HB-0042")
        expect(created.data.statement).toEqual(
          expect.objectContaining({ text: US_SC_LABEL_STATEMENT, review_status: "draft", is_draft: true, printed: false, copy_to: "label_disclosure_text" })
        )
        expect(created.data.missing_items.find((item: Row) => item.key === "statement").rule.is_draft).toBe(true)
        const [stored] = await rows(`SELECT rule_snapshot FROM cottage_food_label WHERE id = ?`, [created.data.label.id])
        expect(stored.rule_snapshot.statement).toBeNull()
        expect(stored.rule_snapshot.rules.every((r: Row) => r.review_status === "draft")).toBe(true)

        // "Copy wording": the seller puts it in their own field; a new label prints it as theirs, once.
        await seller.post("/vendor/cottage-food/profile", { label_disclosure_text: US_SC_LABEL_STATEMENT })
        const copied = await seller.post(LABELS, { ...PRALINES })
        expect(copied.data.text.split("\n").filter((line: string) => line === US_SC_LABEL_STATEMENT)).toHaveLength(1)
        expect(copied.data.statement).toEqual(expect.objectContaining({ printed: false, in_your_wording: true }))

        const onboarding = await seller.get("/vendor/cottage-food/onboarding")
        expect(onboarding.data.jurisdiction.coverage).toBe("draft")
        expect(onboarding.data.checklist.filter((item: Row) => item.rule).every((item: Row) => item.rule.is_draft)).toBe(true)
        const compliance = await seller.get("/vendor/cottage-food/compliance")
        expect(compliance.data.advisories.filter((a: string) => /sources say/.test(a)).every((a: string) => a.includes("(draft wording, not yet reviewed by FBM)"))).toBe(true)
      })
    })

    describe("a printed label keeps reading as printed", () => {
      it("across a reviewed new version of the statement and its withdrawal; the drift is reported and nothing is rewritten", async () => {
        await sc("reviewed")
        process.env[FLAG] = "true"
        const seller = await asSeller("Snapshot Carolina")
        await seller.post("/vendor/cottage-food/profile", { ...SC_PROFILE })
        const created = await seller.post(LABELS, { ...PRALINES })
        const id = created.data.label.id
        const printed = created.data.text
        const v1 = await statementRule()
        const [before] = await rows(`SELECT rule_snapshot, updated_at FROM cottage_food_label WHERE id = ?`, [id])

        // A correction: version 2, reviewed, supersedes version 1.
        const V2 = "PROCESSED AND PREPARED BY A HOME-BASED FOOD PRODUCTION OPERATION (A CORRECTED STATEMENT FOR THIS TEST)."
        const draft = await rules().createDraftVersion(
          {
            jurisdiction_code: "US-SC",
            program: "home_based_food",
            rule_key: "label.statement",
            kind: "requirement",
            value: { label_field: "statement", text: V2, all_capitals: true, contrasting_color: true },
            display_text: `The label must carry this statement: ${V2}`,
            citations: v1.citations.map((c) => ({ source_id: c.source_id, locator: c.locator, quote: c.quote })),
            effective_from: null,
            effective_note: null,
          },
          { proposedByUserId: "user_phase6_proposer" }
        )
        expect(draft.created).toBe(true)
        const v2 = draft.rule!
        await rules().markReviewed({ rule_id: v2.id, expected_content_sha256: v2.content_sha256, reviewer: REVIEWER })
        expect((await statementRule()).id).toBe(v2.id)

        const afterSupersede = await seller.get(`${LABELS}/${id}`)
        expect(afterSupersede.status).toBe(200)
        expect(afterSupersede.data.text).toBe(printed)
        expect(afterSupersede.data.text).not.toContain(V2)
        expect(afterSupersede.data.drift.changes).toEqual([
          {
            rule_key: "label.statement",
            made_under: { rule_id: v1.id, version: 1, review_status: "reviewed" },
            now: { rule_id: v2.id, version: 2, review_status: "reviewed" },
            change: "new_version",
          },
        ])
        expect(afterSupersede.data.drift.printed_text_would_change).toBe(true)
        expect(afterSupersede.data.statement).toEqual(expect.objectContaining({ text: V2, printed: false, version: 2 }))

        // The correction is withdrawn: nothing in force for the statement.
        await rules().withdrawRule({ rule_id: v2.id, withdrawn_by_user_id: "user_phase6_reviewer", reason: "Test withdrawal." })
        const afterWithdraw = await seller.get(`${LABELS}/${id}`)
        expect(afterWithdraw.data.text).toBe(printed)
        expect(afterWithdraw.data.statement).toBeNull()
        expect(afterWithdraw.data.drift.changes).toEqual([expect.objectContaining({ rule_key: "label.statement", now: null, change: "no_longer_shown" })])

        // Reading it wrote nothing.
        const [after] = await rows(`SELECT rule_snapshot, updated_at FROM cottage_food_label WHERE id = ?`, [id])
        expect(after).toEqual(before)

        // With the flag off again it still reads as printed, from its own snapshot.
        delete process.env[FLAG]
        const off = await seller.get(`${LABELS}/${id}`)
        expect(off.data.text).toBe(printed)
        expect(Object.keys(off.data)).toEqual(["label", "ingredients", "allergens", "text", "missing"])
        expect(off.data.label).not.toHaveProperty("rule_snapshot")

        // Only the seller's refresh changes it: now there is no statement in force to print.
        process.env[FLAG] = "true"
        const refreshed = await seller.patch(`${LABELS}/${id}`, { refresh_profile_snapshot: true })
        expect(refreshed.data.text).not.toContain(US_SC_LABEL_STATEMENT)
        // With no statement rule in force the prompt falls back to the seller's own sentence, as for a state FBM has not read.
        expect(refreshed.data.missing).toContain("home-kitchen disclosure")
        expect(refreshed.data.statement).toBeNull()
      })
    })

    describe("product_id is a product of the caller's store", () => {
      it("POST and PATCH refuse another store's product with 404 and write nothing; your own links and unlinks", async () => {
        process.env[FLAG] = "true"
        const store = await goldenStorefront(getContainer())
        const seller = await asSeller("Owner Store")
        const other = await asSeller("Other Store")
        const mine = await goldenProduct(getContainer(), seller.id, "My Jam", store.channelId)
        const theirs = await goldenProduct(getContainer(), other.id, "Their Jam", store.channelId)
        await seller.post("/vendor/cottage-food/profile", { state_code: "GA" })

        const refused = await seller.post(LABELS, { product_name: "Borrowed", product_id: theirs.id, allergens: ["peanuts"] })
        expect(refused.status).toBe(404)
        expect(refused.data).toEqual({ message: "Product not found" })
        expect(await rows(`SELECT id FROM cottage_food_label`)).toEqual([])

        const created = await seller.post(LABELS, { product_name: "Mine", product_id: mine.id })
        expect(created.status).toBe(201)
        const id = created.data.label.id
        const patched = await seller.patch(`${LABELS}/${id}`, { product_id: theirs.id, net_weight_text: "1 lb" })
        expect(patched.status).toBe(404)
        const [row] = await rows(`SELECT product_id, net_weight_text FROM cottage_food_label WHERE id = ?`, [id])
        expect(row).toEqual({ product_id: mine.id, net_weight_text: null })

        expect((await seller.patch(`${LABELS}/${id}`, { product_id: null })).data.label.product_id).toBeNull()
        expect((await seller.patch(`${LABELS}/${id}`, { product_id: mine.id })).data.label.product_id).toBe(mine.id)

        // The product leaves the store (its link is removed): an editor sending the label back with its current product is no change.
        await container()
          .resolve<{ dismiss: (link: Row) => Promise<unknown> }>(ContainerRegistrationKeys.LINK)
          .dismiss({ [SELLER_MODULE]: { seller_id: seller.id }, [Modules.PRODUCT]: { product_id: mine.id } })
        const resent = await seller.patch(`${LABELS}/${id}`, { product_id: mine.id, net_weight_text: "2 lb" })
        expect(resent.status).toBe(200)
        expect(resent.data.label).toEqual(expect.objectContaining({ product_id: mine.id, net_weight_text: "2 lb" }))
        // Linking it again is checked, now that it is not the store's.
        expect((await seller.patch(`${LABELS}/${id}`, { product_id: null })).status).toBe(200)
        expect((await seller.patch(`${LABELS}/${id}`, { product_id: mine.id })).status).toBe(404)

        // The other seller cannot reach this label at all.
        expect((await other.patch(`${LABELS}/${id}`, { product_id: theirs.id })).status).toBe(404)
      })
    })

    describe("FF_PLATES_V1 on, a state FBM has not read", () => {
      it("labels print what they printed before; the answers add jurisdiction not_covered and softer checklist copy", async () => {
        await sc("reviewed")
        process.env[FLAG] = "true"
        const goldens = readGoldens<{ compared: GoldenAnswer[] }>()
        const flagOff = JSON.parse(goldens.compared.find((a) => a.name === "ga:label create")!.body)

        const seller = await asSeller("Rules Georgia")
        await seller.post("/vendor/cottage-food/profile", {
          operation_type: "SHELF_STABLE",
          state_code: "GA",
          jurisdiction_label: "Fulton County",
          permit_number: "GA-77",
          label_business_name: "Peach Jar",
          label_disclosure_text: "This product was made in a home kitchen not inspected by the Georgia Department of Agriculture.",
        })
        const created = await seller.post(LABELS, {
          product_name: "Peach Preserves",
          net_weight_text: "12 oz",
          ingredients: [{ name: "Peaches" }, { name: "Sugar" }, { name: "Lemon juice" }],
          allergens: [],
        })
        expect(created.status).toBe(201)
        expect(created.data.text).toBe(flagOff.text)
        expect(created.data.missing).toEqual(flagOff.missing)
        expect(created.data.jurisdiction).toEqual({ code: "US-GA", name: "Georgia", coverage: "not_covered" })
        const [stored] = await rows(`SELECT rule_snapshot FROM cottage_food_label WHERE id = ?`, [created.data.label.id])
        expect(stored.rule_snapshot).toEqual(expect.objectContaining({ rules: [], statement: null, permit_line: true }))

        const onboarding = await seller.get("/vendor/cottage-food/onboarding")
        expect(onboarding.data.jurisdiction).toEqual({ code: "US-GA", name: "Georgia", coverage: "not_covered" })
        expect(onboarding.data.checklist.find((item: Row) => item.key === "permit").why).toMatch(/^If your state issues a permit/)
      })
    })

    describe("the migration and a deploy", () => {
      const migrationSql = (direction: "up" | "down"): string[] => {
        const migration = new Migration20261130AddCottageFoodRuleColumns(undefined as unknown as AbstractSqlDriver, undefined as unknown as Configuration)
        void migration[direction]()
        return migration.getQueries().map((q) => String(q))
      }
      const COLUMNS = [
        ["cottage_food_profile", "registration_id", "text"],
        ["cottage_food_profile", "label_identity", "text"],
        ["cottage_food_profile", "show_registration_id_publicly", "boolean"],
        ["cottage_food_label", "allergen_details", "jsonb"],
        ["cottage_food_label", "registration_id_snapshot", "text"],
        ["cottage_food_label", "jurisdiction_code_snapshot", "text"],
        ["cottage_food_label", "rule_snapshot", "jsonb"],
      ]

      it("made the seven columns nullable with no default; run again on tables with rows it rewrites nothing", async () => {
        const found = await rows(
          `SELECT table_name, column_name, data_type, is_nullable, column_default FROM information_schema.columns
            WHERE table_name IN ('cottage_food_profile', 'cottage_food_label') AND column_name = ANY(?) ORDER BY table_name DESC, ordinal_position`,
          [COLUMNS.map((c) => c[1])]
        )
        expect(found.map((c) => [c.table_name, c.column_name, c.data_type])).toEqual(COLUMNS)
        expect(found.every((c) => c.is_nullable === "YES" && c.column_default === null)).toBe(true)

        const seller = await asSeller("Migration Store")
        await seller.post("/vendor/cottage-food/profile", { state_code: "SC", label_business_name: "Rows" })
        await seller.post(LABELS, { product_name: "Row Jam" })
        const snapshot = async () => [
          ...(await rows(`SELECT xmin::text AS xmin, ctid::text AS ctid, * FROM cottage_food_profile ORDER BY id`)),
          ...(await rows(`SELECT xmin::text AS xmin, ctid::text AS ctid, * FROM cottage_food_label ORDER BY id`)),
        ]
        const before = await snapshot()
        expect(before).toHaveLength(2)
        for (const statement of migrationSql("up")) await pg().raw(statement)
        expect(await snapshot()).toEqual(before)
      })

      it("a deploy whose migration did not run: reads and later profile saves answer, a first profile save and every new label fail", async () => {
        const seller = await asSeller("Deploy Store")
        const fresh = await asSeller("Deploy Fresh")
        await seller.post("/vendor/cottage-food/profile", { state_code: "SC", label_business_name: "Before" })
        const made = await seller.post(LABELS, { product_name: "Before Jam" })
        expect(made.status).toBe(201)
        for (const statement of migrationSql("down")) await pg().raw(statement)
        try {
          const measured: Record<string, number> = {}
          for (const flag of ["", "true"]) {
            process.env[FLAG] = flag
            const tag = flag ? "on" : "off"
            measured[`${tag} GET profile`] = (await seller.get("/vendor/cottage-food/profile")).status
            measured[`${tag} POST profile, a later save`] = (await seller.post("/vendor/cottage-food/profile", { permit_number: "X", state_code: "SC" })).status
            measured[`${tag} GET onboarding`] = (await seller.get("/vendor/cottage-food/onboarding")).status
            measured[`${tag} GET compliance`] = (await seller.get("/vendor/cottage-food/compliance")).status
            measured[`${tag} GET labels`] = (await seller.get(LABELS)).status
            measured[`${tag} GET label`] = (await seller.get(`${LABELS}/${made.data.label.id}`)).status
            measured[`${tag} PATCH label`] = (await seller.patch(`${LABELS}/${made.data.label.id}`, { reviewed: true })).status
            measured[`${tag} POST label`] = (await seller.post(LABELS, { product_name: "During Jam" })).status
          }
          process.env[FLAG] = ""
          measured["off POST onboarding, a first save"] = (await fresh.post("/vendor/cottage-food/onboarding", {})).status
          // Recorded for the deploy notes (docs/PLATES_SC_PILOT_PLAN.md, Phase 6 as built).
          console.log(`[phase 6 deploy without the migration] ${JSON.stringify(measured)}`)
          expect(measured).toEqual({
            "off GET profile": 200,
            "off POST profile, a later save": 200,
            "off GET onboarding": 200,
            "off GET compliance": 200,
            "off GET labels": 200,
            "off GET label": 200,
            "off PATCH label": 200,
            "off POST label": 400,
            "on GET profile": 200,
            "on POST profile, a later save": 200,
            "on GET onboarding": 200,
            "on GET compliance": 200,
            "on GET labels": 200,
            "on GET label": 200,
            "on PATCH label": 200,
            "on POST label": 400,
            "off POST onboarding, a first save": 400,
          })
        } finally {
          for (const statement of migrationSql("up")) await pg().raw(statement)
        }
      })
    })
  },
})
