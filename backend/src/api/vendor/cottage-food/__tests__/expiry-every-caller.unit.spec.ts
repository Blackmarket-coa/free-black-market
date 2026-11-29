import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { BOTANICAL_MODULE } from "../../../../modules/botanical"
import { COTTAGE_FOOD_MODULE } from "../../../../modules/cottage-food"
import CottageFoodModuleService from "../../../../modules/cottage-food/service"
import { buildSubstrate } from "../../../../modules/vendor-quest/substrate/build"
import { PHASE0_FEATURE_FLAGS } from "../../../../shared/feature-flags"
import { GET as getBotanicalOverview } from "../../botanical/compliance/overview/route"
import { GET as getCompliance } from "../compliance/route"

/**
 * One expiry count for every caller of `getComplianceSnapshot` (Plates pilot,
 * Phase 6, after review).
 *
 * Three callers read a seller's permit and food-handler expiry: the vendor
 * compliance route (the cottage-food dashboard), the botanical compliance
 * overview (its advisories), and the vendor-quest substrate (which copies
 * `status` and `days_until` into the exportable quest packet, so that it
 * "can never disagree" with the dashboard). With FF_PLATES_V1 on all three
 * count calendar days in the seller's timezone; with it off all three count
 * as they did at aaecebf2. The review measured the substrate at `expired, -1`
 * while the dashboard said `expiring_soon, 0` when only the dashboard asked.
 *
 * The same profile, through each caller's real code, at instants on both
 * sides of the boundaries, with the clock frozen (only `Date` is faked).
 */
const FLAG = PHASE0_FEATURE_FLAGS.PLATES_V1
type Row = Record<string, any>

const PROFILE: Row = {
  id: "prof_1",
  seller_id: "sel_1",
  operation_type: "SHELF_STABLE",
  state_code: "South Carolina",
  jurisdiction_code: null,
  cap_period_start_month: 1,
  timezone: "America/New_York",
  annual_sales_cap_cents: null,
  daily_meal_cap: null,
  weekly_meal_cap: null,
  // What the routes store for date-only "2026-12-01" and "2026-11-30".
  permit_expires_at: new Date("2026-12-01T00:00:00.000Z"),
  food_handler_expires_at: new Date("2026-11-30T00:00:00.000Z"),
}

function cottageFood() {
  const svc = Object.create(CottageFoodModuleService.prototype) as CottageFoodModuleService & Row
  Object.assign(svc, {
    listCottageFoodProfiles: async (filter: Row = {}) => (filter.seller_id === "sel_1" ? [PROFILE] : []),
    listCottageFoodSalesEntries: async () => [],
    listCottageFoodLabels: async () => [],
  })
  return svc
}

function scope() {
  const svc = cottageFood()
  return {
    resolve: (key: string) => {
      if (key === COTTAGE_FOOD_MODULE) return svc
      if (key === BOTANICAL_MODULE) {
        return { listActivePathwaysForMaker: async () => [], listPhLogsForMaker: async () => [], listGerminationLogsForMaker: async () => [] }
      }
      if (key === ContainerRegistrationKeys.QUERY) return { graph: async () => ({ data: [] }) }
      throw new Error(`module ${key} not registered`)
    },
  }
}

const createRes = () => {
  const res = { statusCode: 200, body: undefined as Row | undefined } as Row
  res.status = (code: number) => ((res.statusCode = code), res)
  res.json = (payload: Row) => ((res.body = payload), res)
  return res
}
const request = () => ({ body: {}, params: {}, query: {}, _seller_id: "sel_1", _sellerContextResolved: true, scope: scope() }) as never

