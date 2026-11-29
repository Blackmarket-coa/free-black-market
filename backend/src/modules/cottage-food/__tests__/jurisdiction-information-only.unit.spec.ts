import { readFileSync, readdirSync, statSync } from "fs"
import { join, relative, sep } from "path"

/**
 * `cottage_food_profile.jurisdiction_code` is information only, and in this
 * phase nothing reads it (Plates pilot, Phase 4; docs/PLATES_SC_PILOT_PLAN.md,
 * section 2: "never blocks a sale").
 *
 * Whole lists, not deny-lists: a later phase that reads the column, or sends
 * a profile from a new route, has to add itself here on purpose, having
 * decided it is not a place that can refuse a sale, a listing or a save.
 * `non-blocking-contract.unit.spec.ts` beside this one keeps the module out of
 * cart and checkout altogether.
 */
const SRC = join(__dirname, "../../..")

function walk(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === "__tests__") continue
    const full = join(dir, entry)
    if (statSync(full).isDirectory()) out.push(...walk(full))
    else if (/\.tsx?$/.test(full)) out.push(full)
  }
  return out
}

const rel = (file: string) => relative(SRC, file).split(sep).join("/")
const sources = walk(SRC).map((file) => ({ name: rel(file), text: readFileSync(file, "utf8") }))

const NAMES_COTTAGE_FOOD = /cottage[-_]?food|CottageFood|COTTAGE_FOOD/
// Any spelling: the column (`jurisdiction_code`), a camel-case name for it, and
// anything named after it (`deriveJurisdictionCode`, `JurisdictionCodeChange`),
// so a reader that goes through a helper is seen as well as one that reads the
// column.
const NAMES_THE_CODE = /jurisdiction_?code/i

