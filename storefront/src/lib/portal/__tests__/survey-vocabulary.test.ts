import { readFileSync } from "fs"
import path from "path"

import ts from "typescript"
import { describe, expect, it } from "vitest"

import { BUYER_DESTINATIONS, STALL_ACTIONS } from "../capabilities"
import * as vocabulary from "../survey-vocabulary"

/**
 * The storefront's copy of the portal vocabulary against the backend's
 * canonical lists, read from the backend's source files.
 *
 * The contract (docs/contracts/unified-portal-v1.md §6) plans this check as a
 * spec on the backend that reads the storefront file. That spec does not
 * exist yet, so the same comparison is made from here: a list changed on
 * either side fails this file until the other side matches.
 *
 * The storefront cannot import the backend's files: it is its own workspace
 * and `backend/` is not on its module path. So they are PARSED, with the
 * TypeScript compiler, and the literals in them are read off the syntax
 * tree. Nothing from those files is executed.
 */
const backend = path.join(__dirname, "..", "..", "..", "..", "..", "backend", "src")

/** A backend source file, parsed. A file that cannot be read fails here, by name. */
function parsed(file: string): ts.SourceFile {
  let text: string
  try {
    text = readFileSync(path.join(backend, file), "utf8")
  } catch {
    throw new Error(`the backend's ${file} could not be read from ${backend}`)
  }
  return ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true)
}

/**
 * The value a literal expression writes down: text, a number, a boolean, a
 * list or an object of those. A regular expression reads as its own text; a
 * bare name (a reference to something else) as `undefined`. Anything that
 * would have to be run to know its value is an error.
 */
function written(node: ts.Expression): unknown {
  if (ts.isAsExpression(node) || ts.isSatisfiesExpression(node) || ts.isParenthesizedExpression(node)) {
    return written(node.expression)
  }
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text
  if (ts.isNumericLiteral(node)) return Number(node.text)
  if (ts.isRegularExpressionLiteral(node)) return node.text
  if (node.kind === ts.SyntaxKind.TrueKeyword) return true
  if (node.kind === ts.SyntaxKind.FalseKeyword) return false
  if (node.kind === ts.SyntaxKind.NullKeyword) return null
  if (ts.isIdentifier(node)) return undefined
  if (ts.isArrayLiteralExpression(node)) return node.elements.map(written)
  if (ts.isObjectLiteralExpression(node)) {
    const entries: Array<[string, unknown]> = []
    for (const property of node.properties) {
      if (
        !ts.isPropertyAssignment(property) ||
        !(ts.isIdentifier(property.name) || ts.isStringLiteral(property.name))
      ) {
        throw new Error(`not a plain property: ${property.getText()}`)
      }
      entries.push([property.name.text, written(property.initializer)])
    }
    return Object.fromEntries(entries)
  }
  throw new Error(`not a literal: ${node.getText().slice(0, 60)}`)
}

