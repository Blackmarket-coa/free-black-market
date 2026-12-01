import { MedusaError } from "@medusajs/framework/utils"
import { DISPLAY_NAME_MAX, missingForApply, parsePortalAnswers, safeParsePortalAnswers, salvagePortalAnswers } from "../answers"

/**
 * The draft answers are the only shape `portal_build.draft_answers` may hold
 * (docs/contracts/unified-portal-v1.md, "Draft answers"). Strict, capped, in
 * canonical order, and silent about the values it refuses.
 */
describe("portal draft answers", () => {
  const refused = (input: unknown) => {
    const parsed = safeParsePortalAnswers(input)
    if (parsed.ok) throw new Error(`expected a refusal, got ${JSON.stringify(parsed.answers)}`)
    return parsed.issues
  }

  it("accepts an empty draft: a member may save before answering anything", () => {
    expect(parsePortalAnswers({})).toEqual({})
  })

  it("accepts every field, and returns arrays in vocabulary order", () => {
    expect(
      parsePortalAnswers({
        goals: { main: "trade_goods", others: ["help_others", "grow_or_make"] },
        resources: { selected: ["capital", "land", "goods"], unsure: false },
        participation: { time: "some", selling_with: "with_others" },
        stall: { playbook: "hub", roles: ["kitchen", "hub", "stall"] },
        display_name: "  Okra Queen  ",
      })
    ).toEqual({
      goals: { main: "trade_goods", others: ["grow_or_make", "help_others"] },
      resources: { selected: ["land", "goods", "capital"], unsure: false },
      participation: { time: "some", selling_with: "with_others" },
      stall: { playbook: "hub", roles: ["stall", "kitchen", "hub"] },
      display_name: "Okra Queen",
    })
  })

  it("gives the same canonical answers whatever order they arrive in", () => {
    const a = parsePortalAnswers({ resources: { selected: ["time", "land", "audience"] }, goals: { others: ["organize", "get_needs_met"] } })
    const b = parsePortalAnswers({ goals: { others: ["get_needs_met", "organize"] }, resources: { selected: ["audience", "time", "land"] } })
    expect(JSON.stringify(a)).toBe(JSON.stringify(b))
  })

  it("drops a display name that is only spaces", () => {
    expect(parsePortalAnswers({ display_name: "   " })).toEqual({})
  })

  it.each([
    ["an unknown top-level field", { goals: {}, xp: 10 }],
    ["an unknown nested field", { goals: { main: "organize", secret: true } }],
    ["a goal id the vocabulary lacks", { goals: { main: "get_rich" } }],
    ["the main goal repeated among the others", { goals: { main: "organize", others: ["organize"] } }],
    ["a repeated other goal", { goals: { others: ["organize", "organize"] } }],
    ["a resource key the playbook module lacks", { resources: { selected: ["land", "vibes"] } }],
    ["a repeated resource", { resources: { selected: ["land", "land"] } }],
    ["a time answer the vocabulary lacks", { participation: { time: "forever" } }],
    ["a selling_with answer the vocabulary lacks", { participation: { selling_with: "alone" } }],
    ["a playbook id that does not exist", { stall: { playbook: "empire" } }],
    ["roles without a playbook", { stall: { roles: ["stall"] } }],
    ["a repeated role", { stall: { playbook: "stall", roles: ["hub", "hub"] } }],
    ["a display name over the limit", { display_name: "x".repeat(DISPLAY_NAME_MAX + 1) }],
    ["a display name with a line break", { display_name: "Okra\nQueen" }],
    ["a display name with a Unicode line separator", { display_name: "Okra\u2028Queen" }],
    ["answers that are not an object", ["grow_or_make"]],
    ["a boolean where a flag object belongs", { resources: true }],
  ])("refuses %s", (_label, input) => {
    expect(refused(input).length).toBeGreaterThan(0)
  })

  it("caps every array: more resources than exist is refused by the cap, not only as repeats", () => {
    // Fourteen entries can only be built with a repeat (there are thirteen
    // keys), so the cap's own message is what shows the cap is there.
    expect(refused({ resources: { selected: new Array(14).fill("land") } })).toContain("resources.selected: holds at most 13 entries")
    expect(refused({ goals: { others: new Array(6).fill("organize") } })).toContain("goals.others: holds at most 5 entries")
    expect(refused({ stall: { playbook: "stall", roles: new Array(12).fill("hub") } })).toContain("stall.roles: holds at most 11 entries")
  })

  it("counts a display name's length in characters, so a name in any script fits the same limit", () => {
    expect(parsePortalAnswers({ display_name: "ü".repeat(DISPLAY_NAME_MAX) }).display_name).toHaveLength(DISPLAY_NAME_MAX)
    expect(parsePortalAnswers({ display_name: "🌱".repeat(DISPLAY_NAME_MAX) }).display_name).toBe("🌱".repeat(DISPLAY_NAME_MAX))
  })

  it("names the field and the rule in a refusal, never the value given", () => {
    const secretName = "Jordan Rivers of 14B Elm"
    const issues = refused({ display_name: `${secretName}\n`, goals: { main: "my-private-goal" }, stall: { playbook: "hub", leak: "x" } })
    const text = issues.join(" | ")
    expect(text).toContain("display_name")
    expect(text).toContain("goals.main")
    expect(text).not.toContain(secretName)
    expect(text).not.toContain("my-private-goal")
    expect(text).not.toContain("leak")
  })

  it("throws Medusa's invalid_data for the routes to answer 400, again without the value", () => {
    try {
      parsePortalAnswers({ display_name: "Private Name\u0007" })
      throw new Error("expected a refusal")
    } catch (error) {
      expect(error).toBeInstanceOf(MedusaError)
      expect((error as MedusaError).type).toBe(MedusaError.Types.INVALID_DATA)
      expect((error as Error).message).not.toContain("Private Name")
    }
  })

  it("apply needs a main goal and nothing else: no resources is a valid answer", () => {
    expect(missingForApply({})).toEqual(["goals.main"])
    expect(missingForApply({ goals: { others: ["grow_or_make"] } })).toEqual(["goals.main"])
    expect(missingForApply({ goals: { main: "get_needs_met" } })).toEqual([])
    expect(missingForApply({ goals: { main: "grow_or_make" }, resources: { selected: [] } })).toEqual([])
  })

  describe("reading a stored draft that no longer fits the vocabulary (salvagePortalAnswers)", () => {
    it("returns valid answers unchanged and canonical, with nothing dropped", () => {
      expect(salvagePortalAnswers({ resources: { selected: ["time", "land"] }, goals: { main: "organize" } })).toEqual({
        answers: { resources: { selected: ["land", "time"] }, goals: { main: "organize" } },
        dropped: [],
      })
    })

    it("drops only what the vocabulary no longer has, keeping the rest of each field", () => {
      const stored = {
        goals: { main: "get_rich", others: ["grow_or_make", "retired_goal", "grow_or_make"] },
        resources: { selected: ["land", "vibes", "time"], unsure: "maybe" },
        participation: { time: "forever", selling_with: "with_others" },
        stall: { playbook: "harvest", roles: ["cycle", "empire"] },
        display_name: "Okra Queen",
        xp: 10,
      }
      expect(salvagePortalAnswers(stored)).toEqual({
        answers: {
          goals: { others: ["grow_or_make"] },
          resources: { selected: ["land", "time"] },
          participation: { selling_with: "with_others" },
          stall: { playbook: "harvest", roles: ["cycle"] },
          display_name: "Okra Queen",
        },
        dropped: [
          "goals.main",
          "goals.others",
          "participation.time",
          "resources.selected",
          "resources.unsure",
          "stall.roles",
          "xp",
        ],
      })
    })

    it("drops a stall choice whose playbook no longer exists, and other goals that repeat the main one", () => {
      expect(salvagePortalAnswers({ goals: { main: "trade_goods", others: ["trade_goods", "organize"] }, stall: { playbook: "empire", roles: ["stall"] } })).toEqual({
        answers: { goals: { main: "trade_goods", others: ["organize"] } },
        dropped: ["goals.others", "stall.playbook"],
      })
    })

    it("drops unknown nested fields and fields of the wrong shape", () => {
      expect(salvagePortalAnswers({ goals: "grow", resources: { selected: "land", extra: 1 }, display_name: "two\nlines" })).toEqual({
        answers: { resources: {} },
        dropped: ["display_name", "goals", "resources.extra", "resources.selected"],
      })
    })

    it("drops a stall choice that names no playbook", () => {
      expect(salvagePortalAnswers({ goals: { main: "trade_goods" }, stall: { roles: ["stall"] } })).toEqual({
        answers: { goals: { main: "trade_goods" } },
        dropped: ["stall"],
      })
    })

    it("reads something that is not an object as no answers", () => {
      for (const stored of [null, "grow_or_make", ["land"], 7]) {
        expect(salvagePortalAnswers(stored)).toEqual({ answers: {}, dropped: ["answers"] })
      }
    })

    it("names paths, never values, and what it keeps passes the strict schema", () => {
      const result = salvagePortalAnswers({ goals: { main: "my-secret-goal" }, display_name: "Jordan of 14B Elm\u0007" })
      expect(JSON.stringify(result.dropped)).not.toMatch(/secret|Jordan/)
      expect(safeParsePortalAnswers(result.answers)).toEqual({ ok: true, answers: result.answers })
    })
  })
})
