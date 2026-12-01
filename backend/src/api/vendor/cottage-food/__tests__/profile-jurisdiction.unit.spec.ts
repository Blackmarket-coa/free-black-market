import { readFileSync } from "node:fs"
import path from "node:path"
import { COTTAGE_FOOD_MODULE } from "../../../../modules/cottage-food"
import { PHASE0_FEATURE_FLAGS } from "../../../../shared/feature-flags"
import { profileForResponse, sanitizeProfileInput } from "../_helpers"
import { GET as getCompliance } from "../compliance/route"
import { GET as getOnboarding, POST as postOnboarding } from "../onboarding/route"
import { GET as getProfile, PATCH as patchProfile, POST as postProfile } from "../profile/route"

/**
 * The vendor routes and `jurisdiction_code` (Plates pilot, Phase 4), handler
 * by handler with the module doubled.
 *
 * Two things are pinned here: a request body cannot name the code, and with
 * `FF_PLATES_V1` off no response carries it. The derivation itself is the
 * module service's (`modules/cottage-food/__tests__/`), and the same routes
 * through the real middleware chain on a migrated database are
 * `integration-tests/http/cottage-food-seller-jurisdiction.spec.ts`.
 *
 * The container double is keyed by the constant the routes import and throws
 * on any other key.
 */
const FLAG = PHASE0_FEATURE_FLAGS.PLATES_V1

type Body = Record<string, unknown>
type TestRes = { statusCode: number; body: Body | undefined; status: (code: number) => TestRes; json: (payload: Body) => TestRes }

const createRes = (): TestRes => {
  const res = { statusCode: 200, body: undefined } as TestRes
  res.status = (code: number) => {
    res.statusCode = code
    return res
  }
  res.json = (payload: Body) => {
    res.body = payload
    return res
  }
  return res
}

/** A stored row, in the order the database answers it. */
const storedRow = (): Body => ({
  id: "prof_1",
  seller_id: "sel_1",
  operation_type: "SHELF_STABLE",
  jurisdiction_label: "Charleston County, SC",
  state_code: "South Carolina",
  jurisdiction_code: "US-SC",
  permit_number: null,
  timezone: "America/New_York",
})

function makeReq(body: Body = {}) {
  let row: Body | null = storedRow()
  const upserts: Array<[string, Body]> = []
  const service = {
    getProfileForSeller: async (_sellerId: string) => row,
    upsertProfileForSeller: async (sellerId: string, patch: Body) => {
      upserts.push([sellerId, patch])
    },
    getComplianceSnapshot: async (_sellerId: string) => ({ has_profile: row !== null, profile: row, advisories: [] }),
  }
  const req = {
    body,
    params: {},
    query: {},
    _seller_id: "sel_1",
    _sellerContextResolved: true,
    scope: {
      resolve: (key: string) => {
        if (key === COTTAGE_FOOD_MODULE) return service
        throw new Error(`unexpected container key "${key}"`)
      },
    },
  }
  return {
    req: req as never,
    upserts,
    noProfile: () => {
      row = null
    },
  }
}

afterEach(() => {
  delete process.env[FLAG]
})

