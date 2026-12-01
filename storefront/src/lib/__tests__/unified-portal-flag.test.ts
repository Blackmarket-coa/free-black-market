import { readFileSync } from "fs"
import path from "path"

import { afterEach, describe, expect, it, vi } from "vitest"

/**
 * NEXT_PUBLIC_FF_UNIFIED_PORTAL_V1, the storefront twin of the API's
 * FF_UNIFIED_PORTAL_V1 (docs/contracts/unified-portal-v1.md).
 *
 * Next inlines `NEXT_PUBLIC_*` at build time, so a flag the reader uses but
 * the image never receives compiles to `false` for good, silently.
 * `scripts/check-panel-feature-flags.mjs` holds the three lists together in
 * CI; the last case here repeats its three reads for this one flag so the
 * storefront's own suite fails too.
 */
const ENV = "NEXT_PUBLIC_FF_UNIFIED_PORTAL_V1"
const repoRoot = path.join(__dirname, "..", "..", "..", "..")
const read = (file: string) => readFileSync(path.join(repoRoot, file), "utf8")

afterEach(() => {
  delete process.env[ENV]
  vi.resetModules()
})

const readFlag = async () => {
  vi.resetModules()
  const { phase1ModuleFlags } = await import("@/lib/feature-flags")
  return phase1ModuleFlags.unifiedPortal
}

describe("the unifiedPortal flag", () => {
  it("is off when the variable is unset", async () => {
    delete process.env[ENV]
    expect(await readFlag()).toBe(false)
  })

  it("is turned on only by the literal string true", async () => {
    for (const [value, want] of [
      ["", false],
      ["1", false],
      ["TRUE", false],
      ["yes", false],
      ["false", false],
      ["true", true],
    ] as const) {
      process.env[ENV] = value
      expect({ value, on: await readFlag() }).toEqual({ value, on: want })
    }
  })

  it("reaches the image: an empty ARG, its ENV re-export, and the workflow's build-arg", () => {
    const dockerfile = read("storefront/Dockerfile")
    expect(dockerfile).toMatch(new RegExp(`^ARG ${ENV}=$`, "m"))
    expect(dockerfile).toContain(`${ENV}=$${ENV}`)

    const workflow = read(".github/workflows/docker-build.yml")
    const start = workflow.indexOf("args<<SFARGS_EOF")
    const block = workflow.slice(start, workflow.indexOf("echo SFARGS_EOF", start))
    expect(block).toContain(`echo "${ENV}=\${{ vars.${ENV} }}"`)
  })
})
