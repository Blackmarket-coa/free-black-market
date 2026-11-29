import { US_JURISDICTIONS, isUsJurisdictionCode } from "../../jurisdiction-rules/us-jurisdictions"
import {
  deriveJurisdictionCode,
  planJurisdictionBackfill,
  profileCreateInput,
  profileRowForCreate,
  profileRowForUpdate,
  profileUpdateInput,
} from "../jurisdiction"

/**
 * `cottage_food_profile.jurisdiction_code` (Plates pilot, Phase 4): what the
 * seller's own `state_code` reads as, and how a profile write is shaped so
 * the two are written together.
 *
 * Pure functions only. That the service really sends every write through
 * them is `profile-jurisdiction-writes.unit.spec.ts`; that Postgres ends up
 * holding the result is `integration-tests/http/cottage-food-seller-jurisdiction.spec.ts`.
 */
describe("deriveJurisdictionCode", () => {
  it.each([
    // The postal code, however it is cased, spaced or dotted.
    ["SC", "US-SC"],
    ["sc", "US-SC"],
    ["Sc", "US-SC"],
    ["  sc  ", "US-SC"],
    ["S.C.", "US-SC"],
    ["s. c.", "US-SC"],
    ["S C", "US-SC"],
    // The name.
    ["South Carolina", "US-SC"],
    ["south carolina", "US-SC"],
    ["SOUTH CAROLINA", "US-SC"],
    ["  South   Carolina ", "US-SC"],
    ["South Carolina.", "US-SC"],
    // The ISO code itself, which is what the panel's state picker holds.
    ["US-SC", "US-SC"],
    ["us-sc", "US-SC"],
    ["US SC", "US-SC"],
    // Other states, and the pairs that are easy to cross.
    ["North Carolina", "US-NC"],
    ["nc", "US-NC"],
    ["N.C.", "US-NC"],
    ["Virginia", "US-VA"],
    ["West Virginia", "US-WV"],
    ["Washington", "US-WA"],
    ["District of Columbia", "US-DC"],
    ["DC", "US-DC"],
    ["Washington, D.C.", "US-DC"],
    ["New York", "US-NY"],
    ["ny", "US-NY"],
    ["Georgia", "US-GA"],
    ["tX", "US-TX"],
    ["Alaska", "US-AK"],
    ["HI", "US-HI"],
  ])("reads %p as %s", (typed, code) => {
    expect(deriveJurisdictionCode(typed)).toBe(code)
  })

  it.each([
    // Territories: no rule program has been read for one, so none has a code.
    ["PR"],
    ["Puerto Rico"],
    ["US-PR"],
    ["GU"],
    ["Guam"],
    ["VI"],
    ["U.S. Virgin Islands"],
    ["AS"],
    ["American Samoa"],
    ["MP"],
    ["Northern Mariana Islands"],
    // Not the United States.
    ["Ontario"],
    ["ON"],
    ["CA-ON"],
    ["Bavaria"],
    ["England"],
    ["NSW"],
    ["México"],
    ["Canada"],
    // A country is not a state.
    ["US"],
    ["USA"],
    ["United States"],
    // A place inside a state, a state with more around it, a near miss.
    ["Charleston County, SC"],
    ["Charleston"],
    ["South Carolina, USA"],
    ["S. Car."],
    ["Sth Carolina"],
    ["Carolina"],
    ["SCX"],
    ["S C A"],
    ["29401"],
    // Nothing.
    [""],
    ["   "],
    ["\n\t"],
  ])("gives null for %p", (typed) => {
    expect(deriveJurisdictionCode(typed)).toBeNull()
  })

  it("gives null for null, undefined and anything that is not text, and never throws", () => {
    const circular: Record<string, unknown> = {}
    circular.self = circular
    for (const value of [null, undefined, 0, 29, NaN, true, false, {}, { state: "SC" }, ["SC"], circular, () => "SC", Symbol("SC"), 10n]) {
      expect(deriveJurisdictionCode(value)).toBeNull()
    }
    // A control character is not part of a state's name. (Not in the table
    // above: a NUL in a test title turns the run's log into a binary file.)
    expect(deriveJurisdictionCode("SC\u0000")).toBeNull()
    // The route keeps up to 2,000 characters of the seller's text.
    expect(deriveJurisdictionCode("South Carolina ".repeat(134).slice(0, 2000))).toBeNull()
    expect(deriveJurisdictionCode("x".repeat(100_000))).toBeNull()
  })

  it("reads a two-letter code as the state even where a country shares it: the field asks for a state", () => {
    // Known and accepted: the profile is the seller's own declaration, and a
    // seller outside the US who types a country code here is read as the state.
    expect(deriveJurisdictionCode("CA")).toBe("US-CA")
    expect(deriveJurisdictionCode("DE")).toBe("US-DE")
    expect(deriveJurisdictionCode("IN")).toBe("US-IN")
  })

  it("reads these as states too: known readings of a field labelled State, pinned so that changing one is deliberate", () => {
    // Found by the phase's review. None is a bug in what the function was
    // written to do; each is a reading a person could dispute. They are pinned
    // here, not changed: the Plates routes read states with the same function.
    //
    // Two-letter English words are postal codes, in any case.
    const words: Record<string, string> = {
      in: "US-IN",
      or: "US-OR",
      me: "US-ME",
      ok: "US-OK",
      hi: "US-HI",
      la: "US-LA",
      id: "US-ID",
      ms: "US-MS",
      co: "US-CO",
      ma: "US-MA",
      pa: "US-PA",
      al: "US-AL",
      de: "US-DE",
      oh: "US-OH",
      mo: "US-MO",
    }
    for (const [word, code] of Object.entries(words)) {
      for (const typed of [word, word.toUpperCase(), word.charAt(0).toUpperCase() + word.charAt(1), ` ${word} `]) {
        expect(deriveJurisdictionCode(typed)).toBe(code)
      }
    }
    // "LA" is Louisiana, not Los Angeles. "Georgia" is the state, not the
    // country. "Washington" is the state, never the District, which has to be
    // said: "DC", "Washington DC", "District of Columbia".
    expect(deriveJurisdictionCode("LA")).toBe("US-LA")
    expect(deriveJurisdictionCode("Georgia")).toBe("US-GA")
    expect(deriveJurisdictionCode("Washington")).toBe("US-WA")
    expect(deriveJurisdictionCode("washington")).toBe("US-WA")
    expect(deriveJurisdictionCode("Washington DC")).toBe("US-DC")
    // None of them reads as South Carolina, the one state with rules on file.
    const codes = new Set([...Object.values(words), "US-GA", "US-WA"])
    expect(codes.has("US-SC")).toBe(false)
    // A longer word that merely contains or starts with a code is not one.
    for (const typed of ["ink", "ore", "men", "okay", "hill", "lab", "idea", "Los Angeles", "Arkansas City"]) {
      expect(deriveJurisdictionCode(typed)).toBeNull()
    }
  })

  it("reads every state and DC back from its code, postal code and name, and gives nothing else", () => {
    expect(US_JURISDICTIONS).toHaveLength(51)
    for (const j of US_JURISDICTIONS) {
      for (const typed of [j.code, j.code.toLowerCase(), j.postal, j.postal.toLowerCase(), j.name, j.name.toUpperCase(), ` ${j.name} `]) {
        expect(deriveJurisdictionCode(typed)).toBe(j.code)
      }
    }
    // Every two-letter word: a code only for the 51, and always one of them.
    let codes = 0
    for (let a = 65; a <= 90; a++) {
      for (let b = 65; b <= 90; b++) {
        const code = deriveJurisdictionCode(String.fromCharCode(a, b))
        if (code === null) continue
        expect(isUsJurisdictionCode(code)).toBe(true)
        codes++
      }
    }
    expect(codes).toBe(51)
  })
})

