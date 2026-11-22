import { RESOURCE_KEYS } from "../../playbook/recommend-from-resources"
import { PLAYBOOK_IDS } from "../../playbook/recipes"
import { parsePortalAnswers, type PortalAnswersInput } from "../answers"
import { decide } from "../decide"
import { PORTAL_REASON_CODES, listInWords } from "../explain"
import { FEATURE_LABELS, FORBIDDEN_WORDING, GOAL_IDS, RESOURCE_LABELS, SELLING_WITH_IDS } from "../vocabulary"

/**
 * Plain-language reasons (docs/contracts/unified-portal-v1.md, "Reasons"):
 * written from the answers given, with no subscription wording, no XP, and no
 * assumption about group size or how a group decides.
 */
const reasonsFor = (input: PortalAnswersInput) => decide(parsePortalAnswers(input)).reasons
const codesFor = (input: PortalAnswersInput) => reasonsFor(input).map((r) => r.code)

/** A wide, deterministic spread of answers: every main goal, several resource sets, both selling_with answers, with and without a several-role override. */
function spread(): PortalAnswersInput[] {
  const resourceSets: string[][] = [[], ["transportation"], ["land", "time"], [...RESOURCE_KEYS], ["audience", "creativity"]]
  const out: PortalAnswersInput[] = [{}]
  for (const main of GOAL_IDS) {
    for (const selected of resourceSets) {
      for (const selling_with of SELLING_WITH_IDS) {
        for (const stall of [undefined, { playbook: "commons" as const, roles: ["workshop" as const, "hub" as const] }]) {
          out.push({
            goals: { main, others: main === "get_needs_met" ? ["trade_goods"] : [] },
            resources: { selected: selected as never, unsure: selected.length === 0 },
            participation: { selling_with },
            ...(stall ? { stall } : {}),
          })
        }
      }
    }
  }
  // Every playbook as the member's own choice.
  for (const playbook of PLAYBOOK_IDS) out.push({ goals: { main: "grow_or_make" }, stall: { playbook } })
  return out
}