describe("the profile's jurisdiction_code decides nothing", () => {
  it("is named only where it is declared, derived, backfilled and left out of a response", () => {
    // Guards the guard: a walk that found nothing would pass everything below.
    expect(sources.length).toBeGreaterThan(2000)

    const readers = sources
      .filter((s) => NAMES_COTTAGE_FOOD.test(s.text) && NAMES_THE_CODE.test(s.text))
      .map((s) => s.name)
      .sort()

    expect(readers).toEqual([
      // Leaves it out of a response unless FF_PLATES_V1 is on; keeps it off the body allowlist.
      "api/vendor/cottage-food/_helpers.ts",
      // A comment: the body is not where it comes from.
      "api/vendor/cottage-food/profile/route.ts",
      // Re-exports the backfill's types, and no value (pinned below).
      "modules/cottage-food/index.ts",
      // The derivation, and the backfill's plan.
      "modules/cottage-food/jurisdiction.ts",
      "modules/cottage-food/migrations/Migration20261129AddCottageFoodProfileJurisdictionCode.ts",
      "modules/cottage-food/models/profile.ts",
      // Derives on write; the backfill's one read and one update.
      "modules/cottage-food/service.ts",
      // The rule store's own column of the same name, in a seed whose rules mention cottage food. Not the profile's.
      "modules/jurisdiction-rules/seeds/us-sc-home-based-food.ts",
      // The operator's script: prints the plan.
      "scripts/backfill-cottage-food-jurisdiction.ts",
      // FF_PLATES_V1's note: the flag decides whether the vendor answers carry it. A comment.
      "shared/feature-flags.ts",
    ])
  })

  it("the module's index, which the order subscribers import, exports nothing from jurisdiction.ts at run time", () => {
    // The phase's review measured this hole: the index exported
    // `deriveJurisdictionCode`, and a subscriber that imported it and skipped
    // counting a sale by the derived state passed every guard here. Types are
    // erased; a value is something a subscriber can branch on.
    const index = require("../index") as Record<string, unknown>
    const rule = require("../jurisdiction") as Record<string, unknown>
    // Guards the guard: both modules loaded, and the rule has values to leak.
    expect(Object.keys(index)).toEqual(expect.arrayContaining(["COTTAGE_FOOD_MODULE", "default"]))
    expect(Object.keys(rule)).toEqual(expect.arrayContaining(["deriveJurisdictionCode", "planJurisdictionBackfill"]))

    expect(Object.keys(index).filter((name) => name in rule)).toEqual([])
    // Nor under another name.
    const ruleValues = new Set(Object.values(rule))
    expect(Object.keys(index).filter((name) => ruleValues.has(index[name]))).toEqual([])
    expect(Object.keys(index).filter((name) => NAMES_THE_CODE.test(name))).toEqual([])

    for (const subscriber of ["cottage-food-record-sale.ts", "cottage-food-reverse-sale.ts"]) {
      expect(readFileSync(join(SRC, "subscribers", subscriber), "utf8")).toMatch(/from "\.\.\/modules\/cottage-food"/)
    }
  })

  it("is not named by anything on the cart, checkout or order path that knows cottage food", () => {
    const onThePath = sources.filter(
      (s) =>
        s.name.startsWith("workflows/") ||
        s.name.startsWith("subscribers/") ||
        s.name.startsWith("jobs/") ||
        s.name.startsWith("api/middlewares/") ||
        s.name === "api/middlewares.ts" ||
        s.name.startsWith("api/store/")
    )
    expect(onThePath.length).toBeGreaterThan(100)
    expect(onThePath.map((s) => s.name)).toEqual(
      expect.arrayContaining([
        "subscribers/cottage-food-record-sale.ts",
        "subscribers/cottage-food-reverse-sale.ts",
        "api/store/cottage-food/producers/[handle]/disclosure/route.ts",
        "workflows/hooks/complete-cart-validate.ts",
      ])
    )
    const offenders = onThePath
      .filter((s) => NAMES_COTTAGE_FOOD.test(s.text) && NAMES_THE_CODE.test(s.text))
      .map((s) => s.name)
    expect(offenders).toEqual([])
  })

  it("every route that sends a whole profile row sends it through profileForResponse", () => {
    // Everything under api/ that reads a profile from the module service.
    const READS_A_PROFILE = /\b(getProfileForSeller|upsertProfileForSeller|getComplianceSnapshot|listCottageFoodProfiles|retrieveCottageFoodProfile)\(/
    const readers = sources.filter((s) => s.name.startsWith("api/") && READS_A_PROFILE.test(s.text))

    // These three answer with the row itself, so the flag has to decide what
    // of it is shown (with it off, the answer is what it was before the column).
    const sendsTheRow = [
      "api/vendor/cottage-food/compliance/route.ts",
      "api/vendor/cottage-food/onboarding/route.ts",
      "api/vendor/cottage-food/profile/route.ts",
    ]
    // These pick named fields off it, and the code is not one of them.
    const picksFields = [
      "api/store/cottage-food/producers/[handle]/disclosure/route.ts",
      "api/vendor/botanical/compliance/overview/route.ts",
      "api/vendor/cottage-food/labels/[id]/route.ts",
    ]
    expect(readers.map((s) => s.name).sort()).toEqual([...sendsTheRow, ...picksFields].sort())

    for (const reader of readers) {
      if (sendsTheRow.includes(reader.name)) {
        expect(reader.text).toMatch(/import \{[^}]*\bprofileForResponse\b[^}]*\} from "\.\.\/_helpers"/)
        // No answer names the bare row: `{ profile }`, `profile,` or the snapshot whole.
        expect(reader.text).not.toMatch(/json\(\s*\{\s*profile\s*\}\s*\)/)
        expect(reader.text).not.toMatch(/^\s*profile,\s*$/m)
        expect(reader.text).not.toMatch(/json\(\s*snapshot\s*\)/)
        expect(reader.text).toMatch(/\bprofile: profileForResponse\(/)
      } else {
        expect(reader.text).not.toMatch(NAMES_THE_CODE)
        expect(reader.text).not.toMatch(/json\(\s*\{\s*profile\s*\}\s*\)|json\(\s*snapshot\s*\)|\.\.\.profile\b|\.\.\.cottageFoodSnapshot\b/)
      }
    }
  })
})