describe("a profile row on its way to the database", () => {
  it("create: carries the code its own state reads as, and null when it has none", () => {
    expect(profileRowForCreate({ seller_id: "sel_1", state_code: "South Carolina" })).toEqual({
      seller_id: "sel_1",
      state_code: "South Carolina",
      jurisdiction_code: "US-SC",
    })
    expect(profileRowForCreate({ seller_id: "sel_1" })).toEqual({ seller_id: "sel_1", jurisdiction_code: null })
    expect(profileRowForCreate({ seller_id: "sel_1", state_code: null })).toEqual({
      seller_id: "sel_1",
      state_code: null,
      jurisdiction_code: null,
    })
    expect(profileRowForCreate({ seller_id: "sel_1", state_code: "Charleston County, SC" })).toEqual({
      seller_id: "sel_1",
      state_code: "Charleston County, SC",
      jurisdiction_code: null,
    })
  })

  it("create: a code the caller passed is dropped, whatever the state says", () => {
    expect(profileRowForCreate({ seller_id: "sel_1", jurisdiction_code: "US-SC" })).toEqual({
      seller_id: "sel_1",
      jurisdiction_code: null,
    })
    expect(profileRowForCreate({ seller_id: "sel_1", state_code: "NC", jurisdiction_code: "US-SC" })).toEqual({
      seller_id: "sel_1",
      state_code: "NC",
      jurisdiction_code: "US-NC",
    })
    expect(profileRowForCreate({ seller_id: "sel_1", state_code: "Ontario", jurisdiction_code: "US-SC" })).toEqual({
      seller_id: "sel_1",
      state_code: "Ontario",
      jurisdiction_code: null,
    })
  })

  it("update: a row that names a state carries its code; the state is passed on exactly as given", () => {
    expect(profileRowForUpdate({ id: "p1", state_code: " s.c. " })).toEqual({
      id: "p1",
      state_code: " s.c. ",
      jurisdiction_code: "US-SC",
    })
    expect(profileRowForUpdate({ id: "p1", state_code: "North Carolina", permit_number: "7" })).toEqual({
      id: "p1",
      permit_number: "7",
      state_code: "North Carolina",
      jurisdiction_code: "US-NC",
    })
  })

  it("update: clearing the state clears the code, and a state that does not read as one nulls it", () => {
    expect(profileRowForUpdate({ id: "p1", state_code: null })).toEqual({ id: "p1", state_code: null, jurisdiction_code: null })
    expect(profileRowForUpdate({ id: "p1", state_code: "" })).toEqual({ id: "p1", state_code: "", jurisdiction_code: null })
    expect(profileRowForUpdate({ id: "p1", state_code: "Puerto Rico" })).toEqual({
      id: "p1",
      state_code: "Puerto Rico",
      jurisdiction_code: null,
    })
  })

  it("update: a row that does not name a state leaves the code out, so the stored one stands", () => {
    const row = profileRowForUpdate({ id: "p1", permit_number: "7" })
    expect(row).toEqual({ id: "p1", permit_number: "7" })
    expect("jurisdiction_code" in row).toBe(false)

    // `undefined` is not a state: both keys go, so neither column is written.
    const unnamed = profileRowForUpdate({ id: "p1", state_code: undefined, permit_number: "7" })
    expect(unnamed).toEqual({ id: "p1", permit_number: "7" })
    expect("state_code" in unnamed).toBe(false)
    expect("jurisdiction_code" in unnamed).toBe(false)
  })

  it("update: a code the caller passed is dropped, with a state and without one", () => {
    const alone = profileRowForUpdate({ id: "p1", jurisdiction_code: "US-SC" })
    expect(alone).toEqual({ id: "p1" })
    expect("jurisdiction_code" in alone).toBe(false)
    expect(profileRowForUpdate({ id: "p1", jurisdiction_code: null })).toEqual({ id: "p1" })
    expect(profileRowForUpdate({ id: "p1", state_code: "NC", jurisdiction_code: "US-SC" })).toEqual({
      id: "p1",
      state_code: "NC",
      jurisdiction_code: "US-NC",
    })
  })

  it("does not change the object it was given", () => {
    const created = { seller_id: "sel_1", state_code: "SC", jurisdiction_code: "US-NC" }
    profileRowForCreate(created)
    expect(created).toEqual({ seller_id: "sel_1", state_code: "SC", jurisdiction_code: "US-NC" })
    const updated = { id: "p1", state_code: "SC", jurisdiction_code: "US-NC" }
    profileRowForUpdate(updated)
    expect(updated).toEqual({ id: "p1", state_code: "SC", jurisdiction_code: "US-NC" })
  })

  it("covers every shape the generated create takes: a row, a list", () => {
    expect(profileCreateInput({ seller_id: "a", state_code: "SC" })).toEqual({ seller_id: "a", state_code: "SC", jurisdiction_code: "US-SC" })
    expect(
      profileCreateInput([
        { seller_id: "a", state_code: "GA" },
        { seller_id: "b", jurisdiction_code: "US-SC" },
      ])
    ).toEqual([
      { seller_id: "a", state_code: "GA", jurisdiction_code: "US-GA" },
      { seller_id: "b", jurisdiction_code: null },
    ])
    expect(profileCreateInput([])).toEqual([])
    expect(profileCreateInput(undefined)).toBeUndefined()
  })

  it("covers every shape the generated update takes: a row, a list, a selector, a list of selectors", () => {
    expect(profileUpdateInput({ id: "p1", state_code: "SC" })).toEqual({ id: "p1", state_code: "SC", jurisdiction_code: "US-SC" })
    expect(
      profileUpdateInput([
        { id: "p1", state_code: null },
        { id: "p2", jurisdiction_code: "US-SC" },
      ])
    ).toEqual([{ id: "p1", state_code: null, jurisdiction_code: null }, { id: "p2" }])

    expect(
      profileUpdateInput({ selector: { seller_id: "sel_1" }, data: { state_code: "nc", jurisdiction_code: "US-SC" } })
    ).toEqual({ selector: { seller_id: "sel_1" }, data: { state_code: "nc", jurisdiction_code: "US-NC" } })
    // The selector is a filter, not a write: a code named there is left to filter by.
    expect(
      profileUpdateInput({ selector: { jurisdiction_code: "US-SC" }, data: { jurisdiction_code: "US-NC", permit_number: "7" } })
    ).toEqual({ selector: { jurisdiction_code: "US-SC" }, data: { permit_number: "7" } })
    expect(
      profileUpdateInput([
        { selector: { id: "p1" }, data: { state_code: "Ontario", jurisdiction_code: "US-SC" } },
        { id: "p2", state_code: "GA" },
      ])
    ).toEqual([
      { selector: { id: "p1" }, data: { state_code: "Ontario", jurisdiction_code: null } },
      { id: "p2", state_code: "GA", jurisdiction_code: "US-GA" },
    ])
    expect(profileUpdateInput([])).toEqual([])
    expect(profileUpdateInput(undefined)).toBeUndefined()
  })
})

