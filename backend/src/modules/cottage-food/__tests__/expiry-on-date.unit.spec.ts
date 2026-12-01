import CottageFoodModuleService from "../service"
import { calendarDateInZone, calendarDaysBetween, expiryDateOf, knownTimeZone } from "../utils/time"
import { notCovered } from "./sc-rule-view"

/**
 * Expiry read as a date, in the seller's timezone (Plates pilot, Phase 6;
 * docs/PLATES_SC_PILOT_PLAN.md §1.10). Applies when a caller asks for
 * `expiryAsDate`, which every caller does with FF_PLATES_V1 on (any state,
 * covered or not): `expiry-every-caller.unit.spec.ts` pins the three. Without
 * it the old arithmetic stands, pinned in `no-rule-view-unchanged.unit.spec.ts`.
 *
 * The bug it fixes: a date-only "2026-12-01" is stored at UTC midnight, and
 * the old reading floored the milliseconds between that instant and now, so
 * at 8pm in New York on November 30 the permit read "expired", and on the
 * morning of November 29 it read 1 day left instead of 2.
 */
type Row = Record<string, unknown>

function snapshotAt(profile: Row, iso: string) {
  const svc = Object.create(CottageFoodModuleService.prototype) as CottageFoodModuleService & Record<string, unknown>
  Object.assign(svc, {
    listCottageFoodProfiles: async () => [profile],
    listCottageFoodSalesEntries: async () => [],
    listCottageFoodLabels: async () => [],
  })
  return svc.getComplianceSnapshot("sel_1", new Date(iso), notCovered(), { expiryAsDate: true })
}

const profile = (timezone: string, permit: string, overrides: Row = {}): Row => ({
  id: "prof_1",
  seller_id: "sel_1",
  operation_type: "SHELF_STABLE",
  cap_period_start_month: 1,
  timezone,
  permit_expires_at: new Date(permit),
  food_handler_expires_at: null,
  ...overrides,
})

/** [status, days_until, expires_on] for the permit at `iso`. */
async function permitAt(timezone: string, permit: string, iso: string) {
  const snap = await snapshotAt(profile(timezone, permit), iso)
  return [snap.permit.status, snap.permit.days_until, snap.permit.expires_on]
}

const DEC_1 = "2026-12-01T00:00:00.000Z" // what the routes store for "2026-12-01"

