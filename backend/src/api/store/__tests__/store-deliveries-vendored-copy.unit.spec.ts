import fs from "fs"
import path from "path"
import ts from "typescript"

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
 * file under `src/` names it anywhere outside a comment: an import of any
 * form, a `require`, or a `{ resolve: … }` entry kept in `src/` and spread
 * into the config (each of which got past an earlier, narrower pattern in
 * review). It is a text check, not a proof: a name built at run time would
 * get past it.
 *
 * Loading the copy would do more than add its routes: its
 * `handle-delivery-workflow` has the same step list as FBM's, and Medusa
 * replaces a workflow's handlers silently when the definition is identical,
 * so its unrefused `create-order` step would take the refusing one's place
 * (by reading, in review).
 *
 * When the vendored copy is deleted, delete this spec with it: its first
 * test reads the copy.
 */

const BACKEND = path.resolve(__dirname, "..", "..", "..", "..")
const SRC = path.join(BACKEND, "src")
const NAMES_IT = /restaurant-marketplace/

/** The file's tokens with comments and whitespace left out. */
function codeWithoutComments(text: string): string {
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, true, ts.LanguageVariant.Standard, text)
  const tokens: string[] = []
  for (let kind = scanner.scan(); kind !== ts.SyntaxKind.EndOfFileToken; kind = scanner.scan()) {
    tokens.push(scanner.getTokenText())
  }
  return tokens.join(" ")
}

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

  it("no runtime file under src/ names it outside a comment", () => {
    const files = runtimeFiles(SRC)
    expect(files.length).toBeGreaterThan(100)
    const naming = files
      .filter((f) => {
        const text = fs.readFileSync(f, "utf8")
        return NAMES_IT.test(text) && NAMES_IT.test(codeWithoutComments(text))
      })
      .map((f) => path.relative(BACKEND, f))
    expect(naming).toEqual([])
  })

  it("the comment-stripping it relies on keeps code and drops comments", () => {
    const sample = [
      "// @bmc/restaurant-marketplace in a line comment",
      "/* and in a block: restaurant-marketplace */",
      'import "@bmc/restaurant-marketplace/side-effect"',
      "const a = require(`@bmc/restaurant-marketplace`)",
      'export const plugin = { resolve: "@bmc/restaurant-marketplace" }',
    ]
    expect(NAMES_IT.test(codeWithoutComments(sample.slice(0, 2).join("\n")))).toBe(false)
    for (const line of sample.slice(2)) expect(NAMES_IT.test(codeWithoutComments(line))).toBe(true)
  })
})