describe("a request body cannot set jurisdiction_code", () => {
  it("is not on any of the helper's field lists; state_code is", () => {
    const source = readFileSync(path.join(__dirname, "../_helpers.ts"), "utf8")
    const lists = [...source.matchAll(/const ([A-Z_]+_FIELDS) = \[([\s\S]*?)\] as const/g)]
    // Phase 6 adds two lists read only with FF_PLATES_V1 on; the code is on neither.
    expect(lists.map((m) => m[1])).toEqual([
      "TEXT_FIELDS",
      "DATE_FIELDS",
      "BOOLEAN_FIELDS",
      "PLATES_TEXT_FIELDS",
      "PLATES_BOOLEAN_FIELDS",
      "NULLABLE_NUMBER_FIELDS",
    ])
    const fields = lists.flatMap((m) => [...m[2].matchAll(/"([a-z_]+)"/g)].map((f) => f[1]))
    expect(fields).toContain("state_code")
    expect(fields).not.toContain("jurisdiction_code")
  })

  it("sanitizeProfileInput drops it, alone and beside a state, whatever it holds", () => {
    expect(sanitizeProfileInput({ jurisdiction_code: "US-SC" })).toEqual({})
    expect(sanitizeProfileInput({ jurisdiction_code: null })).toEqual({})
    expect(sanitizeProfileInput({ state_code: "NC", jurisdiction_code: "US-SC" })).toEqual({ state_code: "NC" })
    expect(sanitizeProfileInput({ state_code: null, jurisdiction_code: "US-SC" })).toEqual({ state_code: null })
    for (const patch of [
      sanitizeProfileInput({ jurisdiction_code: "US-SC" }),
      sanitizeProfileInput({ state_code: "NC", jurisdiction_code: { $ne: null } }),
    ]) {
      expect("jurisdiction_code" in patch).toBe(false)
    }
  })

  it("keeps the seller's state text as typed: trimmed at the ends, never normalised", () => {
    expect(sanitizeProfileInput({ state_code: "  south  carolina " })).toEqual({ state_code: "south  carolina" })
    expect(sanitizeProfileInput({ state_code: "s.c." })).toEqual({ state_code: "s.c." })
    expect(sanitizeProfileInput({ state_code: "Charleston County, SC" })).toEqual({ state_code: "Charleston County, SC" })
    // Blank and null both clear it; anything that is not text is not a state and is dropped.
    expect(sanitizeProfileInput({ state_code: "   " })).toEqual({ state_code: null })
    expect(sanitizeProfileInput({ state_code: null })).toEqual({ state_code: null })
    expect(sanitizeProfileInput({ state_code: 45 })).toEqual({})
    expect(sanitizeProfileInput({ state_code: ["SC"] })).toEqual({})
  })

  it.each([
    ["POST /vendor/cottage-food/profile", postProfile, 200],
    ["PATCH /vendor/cottage-food/profile", patchProfile, 200],
    ["POST /vendor/cottage-food/onboarding", postOnboarding, 201],
  ] as const)("%s hands the service the state and never the code", async (_name, handler, status) => {
    const { req, upserts } = makeReq({ state_code: " NC ", jurisdiction_code: "US-SC", permit_number: "7" })
    const res = createRes()
    await handler(req, res as never)
    expect(res.statusCode).toBe(status)
    expect(upserts).toEqual([["sel_1", { state_code: "NC", permit_number: "7" }]])

    const alone = makeReq({ jurisdiction_code: "US-SC" })
    await handler(alone.req, createRes() as never)
    expect(alone.upserts).toEqual([["sel_1", {}]])
  })
})

