import * as fs from "fs"
import * as path from "path"
import { PLAYBOOK_RECIPES } from "../../modules/playbook/recipes"
import { LEGACY_VENDOR_TYPE_TO_PLAYBOOK } from "../../modules/playbook/features"
import { UI_FEATURE_KEYS, effectiveFeatureKeysForSeller } from "../extension-keys"

/**
 * `effectiveFeatureKeysForSeller`: the tools a store's vendor panel turns on,
 * as the unified portal's context reports them
 * (docs/contracts/unified-portal-v1.md §3, `store.feature_keys`). It must say
 * what the panel shows, so the panel's own resolution is read from its source
 * and held to the backend's.
 *
 * `PORTAL_PARITY_VENDOR_PANEL` points the parity checks at another checkout's
 * vendor-panel directory, so the panel of the branch these commits are picked
 * onto can be checked before the pick.
 */
const PANEL_ROOT = process.env.PORTAL_PARITY_VENDOR_PANEL ?? path.join(__dirname, "..", "..", "..", "..", "vendor-panel")
const PANEL_PROVIDER = path.join(PANEL_ROOT, "src/providers/playbook-provider/playbook-context.tsx")
const PANEL_USERS = path.join(PANEL_ROOT, "src/hooks/api/users.tsx")

const defaultsOf = (playbook: keyof typeof PLAYBOOK_RECIPES) =>
  UI_FEATURE_KEYS.filter((k) => PLAYBOOK_RECIPES[playbook].default_features[k])