describe("portal explain", () => {
  it("never uses purchase, upgrade, subscription, XP or social-form wording, for any answers", () => {
    const offending: string[] = []
    let count = 0
    for (const answers of spread()) {
      for (const reason of reasonsFor(answers)) {
        count++
        if (FORBIDDEN_WORDING.test(reason.text)) offending.push(`${reason.code}: ${reason.text}`)
      }
    }
    // Not a silent pass on nothing.
    expect(count).toBeGreaterThan(500)
    expect(offending).toEqual([])
  })

  it("does not reuse the recommenders' own reason strings", () => {
    // "You said solo and you decide", "member subscriptions": the resource
    // survey asks neither (plan §1 item 8).
    for (const answers of spread()) {
      for (const reason of reasonsFor(answers)) {
        expect(reason.text).not.toMatch(/You said solo|you decide|small group|elected reps|in circles/i)
      }
    }
  })

  it("uses only its own codes, each at most once, in a fixed order", () => {
    for (const answers of spread()) {
      const codes = codesFor(answers)
      expect(new Set(codes).size).toBe(codes.length)
      const order = codes.map((c) => PORTAL_REASON_CODES.indexOf(c))
      expect(order.every((i) => i >= 0)).toBe(true)
      expect([...order].sort((a, b) => a - b)).toEqual(order)
    }
  })

  it("says nothing was answered yet for an empty draft", () => {
    expect(codesFor({})).toEqual(["no_answers"])
  })

  it("explains a buyer-only build without a stall", () => {
    expect(codesFor({ goals: { main: "get_needs_met" } })).toEqual(["main_goal", "buyer_only"])
  })

  it("for zero resources says so, and says why the simplest stall is suggested", () => {
    const reasons = reasonsFor({ goals: { main: "trade_goods" }, resources: { selected: [] } })
    expect(reasons.map((r) => r.code)).toEqual(["main_goal", "selling_goal", "resources_none", "starting_tools"])
    expect(reasons[2].text).toContain("Stall")
    expect(reasons[2].text).toMatch(/haven't listed anything/)
  })

  it("for 'not sure yet' says that instead", () => {
    const codes = codesFor({ goals: { main: "trade_goods" }, resources: { selected: [], unsure: true } })
    expect(codes).toContain("resources_unsure")
    expect(codes).not.toContain("resources_none")
  })

  it("names the resources the member listed, in their own labels", () => {
    const [match] = reasonsFor({ goals: { main: "grow_or_make" }, resources: { selected: ["time", "land"] } }).filter(
      (r) => r.code === "resources_match"
    )
    expect(match.params.resources).toEqual(["land", "time"])
    expect(match.text).toContain(RESOURCE_LABELS.land.toLowerCase())
    expect(match.text).toContain(RESOURCE_LABELS.time.toLowerCase())
  })

  it("mentions a chosen playbook only when the member overrode the suggestion", () => {
    expect(codesFor({ goals: { main: "grow_or_make" }, stall: { playbook: "hub" } })).toContain("chosen_playbook")
    expect(codesFor({ goals: { main: "grow_or_make" }, stall: { playbook: "stall" } })).not.toContain("chosen_playbook")
  })

  it("for several roles names all of them and the tools of all of them", () => {
    const [tools] = reasonsFor({ goals: { main: "grow_or_make" }, stall: { playbook: "kitchen", roles: ["harvest"] } }).filter(
      (r) => r.code === "starting_tools"
    )
    expect(tools.params.roles).toEqual(["kitchen", "harvest"])
    expect(tools.text).toMatch(/Kitchen and Harvest/)
    expect(tools.text).toContain(FEATURE_LABELS.hasMenu.toLowerCase())
    expect(tools.text).toContain(FEATURE_LABELS.hasPlots.toLowerCase())
    // Approval is an organizer's, while SD-140 is open: say so, promise nothing sooner.
    expect(tools.text).toMatch(/once an organizer approves/i)
  })

  it("for one role names that playbook's tools, and says an organizer approves the stall first", () => {
    const reasons = reasonsFor({ goals: { main: "grow_or_make" }, stall: { playbook: "kitchen" } })
    const tools = reasons.find((r) => r.code === "starting_tools")
    expect(tools?.params.roles).toEqual(["kitchen"])
    expect(tools?.text).toMatch(/^Once an organizer approves your stall, its vendor panel starts with these Kitchen tools turned on: /)
    expect(tools?.text).toContain(FEATURE_LABELS.hasMenu.toLowerCase())
    expect(reasons.find((r) => r.code === "selling_goal")?.text).toMatch(/an application that an organizer reviews; buying keeps working/)
  })

  it("mentions selling with others only when the member said so", () => {
    expect(codesFor({ goals: { main: "grow_or_make" }, participation: { selling_with: "with_others" } })).toContain("selling_with_others")
    expect(codesFor({ goals: { main: "grow_or_make" }, participation: { selling_with: "solo" } })).not.toContain("selling_with_others")
    // Not for a buyer-only build, where the question is not asked.
    expect(codesFor({ goals: { main: "get_needs_met" }, participation: { selling_with: "with_others" } })).not.toContain(
      "selling_with_others"
    )
  })

  it("names deliveries as later for a transportation answer, and enrolls nothing", () => {
    const reasons = reasonsFor({ goals: { main: "get_needs_met" }, resources: { selected: ["transportation"] } })
    const later = reasons.find((r) => r.code === "deliveries_later")
    expect(later?.text).toMatch(/nothing is set up/i)
    expect(codesFor({ goals: { main: "get_needs_met" }, resources: { selected: ["land"] } })).not.toContain("deliveries_later")
  })

  it("never mentions the display name or the time answer", () => {
    const reasons = reasonsFor({
      goals: { main: "grow_or_make" },
      participation: { time: "lots" },
      display_name: "Marigold Moon",
    })
    expect(JSON.stringify(reasons)).not.toMatch(/Marigold|lots|a lot/)
  })

  it("is deterministic", () => {
    for (const answers of spread().slice(0, 40)) {
      expect(JSON.stringify(reasonsFor(answers))).toBe(JSON.stringify(reasonsFor(answers)))
    }
  })

  it("joins lists in words", () => {
    expect(listInWords([])).toBe("")
    expect(listInWords(["a"])).toBe("a")
    expect(listInWords(["a", "b"])).toBe("a and b")
    expect(listInWords(["a", "b", "c"])).toBe("a, b and c")
    // An item with its own comma switches the list to semicolons.
    expect(listInWords(["kitchen, land or growing space", "time to give"])).toBe("kitchen, land or growing space and time to give")
    expect(listInWords(["kitchen, land or growing space", "time to give", "goods"])).toBe(
      "kitchen, land or growing space; time to give; and goods"
    )
  })

  it("keeps the land label readable inside a list of resources", () => {
    const [match] = reasonsFor({ goals: { main: "grow_or_make" }, resources: { selected: ["land", "time", "goods"] } }).filter(
      (r) => r.code === "resources_match"
    )
    expect(match.text).toMatch(/^You listed kitchen, land or growing space; time to give; and goods to sell or trade\. /)
  })
})