describe("what a vendor response carries", () => {
  const keysWithoutCode = Object.keys(storedRow()).filter((key) => key !== "jurisdiction_code")

  it("profileForResponse: flag off leaves the code out and everything else as it was, in order", () => {
    const row = storedRow()
    const shown = profileForResponse(row) as Body
    expect(Object.keys(shown)).toEqual(keysWithoutCode)
    expect(JSON.stringify(shown)).toBe(
      `{"id":"prof_1","seller_id":"sel_1","operation_type":"SHELF_STABLE","jurisdiction_label":"Charleston County, SC","state_code":"South Carolina","permit_number":null,"timezone":"America/New_York"}`
    )
    // The stored row is not what was changed.
    expect(row).toEqual(storedRow())
    expect(profileForResponse(null)).toBeNull()
    expect(profileForResponse(undefined)).toBeNull()

    // A row from before the column, and one whose state did not read as a state.
    expect(profileForResponse({ id: "p", state_code: "SC" })).toEqual({ id: "p", state_code: "SC" })
    expect(profileForResponse({ id: "p", state_code: "Guam", jurisdiction_code: null })).toEqual({ id: "p", state_code: "Guam" })
  })

  it("profileForResponse: only the literal `true` shows the code, and then the row goes as stored", () => {
    for (const value of ["1", "TRUE", "yes", "", "false"]) {
      process.env[FLAG] = value
      expect("jurisdiction_code" in (profileForResponse(storedRow()) as Body)).toBe(false)
    }
    process.env[FLAG] = "true"
    const row = storedRow()
    expect(profileForResponse(row)).toBe(row)
    expect(profileForResponse({ id: "p", state_code: "Guam", jurisdiction_code: null })).toEqual({
      id: "p",
      state_code: "Guam",
      jurisdiction_code: null,
    })
    expect(profileForResponse(null)).toBeNull()
  })

  const handlers = [
    ["GET /vendor/cottage-food/profile", getProfile, 200],
    ["POST /vendor/cottage-food/profile", postProfile, 200],
    ["PATCH /vendor/cottage-food/profile", patchProfile, 200],
    ["GET /vendor/cottage-food/onboarding", getOnboarding, 200],
    ["POST /vendor/cottage-food/onboarding", postOnboarding, 201],
    ["GET /vendor/cottage-food/compliance", getCompliance, 200],
  ] as const

  it.each(handlers)("%s: flag off, the profile in the answer has no jurisdiction_code", async (_name, handler, status) => {
    const { req } = makeReq({ state_code: "South Carolina" })
    const res = createRes()
    await handler(req, res as never)
    expect(res.statusCode).toBe(status)
    const profile = res.body?.profile as Body
    expect(Object.keys(profile)).toEqual(keysWithoutCode)
    expect(JSON.stringify(res.body)).not.toContain("jurisdiction_code")
    expect(profile.state_code).toBe("South Carolina")
  })

  it.each(handlers)("%s: flag on, the profile is the stored row", async (_name, handler, status) => {
    process.env[FLAG] = "true"
    const { req } = makeReq({ state_code: "South Carolina" })
    const res = createRes()
    await handler(req, res as never)
    expect(res.statusCode).toBe(status)
    expect(res.body?.profile).toEqual(storedRow())
  })

  // Phase 6: with the flag on, the profile and onboarding answers add the
  // seller's state as FBM reads it (none here: no profile) and, for the
  // profile, the statement on file for it. With it off they are as before.
  const NO_STATE = { jurisdiction: { code: null, name: null, coverage: "not_covered" } }
  it.each([
    ["GET /vendor/cottage-food/profile", getProfile, { profile: null }, { profile: null, ...NO_STATE, statement: null }],
    [
      "GET /vendor/cottage-food/onboarding",
      getOnboarding,
      { needs_setup: true, profile: null, checklist: [] },
      { needs_setup: true, profile: null, checklist: [], ...NO_STATE },
    ],
    [
      "GET /vendor/cottage-food/compliance",
      getCompliance,
      { has_profile: false, profile: null, advisories: [] },
      { has_profile: false, profile: null, advisories: [] },
    ],
  ] as const)("%s: a seller with no profile is answered as before with the flag off, and with Phase 6's keys on", async (_name, handler, off, on) => {
    for (const [flag, answer] of [["", off], ["true", on]] as const) {
      process.env[FLAG] = flag
      const { req, noProfile } = makeReq()
      noProfile()
      const res = createRes()
      await handler(req, res as never)
      expect(res.statusCode).toBe(200)
      expect(res.body).toEqual(answer)
      expect(Object.keys(res.body ?? {})).toEqual(Object.keys(answer))
    }
  })

  it("the compliance answer keeps its keys in place around the profile", async () => {
    const { req } = makeReq()
    const res = createRes()
    await getCompliance(req, res as never)
    expect(Object.keys(res.body ?? {})).toEqual(["has_profile", "profile", "advisories"])
  })
})
