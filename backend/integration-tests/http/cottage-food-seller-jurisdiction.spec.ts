import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import type { Configuration } from "@mikro-orm/core"
import type { AbstractSqlDriver } from "@mikro-orm/knex"
import { COTTAGE_FOOD_MODULE, type JurisdictionCodeChange } from "../../src/modules/cottage-food"
import CottageFoodModuleService from "../../src/modules/cottage-food/service"
import { Migration20261129AddCottageFoodProfileJurisdictionCode } from "../../src/modules/cottage-food/migrations/Migration20261129AddCottageFoodProfileJurisdictionCode"
import runBackfillScript from "../../src/scripts/backfill-cottage-food-jurisdiction"
import { PHASE0_FEATURE_FLAGS } from "../../src/shared/feature-flags"
import { authHeader, createAuthenticatedSeller, safe } from "./helpers/seller-auth"

jest.setTimeout(300 * 1000)

/**
 * `cottage_food_profile.jurisdiction_code` (Plates pilot, Phase 4) on a
 * database built from the migrations, through Medusa's real seller
 * authentication and the real vendor routes.
 *
 * What only this shows:
 *
 * - The migration, not the model, made the column here, and its statements
 *   are run again below against a table that already holds rows.
 * - What Postgres holds after a seller saves: every assertion on a stored
 *   value reads the table with SQL, never the service that wrote it.
 * - The backfill's one UPDATE, with its conditions, on real rows.
 * - The real ORM, commit and event bus: that the row lock and the ORM's write
 *   are one transaction, and that a profile update still emits the event the
 *   generated update emitted before this phase overrode it.
 *
 * Nothing here blocks anything: every answer below is 200 or 201, whatever
 * the seller typed.
 */
