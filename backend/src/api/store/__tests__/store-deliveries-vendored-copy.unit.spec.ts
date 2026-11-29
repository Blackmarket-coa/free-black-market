import fs from "fs"
import path from "path"

/**
 * SD-148 tripwire: `backend/restaurant-marketplace/` (and its yalc copy under
 * `backend/.yalc/`) is a vendored copy of the restaurant plugin FBM's delivery
 * code came from. It is a `file:` dependency (`@bmc/restaurant-marketplace` in
 * package.json) that the Dockerfile copies into the image, and it still holds
 * the original `POST /store/deliveries` (no ownership check, no refusal) and a
 * `create-order` step with no refusal. Medusa loads a plugin's routes,
 * workflows and subscribers only when `medusa-config.ts` lists it under
 * `plugins`, so today none of it runs.
 *
 * This fails if `medusa-config.ts` names the package anywhere, or a runtime
 * file under `src/` imports or requires it. It is a text check, not a proof:
 * a path built at run time would get past it.
 */

const BACKEND = path.resolve(__dirname, "..", "..", "..", "..")
const SRC = path.join(BACKEND, "src")
const IMPORTS_IT = /(?:from\s+|require\(\s*|import\(\s*)["'][^"']*restaurant-marketplace/

function runtimeFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      if (entry.name === "__tests__" || entry.name === "node_modules") continue
      out.push(...runtimeFiles(full))
    } else if (/\.(ts|tsx|js|mjs|cjs)$/.test(entry.name) && !/\.(spec|test)\.[jt]sx?$/.test(entry.name)) {
      out.push(full)
    }
  }
  return out
}

describe("the vendored restaurant-marketplace copy is not loaded (SD-148)", () => {
  it("the copy is there, with the original unrefused route: what this tripwire is for", () => {
    const route = path.join(BACKEND, "restaurant-marketplace", "src", "api", "store", "deliveries", "route.ts")
    expect(fs.readFileSync(route, "utf8")).toContain("handleDeliveryWorkflow(req.scope).run(")
  })

  it("medusa-config.ts does not name it, so Medusa loads none of its routes, workflows or subscribers", () => {
    expect(fs.readFileSync(path.join(BACKEND, "medusa-config.ts"), "utf8")).not.toMatch(/restaurant-marketplace/)
  })

  it("no runtime file under src/ imports or requires it", () => {
    const files = runtimeFiles(SRC)
    expect(files.length).toBeGreaterThan(100)
    const importing = files.filter((f) => IMPORTS_IT.test(fs.readFileSync(f, "utf8"))).map((f) => path.relative(BACKEND, f))
    expect(importing).toEqual([])
  })
})
