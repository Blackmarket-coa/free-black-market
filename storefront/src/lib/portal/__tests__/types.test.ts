import { describe, expect, it } from "vitest"

import {
  pickPortalAnswers,
  readPortalBuild,
  readPortalContext,
  readPortalFiling,
} from "../types"
import { opaque } from "@/lib/data/__tests__/support/portal-harness"
import { appliedBuildBody, asRead, contextBody, buildBody, decisionBody, buyerDecisionBody } from "./fixtures"

/**
 * The readers that turn the portal routes' JSON into this contract's shapes
 * (docs/contracts/unified-portal-v1.md §3, §4, §7). They are allowlists: a
 * field the contract does not name is not passed on, and a body that is not
 * this contract's reads as null rather than as something close to it.
 */

/** Every key in a value, at any depth. */
const keysOf = (value: unknown): string[] => {
  if (Array.isArray(value)) return value.flatMap(keysOf)
  if (value && typeof value === "object") {
    return Object.entries(value).flatMap(([key, inner]) => [key, ...keysOf(inner)])
  }
  return []
}

describe("readPortalContext", () => {
  it("reads the contract's example as it is", () => {
    const body = contextBody()
    expect(readPortalContext(body)).toEqual(body)
  })

  it.each([
    ["none", { link: "none" }],
    ["removed", { link: "removed" }],
    ["closed", { link: "closed" }],
    ["unmatched", { link: "unmatched", message: "Contact support about this account's store." }],
  ])("reads a %s link", (_label, store) => {
    expect(readPortalContext(contextBody({ store, application: null }))?.store).toEqual(store)
  })

  it("reads a login with no email-and-password address, no application and no build", () => {
    const body = contextBody({
      login: { email: null },
      store: { link: "none" },
      application: null,
      build: { draft_revision: 0, applied_version: null, applied_at: null },
    })
    expect(readPortalContext(body)).toEqual(body)
  })

  it("passes on nothing the contract does not name, at any depth", () => {
    const body = contextBody()
    const padded = {
      ...body,
      seller_id: "sel_01",
      customer_id: "cus_01",
      login: { ...(body.login as object), id: "authid_01", password_hash: opaque("hash") },
      store: { ...(body.store as object), id: "sel_01", member_id: "mem_01", stripe_account: "acct_1", payouts: [] },
      application: { ...(body.application as object), id: "req_01", reviewer_note: "n", data: { member: {} } },
      build: { ...(body.build as object), answers: { goals: {} }, customer_id: "cus_01" },
    }
    const read = readPortalContext(padded)
    expect(read).toEqual(body)
    expect(new Set(keysOf(read))).toEqual(new Set(keysOf(body)))
  })

  it("is null for another contract, or none", () => {
    expect(readPortalContext(contextBody({ contract: "unified-portal-v2" }))).toBeNull()
    expect(readPortalContext(contextBody({ contract: undefined }))).toBeNull()
    for (const body of [null, undefined, "", 7, [], "unified-portal-v1"]) {
      expect(readPortalContext(body)).toBeNull()
    }
  })

  it("is null rather than a guess for a body that breaks the contract", () => {
    const live = contextBody().store as Record<string, unknown>
    const broken: Array<[string, Record<string, unknown>]> = [
      ["no login", { login: undefined }],
      ["an empty email", { login: { email: "" } }],
      ["an email that is not text", { login: { email: 7 } }],
      ["no store", { store: undefined }],
      ["a link kind this contract does not have", { store: { link: "merged" } }],
      ["an unmatched link with no message", { store: { link: "unmatched" } }],
      ["a live store with no name", { store: { ...live, name: undefined } }],
      ["a store status this contract does not have", { store: { ...live, store_status: "PAUSED" } }],
      ["a role this contract does not have", { store: { ...live, role: "root" } }],
      ["tools that are not a list", { store: { ...live, feature_keys: ["hasProducts"].join() } }],
      ["a playbook that is not text", { store: { ...live, playbook: 3 } }],
      ["an application status this contract does not have", { application: { status: "approved", submitted_at: "2026-11-20T15:04:05.000Z" } }],
      ["an application with no date", { application: { status: "pending" } }],
      ["an application that is not an object", { application: "pending" }],
      ["no build summary", { build: undefined }],
      ["a negative revision", { build: { draft_revision: -1, applied_version: null, applied_at: null } }],
      ["a fractional version", { build: { draft_revision: 1, applied_version: 1.5, applied_at: null } }],
      ["a date that is not text", { build: { draft_revision: 1, applied_version: 1, applied_at: 5 } }],
    ]
    for (const [label, over] of broken) {
      expect({ label, read: readPortalContext(contextBody(over)) }).toEqual({ label, read: null })
    }
  })

  it("shows only the tools and the playbook this storefront has a name for", () => {
    const live = contextBody().store as Record<string, unknown>
    const read = readPortalContext(
      contextBody({
        store: { ...live, playbook: "bazaar", feature_keys: ["hasShows", "plugin:printful", "hasProducts", "hasTeleport"] },
      })
    )
    expect(read?.store).toMatchObject({
      link: "live",
      playbook: null,
      // In the vendor panel's order, not the order sent.
      feature_keys: ["hasProducts", "hasShows"],
    })
  })
})