/** The initializer of the first `const <name> = ...` in a file, at any depth. */
function initializerOf(source: ts.SourceFile, name: string): ts.Expression {
  let found: ts.Expression | undefined
  const visit = (node: ts.Node) => {
    if (found) return
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === name && node.initializer) {
      found = node.initializer
      return
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
  if (!found) throw new Error(`no "const ${name} =" in the backend's ${source.fileName}`)
  return found
}

/** A backend constant's value, as its file writes it. */
const valueOf = <T>(file: string, name: string): T => written(initializerOf(parsed(file), name)) as T

const VOCABULARY = "modules/portal-build/vocabulary.ts"

describe("the storefront's portal vocabulary is the backend's", () => {
  it("can see the backend's files, and says which one when it cannot", () => {
    // Otherwise every case below would fail with a path error rather than a difference.
    expect(parsed(VOCABULARY).statements.length).toBeGreaterThan(10)
    expect(() => parsed("modules/portal-build/no-such-file.ts")).toThrow(/no-such-file\.ts could not be read/)
  })

  it("reads what a file writes and runs none of it", () => {
    const source = ts.createSourceFile(
      "sample.ts",
      'export const LIST = ["a", "b"] as const\nexport const TABLE: Record<string, unknown> = { a: { n: 1, on: true }, "b.c": [OTHER] }\nexport const RUN = compute()',
      ts.ScriptTarget.Latest,
      true
    )
    expect(written(initializerOf(source, "LIST"))).toEqual(["a", "b"])
    expect(written(initializerOf(source, "TABLE"))).toEqual({ a: { n: 1, on: true }, "b.c": [undefined] })
    // A call is not a value written down: it is refused, not made.
    expect(() => written(initializerOf(source, "RUN"))).toThrow(/not a literal/)
    expect(() => initializerOf(source, "MISSING")).toThrow(/no "const MISSING ="/)
  })

  it.each([
    "GOAL_IDS",
    "SELLING_GOAL_IDS",
    "GOAL_LABELS",
    "RESOURCE_LABELS",
    "TIME_IDS",
    "TIME_LABELS",
    "SELLING_WITH_IDS",
    "SELLING_WITH_LABELS",
    "FEATURE_LABELS",
    "CAPABILITY_IDS",
    "CAPABILITIES",
    "CAPABILITY_STATES",
    "AVAILABLE_VIA",
    "UNAVAILABLE_REASONS",
  ] as const)("%s", (name) => {
    expect(vocabulary[name]).toEqual(valueOf(VOCABULARY, name))
  })

  it("RESOURCE_KEYS: the thirteen registration and the playbook assignment accept", () => {
    const keys = valueOf<string[]>("modules/playbook/recommend-from-resources.ts", "RESOURCE_KEYS")
    expect(vocabulary.RESOURCE_KEYS).toEqual(keys)
    expect(keys).toHaveLength(13)
    expect(Object.keys(vocabulary.RESOURCE_LABELS).sort()).toEqual([...keys].sort())
  })

  it("UI_FEATURE_KEYS: the vendor panel's feature keys, in its order", () => {
    const keys = valueOf<string[]>("shared/extension-keys.ts", "UI_FEATURE_KEYS")
    expect(vocabulary.UI_FEATURE_KEYS).toEqual(keys)
    expect(Object.keys(vocabulary.FEATURE_LABELS).sort()).toEqual([...keys].sort())
  })

  it("PLAYBOOK_IDS and their names: the eleven recipes", () => {
    // `PLAYBOOK_IDS` there is the key order of PLAYBOOK_RECIPES.
    const ids = Object.keys(valueOf<Record<string, unknown>>("modules/playbook/recipes/index.ts", "PLAYBOOK_RECIPES"))
    expect(vocabulary.PLAYBOOK_IDS).toEqual(ids)
    expect(ids).toHaveLength(11)

    const names = Object.fromEntries(
      ids.map((id) => {
        // Each recipe file declares one constant, the recipe, named for its id.
        const recipe = valueOf<{ id: string; display_name: string }>(`modules/playbook/recipes/${id}.ts`, id.toUpperCase())
        expect(recipe.id).toBe(id)
        return [id, recipe.display_name]
      })
    )
    expect(vocabulary.PLAYBOOK_LABELS).toEqual(names)

    // And the ids a seller application may carry (the filing's schema): `z.enum([...])`.
    const schema = initializerOf(parsed("api/vendor/register/validators.ts"), "playbookIdEnum")
    if (!ts.isCallExpression(schema)) throw new Error("playbookIdEnum is no longer a call to z.enum")
    expect([...(written(schema.arguments[0]) as string[])].sort()).toEqual([...ids].sort())
  })

  it("PORTAL_REASON_CODES, DISPLAY_NAME_MAX and the contract's name", () => {
    expect(vocabulary.PORTAL_REASON_CODES).toEqual(valueOf("modules/portal-build/explain.ts", "PORTAL_REASON_CODES"))
    expect(vocabulary.DISPLAY_NAME_MAX).toBe(valueOf("modules/portal-build/answers.ts", "DISPLAY_NAME_MAX"))
    expect(vocabulary.PORTAL_CONTRACT).toBe(valueOf("shared/portal-context.ts", "PORTAL_CONTRACT"))
  })

  it("FORBIDDEN_WORDING: the same expression, character for character", () => {
    expect(String(vocabulary.FORBIDDEN_WORDING)).toBe(valueOf(VOCABULARY, "FORBIDDEN_WORDING"))
  })

  it("the buyer build's destinations are `decide`'s", () => {
    expect([...BUYER_DESTINATIONS]).toEqual(valueOf("modules/portal-build/decide.ts", "core"))
  })
})

describe("the vocabulary holds together", () => {
  it("no label prompts a purchase or an upgrade, or mentions XP or levels", () => {
    const labels = [
      ...Object.values(vocabulary.GOAL_LABELS),
      ...Object.values(vocabulary.RESOURCE_LABELS),
      ...Object.values(vocabulary.TIME_LABELS),
      ...Object.values(vocabulary.SELLING_WITH_LABELS),
      ...Object.values(vocabulary.FEATURE_LABELS),
      ...Object.values(vocabulary.PLAYBOOK_LABELS),
      ...Object.values(vocabulary.CAPABILITIES).map((c) => c.label),
    ]
    expect(labels.length).toBeGreaterThan(50)
    expect(labels.filter((label) => vocabulary.FORBIDDEN_WORDING.test(label))).toEqual([])
    // The expression does catch what it is for.
    for (const prompt of ["Upgrade to unlock", "Subscribe", "Level up", "Earn XP", "per month"]) {
      expect(vocabulary.FORBIDDEN_WORDING.test(prompt)).toBe(true)
    }
  })

  it("every capability is free or already owned, and every action belongs to a destination", () => {
    for (const id of vocabulary.CAPABILITY_IDS) {
      const capability = vocabulary.CAPABILITIES[id]
      expect(["free", "owned"]).toContain(capability.acquisition)
      if (capability.kind === "action") {
        expect(capability.of && vocabulary.CAPABILITIES[capability.of].kind).toBe("destination")
      } else {
        expect(capability.of).toBeUndefined()
      }
    }
    expect(Object.keys(vocabulary.CAPABILITIES)).toEqual([...vocabulary.CAPABILITY_IDS])
  })

  it("the resolver's stall actions are the vocabulary's, in its order", () => {
    const actions = vocabulary.CAPABILITY_IDS.filter(
      (id) => vocabulary.CAPABILITIES[id].kind === "action" && vocabulary.CAPABILITIES[id].of === "stall.status"
    )
    expect([...STALL_ACTIONS]).toEqual(actions)
    for (const id of BUYER_DESTINATIONS) expect(vocabulary.CAPABILITIES[id].kind).toBe("destination")
  })

  it("names nothing R1 hides", () => {
    const hidden = /cottage|nursery|farm\.|costing|quest|\bxp\b|node/i
    expect(vocabulary.CAPABILITY_IDS.filter((id) => hidden.test(id))).toEqual([])
  })
})
