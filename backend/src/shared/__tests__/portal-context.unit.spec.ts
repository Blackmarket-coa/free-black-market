import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { LinkedStore } from "../linked-store"

/**
 * `buildPortalContext` (docs/contracts/unified-portal-v1.md §3) for every link
 * kind, with SD-144's two functions stood in: which kind a login's link is,
 * and as which member it acts, are theirs to decide and are measured on
 * Postgres against `/vendor/sellers/me`
 * (integration-tests/http/store-portal-context.spec.ts). What is pinned here is
 * what the context projects for each kind, and that it projects nothing else.
 */
const linked = { current: { kind: "none" } as LinkedStore }
const address = { current: "ada@example.com" as string | null }
const calls: { linkedStore: unknown[]; loginAddress: unknown[] } = { linkedStore: [], loginAddress: [] }

jest.mock("../linked-store", () => {
  const actual = jest.requireActual("../linked-store")
  return {
    ...actual,
    resolveLinkedStore: jest.fn(async (...args: unknown[]) => {
      calls.linkedStore.push(args)
      return linked.current
    }),
  }
})
jest.mock("../seller-actor", () => {
  const actual = jest.requireActual("../seller-actor")
  return {
    ...actual,
    loginAddressOf: jest.fn(async (...args: unknown[]) => {
      calls.loginAddress.push(args)
      return address.current
    }),
  }
})

import { LINK_NEEDS_SUPPORT } from "../linked-store"
import { buildPortalContext } from "../portal-context"
import { PLAYBOOK_MODULE } from "../../modules/playbook"
import { REQUEST_MODULE } from "../../modules/request"
import { SELLER_EXTENSION_MODULE } from "../../modules/seller-extension"
import { PORTAL_BUILD_MODULE } from "../../modules/portal-build"

type Fixture = {
  storeStatus?: string
  role?: string
  recipe?: string
  metadata?: { enabled_extensions?: unknown; vendor_type?: string | null } | null
  requests?: Array<{ type: string; status: string; created_at: Date | string }>
  build?: { draft_revision: number; applied_version: number | null } | null
  applied?: { created_at: Date } | null
}

function scopeFor(f: Fixture) {
  const resolved: string[] = []
  const requestFilters: unknown[] = []
  const sql: Array<[string, unknown[]]> = []
  const scope = {
    resolve(key: string) {
      resolved.push(key)
      switch (key) {
        case ContainerRegistrationKeys.PG_CONNECTION:
          return {
            raw: async (query: string, params: unknown[] = []) => {
              sql.push([query.replace(/\s+/g, " ").trim(), params])
              if (/FROM seller WHERE id = \?/.test(query)) return { rows: f.storeStatus ? [{ store_status: f.storeStatus }] : [] }
              if (/FROM member WHERE id = \?/.test(query)) return { rows: f.role ? [{ role: f.role }] : [] }
              throw new Error(`unexpected SQL in spec: ${query}`)
            },
          }
        case PLAYBOOK_MODULE:
          return { listPlaybookAssignments: async () => (f.recipe ? [{ recipe_id: f.recipe }] : []) }
        case SELLER_EXTENSION_MODULE:
          return { listSellerMetadata: async () => (f.metadata ? [f.metadata] : []) }
        case REQUEST_MODULE:
          return {
            listRequests: async (filters: unknown, config: unknown) => {
              requestFilters.push({ filters, config })
              return f.requests ?? []
            },
          }
        case PORTAL_BUILD_MODULE:
          return { retrieveForCustomer: async () => ({ build: f.build ?? null, applied: f.applied ?? null }) }
        default:
          throw new Error(`unexpected container key in spec: ${key}`)
      }
    },
  }
  return { scope: scope as never, resolved, requestFilters, sql }
}

const LOGIN = {
  id: "authid_ada",
  app_metadata: { customer_id: "cus_ada", seller_id: "sel_x" },
  provider_identity_ids: ["provid_ada_email"],
}
const SELLER = { id: "sel_x", name: "Ada's Garden", handle: "adas-garden" }

const contextFor = async (f: Fixture = {}) => {
  const { scope, resolved, requestFilters, sql } = scopeFor(f)
  const context = await buildPortalContext(scope, { customerId: "cus_ada", login: LOGIN })
  return { context, resolved, requestFilters, sql }
}

