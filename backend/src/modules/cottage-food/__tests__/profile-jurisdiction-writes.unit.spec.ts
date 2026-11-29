import { readFileSync } from "fs"
import { join } from "path"
import CottageFoodModuleService from "../service"
import type { JurisdictionCodeChange, ProfileJurisdictionRow } from "../jurisdiction"

/**
 * Every profile write through the module service derives `jurisdiction_code`
 * from `state_code` (Plates pilot, Phase 4).
 *
 * The service is built off the real prototype, and the ONLY things doubled
 * are `persistProfiles_`, the private path from the two overridden generated
 * methods to the generated persistence; the repository, whose `transaction`
 * hands the update a manager that records the SQL it is given; and the event
 * bus. So `createCottageFoodProfiles`, `updateCottageFoodProfiles` and
 * `upsertProfileForSeller` below are the real ones, decorators included, and
 * what the doubles record is what would have reached the database and the
 * bus, in order.
 *
 * The persistence double stands in for the ORM in one more way: the ORM
 * raises an entity's `updated` event when it flushes, which under a
 * transaction is at the commit, and saves it to the `messageAggregator` of
 * the context the generated update was handed. So the double saves its
 * message when the transaction double "commits", into the context it was
 * given, and nowhere if that context has no aggregator. The real ORM, the
 * real bus and the real commit are in
 * `integration-tests/http/cottage-food-seller-jurisdiction.spec.ts`.
 *
 * `cottage-food-service.unit.spec.ts` shadows `createCottageFoodProfiles` and
 * `updateCottageFoodProfiles` themselves, which is right for its arithmetic
 * and would prove nothing here: a spec that replaces the method under test
 * passes whatever that method does.
 */
type Persisted = { op: "create" | "update"; data: unknown; rest: unknown[] }
type Step =
  | ["sql", string, unknown[]]
  | ["persist", "create" | "update", unknown]
  | ["commit"]
  | ["emit", Array<[string, unknown]>]
type Aggregator = { saveRawMessageData: (message: Record<string, unknown>) => void }

const UPDATED = "cottageFoodModuleService.cottage-food-profile.updated"

function makeService(existing: Record<string, unknown>[] = []) {
  const persisted: Persisted[] = []
  const steps: Step[] = []
  const atCommit: Array<() => void> = []
  const manager = {
    execute: async (sql: string, params: unknown[]) => {
      steps.push(["sql", sql.replace(/\s+/g, " ").trim(), params])
      return []
    },
  }
  const svc = Object.create(CottageFoodModuleService.prototype) as CottageFoodModuleService
  const doubles = svc as unknown as {
    persistProfiles_: (op: "create" | "update", data: unknown, rest: unknown[]) => Promise<unknown>
    listCottageFoodProfiles: (filter: Record<string, unknown>) => Promise<Record<string, unknown>[]>
    baseRepository_: {
      transaction: (task: (manager: unknown) => Promise<unknown>) => Promise<unknown>
      getFreshManager: () => unknown
    }
    eventBusModuleService_: { emit: (messages: Array<{ name: string; data: unknown }>, options: unknown) => Promise<void> }
  }
  doubles.persistProfiles_ = async (op, data, rest) => {
    persisted.push({ op, data, rest })
    steps.push(["persist", op, data])
    if (op === "update") {
      // What the ORM does at flush: one `updated` per id-keyed row, into the
      // aggregator of the context this call was handed.
      const context = rest[0] as { messageAggregator?: Aggregator } | undefined
      for (const row of Array.isArray(data) ? data : [data]) {
        const id = (row as { id?: unknown }).id
        if (typeof id !== "string") continue
        atCommit.push(() =>
          context?.messageAggregator?.saveRawMessageData({
            eventName: UPDATED,
            source: "cottageFoodModuleService",
            object: "cottage_food_profile",
            action: "updated",
            data: { id },
          })
        )
      }
    }
    return data
  }
  doubles.listCottageFoodProfiles = async (filter) => existing.filter((p) => p.seller_id === filter.seller_id)
  doubles.baseRepository_ = {
    transaction: async (task) => {
      const result = await task(manager)
      for (const flush of atCommit.splice(0)) flush()
      steps.push(["commit"])
      return result
    },
    getFreshManager: () => ({ fresh: true }),
  }
  doubles.eventBusModuleService_ = {
    emit: async (messages) => {
      steps.push(["emit", messages.map((message) => [message.name, message.data])])
    },
  }
  return { svc, persisted, steps, manager }
}

