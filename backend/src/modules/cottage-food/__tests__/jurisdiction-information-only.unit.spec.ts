import { readFileSync, readdirSync, statSync } from "fs"
import { join, posix, relative, sep } from "path"

/**
 * `cottage_food_profile.jurisdiction_code` is information only (Plates pilot,
 * Phase 4; docs/PLATES_SC_PILOT_PLAN.md, section 2: "never blocks a sale").
 * In Phase 4 nothing read it. Phase 6 adds one reader, deliberately:
 * `api/vendor/cottage-food/_rules.ts`, which reads it to pick the state whose
 * rules a seller or a buyer is shown, and refuses nothing (it answers a view,
 * never a status). The label's copy of it, `jurisdiction_code_snapshot`, is
 * declared, added and written in the places listed below and read by nothing.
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

/** Every module a file names, however it is written: `from "x"`, `import "x"`, `import("x")`, `require("x")`, any quote. */
const importsOf = (file: { text: string }) =>
  [...file.text.matchAll(/\b(?:from|import|require)\s*\(?\s*(["'`])([^"'`\n]+)\1/g)].map((m) => m[2])
/** A relative import from `from` (a path under src) as the path under src it reaches, without the extension. */
const resolved = (from: string, spec: string) =>
  spec.startsWith(".") ? posix.normalize(posix.join(posix.dirname(from), spec)).replace(/\.tsx?$/, "") : spec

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
      // Leaves it (and the label's snapshot of it) out of a response unless FF_PLATES_V1 is on; keeps it off the body allowlist.
      "api/vendor/cottage-food/_helpers.ts",
      // Phase 6: the one reader. Picks the state whose rules are shown; answers a view, never a refusal.
      "api/vendor/cottage-food/_rules.ts",
      // A comment: the body is not where it comes from.
      "api/vendor/cottage-food/profile/route.ts",
      // Re-exports the backfill's types, and no value (pinned below).
      "modules/cottage-food/index.ts",
      // The derivation, and the backfill's plan.
      "modules/cottage-food/jurisdiction.ts",
      "modules/cottage-food/migrations/Migration20261129AddCottageFoodProfileJurisdictionCode.ts",
      // Phase 6: adds the label's `jurisdiction_code_snapshot` column.
      "modules/cottage-food/migrations/Migration20261130AddCottageFoodRuleColumns.ts",
      // Phase 6: declares the label's `jurisdiction_code_snapshot`.
      "modules/cottage-food/models/label.ts",
      "modules/cottage-food/models/profile.ts",
      // Derives on write; the backfill's one read and one update; Phase 6 copies it onto a label it makes.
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
    // These pick named fields off it, and the code is not one of them. The
    // two store routes and the two label routes (Phase 6) hand the row to
    // `_rules.ts`, which reads the code; they never name it.
    const picksFields = [
      "api/store/cottage-food/disclosures/route.ts",
      "api/store/cottage-food/producers/[handle]/disclosure/route.ts",
      "api/vendor/botanical/compliance/overview/route.ts",
      "api/vendor/cottage-food/labels/[id]/route.ts",
      "api/vendor/cottage-food/labels/route.ts",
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
  it("the cottage-food module is handed its rule view and never reaches the rule store or the route that builds one (Phase 6)", () => {
    // The plan: each service method takes a rule view as an argument instead
    // of resolving another module. The rule store's own guard pins that the
    // module names it only in `jurisdiction.ts` (the state table); this pins
    // that nothing in the module reaches into the route layer, where the view
    // is built, either.
    const moduleFiles = sources.filter((s) => s.name.startsWith("modules/cottage-food/"))
    expect(moduleFiles.map((s) => s.name)).toEqual(expect.arrayContaining(["modules/cottage-food/rules.ts", "modules/cottage-food/service.ts"]))
    for (const file of moduleFiles) {
      const reached = importsOf(file).map((spec) => resolved(file.name, spec))
      expect(reached.filter((target) => target.startsWith("api/") || target.startsWith("modules/jurisdiction-rules") && target !== "modules/jurisdiction-rules/us-jurisdictions")).toEqual([])
    }
    // The pure reader imports nothing but the module's own models.
    const rules = sources.find((s) => s.name === "modules/cottage-food/rules.ts")!
    expect(importsOf(rules)).toEqual(["./models"])
  })

  it("_rules.ts, the code's one reader, is imported only by the cottage-food vendor routes and the two store disclosure routes", () => {
    const READER = "api/vendor/cottage-food/_rules"
    const importers = sources
      .filter((s) => importsOf(s).some((spec) => resolved(s.name, spec) === READER))
      .map((s) => s.name)
      .sort()
    expect(importers).toEqual([
      "api/store/cottage-food/disclosures/route.ts",
      "api/store/cottage-food/producers/[handle]/disclosure/route.ts",
      "api/vendor/cottage-food/compliance/route.ts",
      "api/vendor/cottage-food/labels/[id]/route.ts",
      "api/vendor/cottage-food/labels/route.ts",
      "api/vendor/cottage-food/onboarding/route.ts",
      "api/vendor/cottage-food/profile/route.ts",
    ])
    // The store routes are buyers: they take the buyer views, never the seller's (which holds drafts).
    for (const name of importers.filter((n) => n.startsWith("api/store/"))) {
      const text = sources.find((s) => s.name === name)!.text
      expect(text).toMatch(/\bbuyerRuleViews?\b/)
      expect(text).not.toMatch(/\bsellerRuleView\b/)
    }
    // And the buyer read asks the store for no drafts, then drops any that come back.
    const reader = sources.find((s) => s.name === `${READER}.ts`)!.text
    expect(reader).toMatch(/includeDrafts: audience === "seller"/)
    expect(reader).toMatch(/audience === "seller" \|\| rule\.review_status === "reviewed"/)
  })
})
