import jwt from "jsonwebtoken"
import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { parsePortalAnswers, type PortalAnswersInput } from "../../src/modules/portal-build/answers"
import { decide, decisionDigest } from "../../src/modules/portal-build/decide"
import { createPublishableKeyToken } from "./_publishable-key"
import { newTestPassword } from "./helpers/test-password"

jest.setTimeout(240 * 1000)

/**
 * GET/PUT /store/portal/build and POST /store/portal/build/apply
 * (docs/contracts/unified-portal-v1.md §4, §5, §10) on the real server and a
 * migrated database: validation, the route-written 409 and 422 bodies,
 * deterministic previews, idempotent replay, a reused key refused, only the
 * caller's own build visible, and a deleted account's leftover token writing
 * nothing.
 *
 * Logins are made through the auth module and tokens carry the claims Medusa
 * mints, so this file spends none of the auth limiter.
 */
medusaIntegrationTestRunner({
  inApp: true,
  env: { FF_UNIFIED_PORTAL_V1: "true" },
  testSuite: ({ api, getContainer }) => {
    /* eslint-disable @typescript-eslint/no-explicit-any */
    const container = () => getContainer() as any
    const call = <T = any>(p: Promise<T>) => p.catch((e: any) => e.response)
    let n = 0
    const uid = () => `${Date.now().toString(36)}${(++n).toString(36)}`
    const auth = () => container().resolve(Modules.AUTH)
    const pg = () => container().resolve(ContainerRegistrationKeys.PG_CONNECTION)

    let pak = ""
    beforeEach(async () => {
      pak = await createPublishableKeyToken(getContainer)
    })

    /** A shopper login, its customer, and a customer token with the claims Medusa mints. */
    async function shopper(prefix = "member") {
      const email = `${prefix}-${uid()}@example.com`
      await auth().register("emailpass", { body: { email, password: newTestPassword(prefix) } } as any)
      const [provider] = await auth().listProviderIdentities({ entity_id: email, provider: "emailpass" })
      const [customer] = await container().resolve(Modules.CUSTOMER).createCustomers([{ email, has_account: true }])
      await auth().updateAuthIdentities([{ id: provider.auth_identity_id, app_metadata: { customer_id: customer.id } }])
      const token = jwt.sign(
        { actor_id: customer.id, actor_type: "customer", auth_identity_id: provider.auth_identity_id, app_metadata: { customer_id: customer.id }, user_metadata: {} },
        process.env.JWT_SECRET as string,
        { expiresIn: "1h" }
      )
      return { customerId: customer.id as string, authIdentityId: provider.auth_identity_id as string, token }
    }

    const headers = (token?: string, key?: string) => ({
      headers: {
        "x-publishable-api-key": pak,
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...(key ? { "idempotency-key": key } : {}),
      },
    })
    const get = (token?: string) => call(api.get("/store/portal/build", headers(token)))
    const put = (token: string | undefined, body: unknown) => call(api.put("/store/portal/build", body, headers(token)))
    const apply = (token: string | undefined, body: unknown, key?: string) =>
      call(api.post("/store/portal/build/apply", body, headers(token, key)))
    const newKey = () => `key-${uid()}-${uid()}`.padEnd(16, "x")
    const digestOf = (answers: PortalAnswersInput) => decisionDigest(decide(parsePortalAnswers(answers)))
    const rowsOf = async (customerId: string) => ({
      builds: (await pg().raw(`SELECT count(*)::int AS n FROM portal_build WHERE customer_id = ?`, [customerId])).rows[0].n,
      versions: (await pg().raw(`SELECT count(*)::int AS n FROM portal_build_version WHERE customer_id = ?`, [customerId])).rows[0].n,
    })

    const SELLER: PortalAnswersInput = {
      goals: { main: "grow_or_make", others: ["get_needs_met"] },
      resources: { selected: ["land", "time"] },
      participation: { selling_with: "with_others" },
    }

    it("flag off: 404 feature_disabled on every route, before auth; flag on: 401 anonymous", async () => {
      const { token } = await shopper()
      const before = process.env.FF_UNIFIED_PORTAL_V1
      process.env.FF_UNIFIED_PORTAL_V1 = "false"
      try {
        for (const res of [await get(), await get(token), await put(token, { base_revision: 0, answers: {} }), await apply(token, {}, newKey())]) {
          expect({ status: res.status, type: res.data?.type }).toEqual({ status: 404, type: "feature_disabled" })
        }
      } finally {
        process.env.FF_UNIFIED_PORTAL_V1 = before
      }
      for (const res of [await get(), await put(undefined, { base_revision: 0, answers: {} }), await apply(undefined, {}, newKey())]) {
        expect({ status: res.status, data: res.data }).toEqual({ status: 401, data: { message: "Unauthorized" } })
      }
    })

    it("GET with no draft: revision 0, empty answers, the empty build's preview, nothing applied, nothing written", async () => {
      const me = await shopper()
      const res = await get(me.token)
      expect(res.status).toBe(200)
      expect(res.data.build).toEqual({
        scope: "member",
        draft: { revision: 0, answers: {}, dropped: [], updated_at: null },
        preview: { digest: digestOf({}), apply_ready: false, missing: ["goals.main"], decision: JSON.parse(JSON.stringify(decide({}))) },
        applied: null,
      })
      expect(await rowsOf(me.customerId)).toEqual({ builds: 0, versions: 0 })
    })

    it("PUT refuses what the contract does not allow with 400, quoting no value, and writes nothing", async () => {
      const me = await shopper()
      const refusals: Array<[unknown, RegExp]> = [
        [{ base_revision: 0, answers: {}, customer_id: "cus_someone_else" }, /^body: has a field/],
        [{ base_revision: -1, answers: {} }, /^base_revision: /],
        [{ base_revision: 0, answers: { goals: { main: "get_rich" } } }, /^answers\.goals\.main: /],
        [{ base_revision: 0, answers: { display_name: "Jordan of 14B Elm\n" } }, /^answers\.display_name: /],
        [{ base_revision: 0, answers: { resources: { selected: ["land", "land"] } } }, /^answers\.resources\.selected: /],
      ]
      for (const [body, message] of refusals) {
        const res = await put(me.token, body)
        expect({ status: res.status, type: res.data.type }).toEqual({ status: 400, type: "invalid_data" })
        expect(res.data.message).toMatch(message)
        expect(JSON.stringify(res.data)).not.toMatch(/Jordan|get_rich|cus_someone_else/)
      }
      expect(await rowsOf(me.customerId)).toEqual({ builds: 0, versions: 0 })
    })

    it("PUT saves from the named revision only: the route writes the 409 with the current revision", async () => {
      const me = await shopper()
      const first = await put(me.token, { base_revision: 0, answers: { goals: { main: "get_needs_met" } } })
      expect(first.status).toBe(200)
      expect(first.data.build.draft).toMatchObject({ revision: 1, answers: { goals: { main: "get_needs_met" } } })
      const second = await put(me.token, { base_revision: 1, answers: SELLER })
      expect(second.data.build.draft.revision).toBe(2)
      expect(second.data.build.preview.digest).toBe(digestOf(SELLER))

      for (const base of [1, 0, 5]) {
        const stale = await put(me.token, { base_revision: base, answers: {} })
        expect(stale.status).toBe(409)
        expect(stale.data).toEqual({ type: "revision_conflict", message: expect.any(String), current_revision: 2 })
      }
      expect((await get(me.token)).data.build.draft.answers).toEqual(parsePortalAnswers(SELLER))
    })

    it("previews deterministically: the same answers, in any order, give the same digest", async () => {
      const me = await shopper()
      const a = await put(me.token, { base_revision: 0, answers: SELLER })
      const again = await get(me.token)
      expect(again.data.build.preview).toEqual(a.data.build.preview)
      const shuffled = await put(me.token, {
        base_revision: 1,
        answers: {
          participation: { selling_with: "with_others" },
          resources: { selected: ["time", "land"] },
          goals: { others: ["get_needs_met"], main: "grow_or_make" },
        },
      })
      expect(shuffled.data.build.draft.revision).toBe(2)
      expect(shuffled.data.build.preview.digest).toBe(a.data.build.preview.digest)
    })

    it("apply: 201 with the version, 200 for a replay, 409 for a reused key, a stale revision or a changed preview, 422 incomplete", async () => {
      const me = await shopper()
      await put(me.token, { base_revision: 0, answers: SELLER })
      const digest = digestOf(SELLER)
      const key = newKey()

      const created = await apply(me.token, { revision: 1, preview_digest: digest }, key)
      expect(created.status).toBe(201)
      expect(created.data.applied).toEqual({ version: 1, replayed: false })
      expect(created.data.build.applied).toMatchObject({ version: 1, draft_revision: 1 })
      expect(created.data.build.applied.decision).toEqual(JSON.parse(JSON.stringify(decide(parsePortalAnswers(SELLER)))))

      const replay = await apply(me.token, { revision: 1, preview_digest: digest }, key)
      expect(replay.status).toBe(200)
      expect(replay.data.applied).toEqual({ version: 1, replayed: true })

      const reused = await apply(me.token, { revision: 2, preview_digest: digest }, key)
      expect([reused.status, reused.data.type]).toEqual([409, "idempotency_key_reused"])

      await put(me.token, { base_revision: 1, answers: { ...SELLER, stall: { playbook: "stall" } } })
      const stale = await apply(me.token, { revision: 1, preview_digest: digest }, newKey())
      expect(stale.status).toBe(409)
      expect(stale.data).toEqual({ type: "revision_conflict", message: expect.any(String), current_revision: 2 })

      const changed = await apply(me.token, { revision: 2, preview_digest: digest }, newKey())
      expect(changed.status).toBe(409)
      expect(changed.data).toEqual({
        type: "preview_changed",
        message: expect.any(String),
        preview_digest: digestOf({ ...SELLER, stall: { playbook: "stall" } }),
      })

      await put(me.token, { base_revision: 2, answers: { resources: { selected: ["land"] } } })
      const incomplete = await apply(me.token, { revision: 3, preview_digest: digestOf({ resources: { selected: ["land"] } }) }, newKey())
      expect(incomplete.status).toBe(422)
      expect(incomplete.data).toEqual({ type: "draft_incomplete", message: expect.any(String), missing: ["goals.main"] })

      expect(await rowsOf(me.customerId)).toEqual({ builds: 1, versions: 1 })
    })

    it("apply refuses a missing or malformed Idempotency-Key and a malformed body with 400, writing nothing", async () => {
      const me = await shopper()
      await put(me.token, { base_revision: 0, answers: SELLER })
      const digest = digestOf(SELLER)
      for (const [body, key] of [
        [{ revision: 1, preview_digest: digest }, undefined],
        [{ revision: 1, preview_digest: digest }, "short"],
        [{ revision: 1, preview_digest: digest, idempotency_key: newKey() }, newKey()],
        [{ revision: 1, preview_digest: digest.toUpperCase() }, newKey()],
      ] as Array<[unknown, string | undefined]>) {
        const res = await apply(me.token, body, key)
        expect({ status: res.status, type: res.data.type }).toEqual({ status: 400, type: "invalid_data" })
      }
      expect(await rowsOf(me.customerId)).toEqual({ builds: 1, versions: 0 })
    })

    it("a rebuild applies as the next version, and the draft stays where it was", async () => {
      const me = await shopper()
      await put(me.token, { base_revision: 0, answers: SELLER })
      expect((await apply(me.token, { revision: 1, preview_digest: digestOf(SELLER) }, newKey())).status).toBe(201)
      const changed = { ...SELLER, stall: { playbook: "kitchen" as const, roles: ["harvest" as const] } }
      await put(me.token, { base_revision: 1, answers: changed })
      const rebuilt = await apply(me.token, { revision: 2, preview_digest: digestOf(changed) }, newKey())
      expect(rebuilt.status).toBe(201)
      expect(rebuilt.data.applied).toEqual({ version: 2, replayed: false })
      const read = await get(me.token)
      expect(read.data.build.applied).toMatchObject({ version: 2, draft_revision: 2 })
      expect(read.data.build.applied.decision.stall).toMatchObject({ playbook: "kitchen", roles: ["kitchen", "harvest"] })
      expect(read.data.build.draft.revision).toBe(2)
    })

    it("each caller sees and applies only their own build", async () => {
      const a = await shopper("a")
      const b = await shopper("b")
      await put(a.token, { base_revision: 0, answers: SELLER })
      const key = newKey()
      expect((await apply(a.token, { revision: 1, preview_digest: digestOf(SELLER) }, key)).status).toBe(201)

      const bRead = await get(b.token)
      expect(bRead.data.build.draft).toEqual({ revision: 0, answers: {}, dropped: [], updated_at: null })
      expect(bRead.data.build.applied).toBeNull()
      // A's revision, digest and even key mean nothing for B.
      const bApply = await apply(b.token, { revision: 1, preview_digest: digestOf(SELLER) }, key)
      expect(bApply.status).toBe(409)
      expect(bApply.data).toMatchObject({ type: "revision_conflict", current_revision: 0 })
      expect(await rowsOf(b.customerId)).toEqual({ builds: 0, versions: 0 })
      expect(await rowsOf(a.customerId)).toEqual({ builds: 1, versions: 1 })
    })

    it("a deletion whose login step failed: the customer record's marker still refuses a save, and nothing is recreated", async () => {
      // Deletion step 2 marks the customer record and step 3 erases the
      // build; if step 4 (revoke or unlink the login) then fails, the login
      // still links the customer and passes the live-login check.
      const me = await shopper("half-deleted")
      await put(me.token, { base_revision: 0, answers: SELLER })
      await container().resolve(Modules.CUSTOMER).updateCustomers(me.customerId, {
        metadata: { deleted_at: new Date().toISOString(), deletion_reason: "customer_self_service" },
      })
      await pg().raw(`DELETE FROM portal_build WHERE customer_id = ?`, [me.customerId])

      const res = await put(me.token, { base_revision: 0, answers: SELLER })
      expect({ status: res.status, code: res.data.code }).toEqual({ status: 401, code: "login_unlinked" })
      expect(await rowsOf(me.customerId)).toEqual({ builds: 0, versions: 0 })
    })

    it("a stored draft the vocabulary has partly outgrown opens with what remains, names what was dropped, and applies as previewed", async () => {
      const me = await shopper("outgrown")
      await put(me.token, { base_revision: 0, answers: SELLER })
      await pg().raw(
        `UPDATE portal_build SET draft_answers = jsonb_set(draft_answers, '{resources,selected}', '["land","retired_key"]') WHERE customer_id = ?`,
        [me.customerId]
      )
      const read = await get(me.token)
      expect(read.status).toBe(200)
      expect(read.data.build.draft.dropped).toEqual(["resources.selected"])
      const remaining = { ...SELLER, resources: { selected: ["land" as const] } }
      expect(read.data.build.draft.answers).toEqual(parsePortalAnswers(remaining))
      expect(read.data.build.preview.digest).toBe(digestOf(remaining))
      const applied = await apply(me.token, { revision: 1, preview_digest: read.data.build.preview.digest }, newKey())
      expect(applied.status).toBe(201)
      expect(applied.data.build.applied.answers).toEqual(parsePortalAnswers(remaining))
    })

    it("a deleted account's leftover token gets 401 login_unlinked and writes nothing", async () => {
      const me = await shopper("leaving")
      await put(me.token, { base_revision: 0, answers: SELLER })
      expect(await rowsOf(me.customerId)).toEqual({ builds: 1, versions: 0 })
      // The real deletion: the registry erases the build and, for a login
      // nobody else uses, the login is revoked. The JWT stays valid until it
      // expires.
      const deleted = await call(api.post("/store/customers/me/deletion", {}, headers(me.token)))
      expect(deleted.status).toBe(200)
      expect(await rowsOf(me.customerId)).toEqual({ builds: 0, versions: 0 })
      expect(await auth().listAuthIdentities({ id: [me.authIdentityId] })).toEqual([])

      for (const res of [
        await get(me.token),
        await put(me.token, { base_revision: 0, answers: SELLER }),
        await apply(me.token, { revision: 1, preview_digest: digestOf(SELLER) }, newKey()),
      ]) {
        expect({ status: res.status, code: res.data.code }).toEqual({ status: 401, code: "login_unlinked" })
      }
      expect(await rowsOf(me.customerId)).toEqual({ builds: 0, versions: 0 })
    })
  },
})