describe("a date-only expiry, compared with today in the seller's timezone", () => {
  it("New York, both sides of midnight before and after the date", async () => {
    const NY = "America/New_York"
    // 2026-11-30 23:59:59 EST: one day left.
    expect(await permitAt(NY, DEC_1, "2026-12-01T04:59:59.999Z")).toEqual(["expiring_soon", 1, "2026-12-01"])
    // 2026-12-01 00:00:00 EST: the day itself, 0 days left, not expired.
    expect(await permitAt(NY, DEC_1, "2026-12-01T05:00:00.000Z")).toEqual(["expiring_soon", 0, "2026-12-01"])
    // 2026-12-01 23:59:59 EST: still the day itself.
    expect(await permitAt(NY, DEC_1, "2026-12-02T04:59:59.999Z")).toEqual(["expiring_soon", 0, "2026-12-01"])
    // 2026-12-02 00:00:00 EST: expired.
    expect(await permitAt(NY, DEC_1, "2026-12-02T05:00:00.000Z")).toEqual(["expired", -1, "2026-12-01"])
  })

  it("the evening before is not expired, and the morning two days before reads two days (the old reading said expired and 1)", async () => {
    const NY = "America/New_York"
    expect(await permitAt(NY, DEC_1, "2026-12-01T01:00:00.000Z")).toEqual(["expiring_soon", 1, "2026-12-01"])
    expect(await permitAt(NY, DEC_1, "2026-11-29T15:00:00.000Z")).toEqual(["expiring_soon", 2, "2026-12-01"])
    expect(await permitAt(NY, DEC_1, "2026-11-01T12:00:00.000Z")).toEqual(["expiring_soon", 30, "2026-12-01"])
    expect(await permitAt(NY, DEC_1, "2026-10-31T12:00:00.000Z")).toEqual(["ok", 31, "2026-12-01"])
  })

  it("Los Angeles reads its own midnight, eight hours after UTC's", async () => {
    const LA = "America/Los_Angeles"
    expect(await permitAt(LA, DEC_1, "2026-12-02T07:59:59.000Z")).toEqual(["expiring_soon", 0, "2026-12-01"])
    expect(await permitAt(LA, DEC_1, "2026-12-02T08:00:00.000Z")).toEqual(["expired", -1, "2026-12-01"])
    // A seller east of UTC: Tokyo's December 2 starts at 15:00 UTC on December 1.
    expect(await permitAt("Asia/Tokyo", DEC_1, "2026-12-01T14:59:59.000Z")).toEqual(["expiring_soon", 0, "2026-12-01"])
    expect(await permitAt("Asia/Tokyo", DEC_1, "2026-12-01T15:00:00.000Z")).toEqual(["expired", -1, "2026-12-01"])
  })

  it("across the autumn DST change (New York, 2026-11-01, 2am EDT to 1am EST)", async () => {
    const NY = "America/New_York"
    const NOV_1 = "2026-11-01T00:00:00.000Z"
    // Oct 31 23:59:59 EDT (UTC-4).
    expect(await permitAt(NY, NOV_1, "2026-11-01T03:59:59.000Z")).toEqual(["expiring_soon", 1, "2026-11-01"])
    expect(await permitAt(NY, NOV_1, "2026-11-01T04:00:00.000Z")).toEqual(["expiring_soon", 0, "2026-11-01"])
    // The day is 25 hours long: Nov 1 23:59:59 EST is 04:59:59 UTC on Nov 2.
    expect(await permitAt(NY, NOV_1, "2026-11-02T04:59:59.000Z")).toEqual(["expiring_soon", 0, "2026-11-01"])
    expect(await permitAt(NY, NOV_1, "2026-11-02T05:00:00.000Z")).toEqual(["expired", -1, "2026-11-01"])
  })

  it("across the spring DST change (New York, 2026-03-08, 2am EST to 3am EDT)", async () => {
    const NY = "America/New_York"
    const MAR_8 = "2026-03-08T00:00:00.000Z"
    expect(await permitAt(NY, MAR_8, "2026-03-08T04:59:59.000Z")).toEqual(["expiring_soon", 1, "2026-03-08"])
    expect(await permitAt(NY, MAR_8, "2026-03-08T05:00:00.000Z")).toEqual(["expiring_soon", 0, "2026-03-08"])
    // The day is 23 hours long: Mar 8 23:59:59 EDT is 03:59:59 UTC on Mar 9.
    expect(await permitAt(NY, MAR_8, "2026-03-09T03:59:59.000Z")).toEqual(["expiring_soon", 0, "2026-03-08"])
    expect(await permitAt(NY, MAR_8, "2026-03-09T04:00:00.000Z")).toEqual(["expired", -1, "2026-03-08"])
  })

  it("a stored instant that is not a UTC midnight is the date it falls on in the seller's zone", async () => {
    // Sent as "2026-12-01T09:00:00+09:00" by a Tokyo seller: 2026-12-01 there, 2026-11-30 in UTC.
    expect(await permitAt("Asia/Tokyo", "2026-12-01T00:00:00.000+09:00", "2026-12-01T10:00:00.000Z")).toEqual(["expiring_soon", 0, "2026-12-01"])
    expect(expiryDateOf(new Date("2026-11-30T15:00:00.000Z"), "Asia/Tokyo")).toBe("2026-12-01")
    expect(expiryDateOf(new Date("2026-11-30T15:00:00.000Z"), "UTC")).toBe("2026-11-30")
  })

  it("a timezone Intl cannot read is UTC, never a 500; a blank one is the model's default", async () => {
    for (const zone of ["Mars/Olympus", "Eastern", "not a zone"]) {
      expect(await permitAt(zone, DEC_1, "2026-12-01T23:59:59.000Z")).toEqual(["expiring_soon", 0, "2026-12-01"])
      expect(await permitAt(zone, DEC_1, "2026-12-02T00:00:00.000Z")).toEqual(["expired", -1, "2026-12-01"])
      expect(() => calendarDateInZone(new Date(), zone)).not.toThrow()
    }
    // A blank stored zone reads as America/New_York, as the meters read it.
    expect(await permitAt("", DEC_1, "2026-12-02T04:59:59.000Z")).toEqual(["expiring_soon", 0, "2026-12-01"])
  })

  it("an unset or unreadable date is unset, with the same keys", async () => {
    const snap = await snapshotAt(profile("America/New_York", "not a date", { food_handler_expires_at: null }), "2026-12-01T12:00:00.000Z")
    expect(snap.permit).toEqual({ status: "unset", expires_at: null, days_until: null, expires_on: null })
    expect(snap.food_handler).toEqual({ status: "unset", expires_at: null, days_until: null, expires_on: null })
  })
})

describe("the helpers", () => {
  it("knownTimeZone reads what Intl reads and nothing else, without throwing", () => {
    expect(knownTimeZone("America/New_York")).toBe("America/New_York")
    expect(knownTimeZone(" America/Chicago ")).toBe("America/Chicago")
    expect(knownTimeZone("UTC")).toBe("UTC")
    for (const bad of ["", "   ", "Eastern", "Mars/Olympus", null, undefined, 5, {}]) expect(knownTimeZone(bad)).toBeNull()
  })

  it("calendarDaysBetween counts calendar days, whatever the hours", () => {
    expect(calendarDaysBetween("2026-11-30", "2026-12-01")).toBe(1)
    expect(calendarDaysBetween("2026-12-01", "2026-12-01")).toBe(0)
    expect(calendarDaysBetween("2026-12-02", "2026-12-01")).toBe(-1)
    expect(calendarDaysBetween("2026-03-07", "2026-03-09")).toBe(2)
    expect(calendarDaysBetween("2026-12-31", "2027-01-01")).toBe(1)
  })
})