describe("readPortalBuild", () => {
  it("reads the contract's example as it is", () => {
    const body = buildBody()
    expect(readPortalBuild(body)).toEqual(body)
  })

  it("reads an applied version with its stored answers and decision", () => {
    const applied = {
      version: 2,
      applied_at: "2026-11-21T09:00:00.000Z",
      draft_revision: 3,
      answers: { goals: { main: "get_needs_met" } },
      decision: buyerDecisionBody(),
    }
    const read = readPortalBuild(buildBody({ applied }))
    // As stored, with nothing left out.
    expect(read?.applied).toEqual({ ...applied, dropped: [] })
    expect(readPortalBuild(appliedBuildBody())).toEqual(asRead(appliedBuildBody()))
  })

  it("reads an empty draft: revision 0, no answers, the buyer build as its preview", () => {
    const body = buildBody({
      draft: { revision: 0, answers: {}, dropped: [], updated_at: null },
      preview: { digest: "a".repeat(64), apply_ready: false, missing: ["goals.main"], decision: buyerDecisionBody() },
    })
    expect(readPortalBuild(body)).toEqual(body)
  })

  it("passes on nothing the contract does not name", () => {
    const body = buildBody()
    const padded = {
      ...body,
      customer_id: "cus_01",
      id: "pbuild_01",
      draft: { ...body.draft, answers: { ...body.draft.answers, customer_id: "cus_01", goals: { ...body.draft.answers.goals, weight: 3 } }, schema_version: 1 },
      preview: { ...body.preview, decision: { ...body.preview.decision, fingerprint: "f", stall: { ...body.preview.decision.stall, seller_id: "sel_01" } } },
    }
    const read = readPortalBuild(padded)
    expect(read).toEqual(body)
    expect(new Set(keysOf(read))).toEqual(new Set(keysOf(body)))
  })

  it("keeps the build's order of destinations and drops ids this contract does not have", () => {
    const decision = decisionBody({
      destinations: ["quests.board", "stall.status", "market.browse", "stall.status", "xp.levels", "build"],
      later: ["deliveries.carry", "nodes.operate"],
    })
    const read = readPortalBuild(buildBody({ preview: { ...buildBody().preview, decision } }))
    expect(read?.preview.decision.destinations).toEqual(["stall.status", "market.browse", "build"])
    expect(read?.preview.decision.later).toEqual(["deliveries.carry"])
  })

  it("keeps a reason whose code it does not know, for its text", () => {
    const decision = decisionBody({
      reasons: [{ code: "something_new", params: { a: "b", list: ["x"] }, text: "A new reason." }],
    })
    const read = readPortalBuild(buildBody({ preview: { ...buildBody().preview, decision } }))
    expect(read?.preview.decision.reasons).toEqual(decision.reasons)
  })

  it("is null rather than a guess for a body that breaks the contract", () => {
    const base = buildBody()
    const stall = decisionBody().stall as Record<string, unknown>
    const withDecision = (decision: unknown) => ({ preview: { ...base.preview, decision } })
    const broken: Array<[string, Record<string, unknown>]> = [
      ["another scope", { scope: "organization" }],
      ["no draft", { draft: undefined }],
      ["a negative revision", { draft: { ...base.draft, revision: -1 } }],
      ["answers that are not an object", { draft: { ...base.draft, answers: [] } }],
      ["dropped paths that are not text", { draft: { ...base.draft, dropped: [1] } }],
      ["no preview", { preview: undefined }],
      ["a digest that is not 64 hex characters", { preview: { ...base.preview, digest: "abc" } }],
      ["a digest in upper case", { preview: { ...base.preview, digest: "A".repeat(64) } }],
      ["apply_ready that is not a boolean", { preview: { ...base.preview, apply_ready: "yes" } }],
      ["no decision", withDecision(undefined)],
      ["a decision of another scope", withDecision(decisionBody({ scope: "organization" }))],
      ["a decision with no stall field", withDecision(decisionBody({ stall: undefined }))],
      ["a stall with a playbook this storefront does not have", withDecision(decisionBody({ stall: { ...stall, playbook: "bazaar" } }))],
      ["a stall with a tool this storefront does not have", withDecision(decisionBody({ stall: { ...stall, feature_keys: ["hasTeleport"] } }))],
      ["a stall whose filing names an unknown resource", withDecision(decisionBody({ stall: { ...stall, filing: { ...(stall.filing as object), resources: ["luck"] } } }))],
      ["a stall with no filing", withDecision(decisionBody({ stall: { ...stall, filing: undefined } }))],
      ["reasons that are not a list", withDecision(decisionBody({ reasons: {} }))],
      ["a reason with a param that is neither text nor a list of text", withDecision(decisionBody({ reasons: [{ code: "c", params: { n: 1 }, text: "t" }] }))],
      ["an applied version that is not an object", { applied: 3 }],
      ["an applied version with no decision", { applied: { version: 1, applied_at: null, draft_revision: 1, answers: {} } }],
    ]
    for (const [label, over] of broken) {
      expect({ label, read: readPortalBuild(buildBody(over)) }).toEqual({ label, read: null })
    }
    for (const body of [null, undefined, "", [], 7]) expect(readPortalBuild(body)).toBeNull()
  })
})

