import { readdirSync, readFileSync } from "node:fs"
import { createRequire } from "node:module"
import path from "node:path"
import { pathToFileURL } from "node:url"
import type { ReactElement } from "react"
import ts from "typescript"
import { beforeAll, describe, expect, it } from "vitest"
import { Toaster } from "@medusajs/ui"
import * as storefrontSonner from "sonner"
import { toast } from "../toast"

/**
 * The storefront's toasts reach the Toaster the layout mounts.
 *
 * Two copies of sonner are installed: the storefront's own (2.0.7) and the
 * one `@medusajs/ui` depends on (1.7.4). Each keeps its own list of toasts,
 * and a Toaster draws only its own copy's. The layout mounts `@medusajs/ui`'s
 * `<Toaster>` (app/layout.tsx), so a toast sent through the storefront's
 * sonner was drawn by nothing: every toast this helper sent was lost
 * (measured in a browser in review, the bug report form's error toast).
 *
 * The copy the layout's Toaster draws is found by what it renders, not
 * assumed: `@medusajs/ui`'s Toaster renders sonner's, and the copy whose
 * `Toaster` that is holds the list. Then each toast sent here has to be in
 * that list, and in no other.
 *
 * What it cannot see is whether the toast is drawn: that is a browser's to
 * say. So the two things that decide it here are pinned as they are, the
 * layout's mount of the Toaster, exactly, and how long and where each toast
 * asks to be shown.
 */

type SonnerToast = { jsx?: ReactElement<Record<string, unknown>>; duration?: number; position?: string }
type SonnerModule = { Toaster: unknown; toast: { getHistory: () => SonnerToast[] } }

const SRC = path.resolve(__dirname, "../../..")

let layoutSonner: SonnerModule

beforeAll(async () => {
  // As the layout writes it, with no props it reads.
  const rendered = (Toaster as unknown as (props: object) => ReactElement)({})
  const require = createRequire(import.meta.url)
  // The sonner `@medusajs/ui` resolves, loaded both ways it can be.
  const sonnerCjs = createRequire(require.resolve("@medusajs/ui")).resolve("sonner")
  const sonnerDir = path.dirname(path.dirname(sonnerCjs))
  const { exports } = JSON.parse(readFileSync(path.join(sonnerDir, "package.json"), "utf8"))
  const candidates: SonnerModule[] = [
    storefrontSonner as unknown as SonnerModule,
    await import(pathToFileURL(path.join(sonnerDir, exports["."].import)).href),
    require(sonnerCjs),
  ]
  const drawnBy = candidates.filter((sonner) => sonner.Toaster === rendered.type)
  expect(drawnBy).toHaveLength(1)
  layoutSonner = drawnBy[0]
})

describe("toast", () => {
  it("is mounted once, and it is @medusajs/ui's Toaster", () => {
    const layout = readFileSync(path.join(SRC, "app/layout.tsx"), "utf8")
    expect(layout).toMatch(/import \{[^}]*\bToaster\b[^}]*\} from "@medusajs\/ui"/)
    // Written exactly so: no prop that hides what it draws (visibleToasts,
    // say).
    expect(layout).toMatch(/^\s*<Toaster position="top-right" \/>\s*$/m)
    // And not behind a condition, on one line or several: nothing between the
    // element and the component's returned tree is an expression.
    const source = ts.createSourceFile("layout.tsx", layout, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX)
    const toasters: ts.Node[] = []
    const find = (node: ts.Node) => {
      if (ts.isJsxSelfClosingElement(node) && node.tagName.getText(source) === "Toaster") toasters.push(node)
      ts.forEachChild(node, find)
    }
    find(source)
    expect(toasters).toHaveLength(1)
    const conditional: string[] = []
    for (let node = toasters[0].parent; node && !ts.isReturnStatement(node); node = node.parent) {
      if (ts.isJsxExpression(node) || ts.isConditionalExpression(node) || ts.isBinaryExpression(node)) {
        conditional.push(ts.SyntaxKind[node.kind])
      }
    }
    expect(conditional).toEqual([])

    const mounts: string[] = []
    const walk = (dir: string) => {
      // The entry says what it is, so no path is checked and then read.
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const name = entry.name
        const file = path.join(dir, name)
        if (entry.isDirectory()) {
          if (name !== "__tests__") walk(file)
        } else if (/\.tsx$/.test(name) && !/\.(test|spec|stories)\.tsx$/.test(name)) {
          const count = readFileSync(file, "utf8").match(/<Toaster\b/g)?.length ?? 0
          for (let i = 0; i < count; i++) mounts.push(path.relative(SRC, file))
        }
      }
    }
    walk(SRC)
    expect(mounts).toEqual([path.join("app", "layout.tsx")])
  })

  it.each([
    ["info", "Country changed", undefined],
    ["success", "Pledge recorded", undefined],
    // Eight seconds, written out: a test that read the constant would follow
    // it anywhere.
    ["error", "Bug report failed", 8000],
  ] as const)("%s reaches the layout's Toaster, with its title and description, and nothing else", (variant, title, duration) => {
    const description = `Said under "${title}".`
    const drawn = layoutSonner.toast.getHistory().length
    const elsewhere = storefrontSonner.toast.getHistory().length

    toast[variant]({ title, description })

    const history = layoutSonner.toast.getHistory()
    expect(history).toHaveLength(drawn + 1)
    const sent = history[history.length - 1]
    expect(sent.jsx?.props).toMatchObject({ title, description, variant })
    // How long: errors 8 seconds, the others the Toaster's default. Where:
    // the Toaster's own position, never one of the toast's.
    expect(sent.duration).toBe(duration)
    expect(sent.position).toBeUndefined()
    // Not also sent to the storefront's own copy: no second list to draw it from.
    if (storefrontSonner.toast !== layoutSonner.toast) {
      expect(storefrontSonner.toast.getHistory()).toHaveLength(elsewhere)
    }
  })
})
