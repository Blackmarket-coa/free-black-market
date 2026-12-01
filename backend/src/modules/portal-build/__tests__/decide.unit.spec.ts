import { recommendPlaybookFromResources } from "../../playbook/recommend-from-resources"
import { unionFeatureKeys } from "../../playbook/features"
import { PLAYBOOK_RECIPES } from "../../playbook/recipes"
import { createSellerRegistrationSchema } from "../../../api/vendor/register/validators"
import { parsePortalAnswers, type PortalAnswersInput } from "../answers"
import { applyFingerprint, canonicalJson, decide, decisionDigest } from "../decide"
import { CAPABILITIES, CAPABILITY_IDS } from "../vocabulary"

/**
 * Survey answers → the member's starting build
 * (docs/contracts/unified-portal-v1.md, "The decision").
 */
const decideFor = (input: PortalAnswersInput) => decide(parsePortalAnswers(input))

const CORE = ["market.browse", "exchanges.buying", "messages", "wishlist", "build"]

describe("portal decide", () => {
  describe("a build with no selling goal", () => {
    it("gets the market, buying, messages, the wishlist and the build, and no stall", () => {
      const d = decideFor({ goals: { main: "get_needs_met" } })
      expect(d.selling).toBe(false)
      expect(d.stall).toBeNull()
      expect(d.destinations).toEqual(CORE)
      expect(d.scope).toBe("member")
    })

    it("treats organizing and helping others as not selling", () => {
      const d = decideFor({ goals: { main: "organize", others: ["help_others", "get_needs_met"] } })
      expect(d.selling).toBe(false)
      expect(d.stall).toBeNull()
    })

    it("ignores a stall choice left in the draft while no selling goal is chosen", () => {
      const d = decideFor({ goals: { main: "get_needs_met" }, stall: { playbook: "hub" } })
      expect(d.stall).toBeNull()
    })
  })

  describe("mixed goals", () => {
    it("a selling main goal puts the stall first", () => {
      expect(decideFor({ goals: { main: "grow_or_make", others: ["get_needs_met"] } }).destinations).toEqual([
        "stall.status",
        ...CORE,
      ])
    })

    it("a selling goal among the others adds the stall after buying", () => {
      const d = decideFor({ goals: { main: "get_needs_met", others: ["offer_services", "help_others"] } })
      expect(d.selling).toBe(true)
      expect(d.destinations).toEqual(["market.browse", "exchanges.buying", "stall.status", "messages", "wishlist", "build"])
    })

    it("every selling goal counts, main or other", () => {
      for (const goal of ["grow_or_make", "offer_services", "trade_goods"] as const) {
        expect(decideFor({ goals: { main: goal } }).selling).toBe(true)
        expect(decideFor({ goals: { main: "organize", others: [goal] } }).selling).toBe(true)
      }
    })
  })

  describe("the stall suggestion reuses the resource recommender unchanged", () => {
    it("with zero resources it suggests what the recommender does (the simplest, Stall), with Stall's tools", () => {
      const d = decideFor({ goals: { main: "trade_goods" }, resources: { selected: [] } })
      const expected = recommendPlaybookFromResources([])
      expect(expected.playbook).toBe("stall")
      expect(d.stall).toMatchObject({
        recommended_playbook: "stall",
        alternatives: expected.alternatives,
        playbook: "stall",
        roles: ["stall"],
        overridden: false,
        feature_keys: ["hasProducts", "hasInventory", "hasSupport"],
      })
    })

    it("with no resources step answered at all it behaves as zero resources", () => {
      expect(decideFor({ goals: { main: "trade_goods" } }).stall).toEqual(
        decideFor({ goals: { main: "trade_goods" }, resources: { selected: [] } }).stall
      )
    })

    it.each([
      [["land", "time"]],
      [["transportation", "network"]],
      [["audience", "creativity", "marketing"]],
      [["organization", "capital"]],
      [["goods", "creativity", "capital"]],
      [["equipment"]],
    ])("for %j it is exactly recommendPlaybookFromResources", (resources) => {
      const d = decideFor({ goals: { main: "grow_or_make" }, resources: { selected: resources as never } })
      const expected = recommendPlaybookFromResources(resources as never)
      expect(d.stall?.recommended_playbook).toBe(expected.playbook)
      expect(d.stall?.alternatives).toEqual(expected.alternatives)
    })
  })

  describe("several roles", () => {
    it("the member's own playbook and roles win, playbook first, and the tools are the union approval writes", () => {
      const d = decideFor({
        goals: { main: "grow_or_make" },
        resources: { selected: ["land", "time"] },
        stall: { playbook: "kitchen", roles: ["harvest", "kitchen", "cycle"] },
      })
      expect(d.stall?.recommended_playbook).toBe(recommendPlaybookFromResources(["land", "time"]).playbook)
      expect(d.stall?.playbook).toBe("kitchen")
      expect(d.stall?.roles).toEqual(["kitchen", "cycle", "harvest"])
      expect(d.stall?.overridden).toBe(true)
      expect([...(d.stall?.feature_keys ?? [])].sort()).toEqual(unionFeatureKeys(["kitchen", "cycle", "harvest"]).sort())
      // Kitchen's menu and Harvest's plots are both in.
      expect(d.stall?.feature_keys).toEqual(expect.arrayContaining(["hasMenu", "hasPlots", "hasSeasons"]))
    })

    it("choosing the recommended playbook is not an override", () => {
      const recommended = recommendPlaybookFromResources(["audience"]).playbook
      const d = decideFor({ goals: { main: "grow_or_make" }, resources: { selected: ["audience"] }, stall: { playbook: recommended } })
      expect(d.stall?.overridden).toBe(false)
      expect(d.stall?.roles).toEqual([recommended])
    })

    it("a single role's tools are that playbook's own defaults", () => {
      for (const id of Object.keys(PLAYBOOK_RECIPES) as Array<keyof typeof PLAYBOOK_RECIPES>) {
        const d = decideFor({ goals: { main: "grow_or_make" }, stall: { playbook: id } })
        const defaults = Object.entries(PLAYBOOK_RECIPES[id].default_features)
          .filter(([, on]) => on)
          .map(([k]) => k)
          .sort()
        expect([id, [...(d.stall?.feature_keys ?? [])].sort()]).toEqual([id, defaults])
      }
    })
  })

  describe("what a filed application carries", () => {
    it("is exactly registration's survey fields, and registration's own schema accepts it", () => {
      const d = decideFor({
        goals: { main: "offer_services", others: ["help_others"] },
        resources: { selected: ["time", "network"], unsure: true },
        participation: { time: "lots", selling_with: "with_others" },
        stall: { playbook: "service", roles: ["grove"] },
        display_name: "Hands Free",
      })
      expect(Object.keys(d.stall!.filing).sort()).toEqual(["playbook", "recommended_playbook", "resources", "roles"])
      expect(d.stall!.filing).toEqual({
        playbook: "service",
        roles: ["service", "grove"],
        recommended_playbook: recommendPlaybookFromResources(["time", "network"]).playbook,
        resources: ["time", "network"],
      })
      const parsed = createSellerRegistrationSchema.safeParse({
        name: "Hands Free Collective",
        member: { name: "Sam", email: "sam@example.com" },
        ...d.stall!.filing,
      })
      expect(parsed.success).toBe(true)
      // Goals, participation and the display name never leave the portal.
      expect(JSON.stringify(d.stall!.filing)).not.toMatch(/help_others|with_others|lots|Hands Free/)
    })
  })

  it("names deliveries as later for a transportation answer, and offers nothing for it now", () => {
    const d = decideFor({ goals: { main: "get_needs_met" }, resources: { selected: ["transportation"] } })
    expect(d.later).toEqual(["deliveries.carry"])
    expect(d.destinations).not.toContain("deliveries.carry")
    expect(decideFor({ goals: { main: "get_needs_met" }, resources: { selected: ["land"] } }).later).toEqual([])
  })

  it("lists only vocabulary capabilities: destinations as destinations, later as later", () => {
    const samples: PortalAnswersInput[] = [
      {},
      { goals: { main: "get_needs_met" }, resources: { selected: ["transportation"] } },
      { goals: { main: "grow_or_make" }, resources: { selected: ["transportation", "land"] } },
      { goals: { main: "help_others", others: ["trade_goods"] } },
    ]
    for (const answers of samples) {
      const d = decideFor(answers)
      for (const id of d.destinations) expect([id, CAPABILITIES[id]?.kind]).toEqual([id, "destination"])
      for (const id of d.later) expect([id, CAPABILITIES[id]?.kind]).toEqual([id, "later"])
      expect(new Set(d.destinations).size).toBe(d.destinations.length)
      for (const id of [...d.destinations, ...d.later]) expect(CAPABILITY_IDS).toContain(id)
    }
  })

  it("decides nothing from time or a display name", () => {
    const base = decideFor({ goals: { main: "grow_or_make" }, resources: { selected: ["land"] } })
    for (const time of ["little", "some", "lots", "unsure"] as const) {
      expect(decideFor({ goals: { main: "grow_or_make" }, resources: { selected: ["land"] }, participation: { time }, display_name: "Ade" })).toEqual(base)
    }
  })

  describe("determinism", () => {
    const answers: PortalAnswersInput = {
      goals: { main: "get_needs_met", others: ["trade_goods", "grow_or_make"] },
      resources: { selected: ["goods", "land", "transportation", "capital"] },
      participation: { selling_with: "with_others" },
      stall: { playbook: "hub", roles: ["stall", "hub"] },
    }

    it("the same answers give the same decision and digest every time", () => {
      const runs = Array.from({ length: 5 }, () => decideFor(answers))
      for (const run of runs) {
        expect(canonicalJson(run)).toBe(canonicalJson(runs[0]))
        expect(decisionDigest(run)).toBe(decisionDigest(runs[0]))
      }
    })

    it("answers in another order give the same digest", () => {
      const shuffled: PortalAnswersInput = {
        stall: { roles: ["hub", "stall"], playbook: "hub" },
        resources: { selected: ["capital", "transportation", "land", "goods"] },
        participation: { selling_with: "with_others" },
        goals: { others: ["grow_or_make", "trade_goods"], main: "get_needs_met" },
      }
      expect(decisionDigest(decideFor(shuffled))).toBe(decisionDigest(decideFor(answers)))
    })

    it("different answers give a different digest", () => {
      expect(decisionDigest(decideFor({ ...answers, stall: { playbook: "stall" } }))).not.toBe(decisionDigest(decideFor(answers)))
    })

    it("the digest is lowercase hex SHA-256, and the fingerprint covers revision and digest", () => {
      const digest = decisionDigest(decideFor(answers))
      expect(digest).toMatch(/^[0-9a-f]{64}$/)
      const fp = applyFingerprint({ revision: 3, preview_digest: digest })
      expect(fp).toMatch(/^[0-9a-f]{64}$/)
      expect(applyFingerprint({ revision: 3, preview_digest: digest })).toBe(fp)
      expect(applyFingerprint({ revision: 4, preview_digest: digest })).not.toBe(fp)
      expect(applyFingerprint({ revision: 3, preview_digest: "0".repeat(64) })).not.toBe(fp)
    })

    it("canonical JSON sorts keys at every depth and keeps array order", () => {
      expect(canonicalJson({ b: 1, a: { d: [2, 1], c: null } })).toBe('{"a":{"c":null,"d":[2,1]},"b":1}')
    })
  })
})
