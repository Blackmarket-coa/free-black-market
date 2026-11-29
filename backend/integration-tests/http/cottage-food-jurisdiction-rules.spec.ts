import { existsSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"
import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { JURISDICTION_RULES_MODULE } from "../../src/modules/jurisdiction-rules"
import type JurisdictionRulesModuleService from "../../src/modules/jurisdiction-rules/service"
import seedJurisdictionRules from "../../src/scripts/seed-jurisdiction-rules"
import { PHASE0_FEATURE_FLAGS } from "../../src/shared/feature-flags"
import { runFlagOffScenario, type GoldenAnswer } from "./helpers/cottage-food-goldens"

jest.setTimeout(300 * 1000)

/**
 * Cottage food reads the rules (Plates pilot, Phase 6), on a database built
 * from the migrations, through the real seller authentication, vendor routes
 * and store routes.
 */
medusaIntegrationTestRunner({
  inApp: true,
  testSuite: ({ api, getContainer }) => {
    const FLAG = PHASE0_FEATURE_FLAGS.PLATES_V1
    const GOLDENS = path.join(__dirname, "fixtures", "cottage-food-flag-off-goldens.json")
    const CAPTURE = process.env.CAPTURE_COTTAGE_FOOD_GOLDENS === "1"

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

          expect(existsSync(GOLDENS)).toBe(true)
          const goldens = JSON.parse(readFileSync(GOLDENS, "utf8")) as Goldens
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
  },
})