describe("effectiveFeatureKeysForSeller", () => {
  it("with no stored array, gives the assigned playbook's defaults", () => {
    expect(effectiveFeatureKeysForSeller({ enabled_extensions: null, vendor_type: "general" }, "harvest")).toEqual(defaultsOf("harvest"))
    expect(effectiveFeatureKeysForSeller(null, "service")).toEqual(defaultsOf("service"))
  })

  it("with no stored array and no assignment, gives the vendor_type's playbook defaults", () => {
    expect(effectiveFeatureKeysForSeller({ enabled_extensions: null, vendor_type: "garden" })).toEqual(defaultsOf("harvest"))
    expect(effectiveFeatureKeysForSeller({ enabled_extensions: null, vendor_type: "producer" }, null)).toEqual(defaultsOf("cycle"))
    // An application that names no vendor_type is stored as "general": Stall.
    expect(effectiveFeatureKeysForSeller({ enabled_extensions: null, vendor_type: "general" })).toEqual([
      "hasProducts",
      "hasInventory",
      "hasSupport",
    ])
    expect(effectiveFeatureKeysForSeller(null)).toEqual(defaultsOf("stall"))
    expect(effectiveFeatureKeysForSeller(undefined)).toEqual(defaultsOf("stall"))
  })

  it("an assignment that names no playbook is no assignment", () => {
    expect(effectiveFeatureKeysForSeller({ enabled_extensions: null, vendor_type: "garden" }, "default")).toEqual(defaultsOf("harvest"))
    expect(effectiveFeatureKeysForSeller({ enabled_extensions: null, vendor_type: "garden" }, "empire")).toEqual(defaultsOf("harvest"))
  })

  it("an array of only plugin slugs turns every feature off, whatever the assignment", () => {
    expect(effectiveFeatureKeysForSeller({ enabled_extensions: ["sales-analytics", "seo-pack"], vendor_type: "garden" }, "harvest")).toEqual([])
  })

  it("an empty array is the vendor's own everything-off, not a reset to defaults", () => {
    expect(effectiveFeatureKeysForSeller({ enabled_extensions: [], vendor_type: "garden" }, "harvest")).toEqual([])
  })

  it("a stored array decides alone: its feature keys, in the panel's order, slugs and junk ignored", () => {
    expect(
      effectiveFeatureKeysForSeller(
        { enabled_extensions: ["hasShows", "plugin-x", "hasProducts", 7, null, "hasMenu", "hasProducts"], vendor_type: "garden" },
        "harvest"
      )
    ).toEqual(["hasProducts", "hasMenu", "hasShows"])
  })

  it("approval's union for several roles comes back as written", () => {
    const union = ["hasProducts", "hasSeasons", "hasHarvests", "hasPlots", "hasFarm"]
    expect(effectiveFeatureKeysForSeller({ enabled_extensions: union, vendor_type: "general" }, "harvest")).toEqual(union)
  })

  describe("parity with the vendor panel's PlaybookProvider", () => {
    const source = fs.readFileSync(PANEL_PROVIDER, "utf8")
    // The two shapes the provider has had. Both are recognised exactly; a
    // third fails both and this file must be brought up to date.
    const READS_ASSIGNMENT =
      /usePlaybookAssignment\(/.test(source) &&
      /function resolvePlaybookFromSeller\(seller: any, assigned\?: unknown\): Playbook \{[\s\S]*?if \(isAssignablePlaybook\(assigned\)\) \{\s*return assigned\s*\}\s*const direct = seller\?\.playbook/.test(source) &&
      /resolvePlaybookFromSeller\(seller, assigned\)/.test(source)
    const VENDOR_TYPE_ONLY =
      !/usePlaybookAssignment\(/.test(source) &&
      /function resolvePlaybookFromSeller\(seller: any\): Playbook \{[\s\S]*?const direct = seller\?\.playbook[\s\S]*?const legacy = seller\?\.vendor_type/.test(source)

    it("the panel's per-playbook defaults are the recipes' defaults", () => {
      const block = source.slice(source.indexOf("export function getFeaturesByPlaybook"))
      const entries = [...block.matchAll(/^\s{4}(\w+): \{\s*\.\.\.EMPTY_FEATURES,([^}]*)\}/gm)]
      const panel = Object.fromEntries(
        entries.map(([, name, body]) => [name, [...body.matchAll(/(has\w+): true/g)].map((m) => m[1]).sort()])
      )
      for (const id of Object.keys(PLAYBOOK_RECIPES) as Array<keyof typeof PLAYBOOK_RECIPES>) {
        expect([id, panel[id]]).toEqual([id, [...defaultsOf(id)].sort()])
      }
    })

    it("the panel's legacy vendor_type map is the backend's, except logistics, which the panel lacks", () => {
      const block = source.slice(source.indexOf("const LEGACY_VENDOR_TYPE_MAP"), source.indexOf("const VALID_PLAYBOOKS"))
      const panel = Object.fromEntries([...block.matchAll(/^\s+(\w+): "(\w+)",/gm)].map(([, k, v]) => [k, v]))
      const backend = { ...LEGACY_VENDOR_TYPE_TO_PLAYBOOK }
      delete (backend as Record<string, string>).logistics
      expect(panel).toEqual(backend)
    })

    it("a stored array wins outright and only known keys count, as buildFeaturesFromExtensions does", () => {
      expect(source).toMatch(/if \(enabledExtensions\) \{\s*return buildFeaturesFromExtensions\(enabledExtensions\)/)
      expect(source).toMatch(/if \(key in features\) \{/)
    })

    it("the panel never gets a playbook from /vendor/sellers/me, so seller.playbook never decides", () => {
      const users = fs.readFileSync(PANEL_USERS, "utf8")
      const fields = users.match(/"\/vendor\/sellers\/me",\s*\{[\s\S]*?fields:\s*"([^"]+)"/)?.[1]
      expect(fields).toBeDefined()
      expect(fields?.split(",")).not.toContain("playbook")
      expect(fields?.split(",")).toEqual(expect.arrayContaining(["vendor_type", "enabled_extensions"]))
    })

    it("the panel resolves its playbook in one of the two known ways, and the backend matches the newer", () => {
      expect({ READS_ASSIGNMENT, VENDOR_TYPE_ONLY }).not.toEqual({ READS_ASSIGNMENT: false, VENDOR_TYPE_ONLY: false })
      if (READS_ASSIGNMENT) {
        // The panel the commits are picked onto (SD-151 (4), bcae2b23): the
        // assignment first, which is what the backend does.
        expect(effectiveFeatureKeysForSeller({ enabled_extensions: null, vendor_type: "general" }, "harvest")).toEqual(defaultsOf("harvest"))
      } else {
        // An older panel (this branch's base): vendor_type only. The backend
        // agrees with it exactly when no assignment is passed, and follows
        // the newer panel when one is.
        expect(effectiveFeatureKeysForSeller({ enabled_extensions: null, vendor_type: "mutual_aid" })).toEqual(defaultsOf("grove"))
        expect(effectiveFeatureKeysForSeller({ enabled_extensions: null, vendor_type: "mutual_aid" }, "hub")).toEqual(defaultsOf("hub"))
      }
    })
  })
})
