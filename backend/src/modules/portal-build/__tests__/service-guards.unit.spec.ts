import { MedusaError } from "@medusajs/framework/utils"
import PortalBuildModuleService from "../service"
import { PORTAL_BUILD_MODULE } from "../index"
import {
  CUSTOMER_DATA_REGISTRY,
  DELETE_ENTITIES,
  EXPORT_ENTITIES,
  registryEntry,
} from "../../../lib/customer-data-registry"

/**
 * The service's refusals that need no database: bad input is refused before
 * any query, and the generated writes that would bypass the draft's revision
 * or a version's immutability are refused outright. What needs Postgres
 * (the compare-and-set, the unique indexes, the apply transaction) is in
 * integration-tests/http/portal-build-module.spec.ts.
 */
describe("portal build service, without a database", () => {
  // No baseRepository: any path that reached the database would throw a
  // TypeError, not the MedusaError each case expects.
  const service = new PortalBuildModuleService({} as never)

  const expectRefusal = async (call: () => Promise<unknown>, type: string) => {
    let caught: unknown
    try {
      await call()
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(MedusaError)
    expect((caught as MedusaError).type).toBe(type)
    return caught as MedusaError
  }

  it("registers under portalBuild", () => {
    expect(PORTAL_BUILD_MODULE).toBe("portalBuild")
  })

  it.each([
    ["a seller id", "sel_01ABC"],
    ["a member id", "mem_01ABC"],
    ["an empty string", ""],
    ["nothing", undefined],
  ])("gives no build to %s", async (_label, id) => {
    await expectRefusal(() => service.retrieveForCustomer(id as string), MedusaError.Types.INVALID_DATA)
    await expectRefusal(() => service.saveDraft(id as string, { base_revision: 0, answers: {} }), MedusaError.Types.INVALID_DATA)
    await expectRefusal(
      () => service.applyDraft(id as string, { revision: 1, preview_digest: "a".repeat(64), idempotency_key: "k".repeat(16) }),
      MedusaError.Types.INVALID_DATA
    )
  })

  it.each([[-1], [1.5], [Number.NaN], ["1"], [undefined]])("refuses base_revision %p", async (base) => {
    await expectRefusal(
      () => service.saveDraft("cus_01ABC", { base_revision: base as number, answers: {} }),
      MedusaError.Types.INVALID_DATA
    )
  })

  it("refuses answers the schema refuses, before any write", async () => {
    await expectRefusal(
      () => service.saveDraft("cus_01ABC", { base_revision: 0, answers: { goals: { main: "get_rich" } } }),
      MedusaError.Types.INVALID_DATA
    )
  })

  it.each([
    ["revision 0", { revision: 0, preview_digest: "a".repeat(64), idempotency_key: "k".repeat(16) }],
    ["an uppercase digest", { revision: 1, preview_digest: "A".repeat(64), idempotency_key: "k".repeat(16) }],
    ["a short digest", { revision: 1, preview_digest: "a".repeat(63), idempotency_key: "k".repeat(16) }],
    ["a 15-character key", { revision: 1, preview_digest: "a".repeat(64), idempotency_key: "k".repeat(15) }],
    ["a 129-character key", { revision: 1, preview_digest: "a".repeat(64), idempotency_key: "k".repeat(129) }],
    ["a key with a space", { revision: 1, preview_digest: "a".repeat(64), idempotency_key: "key with spaces1" }],
  ])("refuses an apply with %s", async (_label, input) => {
    await expectRefusal(() => service.applyDraft("cus_01ABC", input), MedusaError.Types.INVALID_DATA)
  })

  it.each([
    "createPortalBuilds",
    "updatePortalBuilds",
    "softDeletePortalBuilds",
    "restorePortalBuilds",
    "deletePortalBuilds",
    "createPortalBuildVersions",
    "updatePortalBuildVersions",
    "softDeletePortalBuildVersions",
    "restorePortalBuildVersions",
    "deletePortalBuildVersions",
  ])("refuses the generated %s", async (method) => {
    const fn = (service as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>)[method]
    await expectRefusal(() => fn({ id: "pbv_1" }), MedusaError.Types.NOT_ALLOWED)
  })
})

describe("portal build service, when the database fails", () => {
  // MikroORM writes every bound value into a failed query's message, so a
  // driver error from a draft write quotes the member's answers. The service
  // must not let that message out, because Medusa logs it.
  const secret = "Jordan Rivers of 14B Elm"
  const driverError = Object.assign(
    new Error(`INSERT INTO "portal_build" (...) VALUES (CAST(E'{"display_name":"${secret}"}' AS jsonb)) - something broke`),
    { code: "XX000" }
  )
  const failingWith = (error: unknown) =>
    new PortalBuildModuleService({
      baseRepository: {
        transaction: async (task: (manager: unknown) => Promise<unknown>) =>
          task({
            execute: async () => {
              throw error
            },
          }),
      },
    } as never)

  const rejectionOf = async (call: Promise<unknown>) => {
    try {
      await call
    } catch (error) {
      return error as MedusaError
    }
    throw new Error("expected a rejection")
  }

  it("a failed draft write leaves without its message, keeping the Postgres code", async () => {
    const error = await rejectionOf(
      failingWith(driverError).saveDraft("cus_01ABC", { base_revision: 0, answers: { display_name: secret } })
    )
    expect(error).toBeInstanceOf(MedusaError)
    expect(error.type).toBe(MedusaError.Types.DB_ERROR)
    expect(error.message).toBe("portal-build: saveDraft failed in the database (XX000).")
    expect(error.message).not.toContain(secret)
  })

  it("a failed apply leaves without its message too", async () => {
    const error = await rejectionOf(
      failingWith(driverError).applyDraft("cus_01ABC", {
        revision: 1,
        preview_digest: "a".repeat(64),
        idempotency_key: "k".repeat(16),
      })
    )
    expect(error.type).toBe(MedusaError.Types.DB_ERROR)
    expect(error.message).toBe("portal-build: applyDraft failed in the database (XX000).")
  })

  it("passes Medusa's own mapped errors through unchanged", async () => {
    const mapped = new MedusaError(MedusaError.Types.INVALID_DATA, "Portal build with customer_id: cus_01ABC, already exists.")
    const error = await rejectionOf(failingWith(mapped).saveDraft("cus_01ABC", { base_revision: 0, answers: {} }))
    expect(error).toBe(mapped)
  })
})

describe("portal builds in the customer data registry", () => {
  it.each(["portal_build", "portal_build_version"])("%s is deleted with the customer, with a stated basis, and exported", (entity) => {
    const entry = registryEntry(entity)
    expect(entry).toMatchObject({ module: "portal-build", action: "delete" })
    expect(entry?.basis?.trim()).toBeTruthy()
    // Keyed by the customer id, the default column.
    expect(entry?.customerColumn).toBeUndefined()
    expect(entry?.keyedBy).toBeUndefined()
    expect(DELETE_ENTITIES.map((e) => e.entity)).toContain(entity)
    expect(EXPORT_ENTITIES.map((e) => e.entity)).toContain(entity)
    expect(CUSTOMER_DATA_REGISTRY.filter((e) => e.entity === entity)).toHaveLength(1)
  })
})