beforeEach(() => {
  linked.current = { kind: "none" }
  address.current = "ada@example.com"
  calls.linkedStore = []
  calls.loginAddress = []
})

describe("buildPortalContext", () => {
  it("asks SD-144's functions about the live identity it is given, not the token", async () => {
    await contextFor()
    expect(calls.linkedStore).toEqual([[expect.anything(), LOGIN.app_metadata, LOGIN.id]])
    expect(calls.loginAddress).toEqual([[expect.anything(), LOGIN.id]])
  })

  it("a shopper with no store link: none, no application, revision 0", async () => {
    const { context } = await contextFor()
    expect(context).toEqual({
      contract: "unified-portal-v1",
      login: { email: "ada@example.com" },
      store: { link: "none" },
      application: null,
      build: { draft_revision: 0, applied_version: null, applied_at: null },
    })
  })

  it("a login with no email-and-password identity has a null email", async () => {
    address.current = null
    expect((await contextFor()).context.login).toEqual({ email: null })
  })

  it("a live store: name, handle, status, the acting member's role, the assigned playbook and the panel's tools", async () => {
    linked.current = { kind: "live", seller: SELLER, memberId: "mem_ada" }
    const { context, sql } = await contextFor({
      storeStatus: "ACTIVE",
      role: "admin",
      recipe: "harvest",
      metadata: { enabled_extensions: null, vendor_type: "general" },
    })
    expect(context.store).toEqual({
      link: "live",
      name: "Ada's Garden",
      handle: "adas-garden",
      store_status: "ACTIVE",
      role: "admin",
      playbook: "harvest",
      // No stored array: the assigned playbook's tools, as the vendor panel
      // resolves them (effectiveFeatureKeysForSeller), not vendor_type
      // general's (Stall's).
      feature_keys: ["hasProducts", "hasSeasons", "hasVolunteers", "hasDonations", "hasSubscriptions", "hasSupport", "hasHarvests", "hasPlots", "hasFarm"],
    })
    // The status of that store, and the role of the member the login acts as
    // (as SD-144 resolved it), not the owner's or the first member's.
    expect(sql).toEqual([
      ["SELECT store_status FROM seller WHERE id = ? AND deleted_at IS NULL", ["sel_x"]],
      ["SELECT role FROM member WHERE id = ? AND deleted_at IS NULL", ["mem_ada"]],
    ])
  })

  it("a live store with several roles reports the union approval wrote", async () => {
    linked.current = { kind: "live", seller: SELLER, memberId: "mem_ada" }
    const { context } = await contextFor({
      storeStatus: "SUSPENDED",
      role: "owner",
      recipe: "kitchen",
      metadata: { enabled_extensions: ["hasProducts", "hasMenu", "plugin-x"], vendor_type: "general" },
    })
    expect(context.store).toMatchObject({ store_status: "SUSPENDED", role: "owner", playbook: "kitchen", feature_keys: ["hasProducts", "hasMenu"] })
  })

  it("a live store with no assignment has a null playbook; an unknown status or role falls to the least: INACTIVE, member", async () => {
    linked.current = { kind: "live", seller: SELLER, memberId: "mem_ada" }
    const { context } = await contextFor({ storeStatus: "WEIRD", role: "god", recipe: "not-a-playbook", metadata: { vendor_type: "garden" } })
    // A recipe that names no playbook is no assignment: the vendor_type's tools.
    expect(context.store).toMatchObject({
      store_status: "INACTIVE",
      role: "member",
      playbook: null,
      feature_keys: ["hasProducts", "hasSeasons", "hasVolunteers", "hasDonations", "hasSubscriptions", "hasSupport", "hasHarvests", "hasPlots", "hasFarm"],
    })
    const { context: none } = await contextFor({ storeStatus: "ACTIVE", role: "owner", metadata: { vendor_type: "producer" } })
    expect(none.store).toMatchObject({ playbook: null, feature_keys: ["hasProducts", "hasInventory", "hasSeasons", "hasSubscriptions", "hasSupport", "hasHarvests", "hasFarm"] })
  })

  it.each([
    ["removed", { kind: "removed", seller: SELLER, actor: "mem_old" } as LinkedStore],
    ["closed", { kind: "closed", actor: "sel_gone" } as LinkedStore],
  ])("a %s link says only that", async (kind, link) => {
    linked.current = link
    const { context, resolved } = await contextFor({ storeStatus: "ACTIVE", role: "owner", recipe: "stall" })
    expect(context.store).toEqual({ link: kind })
    // Nothing about that store is read.
    expect(resolved).not.toContain(PLAYBOOK_MODULE)
    expect(resolved).not.toContain(SELLER_EXTENSION_MODULE)
  })

  it("an unmatched link carries the support message, verbatim, and nothing about the store", async () => {
    linked.current = { kind: "unmatched", seller: SELLER, actor: "sel_x" }
    const { context } = await contextFor()
    expect(context.store).toEqual({ link: "unmatched", message: LINK_NEEDS_SUPPORT })
  })

  it("the application is the newest seller-type request of this login, status and time only", async () => {
    const { context, requestFilters } = await contextFor({
      requests: [
        { type: "order_claim", status: "pending", created_at: new Date("2026-11-22T00:00:00Z") },
        { type: "seller", status: "rejected", created_at: new Date("2026-11-21T10:00:00Z") },
        { type: "seller", status: "pending", created_at: new Date("2026-11-20T10:00:00Z") },
      ],
    })
    // Filed under the auth identity (FBM's registration) or a provider
    // identity (Mercur's POST /vendor/sellers): both are this login's.
    expect(requestFilters).toEqual([
      { filters: { submitter_id: ["authid_ada", "provid_ada_email"] }, config: { order: { created_at: "DESC" } } },
    ])
    expect(context.application).toEqual({ status: "rejected", submitted_at: "2026-11-21T10:00:00.000Z" })
  })

  it("the legacy seller_creation type counts as a seller application", async () => {
    const { context } = await contextFor({
      requests: [{ type: "seller_creation", status: "pending", created_at: "2026-11-20T10:00:00.000Z" }],
    })
    expect(context.application).toEqual({ status: "pending", submitted_at: "2026-11-20T10:00:00.000Z" })
  })

  it("the build summary: revision, applied version and when it was applied", async () => {
    const { context } = await contextFor({
      build: { draft_revision: 4, applied_version: 2 },
      applied: { created_at: new Date("2026-11-22T09:00:00Z") },
    })
    expect(context.build).toEqual({ draft_revision: 4, applied_version: 2, applied_at: "2026-11-22T09:00:00.000Z" })
  })

  it("projects exactly the contract's keys, and no id of anything, for every link kind", async () => {
    const kinds: LinkedStore[] = [
      { kind: "none" },
      { kind: "live", seller: SELLER, memberId: "mem_ada" },
      { kind: "removed", seller: SELLER, actor: "mem_old" },
      { kind: "unmatched", seller: SELLER, actor: "sel_x" },
      { kind: "closed", actor: "sel_gone" },
    ]
    const STORE_KEYS: Record<string, string[]> = {
      none: ["link"],
      live: ["feature_keys", "handle", "link", "name", "playbook", "role", "store_status"],
      removed: ["link"],
      unmatched: ["link", "message"],
      closed: ["link"],
    }
    for (const kind of kinds) {
      linked.current = kind
      const { context } = await contextFor({
        storeStatus: "ACTIVE",
        role: "owner",
        recipe: "stall",
        metadata: { enabled_extensions: null, vendor_type: "general" },
        requests: [{ type: "seller", status: "pending", created_at: new Date("2026-11-20T00:00:00Z") }],
        build: { draft_revision: 1, applied_version: 1 },
        applied: { created_at: new Date("2026-11-21T00:00:00Z") },
      })
      expect(Object.keys(context).sort()).toEqual(["application", "build", "contract", "login", "store"])
      expect(Object.keys(context.login)).toEqual(["email"])
      expect(Object.keys(context.store).sort()).toEqual(STORE_KEYS[kind.kind])
      expect(Object.keys(context.application ?? {}).sort()).toEqual(["status", "submitted_at"])
      expect(Object.keys(context.build).sort()).toEqual(["applied_at", "applied_version", "draft_revision"])
      expect(JSON.stringify(context)).not.toMatch(/\b(sel|mem|cus|authid|req|pbld|pbv)_/)
    }
  })
})
