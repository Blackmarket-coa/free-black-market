import * as fs from "fs"
import * as path from "path"
import type { MedusaNextFunction, MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { PHASE0_FEATURE_FLAGS, featureFlagState } from "../feature-flags"
import { requireFeatureFlagMiddleware } from "../runtime-module-gates"

/**
 * The unified member portal's routes (docs/contracts/unified-portal-v1.md)
 * stay dark until an operator sets FF_UNIFIED_PORTAL_V1. The routes do not
 * exist yet (plan phases B2 and B3); what the contract promises the storefront
 * is the gate's answer when the flag is off, pinned here.
 */
describe("FF_UNIFIED_PORTAL_V1", () => {
  const ENV = PHASE0_FEATURE_FLAGS.UNIFIED_PORTAL_V1

  afterEach(() => {
    delete process.env[ENV]
  })

  it("is registered under the documented env name", () => {
    expect(ENV).toBe("FF_UNIFIED_PORTAL_V1")
  })

  it("defaults off and only the literal string true enables it", () => {
    expect(featureFlagState.isEnabled("UNIFIED_PORTAL_V1")).toBe(false)
    expect(featureFlagState.snapshot().UNIFIED_PORTAL_V1).toBe(false)

    for (const v of ["1", "TRUE", "yes", "", "on"]) {
      process.env[ENV] = v
      expect(featureFlagState.isEnabled("UNIFIED_PORTAL_V1")).toBe(false)
    }

    process.env[ENV] = "true"
    expect(featureFlagState.isEnabled("UNIFIED_PORTAL_V1")).toBe(true)
  })

  it("off, the gate answers 404 feature_disabled naming the env var and never calls next", async () => {
    const json = jest.fn()
    const status = jest.fn(() => ({ json }))
    const next = jest.fn() as unknown as MedusaNextFunction
    await requireFeatureFlagMiddleware("UNIFIED_PORTAL_V1")(
      {} as MedusaRequest,
      { status } as unknown as MedusaResponse,
      next
    )
    expect(status).toHaveBeenCalledWith(404)
    expect(json).toHaveBeenCalledWith({
      type: "feature_disabled",
      message: "Feature flag FF_UNIFIED_PORTAL_V1 is disabled",
    })
    expect(next).not.toHaveBeenCalled()
  })

  it("on, the gate calls next and answers nothing", async () => {
    process.env[ENV] = "true"
    const status = jest.fn()
    const next = jest.fn() as unknown as MedusaNextFunction
    await requireFeatureFlagMiddleware("UNIFIED_PORTAL_V1")(
      {} as MedusaRequest,
      { status } as unknown as MedusaResponse,
      next
    )
    expect(next).toHaveBeenCalledTimes(1)
    expect(status).not.toHaveBeenCalled()
  })

  it("is documented, commented out and off, in .env.template", () => {
    const template = fs.readFileSync(path.join(__dirname, "..", "..", "..", ".env.template"), "utf8")
    expect(template).toMatch(/^# FF_UNIFIED_PORTAL_V1=false$/m)
    // Never shipped switched on.
    expect(template).not.toMatch(/^FF_UNIFIED_PORTAL_V1=/m)
  })
})