describe("readPortalBuild: a stored applied decision that names something since retired", () => {
  type Decision = ReturnType<typeof decisionBody>
  type Stall = NonNullable<Decision["stall"]>
  /** The applied build of the fixtures, with its stored decision changed. */
  const stored = (change: (decision: Decision & { stall: Stall }) => void) => {
    const body = appliedBuildBody()
    change((body.applied as { decision: Decision & { stall: Stall } }).decision)
    return body
  }
  const appliedOf = (body: unknown) => readPortalBuild(body)?.applied

  it("a kind of stall that no longer exists: the build still reads; the stall is left out and said to be", () => {
    for (const field of ["playbook", "recommended_playbook"] as const) {
      const body = stored((d) => { d.stall[field] = "bazaar" })
      const read = readPortalBuild(body)

      expect(read).not.toBeNull()
      expect(read?.applied?.decision.stall).toBeNull()
      expect(read?.applied?.dropped).toEqual(["stall"])
      // Everything else is as it was stored: the draft, the preview, the rest of the decision.
      expect(read?.draft).toEqual(body.draft)
      expect(read?.preview).toEqual(body.preview)
      expect(read?.applied?.decision.destinations).toEqual(decisionBody().destinations)
      expect(read?.applied?.answers).toEqual((body.applied as { answers: unknown }).answers)
    }
  })

  it.each([
    ["an alternative", (d: { stall: Stall }) => { d.stall.alternatives = ["service", "bazaar", "grove"] }, "stall.alternatives", { alternatives: ["service", "grove"] }],
    ["a role", (d: { stall: Stall }) => { d.stall.roles = ["harvest", "bazaar"] }, "stall.roles", { roles: ["harvest"] }],
    ["a tool", (d: { stall: Stall }) => { d.stall.feature_keys = ["hasProducts", "hasTeleport", "hasFarm"] }, "stall.feature_keys", { feature_keys: ["hasProducts", "hasFarm"] }],
  ])("%s: left out of its list, and the list is named", (_label, change, path, kept) => {
    const applied = appliedOf(stored(change as (d: Decision & { stall: Stall }) => void))
    expect(applied?.dropped).toEqual([path])
    expect(applied?.decision.stall).toMatchObject(kept)
    // The filing was whole, so it still is.
    expect(applied?.decision.stall?.filing).toEqual(decisionBody().stall.filing)
  })

  it.each([
    ["a resource", { resources: ["land", "luck"] }],
    ["a role", { roles: ["harvest", "bazaar"] }],
    ["its playbook", { playbook: "bazaar" }],
    ["what it recommended", { recommended_playbook: "bazaar" }],
  ])("a filing that names %s since retired is left out whole: it is never sent in part", (_label, over) => {
    const applied = appliedOf(stored((d) => { Object.assign(d.stall.filing, over) }))
    expect(applied?.dropped).toEqual(["stall.filing"])
    expect(applied?.decision.stall?.filing).toBeNull()
    // The stall itself is still there to show.
    expect(applied?.decision.stall).toMatchObject({ playbook: "harvest", roles: ["harvest"] })
  })

  it("a destination, or something for later: left out, in the build's order, and the lists are named", () => {
    const applied = appliedOf(
      stored((d) => {
        d.destinations = ["quests.board", "stall.status", "market.browse", "xp.levels", "build"]
        d.later = ["nodes.operate", "deliveries.carry"]
      })
    )
    expect(applied?.decision.destinations).toEqual(["stall.status", "market.browse", "build"])
    expect(applied?.decision.later).toEqual(["deliveries.carry"])
    expect(applied?.dropped).toEqual(["destinations", "later"])
  })

  it("says every path it left out, and never what was in it", () => {
    const applied = appliedOf(
      stored((d) => {
        d.destinations = [...d.destinations, "quests.board"]
        d.stall.alternatives = ["bazaar"]
        d.stall.roles = ["harvest", "emporium"]
        d.stall.feature_keys = ["hasTeleport"]
        d.stall.filing.resources = ["luck"]
      })
    )
    expect(applied?.dropped).toEqual(["destinations", "stall.alternatives", "stall.roles", "stall.feature_keys", "stall.filing"])
    expect(JSON.stringify(applied?.dropped)).not.toMatch(/quests|bazaar|emporium|Teleport|luck/)
  })

  it("the same retired id in the PREVIEW still means this is not the contract: the backend computed that now", () => {
    const body = appliedBuildBody()
    ;(body.preview.decision.stall as { playbook: string }).playbook = "bazaar"
    expect(readPortalBuild(body)).toBeNull()
  })

  it("a stored decision that is broken, not merely old, is still not read", () => {
    const broken: Array<[string, (d: Decision & { stall: Stall }) => void]> = [
      ["a stall that is not an object", (d) => { (d as { stall: unknown }).stall = "harvest" }],
      ["a playbook that is not text", (d) => { (d.stall as { playbook: unknown }).playbook = 7 }],
      ["roles that are not a list", (d) => { (d.stall as { roles: unknown }).roles = "harvest" }],
      ["overridden that is not a boolean", (d) => { (d.stall as { overridden: unknown }).overridden = "no" }],
      ["destinations that are not a list", (d) => { (d as { destinations: unknown }).destinations = "market.browse" }],
      ["another scope", (d) => { (d as { scope: string }).scope = "organization" }],
    ]
    for (const [label, change] of broken) {
      expect({ label, read: readPortalBuild(stored(change)) }).toEqual({ label, read: null })
    }
  })
})