/** What each caller says about the two dates at the frozen instant. */
async function everyCaller() {
  const dashboard = createRes()
  await getCompliance(request(), dashboard as never)
  const botanical = createRes()
  await getBotanicalOverview(request(), botanical as never)
  const substrate = await buildSubstrate("sel_1", scope() as never)
  const pick = (view: Row) => [view.status, view.days_until, view.expires_at]
  return {
    dashboard: { permit: pick(dashboard.body!.permit), food_handler: pick(dashboard.body!.food_handler), advisories: dashboard.body!.advisories },
    botanical: { advisories: botanical.body!.cottage_food.advisories },
    substrate: { permit: pick(substrate.permits!.permit), food_handler: pick(substrate.permits!.food_handler) },
  }
}

const freeze = (iso: string) =>
  jest.useFakeTimers({
    now: new Date(iso),
    doNotFake: [
      "hrtime",
      "nextTick",
      "performance",
      "queueMicrotask",
      "requestAnimationFrame",
      "cancelAnimationFrame",
      "requestIdleCallback",
      "cancelIdleCallback",
      "setImmediate",
      "clearImmediate",
      "setInterval",
      "clearInterval",
      "setTimeout",
      "clearTimeout",
    ],
  })

afterEach(() => {
  jest.useRealTimers()
  delete process.env[FLAG]
})

const PERMIT_AT = "2026-12-01T00:00:00.000Z"
const HANDLER_AT = "2026-11-30T00:00:00.000Z"

describe("every caller counts expiry the same way", () => {
  it.each([
    // 2026-11-30 20:00 EST: the evening before the permit's date, the food handler's date itself.
    [
      "2026-12-01T01:00:00.000Z",
      { permit: ["expiring_soon", 1, PERMIT_AT], food_handler: ["expiring_soon", 0, HANDLER_AT] },
      { permit: ["expired", -1, PERMIT_AT], food_handler: ["expired", -2, HANDLER_AT] },
      ["Your permit expires in 1 days.", "Your food handler certification expires in 0 days."],
      ["Your permit's recorded expiry date has passed.", "Your food handler certification's recorded expiry date has passed."],
    ],
    // 2026-12-01 23:59:59 EST: the permit's date, the day after the food handler's.
    [
      "2026-12-02T04:59:59.000Z",
      { permit: ["expiring_soon", 0, PERMIT_AT], food_handler: ["expired", -1, HANDLER_AT] },
      { permit: ["expired", -2, PERMIT_AT], food_handler: ["expired", -3, HANDLER_AT] },
      ["Your permit expires in 0 days.", "Your food handler certification's recorded expiry date has passed."],
      ["Your permit's recorded expiry date has passed.", "Your food handler certification's recorded expiry date has passed."],
    ],
    // 2026-11-29 10:00 EST: two and one calendar days left.
    [
      "2026-11-29T15:00:00.000Z",
      { permit: ["expiring_soon", 2, PERMIT_AT], food_handler: ["expiring_soon", 1, HANDLER_AT] },
      { permit: ["expiring_soon", 1, PERMIT_AT], food_handler: ["expiring_soon", 0, HANDLER_AT] },
      ["Your permit expires in 2 days.", "Your food handler certification expires in 1 days."],
      ["Your permit expires in 1 days.", "Your food handler certification expires in 0 days."],
    ],
  ])("at %s: flag on, all three count calendar days in the seller's zone; flag off, all three count as at aaecebf2", async (iso, on, off, onAdvisories, offAdvisories) => {
    freeze(iso)
    for (const [flag, expected, advisories] of [
      ["true", on, onAdvisories],
      ["", off, offAdvisories],
    ] as const) {
      process.env[FLAG] = flag
      const seen = await everyCaller()
      expect(seen.dashboard.permit).toEqual(expected.permit)
      expect(seen.dashboard.food_handler).toEqual(expected.food_handler)
      expect(seen.substrate.permit).toEqual(expected.permit)
      expect(seen.substrate.food_handler).toEqual(expected.food_handler)
      expect(seen.dashboard.advisories).toEqual(advisories)
      expect(seen.botanical.advisories).toEqual(advisories)
    }
  })
})