describe("planJurisdictionBackfill", () => {
  const row = (id: string, state_code: string | null, jurisdiction_code: string | null = null) => ({
    id,
    seller_id: `sel_${id}`,
    state_code,
    jurisdiction_code,
  })

  it("plans a write for each row whose code is not what its state reads as, and nothing for the rest", () => {
    const plan = planJurisdictionBackfill([
      row("fill", "South Carolina"),
      row("fill_spaced", "  s.c. "),
      row("right", "SC", "US-SC"),
      row("no_state", null),
      row("blank_state", "   "),
      row("county", "Charleston County, SC"),
      row("territory", "Puerto Rico"),
      row("stale", "NC", "US-SC"),
      row("stale_unreadable", "Ontario", "US-SC"),
      row("stale_cleared", null, "US-SC"),
    ])

    expect(plan.scanned).toBe(10)
    expect(plan.changes).toEqual([
      { id: "fill", seller_id: "sel_fill", state_code: "South Carolina", from: null, to: "US-SC" },
      { id: "fill_spaced", seller_id: "sel_fill_spaced", state_code: "  s.c. ", from: null, to: "US-SC" },
      { id: "stale", seller_id: "sel_stale", state_code: "NC", from: "US-SC", to: "US-NC" },
      { id: "stale_unreadable", seller_id: "sel_stale_unreadable", state_code: "Ontario", from: "US-SC", to: null },
      { id: "stale_cleared", seller_id: "sel_stale_cleared", state_code: null, from: "US-SC", to: null },
    ])
    // right, no_state, blank_state, county, territory
    expect(plan.unchanged).toBe(5)
    // Filled in and not a state: listed for a person to look at, whether or not a write is planned.
    expect(plan.unparseable).toEqual([
      { id: "county", seller_id: "sel_county", state_code: "Charleston County, SC" },
      { id: "territory", seller_id: "sel_territory", state_code: "Puerto Rico" },
      { id: "stale_unreadable", seller_id: "sel_stale_unreadable", state_code: "Ontario" },
    ])
  })

  it("plans nothing on its own result", () => {
    const before = [row("a", "South Carolina"), row("b", "NC", "US-SC"), row("c", "Ontario", "US-SC"), row("d", "Guam")]
    const first = planJurisdictionBackfill(before)
    expect(first.changes).toHaveLength(3)

    const after = before.map((r) => {
      const change = first.changes.find((c) => c.id === r.id)
      return change ? { ...r, jurisdiction_code: change.to } : r
    })
    const second = planJurisdictionBackfill(after)
    expect(second.changes).toEqual([])
    expect(second.unchanged).toBe(4)
    // State text is carried through the plan untouched.
    expect(after.map((r) => r.state_code)).toEqual(before.map((r) => r.state_code))
  })

  it("plans nothing for an empty table", () => {
    expect(planJurisdictionBackfill([])).toEqual({ scanned: 0, unchanged: 0, changes: [], unparseable: [] })
  })
})