medusaIntegrationTestRunner({
  inApp: true,
  testSuite: ({ api, getContainer }) => {
    const FLAG = PHASE0_FEATURE_FLAGS.PLATES_V1
    const PROFILE = "/vendor/cottage-food/profile"
    const ONBOARDING = "/vendor/cottage-food/onboarding"
    const COMPLIANCE = "/vendor/cottage-food/compliance"

    /**
     * The keys of a profile in a vendor response, in order, captured from the
     * commit this phase started from (`9f47a411`) by saving and reading a
     * profile through these same routes. With the flag off the answers must
     * still be exactly this.
     */
    const PROFILE_KEYS_BEFORE_PHASE_4 = [
      "id",
      "seller_id",
      "operation_type",
      "jurisdiction_label",
      "state_code",
      "permit_number",
      "permit_type_label",
      "permit_issuer",
      "permit_issued_at",
      "permit_expires_at",
      "food_handler_cert_number",
      "food_handler_expires_at",
      "cap_period_start_month",
      "daily_meal_cap",
      "weekly_meal_cap",
      "timezone",
      "allows_pickup",
      "allows_delivery",
      "allows_shipping",
      "allows_out_of_state",
      "allows_wholesale",
      "label_disclosure_text",
      "label_business_name",
      "label_address",
      "show_address_publicly",
      "public_disclosure_opt_in",
      "metadata",
      "raw_annual_sales_cap_cents",
      "created_at",
      "updated_at",
      "deleted_at",
      "annual_sales_cap_cents",
    ]

    type Row = Record<string, unknown>
    type Answer = { status: number; data: { profile: Row | null } & Row }
    type BackfillInternals = {
      readProfileJurisdictions_: () => Promise<Row[]>
      writeJurisdictionCode_: (change: JurisdictionCodeChange) => Promise<boolean>
    }

    type Trx = {
      raw: (sql: string, bindings?: unknown[]) => Promise<{ rows: Row[] }>
      commit: () => Promise<void>
      rollback: () => Promise<void>
    }
    /** What the service holds that these cases reach around its public methods for. */
    type ServiceInternals = {
      eventBusModuleService_?: { emit: (messages: unknown, options?: unknown) => Promise<unknown> }
      baseRepository_: {
        transaction: <T>(task: (transactionManager: unknown) => Promise<T>) => Promise<T>
        getFreshManager: () => unknown
      }
    }
    /** The generated writers, as MedusaService put them on the class this service extends. */
    type GeneratedWriters = {
      updateCottageFoodProfiles: (data: unknown, sharedContext?: unknown) => Promise<unknown>
    }

    const container = () => getContainer() as { resolve: <T = unknown>(key: string) => T }
    const service = () => container().resolve<CottageFoodModuleService>(COTTAGE_FOOD_MODULE)
    const pg = () =>
      container().resolve<{ raw: (sql: string, bindings?: unknown[]) => Promise<{ rows: Row[] }> }>(
        ContainerRegistrationKeys.PG_CONNECTION
      )
    const rows = async (sql: string, bindings: unknown[] = []) => (await pg().raw(sql, bindings)).rows

    const byId = (a: Row, b: Row) => (String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0)
    /** The whole table as Postgres holds it, every column, soft-deleted rows included. */
    const table = async () => (await rows(`SELECT * FROM "cottage_food_profile"`)).sort(byId)
    /** One seller's live row, read with SQL. */
    const stored = async (sellerId: string) => {
      const found = await rows(`SELECT * FROM "cottage_food_profile" WHERE "seller_id" = ? AND "deleted_at" IS NULL`, [sellerId])
      expect(found).toHaveLength(1)
      return found[0]
    }
    const stateAndCode = async (sellerId: string) => {
      const row = await stored(sellerId)
      return [row.state_code, row.jurisdiction_code]
    }
    const withoutCode = (list: Row[]) => list.map(({ jurisdiction_code: _code, ...rest }) => rest)
    const codes = (list: Row[]) => Object.fromEntries(list.map((row) => [row.id, row.jurisdiction_code]))

    /** A profile row as a deploy before this phase would have left it: written with SQL, around the service. */
    const insertRow = (id: string, state: string | null, code: string | null = null, deletedAt: Date | null = null) =>
      pg().raw(
        `INSERT INTO "cottage_food_profile" ("id", "seller_id", "state_code", "jurisdiction_code", "deleted_at") VALUES (?, ?, ?, ?, ?)`,
        [id, `sel_${id}`, state, code, deletedAt]
      )

    const migrationSql = (direction: "up" | "down"): string[] => {
      const migration = new Migration20261129AddCottageFoodProfileJurisdictionCode(
        undefined as unknown as AbstractSqlDriver,
        undefined as unknown as Configuration
      )
      void migration[direction]()
      return migration.getQueries().map((q) => String(q))
    }
    const runSql = async (statements: string[]) => {
      for (const statement of statements) await pg().raw(statement)
    }

    /**
     * Resolves once some backend of this database is waiting on a lock in a
     * statement that names the profile table: which backend, in which
     * transaction, the statement it waits in, and the table-level locks it
     * already holds on that table.
     */
    const waitForSaveToBlock = async () => {
      for (let attempt = 0; attempt < 100; attempt++) {
        const waiting = await rows(
          `SELECT "pid", "query" FROM pg_stat_activity
            WHERE "datname" = current_database() AND "wait_event_type" = 'Lock' AND "query" ILIKE '%cottage_food_profile%'`
        )
        if (waiting.length > 0) {
          const pid = waiting[0].pid
          const held = await rows(
            `SELECT "mode" FROM pg_locks
              WHERE "pid" = ? AND "locktype" = 'relation' AND "relation" = 'cottage_food_profile'::regclass AND "granted"`,
            [pid]
          )
          const transaction = await rows(`SELECT "virtualtransaction" FROM pg_locks WHERE "locktype" = 'virtualxid' AND "pid" = ?`, [pid])
          return {
            pid: Number(pid),
            vxid: String(transaction[0]?.virtualtransaction),
            query: String(waiting[0].query),
            tableLocks: held.map((lock) => String(lock.mode)),
          }
        }
        await new Promise((resolve) => setTimeout(resolve, 100))
      }
      throw new Error("the second save never waited on the first")
    }
    const outsideTransaction = () => (pg() as unknown as { transaction: () => Promise<Trx> }).transaction()

    const asSeller = async () => {
      const seller = await createAuthenticatedSeller({ api, getContainer })
      const headers = authHeader(seller.token)
      return {
        id: seller.seller.id,
        post: (path: string, body: Row): Promise<Answer> => safe(api.post(path, body, headers)),
        patch: (path: string, body: Row): Promise<Answer> => safe(api.patch(path, body, headers)),
        get: (path: string): Promise<Answer> => safe(api.get(path, headers)),
      }
    }

    afterEach(() => {
      delete process.env[FLAG]
    })

    // First: the runner truncates every table between tests, the migration
    // table included, so this is the only test that can read it.
    it("the migration ran and made a nullable text column with the model's partial index", async () => {
      const ran = await rows(`SELECT "name" FROM "mikro_orm_migrations" WHERE "name" = ?`, [
        "Migration20261129AddCottageFoodProfileJurisdictionCode",
      ])
      expect(ran).toHaveLength(1)

      const column = await rows(
        `SELECT "data_type", "is_nullable", "column_default" FROM information_schema.columns
          WHERE "table_schema" = current_schema() AND "table_name" = 'cottage_food_profile' AND "column_name" = 'jurisdiction_code'`
      )
      expect(column).toEqual([{ data_type: "text", is_nullable: "YES", column_default: null }])

      const index = await rows(
        `SELECT "indexdef" FROM pg_indexes WHERE "schemaname" = current_schema() AND "indexname" = 'IDX_cottage_food_profile_jurisdiction_code'`
      )
      expect(index).toHaveLength(1)
      expect(String(index[0].indexdef)).toMatch(
        /^CREATE INDEX "IDX_cottage_food_profile_jurisdiction_code" ON \S*cottage_food_profile USING btree \(jurisdiction_code\) WHERE \(deleted_at IS NULL\)$/
      )

      // No CHECK, no trigger and no NOT NULL came with it: nothing in the
      // table can refuse a profile over this column.
      const constraints = await rows(
        `SELECT conname FROM pg_constraint WHERE conrelid = 'cottage_food_profile'::regclass AND pg_get_constraintdef(oid) ILIKE '%jurisdiction_code%'`
      )
      expect(constraints).toEqual([])
      const triggers = await rows(`SELECT tgname FROM pg_trigger WHERE tgrelid = 'cottage_food_profile'::regclass AND NOT tgisinternal`)
      expect(triggers).toEqual([])
    })

    describe("a seller saves a profile through the vendor routes", () => {
      it("the code is derived from the state on the first save and every later one; clearing the state clears it; a body cannot set it", async () => {
        const seller = await asSeller()
        const statuses: number[] = []
        const save = async (method: "post" | "patch", path: string, body: Row) => {
          const answer = await seller[method](path, body)
          statuses.push(answer.status)
          return answer
        }

        // First save, through onboarding, with a code in the body that is not the state's.
        const first = await save("post", ONBOARDING, { state_code: "South Carolina", jurisdiction_code: "US-NC" })
        expect(first.status).toBe(201)
        expect(await stateAndCode(seller.id)).toEqual(["South Carolina", "US-SC"])

        // Changing the state changes the code.
        await save("post", PROFILE, { state_code: "nc" })
        expect(await stateAndCode(seller.id)).toEqual(["nc", "US-NC"])

        // A save that does not name the state leaves both as they were.
        await save("patch", PROFILE, { permit_number: "P-1", allows_delivery: true })
        expect(await stateAndCode(seller.id)).toEqual(["nc", "US-NC"])
        expect((await stored(seller.id)).permit_number).toBe("P-1")

        // A body that carries the code cannot set it: alone, as null, and beside a different state.
        await save("patch", PROFILE, { jurisdiction_code: "US-SC" })
        expect(await stateAndCode(seller.id)).toEqual(["nc", "US-NC"])
        await save("post", PROFILE, { jurisdiction_code: null })
        expect(await stateAndCode(seller.id)).toEqual(["nc", "US-NC"])
        await save("patch", PROFILE, { state_code: "Georgia", jurisdiction_code: "US-SC" })
        expect(await stateAndCode(seller.id)).toEqual(["Georgia", "US-GA"])

        // The seller's text is kept as typed (the route trims the ends, as it always has).
        await save("patch", PROFILE, { state_code: "  s.C. " })
        expect(await stateAndCode(seller.id)).toEqual(["s.C.", "US-SC"])

        // Clearing the state clears the code: null, and a blank.
        await save("patch", PROFILE, { state_code: null })
        expect(await stateAndCode(seller.id)).toEqual([null, null])
        await save("patch", PROFILE, { state_code: "us-sc" })
        expect(await stateAndCode(seller.id)).toEqual(["us-sc", "US-SC"])
        await save("post", PROFILE, { state_code: "   " })
        expect(await stateAndCode(seller.id)).toEqual([null, null])

        expect(statuses).toEqual([201, 200, 200, 200, 200, 200, 200, 200, 200, 200])
      })

      it("a state that does not read as one saves, with the seller's text kept and a null code", async () => {
        const seller = await asSeller()

        // A first save that is unreadable from the start.
        const first = await seller.post(PROFILE, { state_code: "Charleston County, SC", jurisdiction_label: "Charleston County, SC" })
        expect(first.status).toBe(200)
        expect(await stateAndCode(seller.id)).toEqual(["Charleston County, SC", null])

        await seller.patch(PROFILE, { state_code: "SC" })
        expect(await stateAndCode(seller.id)).toEqual(["SC", "US-SC"])

        // From a code to each kind of text that is not a state: the stale code must not survive.
        for (const typed of ["Puerto Rico", "Ontario", "South Carolina, USA", "Sth Carolina", "29401", "x".repeat(2000)]) {
          const answer = await seller.patch(PROFILE, { state_code: typed })
          expect(answer.status).toBe(200)
          expect(await stateAndCode(seller.id)).toEqual([typed, null])
          const again = await seller.patch(PROFILE, { state_code: "SC" })
          expect(again.status).toBe(200)
          expect(await stateAndCode(seller.id)).toEqual(["SC", "US-SC"])
        }

        // A first save that carries only a code: a profile with no state and no code.
        const other = await asSeller()
        const created = await other.post(ONBOARDING, { jurisdiction_code: "US-SC" })
        expect(created.status).toBe(201)
        expect(await stateAndCode(other.id)).toEqual([null, null])
      })

      it("two saves of one profile at once cannot leave a state carrying another state's code", async () => {
        const seller = await asSeller()
        await seller.post(PROFILE, { state_code: "SC" })
        const row = await stored(seller.id)
        expect([row.state_code, row.jurisdiction_code]).toEqual(["SC", "US-SC"])

        // The first save, in flight: it holds the row and has not committed.
        const first = await outsideTransaction()
        let second: Promise<Answer>
        try {
          await first.raw(`SELECT "id" FROM "cottage_food_profile" WHERE "id" = ? FOR UPDATE`, [row.id])

          // The second save arrives, through the route, and has to wait.
          second = seller.patch(PROFILE, { state_code: "South Carolina" })
          const blocked = await waitForSaveToBlock()
          // What it waits in is the row lock, taken before the ORM has read the row...
          expect(blocked.query).toMatch(/FOR UPDATE/i)
          // ...and it already holds the table lock its update needs, so a
          // transaction that locks the table against writers and then updates
          // rows cannot get in between and deadlock with it.
          expect(blocked.tableLocks).toContain("RowExclusiveLock")
          const tableLocker = await outsideTransaction()
          try {
            await expect(
              tableLocker.raw(`LOCK TABLE "cottage_food_profile" IN SHARE ROW EXCLUSIVE MODE NOWAIT`)
            ).rejects.toMatchObject({ code: "55P03" })
          } finally {
            await tableLocker.rollback().catch(() => undefined)
          }

          // The first save writes another state and its code, and commits.
          await first.raw(`UPDATE "cottage_food_profile" SET "state_code" = 'NC', "jurisdiction_code" = 'US-NC' WHERE "id" = ?`, [row.id])
          await first.commit()
        } catch (error) {
          await first.rollback().catch(() => undefined)
          throw error
        }

        // The second save wins, whole: its state with its own code. Without the
        // lock it read (SC, US-SC) before the first committed, saw its code as
        // unchanged, wrote the state alone, and left ("South Carolina", US-NC).
        expect((await second).status).toBe(200)
        expect(await stateAndCode(seller.id)).toEqual(["South Carolina", "US-SC"])
      })

      it("the lock and the ORM's write are one transaction on one connection, in every id-keyed call shape and inside a caller's own", async () => {
        const svc = service()
        const internals = svc as unknown as ServiceInternals
        const seller = await asSeller()
        await seller.post(PROFILE, { state_code: "SC" })
        const id = String((await stored(seller.id)).id)
        await svc.createCottageFoodProfiles({ seller_id: "sel_one_transaction", state_code: "SC" })
        const other = String((await stored("sel_one_transaction")).id)

        // A probe for this test only: every UPDATE of a profile row records the
        // backend that made it and the transaction it made it in.
        await runSql([
          `CREATE TABLE "pl4_write_probe" ("n" serial, "pid" int, "vxid" text, "new_state" text, "new_code" text)`,
          `CREATE FUNCTION "pl4_write_probe_fn"() RETURNS trigger AS $fn$
             BEGIN
               INSERT INTO "pl4_write_probe" ("pid", "vxid", "new_state", "new_code")
               VALUES (
                 pg_backend_pid(),
                 (SELECT "virtualtransaction" FROM pg_locks WHERE "locktype" = 'virtualxid' AND "pid" = pg_backend_pid() LIMIT 1),
                 NEW."state_code",
                 NEW."jurisdiction_code"
               );
               RETURN NEW;
             END
           $fn$ LANGUAGE plpgsql`,
          `CREATE TRIGGER "pl4_write_probe_trg" BEFORE UPDATE ON "cottage_food_profile" FOR EACH ROW EXECUTE FUNCTION "pl4_write_probe_fn"()`,
        ])

        /** Hold `held` from outside, start `save`, see where it waits, let go, see who wrote. */
        const measure = async (held: string, save: () => Promise<unknown>) => {
          await pg().raw(`TRUNCATE "pl4_write_probe"`)
          const outside = await outsideTransaction()
          let saving: Promise<unknown>
          let blocked: Awaited<ReturnType<typeof waitForSaveToBlock>>
          try {
            await outside.raw(`SELECT "id" FROM "cottage_food_profile" WHERE "id" = ? FOR UPDATE`, [held])
            saving = save()
            saving.catch(() => undefined)
            blocked = await waitForSaveToBlock()
            await outside.commit()
          } catch (error) {
            await outside.rollback().catch(() => undefined)
            throw error
          }
          await saving
          const writes = await rows(`SELECT "pid", "vxid", "new_state", "new_code" FROM "pl4_write_probe" ORDER BY "n"`)
          return {
            waitedIn: /FOR UPDATE/i.test(blocked.query) ? "the row lock" : blocked.query,
            heldTheUpdatesTableLock: blocked.tableLocks.includes("RowExclusiveLock"),
            // Each write: made by the backend that held the lock, in the transaction it held it in?
            writesInTheLocksTransaction: writes.map((w) => Number(w.pid) === blocked.pid && String(w.vxid) === blocked.vxid),
            wrote: writes.map((w) => [w.new_state, w.new_code]).sort(),
          }
        }
        const oneWrite = (state: string, code: string) => ({
          waitedIn: "the row lock",
          heldTheUpdatesTableLock: true,
          writesInTheLocksTransaction: [true],
          wrote: [[state, code]],
        })

        try {
          expect(await measure(id, () => svc.updateCottageFoodProfiles({ id, state_code: "North Carolina" }))).toEqual(
            oneWrite("North Carolina", "US-NC")
          )
          // A list: both rows are written by the transaction that locked them.
          expect(
            await measure(id, () =>
              svc.updateCottageFoodProfiles([
                { id: other, state_code: "Ohio" },
                { id, state_code: "Texas" },
              ])
            )
          ).toEqual({
            waitedIn: "the row lock",
            heldTheUpdatesTableLock: true,
            writesInTheLocksTransaction: [true, true],
            wrote: [
              ["Ohio", "US-OH"],
              ["Texas", "US-TX"],
            ],
          })
          expect(await measure(id, () => svc.upsertProfileForSeller(seller.id, { state_code: "Iowa" }))).toEqual(oneWrite("Iowa", "US-IA"))
          expect(await measure(id, () => seller.patch(PROFILE, { state_code: "Georgia" }))).toEqual(oneWrite("Georgia", "US-GA"))
          // A caller's own transaction: the lock joins it, and so does the write.
          expect(
            await measure(id, () =>
              internals.baseRepository_.transaction((transactionManager) =>
                svc.updateCottageFoodProfiles({ id, state_code: "Maine" }, { transactionManager })
              )
            )
          ).toEqual(oneWrite("Maine", "US-ME"))
          // A caller's manager with no transaction: the method opens its own.
          expect(
            await measure(id, () =>
              svc.updateCottageFoodProfiles({ id, state_code: "Idaho" }, { manager: internals.baseRepository_.getFreshManager() })
            )
          ).toEqual(oneWrite("Idaho", "US-ID"))
        } finally {
          await runSql([
            `DROP TRIGGER IF EXISTS "pl4_write_probe_trg" ON "cottage_food_profile"`,
            `DROP FUNCTION IF EXISTS "pl4_write_probe_fn"()`,
            `DROP TABLE IF EXISTS "pl4_write_probe"`,
          ])
        }
        expect(await stateAndCode(seller.id)).toEqual(["Idaho", "US-ID"])
      })

      it("flag off, every answer is what it was before the column, key for key; flag on, the row is sent as stored", async () => {
        const seller = await asSeller()
        const withCode = [...PROFILE_KEYS_BEFORE_PHASE_4]
        withCode.splice(withCode.indexOf("state_code") + 1, 0, "jurisdiction_code")
        // Plates Phase 6 adds three profile columns, shown (like the code) only with the flag on.
        withCode.splice(withCode.indexOf("public_disclosure_opt_in") + 1, 0, "registration_id", "label_identity", "show_registration_id_publicly")

        const answers = async () => [
          await seller.post(ONBOARDING, { state_code: "South Carolina" }),
          await seller.post(PROFILE, { state_code: "South Carolina" }),
          await seller.patch(PROFILE, { jurisdiction_label: "Charleston County, SC" }),
          await seller.get(PROFILE),
          await seller.get(ONBOARDING),
          await seller.get(COMPLIANCE),
        ]

        // Off (unset): the code is stored and not shown.
        const off = await answers()
        expect(off.map((a) => a.status)).toEqual([201, 200, 200, 200, 200, 200])
        for (const answer of off) {
          expect(Object.keys(answer.data.profile as Row)).toEqual(PROFILE_KEYS_BEFORE_PHASE_4)
          expect(JSON.stringify(answer.data)).not.toContain("jurisdiction_code")
        }
        expect(await stateAndCode(seller.id)).toEqual(["South Carolina", "US-SC"])
        // The answers around the profile keep their own keys.
        expect(Object.keys(off[4].data)).toEqual(["needs_setup", "profile", "checklist", "remaining"])
        expect(Object.keys(off[5].data)).toEqual([
          "has_profile",
          "profile",
          "operation_type",
          "tracks_meals",
          "annual",
          "today",
          "this_week",
          "permit",
          "food_handler",
          "advisories",
        ])

        // On: the same routes send the row, and the row has the code.
        process.env[FLAG] = "true"
        const on = await answers()
        expect(on.map((a) => a.status)).toEqual([201, 200, 200, 200, 200, 200])
        for (const answer of on) {
          expect(Object.keys(answer.data.profile as Row)).toEqual(withCode)
          expect((answer.data.profile as Row).jurisdiction_code).toBe("US-SC")
          expect((answer.data.profile as Row).state_code).toBe("South Carolina")
        }

        // A value other than the literal `true` is off.
        process.env[FLAG] = "1"
        expect(Object.keys((await seller.get(PROFILE)).data.profile as Row)).toEqual(PROFILE_KEYS_BEFORE_PHASE_4)

        // A seller with no profile is answered as before with the flag off; with
        // it on, Plates Phase 6 adds the state as FBM reads it (none) and, on the
        // profile, the statement on file (none).
        const nobody = await asSeller()
        const noState = { jurisdiction: { code: null, name: null, coverage: "not_covered" } }
        for (const [flag, profile, onboarding] of [
          ["", { profile: null }, { needs_setup: true, profile: null, checklist: [] }],
          ["true", { profile: null, ...noState, statement: null }, { needs_setup: true, profile: null, checklist: [], ...noState }],
        ] as const) {
          process.env[FLAG] = flag
          expect((await nobody.get(PROFILE)).data).toEqual(profile)
          expect((await nobody.get(ONBOARDING)).data).toEqual(onboarding)
          expect((await nobody.get(COMPLIANCE)).data.profile).toBeNull()
        }
      })
    })

    it("a writer that goes around the routes, straight to the generated methods, gets the same derivation", async () => {
      const svc = service()

      // One row, a list, and a code passed in each time.
      await svc.createCottageFoodProfiles({ seller_id: "sel_direct_1", state_code: "Texas", jurisdiction_code: "US-SC" })
      await svc.createCottageFoodProfiles([
        { seller_id: "sel_direct_2", state_code: "Guam", jurisdiction_code: "US-SC" },
        { seller_id: "sel_direct_3", jurisdiction_code: "US-SC" },
      ])
      expect(await stateAndCode("sel_direct_1")).toEqual(["Texas", "US-TX"])
      expect(await stateAndCode("sel_direct_2")).toEqual(["Guam", null])
      expect(await stateAndCode("sel_direct_3")).toEqual([null, null])

      // By id, by selector, and as a list.
      const one = await stored("sel_direct_1")
      await svc.updateCottageFoodProfiles({ id: one.id, state_code: "Hawaii" })
      expect(await stateAndCode("sel_direct_1")).toEqual(["Hawaii", "US-HI"])
      await svc.updateCottageFoodProfiles({ id: one.id, jurisdiction_code: "US-SC", permit_number: "P-9" })
      expect(await stateAndCode("sel_direct_1")).toEqual(["Hawaii", "US-HI"])
      expect((await stored("sel_direct_1")).permit_number).toBe("P-9")
      // `state_code: undefined` names no state: neither column moves.
      await svc.updateCottageFoodProfiles({ id: one.id, state_code: undefined, permit_number: "P-10" })
      expect(await stateAndCode("sel_direct_1")).toEqual(["Hawaii", "US-HI"])
      expect((await stored("sel_direct_1")).permit_number).toBe("P-10")

      await svc.updateCottageFoodProfiles({ selector: { seller_id: "sel_direct_2" }, data: { state_code: "D.C.", jurisdiction_code: null } })
      expect(await stateAndCode("sel_direct_2")).toEqual(["D.C.", "US-DC"])
      const three = await stored("sel_direct_3")
      await svc.updateCottageFoodProfiles([
        { id: one.id, state_code: null },
        { id: three.id, state_code: "west virginia" },
      ])
      expect(await stateAndCode("sel_direct_1")).toEqual([null, null])
      expect(await stateAndCode("sel_direct_3")).toEqual(["west virginia", "US-WV"])

      // The module's own upsert, which is what the routes and one other spec call.
      await svc.upsertProfileForSeller("sel_direct_4", { state_code: "Maine", jurisdiction_code: "US-SC" })
      expect(await stateAndCode("sel_direct_4")).toEqual(["Maine", "US-ME"])
      await svc.upsertProfileForSeller("sel_direct_4", { state_code: null })
      expect(await stateAndCode("sel_direct_4")).toEqual([null, null])
    })

    describe("the module's events", () => {
      const UPDATED = "cottageFoodModuleService.cottage-food-profile.updated"
      const CREATED = "cottageFoodModuleService.cottage-food-profile.created"
      type Emitted = { name: string; id: string; internal: unknown; committed: boolean }

      /**
       * What the module asks the bus to emit while `run` runs. `committed`: at
       * the moment the event left, could another connection already read the
       * row with `permit` in it? An event that leaves before its write is
       * committed tells a subscriber about a row it cannot see yet.
       */
      const emittedBy = async (permit: string | null, run: () => Promise<unknown>): Promise<Emitted[]> => {
        const bus = (service() as unknown as ServiceInternals).eventBusModuleService_
        // Guards the guard: with no bus every list below would be empty, and equal.
        if (!bus) throw new Error("the cottage-food service holds no event bus")
        const emitted: Emitted[] = []
        const real = bus.emit.bind(bus)
        const spy = jest.spyOn(bus, "emit").mockImplementation(async (messages: unknown, options?: unknown) => {
          for (const message of (Array.isArray(messages) ? messages : [messages]) as Array<{ name: string; data?: { id?: string } }>) {
            if (!String(message.name).startsWith("cottageFoodModuleService.")) continue
            const id = String(message.data?.id)
            const [row] = await rows(`SELECT "permit_number" FROM "cottage_food_profile" WHERE "id" = ?`, [id])
            emitted.push({
              name: message.name,
              id,
              internal: (options as { internal?: unknown } | undefined)?.internal,
              committed: row !== undefined && row.permit_number === permit,
            })
          }
          return real(messages, options)
        })
        try {
          await run()
        } finally {
          spy.mockRestore()
        }
        return emitted.sort(byId)
      }

      it("an update emits what the generated update emitted before the override, once per row and after its commit, in every call shape; a create still does", async () => {
        const svc = service()
        const internals = svc as unknown as ServiceInternals
        // The generated update itself, as MedusaService built it: what a profile
        // update was before this phase put an override in front of it. Called
        // with `permit_number` only, so nothing is written around the derivation.
        const generated = Object.getPrototypeOf(CottageFoodModuleService.prototype) as GeneratedWriters
        expect(generated.updateCottageFoodProfiles).not.toBe(CottageFoodModuleService.prototype.updateCottageFoodProfiles)
        const generatedUpdate = (data: unknown, sharedContext?: unknown) => generated.updateCottageFoodProfiles.call(svc, data, sharedContext)

        // ---- creates: through the route, a row, a list ----
        const seller = await asSeller()
        const viaRouteCreate = await emittedBy(null, () => seller.post(ONBOARDING, { state_code: "SC" }))
        const id = String((await stored(seller.id)).id)
        expect(viaRouteCreate).toEqual([{ name: CREATED, id, internal: true, committed: true }])

        const viaCreate = await emittedBy("C-1", () => svc.createCottageFoodProfiles({ seller_id: "sel_events_a", state_code: "Ohio", permit_number: "C-1" }))
        const other = String((await stored("sel_events_a")).id)
        expect(viaCreate).toEqual([{ name: CREATED, id: other, internal: true, committed: true }])

        const viaCreateList = await emittedBy("C-2", () =>
          svc.createCottageFoodProfiles([
            { seller_id: "sel_events_b", permit_number: "C-2" },
            { seller_id: "sel_events_c", state_code: "Guam", permit_number: "C-2" },
          ])
        )
        const listed = [String((await stored("sel_events_b")).id), String((await stored("sel_events_c")).id)].sort()
        expect(viaCreateList).toEqual(listed.map((created) => ({ name: CREATED, id: created, internal: true, committed: true })))

        // ---- updates: the override beside the generated method, shape by shape ----
        const one = [{ name: UPDATED, id, internal: true, committed: true }]
        const two = [id, other].sort().map((row) => ({ name: UPDATED, id: row, internal: true, committed: true }))

        // Through the route.
        expect(await emittedBy("U-1", () => seller.patch(PROFILE, { state_code: "NC", permit_number: "U-1" }))).toEqual(one)
        expect(await stateAndCode(seller.id)).toEqual(["NC", "US-NC"])
        // Through the module's upsert.
        expect(await emittedBy("U-2", () => svc.upsertProfileForSeller(seller.id, { state_code: "Texas", permit_number: "U-2" }))).toEqual(one)

        // An object: naming a state (the locked path) and not naming one.
        expect(await emittedBy("U-3", () => svc.updateCottageFoodProfiles({ id, state_code: "Ohio", permit_number: "U-3" }))).toEqual(one)
        expect(await emittedBy("U-4", () => svc.updateCottageFoodProfiles({ id, permit_number: "U-4" }))).toEqual(one)
        expect(await emittedBy("G-1", () => generatedUpdate({ id, permit_number: "G-1" }))).toEqual(one)

        // A list.
        expect(
          await emittedBy("U-5", () =>
            svc.updateCottageFoodProfiles([
              { id, state_code: "Utah", permit_number: "U-5" },
              { id: other, permit_number: "U-5" },
            ])
          )
        ).toEqual(two)
        expect(
          await emittedBy("G-2", () =>
            generatedUpdate([
              { id, permit_number: "G-2" },
              { id: other, permit_number: "G-2" },
            ])
          )
        ).toEqual(two)

        // A selector.
        expect(
          await emittedBy("U-6", () => svc.updateCottageFoodProfiles({ selector: { seller_id: seller.id }, data: { state_code: "Iowa", permit_number: "U-6" } }))
        ).toEqual(one)
        expect(await emittedBy("G-3", () => generatedUpdate({ selector: { seller_id: seller.id }, data: { permit_number: "G-3" } }))).toEqual(one)
        expect(await stateAndCode(seller.id)).toEqual(["Iowa", "US-IA"])

        // A write that changes nothing emits nothing, with a state named and without.
        expect(await emittedBy("G-3", () => svc.updateCottageFoodProfiles({ id, permit_number: "G-3" }))).toEqual([])
        expect(await emittedBy("G-3", () => svc.updateCottageFoodProfiles({ id, state_code: "Iowa" }))).toEqual([])
        expect(await emittedBy("G-3", () => generatedUpdate({ id, permit_number: "G-3" }))).toEqual([])

        // Inside a caller's own transaction nothing is emitted by either: the
        // write is not committed until the caller says so.
        expect(
          await emittedBy("U-7", () =>
            internals.baseRepository_.transaction((transactionManager) =>
              svc.updateCottageFoodProfiles({ id, state_code: "Maine", permit_number: "U-7" }, { transactionManager })
            )
          )
        ).toEqual([])
        expect(
          await emittedBy("G-4", () =>
            internals.baseRepository_.transaction((transactionManager) => generatedUpdate({ id, permit_number: "G-4" }, { transactionManager }))
          )
        ).toEqual([])
        expect(await stateAndCode(seller.id)).toEqual(["Maine", "US-ME"])
      })
    })

    describe("the operator's backfill", () => {
      const ids = (list: Array<{ id: string }>) => list.map((entry) => entry.id).sort()

      it("a dry run writes nothing; apply fills what it reported and touches nothing else; a second apply changes nothing", async () => {
        // A profile saved through the route since the deploy: already right.
        const seller = await asSeller()
        await seller.post(PROFILE, { state_code: "Tennessee", permit_number: "TN-1" })
        const saved = await stored(seller.id)

        // Rows from before the column, and rows written around the service.
        await insertRow("p_fill", "South Carolina")
        await insertRow("p_fill_typed", "  s.c. ")
        await insertRow("p_right", "SC", "US-SC")
        await insertRow("p_none", null)
        await insertRow("p_blank", "   ")
        await insertRow("p_county", "Charleston County, SC")
        await insertRow("p_territory", "Puerto Rico")
        await insertRow("p_stale", "NC", "US-SC")
        await insertRow("p_stale_unreadable", "Ontario", "US-SC")
        await insertRow("p_deleted", "Georgia", null, new Date("2026-11-01T00:00:00Z"))

        const before = await table()
        expect(before).toHaveLength(11)

        // Dry run, as the operator types it with no word and with `dry-run`.
        await runBackfillScript({ container: getContainer(), args: [] } as never)
        await runBackfillScript({ container: getContainer(), args: ["dry-run"] } as never)
        expect(await table()).toEqual(before)

        const dry = await service().backfillJurisdictionCodes({ apply: false })
        expect(await table()).toEqual(before)
        expect(dry).toMatchObject({ apply: false, scanned: 11, unchanged: 6, written: [], skipped: [] })
        const planned = [...dry.would_write].sort(byId)
        expect(planned).toEqual([
          { id: "p_deleted", seller_id: "sel_p_deleted", state_code: "Georgia", from: null, to: "US-GA" },
          { id: "p_fill", seller_id: "sel_p_fill", state_code: "South Carolina", from: null, to: "US-SC" },
          { id: "p_fill_typed", seller_id: "sel_p_fill_typed", state_code: "  s.c. ", from: null, to: "US-SC" },
          { id: "p_stale", seller_id: "sel_p_stale", state_code: "NC", from: "US-SC", to: "US-NC" },
          { id: "p_stale_unreadable", seller_id: "sel_p_stale_unreadable", state_code: "Ontario", from: "US-SC", to: null },
        ])
        expect([...dry.unparseable].sort(byId)).toEqual([
          { id: "p_county", seller_id: "sel_p_county", state_code: "Charleston County, SC" },
          { id: "p_stale_unreadable", seller_id: "sel_p_stale_unreadable", state_code: "Ontario" },
          { id: "p_territory", seller_id: "sel_p_territory", state_code: "Puerto Rico" },
        ])

        // A word the script does not know is refused, and nothing is written.
        for (const args of [["--apply"], ["aply"], ["apply", "dry-run"]]) {
          await expect(runBackfillScript({ container: getContainer(), args } as never)).rejects.toThrow(/refused/)
        }
        expect(await table()).toEqual(before)

        // Apply, as the operator types it.
        await runBackfillScript({ container: getContainer(), args: ["apply"] } as never)
        const after = await table()

        // It filled exactly what the dry run reported...
        const expectedCodes = { ...codes(before), ...Object.fromEntries(planned.map((c) => [c.id, c.to])) }
        expect(codes(after)).toEqual(expectedCodes)
        expect(codes(after)).toEqual({
          [String(saved.id)]: "US-TN",
          p_blank: null,
          p_county: null,
          p_deleted: "US-GA",
          p_fill: "US-SC",
          p_fill_typed: "US-SC",
          p_none: null,
          p_right: "US-SC",
          p_stale: "US-NC",
          p_stale_unreadable: null,
          p_territory: null,
        })
        // ...and nothing else: every other column of every row is as it was.
        // state_code is the seller's text, spaces and all; updated_at did not move.
        expect(withoutCode(after)).toEqual(withoutCode(before))
        expect(after.find((r) => r.id === "p_fill_typed")?.state_code).toBe("  s.c. ")
        expect(after.find((r) => r.id === "p_county")?.state_code).toBe("Charleston County, SC")
        expect(after.find((r) => r.id === saved.id)).toEqual(saved)

        // A second apply, and a second dry run, find nothing to do.
        const again = await service().backfillJurisdictionCodes({ apply: true })
        expect(again).toMatchObject({ apply: true, scanned: 11, unchanged: 11, written: [], would_write: [], skipped: [] })
        expect(ids(again.unparseable)).toEqual(["p_county", "p_stale_unreadable", "p_territory"])
        await runBackfillScript({ container: getContainer(), args: ["apply"] } as never)
        expect(await table()).toEqual(after)
        expect((await service().backfillJurisdictionCodes({ apply: false })).would_write).toEqual([])
      })

      it("leaves a row a seller saved between its read and its write as the seller left it", async () => {
        await insertRow("p_raced", "SC")
        await insertRow("p_quiet", "Ohio")
        const svc = service()
        const internals = svc as unknown as BackfillInternals

        // The write alone, with a plan made from a state the row no longer holds.
        const stale: JurisdictionCodeChange = { id: "p_raced", seller_id: "sel_p_raced", state_code: "SC", from: null, to: "US-SC" }
        await svc.updateCottageFoodProfiles({ id: "p_raced", state_code: "North Carolina" })
        expect(await stateAndCode("sel_p_raced")).toEqual(["North Carolina", "US-NC"])
        expect(await internals.writeJurisdictionCode_(stale)).toBe(false)
        expect(await stateAndCode("sel_p_raced")).toEqual(["North Carolina", "US-NC"])

        // The same state, but the code moved under it: still not written.
        await pg().raw(`UPDATE "cottage_food_profile" SET "state_code" = 'SC', "jurisdiction_code" = 'US-GA' WHERE "id" = 'p_raced'`)
        expect(await internals.writeJurisdictionCode_(stale)).toBe(false)
        expect(await stateAndCode("sel_p_raced")).toEqual(["SC", "US-GA"])

        // A row that is gone is not written either, and that is not an error.
        expect(await internals.writeJurisdictionCode_({ ...stale, id: "p_missing" })).toBe(false)

        // The whole run, with a seller's save landing after the read. The real
        // read and the real write run; only their order is arranged here.
        await pg().raw(`UPDATE "cottage_food_profile" SET "state_code" = 'SC', "jurisdiction_code" = NULL WHERE "id" = 'p_raced'`)
        const read = internals.readProfileJurisdictions_.bind(svc)
        const racing = Object.create(svc) as CottageFoodModuleService & BackfillInternals
        racing.readProfileJurisdictions_ = async () => {
          const found = await read()
          await svc.updateCottageFoodProfiles({ id: "p_raced", state_code: "Vermont" })
          return found
        }
        const summary = await racing.backfillJurisdictionCodes({ apply: true })
        expect(ids(summary.written)).toEqual(["p_quiet"])
        expect(summary.skipped).toEqual([stale])
        expect(await stateAndCode("sel_p_raced")).toEqual(["Vermont", "US-VT"])
        expect(await stateAndCode("sel_p_quiet")).toEqual(["Ohio", "US-OH"])
        // Nothing is left for a second run.
        expect((await svc.backfillJurisdictionCodes({ apply: false })).would_write).toEqual([])
      })
    })

    // Last: it changes the table's shape for a moment and puts it back.
    it("the migration's own statements on a table that already has rows: no row is rewritten or lost, a second run is a no-op, and the backfill then fills them", async () => {
      const up = migrationSql("up")
      const down = migrationSql("down")
      const columns = async () =>
        (
          await rows(
            `SELECT "column_name" FROM information_schema.columns WHERE "table_schema" = current_schema() AND "table_name" = 'cottage_food_profile'`
          )
        ).map((r) => String(r.column_name))
      const fileNode = async () => (await rows(`SELECT relfilenode FROM pg_class WHERE oid = 'cottage_food_profile'::regclass`))[0].relfilenode
      const indexNames = async () =>
        (await rows(`SELECT "indexname" FROM pg_indexes WHERE "schemaname" = current_schema() AND "tablename" = 'cottage_food_profile'`)).map((r) =>
          String(r.indexname)
        )

      try {
        // The table as the deploy before this one left it: no column, no index, and rows.
        await runSql(down)
        expect(await columns()).not.toContain("jurisdiction_code")
        expect(await indexNames()).not.toContain("IDX_cottage_food_profile_jurisdiction_code")
        await pg().raw(
          `INSERT INTO "cottage_food_profile" ("id", "seller_id", "state_code", "permit_number", "deleted_at") VALUES
             ('old_sc', 'sel_old_sc', 'South Carolina', 'SC-1', NULL),
             ('old_county', 'sel_old_county', 'Charleston County, SC', NULL, NULL),
             ('old_none', 'sel_old_none', NULL, NULL, NULL),
             ('old_deleted', 'sel_old_deleted', 'nc', NULL, now())`
        )
        const before = await table()
        expect(before).toHaveLength(4)
        const node = await fileNode()

        // The deploy.
        await runSql(up)
        expect(await columns()).toContain("jurisdiction_code")
        expect(await indexNames()).toContain("IDX_cottage_food_profile_jurisdiction_code")
        // Adding the column rewrote nothing: the table is the same file on disk.
        expect(await fileNode()).toBe(node)
        const migrated = await table()
        // Every row is still there, unchanged, reading NULL in the new column. Nothing was backfilled.
        expect(withoutCode(migrated)).toEqual(before)
        expect(codes(migrated)).toEqual({ old_sc: null, old_county: null, old_none: null, old_deleted: null })

        // Run again (a retried deploy): nothing changes and nothing fails.
        await runSql(up)
        expect(await table()).toEqual(migrated)
        expect(await fileNode()).toBe(node)

        // The operator's script fills them.
        await runBackfillScript({ container: getContainer(), args: [] } as never)
        expect(await table()).toEqual(migrated)
        await runBackfillScript({ container: getContainer(), args: ["apply"] } as never)
        const filled = await table()
        expect(codes(filled)).toEqual({ old_sc: "US-SC", old_county: null, old_none: null, old_deleted: "US-NC" })
        expect(withoutCode(filled)).toEqual(before)

        // And the migration run once more after that does not take the codes away.
        await runSql(up)
        expect(await table()).toEqual(filled)

        // down takes the column and the index out and leaves the rest of each row; up brings an empty column back.
        await runSql(down)
        expect(await table()).toEqual(before)
        expect(await indexNames()).not.toContain("IDX_cottage_food_profile_jurisdiction_code")
        await runSql(down)
      } finally {
        await runSql(up)
      }
      expect(await columns()).toContain("jurisdiction_code")
      expect(codes(await table())).toEqual({ old_sc: null, old_county: null, old_none: null, old_deleted: null })
    })
  },
})