describe("pickPortalAnswers", () => {
  it("copies the contract's fields and nothing else", () => {
    const full = {
      goals: { main: "grow_or_make", others: ["get_needs_met"] },
      resources: { selected: ["land", "time"], unsure: false },
      participation: { time: "some", selling_with: "with_others" },
      stall: { playbook: "harvest", roles: ["harvest", "kitchen"] },
      display_name: "Okra Queen",
    }
    expect(pickPortalAnswers(full)).toEqual(full)
    expect(
      pickPortalAnswers({
        ...full,
        customer_id: "cus_01",
        seller_id: "sel_01",
        id: "x",
        schema_version: 9,
        goals: { ...full.goals, customer_id: "cus_01" },
        resources: { ...full.resources, weights: { land: 3 } },
        participation: { ...full.participation, hours: 10 },
        stall: { ...full.stall, seller_id: "sel_01", vendor_type: "producer" },
      })
    ).toEqual(full)
  })

  it("leaves out a field of the wrong kind rather than sending it", () => {
    expect(
      pickPortalAnswers({
        goals: { main: 7, others: "get_needs_met" },
        resources: { selected: [1, 2], unsure: "yes" },
        participation: { time: null, selling_with: {} },
        stall: { roles: ["harvest"] },
        display_name: 12,
      })
    ).toEqual({ goals: {}, resources: {}, participation: {} })
    for (const input of [null, undefined, "x", 3, []]) expect(pickPortalAnswers(input)).toEqual({})
  })

  it("keeps an id it does not know (the backend decides) and an empty display name (it clears one)", () => {
    expect(
      pickPortalAnswers({ goals: { main: "barter_later" }, resources: { selected: ["luck"] }, display_name: "" })
    ).toEqual({ goals: { main: "barter_later" }, resources: { selected: ["luck"] }, display_name: "" })
  })

  it("returns its own copy", () => {
    const input = { goals: { others: ["organize"] }, resources: { selected: ["land"] } }
    const picked = pickPortalAnswers(input)
    picked.goals?.others?.push("help_others")
    picked.resources?.selected?.push("time")
    expect(input).toEqual({ goals: { others: ["organize"] }, resources: { selected: ["land"] } })
  })
})

describe("readPortalFiling", () => {
  const filing = { playbook: "harvest", roles: ["harvest"], recommended_playbook: "harvest", resources: ["land", "time"] }

  it("reads the four fields registration takes, and only those", () => {
    expect(readPortalFiling(filing)).toEqual(filing)
    expect(
      readPortalFiling({ ...filing, vendor_type: "producer", node_operator_opt_in: true, goals: { main: "grow_or_make" }, seller_id: "sel_01" })
    ).toEqual(filing)
    expect(readPortalFiling({ ...filing, roles: [], resources: [] })).toEqual({ ...filing, roles: [], resources: [] })
  })

  it("is null unless every value is in the vocabulary", () => {
    for (const over of [
      { playbook: "bazaar" },
      { playbook: undefined },
      { roles: ["harvest", "bazaar"] },
      { roles: "harvest" },
      { recommended_playbook: "" },
      { resources: ["land", "luck"] },
      { resources: undefined },
    ]) {
      expect({ over, read: readPortalFiling({ ...filing, ...over }) }).toEqual({ over, read: null })
    }
    for (const value of [null, undefined, [], "harvest"]) expect(readPortalFiling(value)).toBeNull()
  })
})
