import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys, MedusaError, Modules } from "@medusajs/framework/utils"
import { PORTAL_BUILD_MODULE } from "../../src/modules/portal-build"
import type PortalBuildModuleService from "../../src/modules/portal-build/service"
import { parsePortalAnswers, type PortalAnswersInput } from "../../src/modules/portal-build/answers"
import { applyFingerprint, decide, decisionDigest } from "../../src/modules/portal-build/decide"
import { eraseCustomerAcrossRegistry, readCustomerDataAcrossRegistry } from "../../src/lib/customer-erasure"

jest.setTimeout(300 * 1000)

/**
 * The portal-build module (docs/contracts/unified-portal-v1.md) on a database
 * built from the migrations, as production's is: the boot runs every module's
 * migration, this one's included, and the service is resolved from the
 * container by its imported key.
 *
 * No route exists yet (plan phases B2 and B3). What is proved here is what
 * those routes will lean on: the migration built the tables and the three
 * unique indexes; the database refuses a second build per customer, a second
 * version N and a reused idempotency key; the service's compare-and-set,
 * replay and refusals hold under concurrency; and the customer erasure and
 * export reach both tables.
 *
 * Customer ids are made up: neither table has a foreign key to `customer`,
 * and nothing here signs in.
 */
type Knex = {
  raw: (sql: string, bindings?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }>
  transaction: () => Promise<Knex & { commit: () => Promise<void>; rollback: () => Promise<void> }>
}