const LOCK_TABLE = `LOCK TABLE "cottage_food_profile" IN ROW EXCLUSIVE MODE`
const LOCK_ONE = `SELECT "id" FROM "cottage_food_profile" WHERE "id" IN (?) ORDER BY "id" FOR UPDATE`

describe("the generated profile writers derive jurisdiction_code", () => {
  it("are overridden on the service itself, not inherited from the generated base", () => {
    // If someone deletes an override, the generated method is still there
    // under the same name and every caller keeps working, with no derivation.
    const own = Object.getOwnPropertyNames(CottageFoodModuleService.prototype)
    expect(own).toEqual(expect.arrayContaining(["createCottageFoodProfiles", "updateCottageFoodProfiles", "persistProfiles_"]))
    const base = Object.getPrototypeOf(CottageFoodModuleService.prototype) as Record<string, unknown>
    expect(typeof base.createCottageFoodProfiles).toBe("function")
    expect(typeof base.updateCottageFoodProfiles).toBe("function")
    expect(CottageFoodModuleService.prototype.createCottageFoodProfiles).not.toBe(base.createCottageFoodProfiles)
    expect(CottageFoodModuleService.prototype.updateCottageFoodProfiles).not.toBe(base.updateCottageFoodProfiles)
  })

  it("create: the row is persisted with the code its state reads as, and the state as given", async () => {
    const { svc, persisted } = makeService()
    await svc.createCottageFoodProfiles({ seller_id: "sel_1", state_code: "South Carolina" })
    await svc.createCottageFoodProfiles({ seller_id: "sel_2" })
    await svc.createCottageFoodProfiles({ seller_id: "sel_3", state_code: "Charleston County, SC" })
    expect(persisted).toEqual([
      { op: "create", data: { seller_id: "sel_1", state_code: "South Carolina", jurisdiction_code: "US-SC" }, rest: [] },
      { op: "create", data: { seller_id: "sel_2", jurisdiction_code: null }, rest: [] },
      { op: "create", data: { seller_id: "sel_3", state_code: "Charleston County, SC", jurisdiction_code: null }, rest: [] },
    ])
  })

  it("create: a code the caller passes never reaches persistence", async () => {
    const { svc, persisted } = makeService()
    await svc.createCottageFoodProfiles({ seller_id: "sel_1", jurisdiction_code: "US-SC" })
    await svc.createCottageFoodProfiles([{ seller_id: "sel_2", state_code: "NC", jurisdiction_code: "US-SC" }])
    expect(persisted.map((p) => p.data)).toEqual([
      { seller_id: "sel_1", jurisdiction_code: null },
      [{ seller_id: "sel_2", state_code: "NC", jurisdiction_code: "US-NC" }],
    ])
  })

  it("update: changing the state changes the code, clearing it clears the code", async () => {
    const { svc, persisted } = makeService()
    await svc.updateCottageFoodProfiles({ id: "p1", state_code: "North Carolina" })
    await svc.updateCottageFoodProfiles({ id: "p1", state_code: null })
    await svc.updateCottageFoodProfiles({ id: "p1", state_code: "Guam" })
    expect(persisted.map((p) => [p.op, p.data])).toEqual([
      ["update", { id: "p1", state_code: "North Carolina", jurisdiction_code: "US-NC" }],
      ["update", { id: "p1", state_code: null, jurisdiction_code: null }],
      ["update", { id: "p1", state_code: "Guam", jurisdiction_code: null }],
    ])
  })

  it("update: a write that does not name the state does not name the code either", async () => {
    const { svc, persisted } = makeService()
    await svc.updateCottageFoodProfiles({ id: "p1", permit_number: "7" })
    expect(persisted[0].data).toEqual({ id: "p1", permit_number: "7" })
    expect("jurisdiction_code" in (persisted[0].data as object)).toBe(false)
  })

  it("update: a code the caller passes never reaches persistence, alone, beside a state, or under a selector", async () => {
    const { svc, persisted } = makeService()
    await svc.updateCottageFoodProfiles({ id: "p1", jurisdiction_code: "US-SC" })
    await svc.updateCottageFoodProfiles({ id: "p1", state_code: "NC", jurisdiction_code: "US-SC" })
    await svc.updateCottageFoodProfiles({ selector: { seller_id: "sel_1" }, data: { jurisdiction_code: "US-SC" } })
    expect(persisted.map((p) => p.data)).toEqual([
      { id: "p1" },
      { id: "p1", state_code: "NC", jurisdiction_code: "US-NC" },
      { selector: { seller_id: "sel_1" }, data: {} },
    ])
  })

  it("update: the row whose state is being written is locked before the ORM is handed it, in the same transaction", async () => {
    const { svc, steps, persisted, manager } = makeService()
    await svc.updateCottageFoodProfiles({ id: "p1", state_code: "South Carolina" })
    // The table lock the update will need, then the row, then the ORM, all
    // before the commit.
    expect(steps.slice(0, 4)).toEqual([
      ["sql", LOCK_TABLE, []],
      ["sql", LOCK_ONE, ["p1"]],
      ["persist", "update", { id: "p1", state_code: "South Carolina", jurisdiction_code: "US-SC" }],
      ["commit"],
    ])
    // The generated update gets the transaction the lock was taken in.
    expect((persisted[0].rest[0] as { transactionManager: unknown }).transactionManager).toBe(manager)

    // Clearing the state is a write of both columns too.
    const clearing = makeService()
    await clearing.svc.updateCottageFoodProfiles({ id: "p1", state_code: null })
    expect(clearing.steps.map((step) => step[0])).toEqual(["sql", "sql", "persist", "commit", "emit"])
  })

  it("update: the event the generated update raised before the override still leaves, once, after the commit", async () => {
    // One row, with a state and without one: the transaction is this method's
    // either way, so the event is this method's to emit either way.
    const { svc, steps } = makeService()
    await svc.updateCottageFoodProfiles({ id: "p1", state_code: "SC" })
    expect(steps.map((step) => step[0])).toEqual(["sql", "sql", "persist", "commit", "emit"])
    expect(steps[4]).toEqual(["emit", [[UPDATED, { id: "p1" }]]])

    const plain = makeService()
    await plain.svc.updateCottageFoodProfiles({ id: "p1", permit_number: "7" })
    expect(plain.steps).toEqual([
      ["persist", "update", { id: "p1", permit_number: "7" }],
      ["commit"],
      ["emit", [[UPDATED, { id: "p1" }]]],
    ])

    // A list: one event per row, in one emit.
    const many = makeService()
    await many.svc.updateCottageFoodProfiles([
      { id: "p2", state_code: "GA" },
      { id: "p1", permit_number: "7" },
    ])
    expect(many.steps.filter((step) => step[0] === "emit")).toEqual([
      ["emit", [[UPDATED, { id: "p2" }], [UPDATED, { id: "p1" }]]],
    ])

    // Through the module's own upsert.
    const saved = makeService([{ id: "p1", seller_id: "sel_1" }])
    await saved.svc.upsertProfileForSeller("sel_1", { state_code: "Georgia" })
    expect(saved.steps.filter((step) => step[0] === "emit")).toEqual([["emit", [[UPDATED, { id: "p1" }]]]])
  })

  it("update: the context the generated update is handed carries the aggregator this method emits from", async () => {
    const { svc, persisted } = makeService()
    await svc.updateCottageFoodProfiles({ id: "p1", state_code: "SC" })
    const handed = persisted[0].rest[0] as { messageAggregator?: { count: () => number }; manager?: unknown }
    expect(typeof handed.messageAggregator?.count).toBe("function")
    // Emitted and cleared: nothing is left to be sent a second time.
    expect(handed.messageAggregator?.count()).toBe(0)
    expect(handed.manager).toEqual({ fresh: true })
  })

  it("update: a list locks each row that names a state once, in id order; a write that names no state locks nothing", async () => {
    const many = makeService()
    await many.svc.updateCottageFoodProfiles([
      { id: "p3", state_code: "GA" },
      { id: "p1", state_code: null },
      { id: "p2", permit_number: "7" },
      { id: "p3", state_code: "GA" },
      { selector: { seller_id: "sel_9" }, data: { state_code: "NC" } },
    ])
    expect(many.steps.slice(0, 2)).toEqual([
      ["sql", LOCK_TABLE, []],
      ["sql", `SELECT "id" FROM "cottage_food_profile" WHERE "id" IN (?, ?) ORDER BY "id" FOR UPDATE`, ["p1", "p3"]],
    ])
    expect(many.steps.map((step) => step[0])).toEqual(["sql", "sql", "persist", "commit", "emit"])

    const none = makeService()
    await none.svc.updateCottageFoodProfiles({ id: "p1", permit_number: "7", jurisdiction_code: "US-SC" })
    await none.svc.updateCottageFoodProfiles({ id: "p1", state_code: undefined })
    expect(none.steps.filter((step) => step[0] === "sql")).toEqual([])
    expect(none.steps.filter((step) => step[0] === "persist")).toEqual([
      ["persist", "update", { id: "p1", permit_number: "7" }],
      ["persist", "update", { id: "p1" }],
    ])
  })

  it("joins a transaction the caller is already in, emits nothing inside it, and passes a create's context through untouched", async () => {
    const { svc, persisted, steps } = makeService()
    const sql: string[] = []
    const callerManager = { execute: async (statement: string) => (sql.push(statement.replace(/\s+/g, " ").trim()), []) }
    const sharedContext = { transactionManager: callerManager }
    await svc.createCottageFoodProfiles({ seller_id: "sel_1" }, sharedContext)
    await svc.updateCottageFoodProfiles({ id: "p1", state_code: "SC" }, sharedContext)
    expect(persisted[0].rest).toEqual([sharedContext])
    expect(persisted[0].rest[0]).toBe(sharedContext)
    // The update's context is a copy the decorators made; the transaction in it is the caller's.
    expect((persisted[1].rest[0] as { transactionManager: unknown }).transactionManager).toBe(callerManager)
    // The locks went to the caller's manager, not to a transaction of its own...
    expect(sql).toEqual([LOCK_TABLE, LOCK_ONE])
    expect(steps.filter((step) => step[0] === "sql")).toEqual([])
    // ...which was never opened or committed here, so nothing has been flushed
    // and nothing is emitted: the commit, and what follows it, are the caller's.
    expect(steps.map((step) => step[0])).toEqual(["persist", "persist"])
  })

  it("upsertProfileForSeller: a first save and a later save both go through the derivation", async () => {
    const fresh = makeService()
    await fresh.svc.upsertProfileForSeller("sel_1", { state_code: "sc", jurisdiction_code: "US-NC" })
    expect(fresh.persisted).toEqual([
      { op: "create", data: { state_code: "sc", seller_id: "sel_1", jurisdiction_code: "US-SC" }, rest: [] },
    ])

    const saved = makeService([{ id: "p1", seller_id: "sel_1", state_code: "sc", jurisdiction_code: "US-SC" }])
    await saved.svc.upsertProfileForSeller("sel_1", { state_code: "Georgia" })
    await saved.svc.upsertProfileForSeller("sel_1", { state_code: null })
    await saved.svc.upsertProfileForSeller("sel_1", { permit_number: "7", jurisdiction_code: "US-NC" })
    expect(saved.persisted.map((p) => [p.op, p.data])).toEqual([
      ["update", { id: "p1", state_code: "Georgia", jurisdiction_code: "US-GA" }],
      ["update", { id: "p1", state_code: null, jurisdiction_code: null }],
      ["update", { id: "p1", permit_number: "7" }],
    ])
  })
})

