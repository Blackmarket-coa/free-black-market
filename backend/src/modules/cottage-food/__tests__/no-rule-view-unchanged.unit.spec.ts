import CottageFoodModuleService from "../service"

/**
 * What the service answers when it is given no rule view (FF_PLATES_V1 off,
 * and every caller that passes none: the botanical compliance overview, the
 * vendor-quest substrate), pinned with a fixed clock.
 *
 * Written and run at aaecebf2, before Plates phase 6 touched the service, and
 * left unchanged since: every expected value below is what that commit
 * answered. Phase 6 moves expiry to a date compared in the seller's zone and
 * labels to rule-aware text, but only for a caller that passes a rule view;
 * without one, these must not move. The HTTP twin is
 * `integration-tests/http/cottage-food-jurisdiction-rules.spec.ts` against
 * the goldens captured on Postgres.
 */
type Row = Record<string, unknown>

function serviceWith(profiles: Row[], labels: Row[] = []) {
  const svc = Object.create(CottageFoodModuleService.prototype) as CottageFoodModuleService & Record<string, unknown>
  Object.assign(svc, {
    listCottageFoodProfiles: async (filter: Row = {}) => profiles.filter((p) => p.seller_id === filter.seller_id),
    listCottageFoodSalesEntries: async () => [],
    listCottageFoodLabels: async () => labels,
    retrieveCottageFoodLabel: async (id: string) => labels.find((l) => l.id === id),
    createCottageFoodLabels: async (data: Row) => {
      const row = { id: `label_${labels.length + 1}`, ...data }
      labels.push(row)
      return row
    },
  })
  return svc
}

const profile = (overrides: Row = {}): Row => ({
  id: "prof_1",
  seller_id: "sel_1",
  operation_type: "SHELF_STABLE",
  cap_period_start_month: 1,
  timezone: "America/New_York",
  annual_sales_cap_cents: null,
  daily_meal_cap: null,
  weekly_meal_cap: null,
  permit_number: "SC-1",
  label_business_name: "Lowcountry Pantry",
  label_address: "12 King St",
  label_disclosure_text: "Made at home.",
  jurisdiction_code: "US-SC",
  permit_expires_at: new Date("2026-12-01T00:00:00.000Z"),
  food_handler_expires_at: new Date("2026-11-01T00:00:00.000Z"),
  ...overrides,
})

describe("no rule view: the answers aaecebf2 gave", () => {
  it("expiry: days are floored milliseconds from now to the stored instant, in any zone", async () => {
    const svc = serviceWith([profile()])
    const at = async (iso: string) => {
      const snap = await svc.getComplianceSnapshot("sel_1", new Date(iso))
      return [snap.permit.status, snap.permit.days_until, snap.permit.expires_at, snap.food_handler.status, snap.food_handler.days_until]
    }
    // A date-only 2026-12-01 is stored at UTC midnight. At 8pm in New York on
    // November 30 that midnight has passed, so today's code says expired:
    // the off-by-one phase 6 fixes for callers that pass a rule view.
    expect(await at("2026-12-01T01:00:00.000Z")).toEqual(["expired", -1, "2026-12-01T00:00:00.000Z", "expired", -31])
    expect(await at("2026-11-30T23:59:59.000Z")).toEqual(["expiring_soon", 0, "2026-12-01T00:00:00.000Z", "expired", -30])
    expect(await at("2026-11-29T15:00:00.000Z")).toEqual(["expiring_soon", 1, "2026-12-01T00:00:00.000Z", "expired", -29])
    expect(await at("2026-10-30T12:00:00.000Z")).toEqual(["ok", 31, "2026-12-01T00:00:00.000Z", "expiring_soon", 1])
  })

  it("advisories and meters for a seller in South Carolina are the declared-limit ones, nothing from a rule", async () => {
    const svc = serviceWith([profile({ operation_type: "BOTH", allows_out_of_state: true })])
    const snap = await svc.getComplianceSnapshot("sel_1", new Date("2026-11-29T15:00:00.000Z"))
    expect(snap.advisories).toEqual([
      "Your permit expires in 1 days.",
      "Your food handler certification's recorded expiry date has passed.",
    ])
    expect(Object.keys(snap)).toEqual([
      "has_profile",
      "profile",
      "operation_type",
      "tracks_meals",
      "annual",
      "today",
      "this_week",
      "permit",
      "food_handler",
      "advisories",
    ])
    expect(snap.today.date).toBe("2026-11-29T05:00:00.000Z")
    expect(snap.this_week.week_start).toBe("2026-11-29T05:00:00.000Z")
    expect(snap.annual.period_start).toBe("2026-01-01T05:00:00.000Z")
  })

  it("a label for a seller in South Carolina prints the permit line and the seller's own sentence, as today", async () => {
    const svc = serviceWith([profile()])
    const created = (await svc.createLabelForSeller("sel_1", {
      product_name: "Pecan Pralines",
      ingredients: [{ name: "Sugar" }, { name: "Pecans" }],
      allergens: ["tree_nuts", "milk"],
    })) as Row
    expect(Object.keys(created).sort()).toEqual(
      [
        "id",
        "product_name",
        "ingredients",
        "allergens",
        "seller_id",
        "disclosure_text_snapshot",
        "business_name_snapshot",
        "address_snapshot",
        "permit_number_snapshot",
      ].sort()
    )
    const rendered = await svc.renderLabel(created.id as string)
    expect(Object.keys(rendered)).toEqual(["label", "ingredients", "allergens", "text", "missing"])
    expect(rendered.text).toBe(
      ["Pecan Pralines", "INGREDIENTS: Sugar, Pecans.", "CONTAINS: Tree nuts, Milk.", "Lowcountry Pantry", "12 King St", "Permit #SC-1", "Made at home."].join("\n")
    )
    expect(rendered.missing).toEqual(["net weight"])
  })
})