medusaIntegrationTestRunner({
  inApp: true,
  testSuite: ({ getContainer }) => {
    const container = () => getContainer() as unknown as { resolve: <T = unknown>(key: string) => T }
    const pg = () => container().resolve<Knex>(ContainerRegistrationKeys.PG_CONNECTION)
    const service = () => container().resolve<PortalBuildModuleService>(PORTAL_BUILD_MODULE)

    const uid = () => `${Date.now().toString(36)}${Math.floor(Math.random() * 1e9).toString(36)}`
    const newCustomer = () => `cus_portal${uid()}`
    const newKey = () => `key-${uid()}-${uid()}`.slice(0, 64).padEnd(16, "x")
    const digestOf = (input: PortalAnswersInput) => decisionDigest(decide(parsePortalAnswers(input)))

    async function rejection(promise: Promise<unknown>): Promise<{ code?: string; constraint?: string; message?: string }> {
      try {
        await promise
      } catch (error) {
        return error as { code?: string; constraint?: string; message?: string }
      }
      throw new Error("expected the database to refuse the write")
    }

    const SELLER_ANSWERS: PortalAnswersInput = {
      goals: { main: "grow_or_make", others: ["get_needs_met"] },
      resources: { selected: ["land", "time", "transportation"] },
      participation: { time: "some", selling_with: "with_others" },
      stall: { playbook: "harvest", roles: ["cycle"] },
    }

    describe("the migration", () => {
      it("ran, and built both tables with every model column and no raw_* companion", async () => {
        const ran = await pg().raw(`SELECT "name" FROM "mikro_orm_migrations" WHERE "name" = ?`, [
          "Migration20261122000100CreatePortalBuild",
        ])
        expect(ran.rows).toHaveLength(1)

        const columns = async (table: string) =>
          (
            await pg().raw(
              `SELECT "column_name" FROM information_schema.columns WHERE "table_schema" = current_schema() AND "table_name" = ? ORDER BY "column_name"`,
              [table]
            )
          ).rows.map((r) => r.column_name)
        expect(await columns("portal_build")).toEqual(
          ["applied_version", "created_at", "customer_id", "deleted_at", "draft_answers", "draft_revision", "id", "schema_version", "updated_at"]
        )
        expect(await columns("portal_build_version")).toEqual(
          [
            "answers",
            "created_at",
            "customer_id",
            "decision",
            "deleted_at",
            "draft_revision",
            "id",
            "idempotency_key",
            "request_fingerprint",
            "schema_version",
            "updated_at",
            "version",
          ]
        )
      })

      it("made the three unique indexes, each scoped to live rows as the DML scopes every index", async () => {
        const { rows } = await pg().raw(
          `SELECT "indexname", "indexdef" FROM pg_indexes
            WHERE "schemaname" = current_schema() AND "tablename" IN ('portal_build', 'portal_build_version')
              AND "indexdef" LIKE 'CREATE UNIQUE INDEX%' AND "indexname" <> "tablename" || '_pkey'
            ORDER BY "indexname"`
        )
        expect(rows.map((r) => [r.indexname, String(r.indexdef).replace(/^.* USING btree /, "")])).toEqual([
          ["IDX_portal_build_customer_id_unique", "(customer_id) WHERE (deleted_at IS NULL)"],
          ["IDX_portal_build_version_customer_idempotency_key_unique", "(customer_id, idempotency_key) WHERE (deleted_at IS NULL)"],
          ["IDX_portal_build_version_customer_version_unique", "(customer_id, version) WHERE (deleted_at IS NULL)"],
        ])
      })
    })

    describe("the database refuses", () => {
      const insertBuild = (customer: string) =>
        pg().raw(
          `INSERT INTO "portal_build" ("id", "customer_id", "draft_revision", "draft_answers") VALUES (?, ?, 1, '{}'::jsonb)`,
          [`pbld_${uid()}`, customer]
        )
      const insertVersion = (customer: string, version: number, key: string) =>
        pg().raw(
          `INSERT INTO "portal_build_version" ("id", "customer_id", "version", "idempotency_key", "request_fingerprint", "draft_revision", "answers", "decision")
           VALUES (?, ?, ?, ?, 'fp', 1, '{}'::jsonb, '{}'::jsonb)`,
          [`pbv_${uid()}`, customer, version, key]
        )

      it("a second build row for one customer", async () => {
        const customer = newCustomer()
        await insertBuild(customer)
        const error = await rejection(insertBuild(customer))
        expect(error.code).toBe("23505")
        expect(error.constraint).toBe("IDX_portal_build_customer_id_unique")
        // Another customer is unaffected.
        await insertBuild(newCustomer())
      })

      it("a second version with the same number for one customer", async () => {
        const customer = newCustomer()
        await insertVersion(customer, 1, newKey())
        const error = await rejection(insertVersion(customer, 1, newKey()))
        expect(error.code).toBe("23505")
        expect(error.constraint).toBe("IDX_portal_build_version_customer_version_unique")
        await insertVersion(newCustomer(), 1, newKey())
      })

      it("a reused idempotency key for one customer, while another customer may use the same key", async () => {
        const customer = newCustomer()
        const key = newKey()
        await insertVersion(customer, 1, key)
        const error = await rejection(insertVersion(customer, 2, key))
        expect(error.code).toBe("23505")
        expect(error.constraint).toBe("IDX_portal_build_version_customer_idempotency_key_unique")
        await insertVersion(newCustomer(), 1, key)
      })
    })

    describe("the service, resolved by its imported key", () => {
      it("saves a draft only from the revision it names, and keeps free text intact", async () => {
        const customer = newCustomer()
        const svc = service()
        const tricky = `O'Neil \\ "Who?" 🌱`

        const first = await svc.saveDraft(customer, { base_revision: 0, answers: { display_name: tricky } })
        expect(first).toMatchObject({ ok: true, build: { customer_id: customer, draft_revision: 1, applied_version: null } })
        expect(first.ok && first.build.draft_answers).toEqual({ display_name: tricky })
        expect(first.ok && first.build.id).toMatch(/^pbld_/)

        const second = await svc.saveDraft(customer, { base_revision: 1, answers: { goals: { main: "get_needs_met" } } })
        expect(second).toMatchObject({ ok: true, build: { draft_revision: 2, draft_answers: { goals: { main: "get_needs_met" } } } })

        expect(await svc.saveDraft(customer, { base_revision: 1, answers: {} })).toEqual({
          ok: false,
          reason: "revision_conflict",
          current_revision: 2,
        })
        // "I have no draft" when one exists is a conflict, not a second row.
        expect(await svc.saveDraft(customer, { base_revision: 0, answers: {} })).toEqual({
          ok: false,
          reason: "revision_conflict",
          current_revision: 2,
        })
        // A customer with no draft is at revision 0.
        expect(await svc.saveDraft(newCustomer(), { base_revision: 3, answers: {} })).toEqual({
          ok: false,
          reason: "revision_conflict",
          current_revision: 0,
        })
        const rows = await pg().raw(`SELECT "draft_revision", "draft_answers" FROM "portal_build" WHERE "customer_id" = ?`, [customer])
        expect(rows.rows).toEqual([{ draft_revision: 2, draft_answers: { goals: { main: "get_needs_met" } } }])
      })

      it("lets exactly one of several saves from the same revision win", async () => {
        const customer = newCustomer()
        const svc = service()
        const results = await Promise.all(
          Array.from({ length: 6 }, (_, i) =>
            svc.saveDraft(customer, { base_revision: 0, answers: { display_name: `attempt ${i}` } })
          )
        )
        expect(results.filter((r) => r.ok)).toHaveLength(1)
        expect(results.filter((r) => !r.ok)).toEqual(
          Array.from({ length: 5 }, () => ({ ok: false, reason: "revision_conflict", current_revision: 1 }))
        )
        const again = await Promise.all(
          Array.from({ length: 6 }, (_, i) => svc.saveDraft(customer, { base_revision: 1, answers: { display_name: `again ${i}` } }))
        )
        expect(again.filter((r) => r.ok)).toHaveLength(1)
        const { rows } = await pg().raw(`SELECT "draft_revision" FROM "portal_build" WHERE "customer_id" = ?`, [customer])
        expect(rows).toEqual([{ draft_revision: 2 }])
      })

      /** A member with the seller draft saved (revision 1) and applied once (version 1). */
      async function appliedOnce() {
        const customer = newCustomer()
        const svc = service()
        const saved = await svc.saveDraft(customer, { base_revision: 0, answers: SELLER_ANSWERS })
        expect(saved.ok).toBe(true)
        const digest = digestOf(SELLER_ANSWERS)
        const key = newKey()
        const applied = await svc.applyDraft(customer, { revision: 1, preview_digest: digest, idempotency_key: key })
        if (!applied.ok) throw new Error(`apply refused: ${JSON.stringify(applied)}`)
        return { customer, svc, digest, key, applied }
      }
      const versionCount = async (customer: string) =>
        (await pg().raw(`SELECT count(*)::int AS "n" FROM "portal_build_version" WHERE "customer_id" = ?`, [customer])).rows[0].n
      const appliedVersionOf = async (customer: string) =>
        (await pg().raw(`SELECT "applied_version" FROM "portal_build" WHERE "customer_id" = ?`, [customer])).rows[0]?.applied_version

      it("applies the draft it previewed as version 1, snapshotting the answers and the decision", async () => {
        const { customer, svc, digest, key, applied } = await appliedOnce()
        expect(applied).toMatchObject({ ok: true, replayed: false, version: { version: 1, draft_revision: 1, idempotency_key: key } })
        expect(applied.version.id).toMatch(/^pbv_/)
        expect(applied.version.request_fingerprint).toBe(applyFingerprint({ revision: 1, preview_digest: digest }))
        expect(applied.version.decision).toEqual(JSON.parse(JSON.stringify(decide(parsePortalAnswers(SELLER_ANSWERS)))))
        expect(applied.version.answers).toEqual(parsePortalAnswers(SELLER_ANSWERS))

        const read = await svc.retrieveForCustomer(customer)
        expect(read.build?.applied_version).toBe(1)
        expect(read.build?.draft_revision).toBe(1)
        expect(read.applied?.id).toBe(applied.version.id)
      })

      it("replays a retry of the same apply with the same version, writing nothing new", async () => {
        const { customer, svc, digest, key, applied } = await appliedOnce()
        const replay = await svc.applyDraft(customer, { revision: 1, preview_digest: digest, idempotency_key: key })
        expect(replay).toMatchObject({ ok: true, replayed: true, version: { id: applied.version.id, version: 1 } })
        expect(await versionCount(customer)).toBe(1)
      })

      it("refuses the same key for a different request", async () => {
        const { customer, svc, digest, key } = await appliedOnce()
        expect(await svc.applyDraft(customer, { revision: 2, preview_digest: digest, idempotency_key: key })).toEqual({
          ok: false,
          reason: "idempotency_key_reused",
        })
        expect(await versionCount(customer)).toBe(1)
      })

      it("after the draft moves on, refuses its old revision but still replays the first key", async () => {
        const { customer, svc, digest, key, applied } = await appliedOnce()
        const moved = await svc.saveDraft(customer, { base_revision: 1, answers: { ...SELLER_ANSWERS, stall: { playbook: "stall" } } })
        expect(moved.ok).toBe(true)
        expect(await svc.applyDraft(customer, { revision: 1, preview_digest: digest, idempotency_key: newKey() })).toEqual({
          ok: false,
          reason: "revision_conflict",
          current_revision: 2,
        })
        expect(await svc.applyDraft(customer, { revision: 1, preview_digest: digest, idempotency_key: key })).toMatchObject({
          ok: true,
          replayed: true,
          version: { id: applied.version.id },
        })
      })

      it("refuses a digest that is not the decision of the draft as it stands, and says the current one", async () => {
        const { customer, svc, digest } = await appliedOnce()
        await svc.saveDraft(customer, { base_revision: 1, answers: { ...SELLER_ANSWERS, stall: { playbook: "stall" } } })
        expect(await svc.applyDraft(customer, { revision: 2, preview_digest: digest, idempotency_key: newKey() })).toEqual({
          ok: false,
          reason: "preview_changed",
          preview_digest: digestOf({ ...SELLER_ANSWERS, stall: { playbook: "stall" } }),
        })
        expect(await versionCount(customer)).toBe(1)
      })

      it("rebuilds as the next version and leaves the earlier one exactly as it was", async () => {
        const { customer, svc, applied } = await appliedOnce()
        const changed = { ...SELLER_ANSWERS, stall: { playbook: "stall" as const } }
        await svc.saveDraft(customer, { base_revision: 1, answers: changed })
        const before = (await pg().raw(`SELECT * FROM "portal_build_version" WHERE "id" = ?`, [applied.version.id])).rows[0]
        const rebuilt = await svc.applyDraft(customer, { revision: 2, preview_digest: digestOf(changed), idempotency_key: newKey() })
        expect(rebuilt).toMatchObject({ ok: true, replayed: false, version: { version: 2, draft_revision: 2 } })
        const after = (await pg().raw(`SELECT * FROM "portal_build_version" WHERE "id" = ?`, [applied.version.id])).rows[0]
        expect(after).toEqual(before)
        expect(await appliedVersionOf(customer)).toBe(2)
        expect(await versionCount(customer)).toBe(2)
        // Apply leaves the draft where it was.
        const draft = (await pg().raw(`SELECT "draft_revision" FROM "portal_build" WHERE "customer_id" = ?`, [customer])).rows[0]
        expect(draft).toEqual({ draft_revision: 2 })
      })

      it("refuses to apply a draft with no main goal, and anything for a customer with no draft", async () => {
        const customer = newCustomer()
        const svc = service()
        await svc.saveDraft(customer, { base_revision: 0, answers: { resources: { selected: ["land"] } } })
        expect(
          await svc.applyDraft(customer, { revision: 1, preview_digest: digestOf({ resources: { selected: ["land"] } }), idempotency_key: newKey() })
        ).toEqual({ ok: false, reason: "draft_incomplete", missing: ["goals.main"] })
        expect(
          await svc.applyDraft(newCustomer(), { revision: 1, preview_digest: digestOf({}), idempotency_key: newKey() })
        ).toEqual({ ok: false, reason: "revision_conflict", current_revision: 0 })
        const { rows } = await pg().raw(`SELECT count(*)::int AS "n" FROM "portal_build_version" WHERE "customer_id" = ?`, [customer])
        expect(rows[0].n).toBe(0)
      })

      it("writes one version for concurrent applies with one key, and distinct numbers for different keys", async () => {
        const customer = newCustomer()
        const svc = service()
        await svc.saveDraft(customer, { base_revision: 0, answers: SELLER_ANSWERS })
        const digest = digestOf(SELLER_ANSWERS)

        const key = newKey()
        const same = await Promise.all(
          Array.from({ length: 5 }, () => svc.applyDraft(customer, { revision: 1, preview_digest: digest, idempotency_key: key }))
        )
        expect(same.every((r) => r.ok)).toBe(true)
        expect(same.filter((r) => r.ok && !r.replayed)).toHaveLength(1)
        expect(new Set(same.map((r) => (r.ok ? r.version.id : "")))).toEqual(new Set([same[0].ok ? same[0].version.id : ""]))

        const different = await Promise.all(
          Array.from({ length: 4 }, () => svc.applyDraft(customer, { revision: 1, preview_digest: digest, idempotency_key: newKey() }))
        )
        expect(different.every((r) => r.ok && !r.replayed)).toBe(true)
        expect(different.map((r) => (r.ok ? r.version.version : 0)).sort()).toEqual([2, 3, 4, 5])
        expect(await appliedVersionOf(customer)).toBe(5)
      })

      it("answers a key another transaction commits first as that apply's replay or refusal", async () => {
        // The unique index is the backstop the row lock normally makes
        // unnecessary. Here a raw transaction holds an uncommitted version
        // with the key the service is about to use, so the service's own
        // existence check cannot see it and its insert waits on the index.
        const customer = newCustomer()
        const svc = service()
        await svc.saveDraft(customer, { base_revision: 0, answers: SELLER_ANSWERS })
        const digest = digestOf(SELLER_ANSWERS)
        const key = newKey()

        const trx = await pg().transaction()
        await trx.raw(
          `INSERT INTO "portal_build_version" ("id", "customer_id", "version", "idempotency_key", "request_fingerprint", "draft_revision", "answers", "decision")
           VALUES (?, ?, 7, ?, 'another-request', 1, '{}'::jsonb, '{}'::jsonb)`,
          [`pbv_${uid()}`, customer, key]
        )
        const pending = svc.applyDraft(customer, { revision: 1, preview_digest: digest, idempotency_key: key })
        await new Promise((resolve) => setTimeout(resolve, 750))
        await trx.commit()
        expect(await pending).toEqual({ ok: false, reason: "idempotency_key_reused" })
      })

      it("answers a version number another transaction commits first as a conflict", async () => {
        const customer = newCustomer()
        const svc = service()
        await svc.saveDraft(customer, { base_revision: 0, answers: SELLER_ANSWERS })
        const digest = digestOf(SELLER_ANSWERS)

        const trx = await pg().transaction()
        await trx.raw(
          `INSERT INTO "portal_build_version" ("id", "customer_id", "version", "idempotency_key", "request_fingerprint", "draft_revision", "answers", "decision")
           VALUES (?, ?, 1, ?, 'another-request', 1, '{}'::jsonb, '{}'::jsonb)`,
          [`pbv_${uid()}`, customer, newKey()]
        )
        const pending = svc.applyDraft(customer, { revision: 1, preview_digest: digest, idempotency_key: newKey() })
        await new Promise((resolve) => setTimeout(resolve, 750))
        await trx.commit()
        expect(await pending).toEqual({ ok: false, reason: "revision_conflict", current_revision: 1 })
      })

      it("refuses the generated writes on the registered instance", async () => {
        const customer = newCustomer()
        const svc = service()
        await svc.saveDraft(customer, { base_revision: 0, answers: SELLER_ANSWERS })
        const applied = await svc.applyDraft(customer, {
          revision: 1,
          preview_digest: digestOf(SELLER_ANSWERS),
          idempotency_key: newKey(),
        })
        if (!applied.ok) throw new Error("apply failed")
        const generated = svc as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>
        for (const [method, arg] of [
          ["updatePortalBuildVersions", { id: applied.version.id, version: 9 }],
          ["softDeletePortalBuildVersions", [applied.version.id]],
          ["deletePortalBuildVersions", [applied.version.id]],
          ["createPortalBuildVersions", { customer_id: customer }],
          ["updatePortalBuilds", { id: applied.version.id, draft_revision: 0 }],
          ["softDeletePortalBuilds", [applied.version.id]],
          ["deletePortalBuilds", [applied.version.id]],
        ] as const) {
          const error = (await rejection(generated[method](arg))) as unknown as MedusaError
          expect([method, error.type]).toEqual([method, MedusaError.Types.NOT_ALLOWED])
        }
        const row = (await pg().raw(`SELECT "version", "deleted_at" FROM "portal_build_version" WHERE "id" = ?`, [applied.version.id])).rows[0]
        expect(row).toEqual({ version: 1, deleted_at: null })
      })

      it("two customers with the same answers and the same key each get their own version, and only their own answers", async () => {
        // The key is scoped per customer: B's apply must not find A's version
        // under the same key, even when B's fingerprint matches it exactly.
        const svc = service()
        const a = newCustomer()
        const b = newCustomer()
        const key = newKey()
        const answersA = { goals: { main: "grow_or_make" as const }, display_name: "Private A" }
        const answersB = { goals: { main: "grow_or_make" as const }, display_name: "Private B" }
        const digest = digestOf(answersA)
        expect(digestOf(answersB)).toBe(digest)
        await svc.saveDraft(a, { base_revision: 0, answers: answersA })
        await svc.saveDraft(b, { base_revision: 0, answers: answersB })
        const ra = await svc.applyDraft(a, { revision: 1, preview_digest: digest, idempotency_key: key })
        const rb = await svc.applyDraft(b, { revision: 1, preview_digest: digest, idempotency_key: key })
        expect(ra).toMatchObject({ ok: true, replayed: false, version: { customer_id: a, answers: { display_name: "Private A" } } })
        expect(rb).toMatchObject({ ok: true, replayed: false, version: { customer_id: b, answers: { display_name: "Private B" } } })
        expect(await versionCount(a)).toBe(1)
        expect(await versionCount(b)).toBe(1)
      })

      it("each customer's applied version is their own, though another customer applied the same number first", async () => {
        const first = await appliedOnce()
        const second = await appliedOnce()
        const read = await second.svc.retrieveForCustomer(second.customer)
        expect(read.applied?.customer_id).toBe(second.customer)
        expect(read.applied?.id).toBe(second.applied.version.id)
        expect((await first.svc.retrieveForCustomer(first.customer)).applied?.customer_id).toBe(first.customer)
      })

      it("apply leaves the draft's updated_at alone", async () => {
        const customer = newCustomer()
        const svc = service()
        await svc.saveDraft(customer, { base_revision: 0, answers: SELLER_ANSWERS })
        const before = (await pg().raw(`SELECT "updated_at" FROM "portal_build" WHERE "customer_id" = ?`, [customer])).rows[0]
        await new Promise((resolve) => setTimeout(resolve, 50))
        const applied = await svc.applyDraft(customer, { revision: 1, preview_digest: digestOf(SELLER_ANSWERS), idempotency_key: newKey() })
        expect(applied.ok).toBe(true)
        const after = (await pg().raw(`SELECT "updated_at", "applied_version" FROM "portal_build" WHERE "customer_id" = ?`, [customer])).rows[0]
        expect(after).toEqual({ updated_at: before.updated_at, applied_version: 1 })
      })

      it("applies a stored draft the vocabulary has partly outgrown, without the values it no longer has", async () => {
        const customer = newCustomer()
        const svc = service()
        await svc.saveDraft(customer, { base_revision: 0, answers: SELLER_ANSWERS })
        // As if a resource key and a time answer had since been retired.
        await pg().raw(
          `UPDATE "portal_build" SET "draft_answers" = jsonb_set(jsonb_set("draft_answers", '{resources,selected}', '["land","retired_key"]'), '{participation,time}', '"forever"') WHERE "customer_id" = ?`,
          [customer]
        )
        const remaining = { ...SELLER_ANSWERS, resources: { selected: ["land" as const] }, participation: { selling_with: "with_others" as const } }
        const applied = await svc.applyDraft(customer, { revision: 1, preview_digest: digestOf(remaining), idempotency_key: newKey() })
        expect(applied).toMatchObject({ ok: true, replayed: false })
        if (!applied.ok) throw new Error("unreachable")
        expect(applied.version.answers).toEqual(parsePortalAnswers(remaining))
      })

      it("refuses a save once the customer record carries the deletion's marker, and writes nothing", async () => {
        const svc = service()
        const [closing] = await container().resolve<{ createCustomers: (d: unknown[]) => Promise<Array<{ id: string }>> }>(Modules.CUSTOMER).createCustomers([
          { email: `closing-${uid()}@example.com` },
        ])
        const [closed] = await container().resolve<{ createCustomers: (d: unknown[]) => Promise<Array<{ id: string }>> }>(Modules.CUSTOMER).createCustomers([
          { email: `closed-${uid()}@example.com` },
        ])
        // One with a draft already, one without: the deletion's step 2 then marks both.
        expect((await svc.saveDraft(closing.id, { base_revision: 0, answers: SELLER_ANSWERS })).ok).toBe(true)
        const customers = container().resolve<{ updateCustomers: (id: string, d: unknown) => Promise<unknown> }>(Modules.CUSTOMER)
        for (const id of [closing.id, closed.id]) {
          await customers.updateCustomers(id, { metadata: { deleted_at: new Date().toISOString(), deletion_reason: "customer_self_service" } })
        }
        expect(await svc.saveDraft(closed.id, { base_revision: 0, answers: SELLER_ANSWERS })).toEqual({ ok: false, reason: "account_closed" })
        expect(await svc.saveDraft(closing.id, { base_revision: 1, answers: {} })).toEqual({ ok: false, reason: "account_closed" })
        const rows = await pg().raw(`SELECT "customer_id", "draft_revision" FROM "portal_build" WHERE "customer_id" IN (?, ?)`, [closing.id, closed.id])
        expect(rows.rows).toEqual([{ customer_id: closing.id, draft_revision: 1 }])
        // A live customer row is not refused.
        const [live] = await container().resolve<{ createCustomers: (d: unknown[]) => Promise<Array<{ id: string }>> }>(Modules.CUSTOMER).createCustomers([
          { email: `live-${uid()}@example.com` },
        ])
        expect((await svc.saveDraft(live.id, { base_revision: 0, answers: {} })).ok).toBe(true)
      })

      it("shows a build only to its own customer", async () => {
        const { customer, svc, applied } = await appliedOnce()
        expect(await svc.retrieveForCustomer(newCustomer())).toEqual({ build: null, applied: null })
        const mine = await svc.retrieveForCustomer(customer)
        expect(mine.build?.customer_id).toBe(customer)
        expect(mine.applied?.id).toBe(applied.version.id)
      })
    })

    describe("the customer's data rights", () => {
      it("exports both tables to their customer, and the erasure deletes both and nobody else's", async () => {
        const svc = service()
        const leaving = newCustomer()
        const staying = newCustomer()
        for (const customer of [leaving, staying]) {
          await svc.saveDraft(customer, { base_revision: 0, answers: SELLER_ANSWERS })
          const applied = await svc.applyDraft(customer, {
            revision: 1,
            preview_digest: digestOf(SELLER_ANSWERS),
            idempotency_key: newKey(),
          })
          expect(applied.ok).toBe(true)
        }

        const exported = await readCustomerDataAcrossRegistry(container() as never, leaving)
        expect(exported.portal_build).toEqual([expect.objectContaining({ customer_id: leaving, draft_revision: 1 })])
        expect(exported.portal_build_version).toEqual([expect.objectContaining({ customer_id: leaving, version: 1 })])

        const results = await eraseCustomerAcrossRegistry(container() as never, leaving)
        expect(results.filter((r) => r.entity.startsWith("portal_build"))).toEqual([
          { entity: "portal_build", action: "delete", rows: 1 },
          { entity: "portal_build_version", action: "delete", rows: 1 },
        ])
        const count = async (table: string, customer: string) =>
          (await pg().raw(`SELECT count(*)::int AS "n" FROM "${table}" WHERE "customer_id" = ?`, [customer])).rows[0].n
        expect(await count("portal_build", leaving)).toBe(0)
        expect(await count("portal_build_version", leaving)).toBe(0)
        expect(await count("portal_build", staying)).toBe(1)
        expect(await count("portal_build_version", staying)).toBe(1)
      })
    })
  },
})
