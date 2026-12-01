import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import backfillCottageFoodJurisdiction from "../backfill-cottage-food-jurisdiction"
import { COTTAGE_FOOD_MODULE, type JurisdictionBackfillSummary } from "../../modules/cottage-food"

/**
 * The operator's script for `cottage_food_profile.jurisdiction_code` (Plates
 * pilot, Phase 4): what it asks the module service for, and what it prints.
 *
 * The container double is keyed by the constants the script imports and
 * throws on any other key, so a hand-typed registration key fails here
 * instead of resolving to nothing. What the service writes on Postgres is
 * `integration-tests/http/cottage-food-seller-jurisdiction.spec.ts`.
 */
const fill = { id: "p_fill", seller_id: "sel_a", state_code: "South Carolina", from: null, to: "US-SC" as const }
const stale = { id: "p_stale", seller_id: "sel_d", state_code: "NC", from: "US-SC", to: "US-NC" as const }
const county = { id: "p_county", seller_id: "sel_c", state_code: "Charleston County, SC" }

function makeContainer(skipped: JurisdictionBackfillSummary["skipped"] = []) {
  const backfillJurisdictionCodes = jest.fn(async (opts: { apply: boolean }): Promise<JurisdictionBackfillSummary> => ({
    apply: opts.apply,
    scanned: 5,
    unchanged: 3,
    written: opts.apply ? [fill, stale].filter((c) => !skipped.includes(c)) : [],
    would_write: opts.apply ? [] : [fill, stale],
    skipped: opts.apply ? skipped : [],
    unparseable: [county],
  }))
  const logger = {
    info: jest.fn((_m: string) => undefined),
    warn: jest.fn((_m: string) => undefined),
    error: jest.fn((_m: string) => undefined),
  }
  const resolved: string[] = []
  return {
    container: {
      resolve: (key: string) => {
        resolved.push(key)
        if (key === COTTAGE_FOOD_MODULE) return { backfillJurisdictionCodes }
        if (key === ContainerRegistrationKeys.LOGGER) return logger
        throw new Error(`unexpected container key "${key}"`)
      },
    },
    backfillJurisdictionCodes,
    logger,
    resolved,
  }
}

const lines = (mock: jest.Mock) => mock.mock.calls.map((c) => String(c[0]))

describe("backfill-cottage-food-jurisdiction", () => {
  it("is a dry run with no argument, and with `dry-run`", async () => {
    for (const args of [[], ["dry-run"], undefined]) {
      const { container, backfillJurisdictionCodes, logger } = makeContainer()
      await backfillCottageFoodJurisdiction({ container, args } as never)
      expect(backfillJurisdictionCodes).toHaveBeenCalledTimes(1)
      expect(backfillJurisdictionCodes).toHaveBeenCalledWith({ apply: false })
      const info = lines(logger.info)
      expect(info).toEqual([
        `[backfill-cottage-food-jurisdiction] would set profile p_fill (seller sel_a) state_code "South Carolina": null -> US-SC`,
        `[backfill-cottage-food-jurisdiction] would set profile p_stale (seller sel_d) state_code "NC": US-SC -> US-NC`,
        `[backfill-cottage-food-jurisdiction] no code: profile p_county (seller sel_c) state_code "Charleston County, SC" does not read as a US state`,
        "[backfill-cottage-food-jurisdiction] (dry run: nothing written; add `apply` to write) scanned=5 would_set=2 skipped=0 unchanged=3 no_code=1",
      ])
    }
  })

  it("writes only when given `apply`, and says what was set", async () => {
    const { container, backfillJurisdictionCodes, logger } = makeContainer()
    await backfillCottageFoodJurisdiction({ container, args: ["apply"] } as never)
    expect(backfillJurisdictionCodes).toHaveBeenCalledTimes(1)
    expect(backfillJurisdictionCodes).toHaveBeenCalledWith({ apply: true })
    const info = lines(logger.info)
    expect(info[0]).toBe(
      `[backfill-cottage-food-jurisdiction] set profile p_fill (seller sel_a) state_code "South Carolina": null -> US-SC`
    )
    expect(info[info.length - 1]).toBe(
      "[backfill-cottage-food-jurisdiction] scanned=5 set=2 skipped=0 unchanged=3 no_code=1"
    )
    expect(logger.warn).not.toHaveBeenCalled()
  })

  it("reports a row that changed under it as not set, not as set", async () => {
    const { container, logger } = makeContainer([stale])
    await backfillCottageFoodJurisdiction({ container, args: ["apply"] } as never)
    expect(lines(logger.warn)).toEqual([
      `[backfill-cottage-food-jurisdiction] not set, the profile changed after it was read (run again to see what is left): profile p_stale (seller sel_d) state_code "NC": US-SC -> US-NC`,
    ])
    const info = lines(logger.info)
    expect(info.filter((l) => l.includes(" set profile "))).toHaveLength(1)
    expect(info[info.length - 1]).toContain("set=1 skipped=1")
  })

  it.each([[["--apply"]], [["aply"]], [["apply", "dry-run"]], [["apply", "now"]], [[1]]])(
    "refuses %p before the module is resolved or anything is read",
    async (args) => {
      const { container, backfillJurisdictionCodes, logger, resolved } = makeContainer()
      await expect(backfillCottageFoodJurisdiction({ container, args } as never)).rejects.toThrow(
        /backfill-cottage-food-jurisdiction refused/
      )
      expect(backfillJurisdictionCodes).not.toHaveBeenCalled()
      expect(resolved).toEqual([ContainerRegistrationKeys.LOGGER])
      expect(lines(logger.error)[0]).toMatch(/refused/)
    }
  )

  it("prints the seller's text on one line, shortened, whatever it holds", async () => {
    const { container, backfillJurisdictionCodes, logger } = makeContainer()
    backfillJurisdictionCodes.mockResolvedValueOnce({
      apply: false,
      scanned: 2,
      unchanged: 2,
      written: [],
      would_write: [],
      skipped: [],
      unparseable: [
        { id: "p1", seller_id: "sel_1", state_code: `line one\n[backfill-cottage-food-jurisdiction] set profile forged` },
        { id: "p2", seller_id: "sel_2", state_code: "x".repeat(2000) },
      ],
    })
    await backfillCottageFoodJurisdiction({ container, args: [] } as never)
    const info = lines(logger.info)
    for (const line of info) expect(line).not.toMatch(/\n/)
    expect(info[0]).toContain(String.raw`"line one\n[backfill-cottage-food-jurisdiction] set profile forged"`)
    expect(info[1]).toContain(`"${"x".repeat(80)}"`)
    expect(info[1].length).toBeLessThan(250)
  })
})