describe("backfillJurisdictionCodes", () => {
  const rows: ProfileJurisdictionRow[] = [
    { id: "p_fill", seller_id: "sel_a", state_code: "South Carolina", jurisdiction_code: null },
    { id: "p_right", seller_id: "sel_b", state_code: "SC", jurisdiction_code: "US-SC" },
    { id: "p_county", seller_id: "sel_c", state_code: "Charleston County, SC", jurisdiction_code: null },
    { id: "p_stale", seller_id: "sel_d", state_code: "NC", jurisdiction_code: "US-SC" },
    { id: "p_none", seller_id: "sel_e", state_code: null, jurisdiction_code: null },
  ]
  const fill: JurisdictionCodeChange = { id: "p_fill", seller_id: "sel_a", state_code: "South Carolina", from: null, to: "US-SC" }
  const stale: JurisdictionCodeChange = { id: "p_stale", seller_id: "sel_d", state_code: "NC", from: "US-SC", to: "US-NC" }

  function makeBackfill(write: (change: JurisdictionCodeChange) => boolean = () => true) {
    const svc = Object.create(CottageFoodModuleService.prototype) as CottageFoodModuleService
    const writes: JurisdictionCodeChange[] = []
    const doubles = svc as unknown as {
      readProfileJurisdictions_: () => Promise<ProfileJurisdictionRow[]>
      writeJurisdictionCode_: (change: JurisdictionCodeChange) => Promise<boolean>
    }
    doubles.readProfileJurisdictions_ = async () => rows
    doubles.writeJurisdictionCode_ = async (change) => {
      writes.push(change)
      return write(change)
    }
    return { svc, writes }
  }

  it("a dry run reports what it would write and never reaches the writer", async () => {
    const { svc, writes } = makeBackfill()
    const summary = await svc.backfillJurisdictionCodes({ apply: false })
    expect(writes).toEqual([])
    expect(summary).toEqual({
      apply: false,
      scanned: 5,
      unchanged: 3,
      written: [],
      would_write: [fill, stale],
      skipped: [],
      unparseable: [{ id: "p_county", seller_id: "sel_c", state_code: "Charleston County, SC" }],
    })
  })

  it("apply writes exactly what the dry run reported, one row at a time", async () => {
    const { svc, writes } = makeBackfill()
    const summary = await svc.backfillJurisdictionCodes({ apply: true })
    expect(writes).toEqual([fill, stale])
    expect(summary.written).toEqual([fill, stale])
    expect(summary.would_write).toEqual([])
    expect(summary.skipped).toEqual([])
    expect(summary.unchanged).toBe(3)
  })

  it("a row that changed between the read and the write is reported as skipped, not as written", async () => {
    const { svc } = makeBackfill((change) => change.id !== "p_stale")
    const summary = await svc.backfillJurisdictionCodes({ apply: true })
    expect(summary.written).toEqual([fill])
    expect(summary.skipped).toEqual([stale])
  })

  it("writes the code and nothing else, only while the row still holds what was read", () => {
    // The statement itself, read off the service's source. Its behaviour on
    // Postgres is the HTTP spec's; this is what fails first if someone adds a
    // column to the SET or takes a condition out of the WHERE.
    const source = readFileSync(join(__dirname, "../service.ts"), "utf8")
    const updates = source.match(/UPDATE "cottage_food_profile"[\s\S]*?RETURNING "id"/g) ?? []
    expect(updates).toHaveLength(1)
    expect(String(updates[0]).replace(/\s+/g, " ")).toBe(
      `UPDATE "cottage_food_profile" SET "jurisdiction_code" = ? WHERE "id" = ? ` +
        `AND "state_code" IS NOT DISTINCT FROM ? AND "jurisdiction_code" IS NOT DISTINCT FROM ? RETURNING "id"`
    )
    // The module's only raw statements are that update, the read beside it
    // and the row lock a state-naming update takes.
    expect(source.match(/\b(UPDATE|DELETE FROM|INSERT INTO)\s+"/g)).toEqual([`UPDATE "`])
    expect(source.match(/\bFROM "cottage_food_profile"/g)).toHaveLength(2)
  })
})
