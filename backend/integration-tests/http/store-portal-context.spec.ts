import jwt from "jsonwebtoken"
import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { SELLER_MODULE } from "@mercurjs/b2c-core/modules/seller"
import { createSellerWorkflow, deleteMemberWorkflow } from "@mercurjs/b2c-core/workflows"
import { PLAYBOOK_MODULE } from "../../src/modules/playbook"
import { REQUEST_MODULE } from "../../src/modules/request"
import { SELLER_EXTENSION_MODULE } from "../../src/modules/seller-extension"
import { createSellerMetadataRecord } from "../../src/modules/seller-extension/metadata-service"
import { LINK_NEEDS_SUPPORT } from "../../src/shared/linked-store"
import { resolveSellerActor } from "../../src/shared/seller-actor"
import { createPublishableKeyToken } from "./_publishable-key"
import { newTestPassword } from "./helpers/test-password"

jest.setTimeout(240 * 1000)

/**
 * GET /store/portal/context (docs/contracts/unified-portal-v1.md §3) on the
 * real server and a migrated database.
 *
 * The context must agree with SD-144's rules on who acts for which store. For
 * every link kind, the login also signs in as a seller through the real
 * `POST /auth/seller/emailpass`, and that token's `/vendor/sellers/me` is the
 * referee: the context says `live` exactly when the vendor gate lets that
 * token in, names the same store, and reports the role of the member the gate
 * resolved (`resolveSellerActor`); every other kind is a 401 there.
 *
 * Logins are made through the auth module and customer tokens carry the claims
 * Medusa mints, so only the seller sign-ins spend the auth limiter's 20 a
 * minute: 8 here.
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
    const secret = () => {
      const value = process.env.JWT_SECRET
      if (!value) throw new Error("JWT_SECRET is not set in the test env")
      return value
    }

    let pak = ""
    beforeEach(async () => {
      pak = await createPublishableKeyToken(getContainer)
    })
    const headers = (token?: string) => ({
      headers: { "x-publishable-api-key": pak, ...(token ? { authorization: `Bearer ${token}` } : {}) },
    })

    type Login = { email: string; password: string; authIdentityId: string }

    /** A login made through the auth module: spends none of the limiter. */
    async function plainLogin(prefix: string): Promise<Login> {
      const email = `${prefix}-${uid()}@example.com`
      const password = newTestPassword(prefix)
      await auth().register("emailpass", { body: { email, password } } as any)
      const [provider] = await auth().listProviderIdentities({ entity_id: email, provider: "emailpass" })
      return { email, password, authIdentityId: provider.auth_identity_id as string }
    }

    const appMetadataOf = async (authIdentityId: string) =>
      ((await auth().listAuthIdentities({ id: [authIdentityId] }))[0]?.app_metadata ?? {}) as Record<string, unknown>

    /**
     * Writes app_metadata keys over what is there. Medusa merges JSON on
     * update, so a key is cleared only by writing null, as the customer
     * deletion route does when it unlinks a profile from a kept login.
     */
    async function setLink(login: Login, patch: Record<string, unknown>) {
      const next = { ...(await appMetadataOf(login.authIdentityId)), ...patch }
      await auth().updateAuthIdentities([{ id: login.authIdentityId, app_metadata: next }])
    }

    /** The login's shopper profile, and a customer token with the claims Medusa mints. */
    async function shopperOf(login: Login) {
      const [customer] = await container().resolve(Modules.CUSTOMER).createCustomers([{ email: login.email, has_account: true }])
      await setLink(login, { customer_id: customer.id })
      const token = jwt.sign(
        {
          actor_id: customer.id,
          actor_type: "customer",
          auth_identity_id: login.authIdentityId,
          auth_provider: "emailpass",
          app_metadata: { customer_id: customer.id },
          user_metadata: {},
        },
        secret(),
        { expiresIn: "1h" }
      )
      return { customerId: customer.id as string, token }
    }

    /** A store made the way approval makes one: Mercur links its owner's login to the owner member. */
    async function storeOf(owner: Login, name: string) {
      const { result: store } = await createSellerWorkflow.run({
        container: container(),
        input: { auth_identity_id: owner.authIdentityId, member: { name: "Owner", email: owner.email }, seller: { name } } as any,
      })
      const [ownerMember] = await container().resolve(SELLER_MODULE).listMembers({ seller_id: store.id })
      return { store: store as { id: string; name: string; handle: string }, ownerMemberId: ownerMember.id as string }
    }

    /** A login linked to a new member row of the store, as an accepted invite leaves one. */
    async function teamMember(store: { id: string }, prefix: string, role: "member" | "admin" = "member") {
      const login = await plainLogin(prefix)
      const [member] = await container()
        .resolve(SELLER_MODULE)
        .createMembers([{ seller_id: store.id, name: prefix, email: login.email, role }])
      await setLink(login, { seller_id: member.id })
      return { ...login, memberId: member.id as string }
    }

    const context = async (token?: string) => call(api.get("/store/portal/context", headers(token)))

    /** The referee: this login's real seller sign-in, and what the vendor gate makes of it. */
    async function vendorView(login: Login) {
      const signedIn = await api.post("/auth/seller/emailpass", { email: login.email, password: login.password })
      const token = signedIn.data.token as string
      const me = await call(api.get("/vendor/sellers/me", { headers: { authorization: `Bearer ${token}` } }))
      const actor = (jwt.decode(token) as { actor_id?: string }).actor_id ?? ""
      const acting = await resolveSellerActor(container(), actor, login.authIdentityId)
      let role: string | null = null
      if (acting) {
        const { rows } = await container()
          .resolve(ContainerRegistrationKeys.PG_CONNECTION)
          .raw(`SELECT role FROM member WHERE id = ?`, [acting.memberId])
        role = rows[0]?.role ?? null
      }
      return { status: me.status as number, seller: me.data?.seller as { id: string; name: string; handle: string } | undefined, role, acting }
    }

    async function assignPlaybook(sellerId: string, recipe: string) {
      await container().resolve(PLAYBOOK_MODULE).createPlaybookAssignments({
        seller_id: sellerId,
        playbook_id: `pb_${uid()}`,
        recipe_id: recipe,
        assigned_at: new Date(),
      })
    }

    describe("the flag and the credentials", () => {
      it("flag off: the same 404 feature_disabled anonymous, as a seller and as a customer", async () => {
        const login = await plainLogin("off")
        const { token } = await shopperOf(login)
        const sellerToken = jwt.sign({ actor_id: "sel_x", actor_type: "seller", auth_identity_id: login.authIdentityId, app_metadata: {} }, secret())
        const before = process.env.FF_UNIFIED_PORTAL_V1
        process.env.FF_UNIFIED_PORTAL_V1 = "false"
        try {
          const answers = [await context(), await context(token), await context(sellerToken)]
          for (const res of answers) {
            expect({ status: res.status, data: res.data }).toEqual({
              status: 404,
              data: { type: "feature_disabled", message: "Feature flag FF_UNIFIED_PORTAL_V1 is disabled" },
            })
          }
        } finally {
          process.env.FF_UNIFIED_PORTAL_V1 = before
        }
      })

      it("401 anonymous, with a seller token, and with an unregistered customer token", async () => {
        const login = await plainLogin("noauth")
        const sellerToken = jwt.sign({ actor_id: "sel_x", actor_type: "seller", auth_identity_id: login.authIdentityId, app_metadata: { seller_id: "sel_x" } }, secret())
        const unregistered = jwt.sign({ actor_id: "", actor_type: "customer", auth_identity_id: login.authIdentityId, app_metadata: {} }, secret())
        for (const token of [undefined, sellerToken, unregistered]) {
          const res = await context(token)
          expect({ status: res.status, data: res.data }).toEqual({ status: 401, data: { message: "Unauthorized" } })
        }
      })

      it("401 login_unlinked for a valid token whose login was deleted, or no longer links its customer", async () => {
        const deleted = await plainLogin("deleted")
        const { token: deletedToken } = await shopperOf(deleted)
        await auth().deleteAuthIdentities([deleted.authIdentityId])
        const unlinked = await plainLogin("unlinked")
        const { token: unlinkedToken } = await shopperOf(unlinked)
        // What the deletion route writes when the login is kept for a vendor role.
        await setLink(unlinked, { customer_id: null, seller_id: "sel_somewhere" })
        expect((await appMetadataOf(unlinked.authIdentityId)).customer_id).toBeNull()

        for (const token of [deletedToken, unlinkedToken]) {
          const res = await context(token)
          expect(res.status).toBe(401)
          expect(res.data).toEqual({
            type: "unauthorized",
            code: "login_unlinked",
            message: "This sign-in no longer opens a shopper account. Sign in again.",
          })
        }
      })
    })

    describe("every link kind, and agreement with /vendor/sellers/me", () => {
      it("a shopper with no store: none, no application; the vendor gate refuses the login's seller token", async () => {
        const login = await plainLogin("shopper")
        const { token } = await shopperOf(login)
        const res = await context(token)
        expect(res.status).toBe(200)
        expect(res.data).toEqual({
          contract: "unified-portal-v1",
          login: { email: login.email },
          store: { link: "none" },
          application: null,
          build: { draft_revision: 0, applied_version: null, applied_at: null },
        })
        // A seller token with no actor: Mercur's checkSellerApproved answers 403.
        const vendor = await vendorView(login)
        expect(vendor.status).toBe(403)
        expect(vendor.acting).toBeNull()
      })

      it("a pending application: its status and time; still no store", async () => {
        const login = await plainLogin("pending")
        const { token } = await shopperOf(login)
        const [request] = await container().resolve(REQUEST_MODULE).createRequests([
          {
            type: "seller",
            status: "pending",
            submitter_id: login.authIdentityId,
            data: { auth_identity_id: login.authIdentityId, member: { name: "A", email: login.email }, seller: { name: `Pending ${uid()}` } },
          },
        ])
        const res = await context(token)
        expect(res.data.store).toEqual({ link: "none" })
        expect(res.data.application).toEqual({ status: "pending", submitted_at: new Date(request.created_at).toISOString() })
      })

      it("an application Mercur's route filed under the login's provider identity counts as the login's", async () => {
        const login = await plainLogin("mercur-filed")
        const { token } = await shopperOf(login)
        const [provider] = await auth().listProviderIdentities({ entity_id: login.email, provider: "emailpass" })
        const [request] = await container().resolve(REQUEST_MODULE).createRequests([
          {
            type: "seller",
            status: "pending",
            submitter_id: provider.id,
            data: { member: { name: "A", email: login.email }, seller: { name: `Mercur ${uid()}` } },
          },
        ])
        const res = await context(token)
        expect(res.data.application).toEqual({ status: "pending", submitted_at: new Date(request.created_at).toISOString() })
      })

      it("an owner linked by seller id (what approval writes), read live after a token minted before the link", async () => {
        const login = await plainLogin("owner-sid")
        const { token } = await shopperOf(login)
        const { store } = await storeOf(login, `Seed Farm ${uid()}`)
        // Approval writes the seller id after the customer's token was minted:
        // the token's own claims know nothing of it.
        await setLink(login, { seller_id: store.id })
        await assignPlaybook(store.id, "harvest")
        await createSellerMetadataRecord(container().resolve(SELLER_EXTENSION_MODULE), {
          seller_id: store.id,
          vendor_type: "general",
          enabled_extensions: ["hasProducts", "hasSeasons", "hasHarvests", "sales-analytics"],
        })

        const res = await context(token)
        expect(res.data.store).toEqual({
          link: "live",
          name: store.name,
          handle: store.handle,
          store_status: "ACTIVE",
          role: "owner",
          playbook: "harvest",
          feature_keys: ["hasProducts", "hasSeasons", "hasHarvests"],
        })
        const vendor = await vendorView(login)
        expect(vendor.status).toBe(200)
        expect({ id: vendor.seller?.id, name: vendor.seller?.name, handle: vendor.seller?.handle }).toEqual({
          id: store.id,
          name: res.data.store.name,
          handle: res.data.store.handle,
        })
        expect(vendor.role).toBe(res.data.store.role)
      })

      it("an owner linked by member id (what Mercur writes): live, no playbook yet, the vendor_type defaults", async () => {
        const login = await plainLogin("owner-mid")
        const { store, ownerMemberId } = await storeOf(login, `Member Farm ${uid()}`)
        expect((await appMetadataOf(login.authIdentityId)).seller_id).toBe(ownerMemberId)
        const { token } = await shopperOf(login)

        const res = await context(token)
        expect(res.data.store).toEqual({
          link: "live",
          name: store.name,
          handle: store.handle,
          store_status: "ACTIVE",
          role: "owner",
          playbook: null,
          feature_keys: ["hasProducts", "hasInventory", "hasSupport"],
        })
        const vendor = await vendorView(login)
        expect([vendor.status, vendor.seller?.id, vendor.role]).toEqual([200, store.id, "owner"])
      })

      it("an invited member acting as itself: live, with its own role, not the owner's", async () => {
        const owner = await plainLogin("team-owner")
        const { store } = await storeOf(owner, `Team Farm ${uid()}`)
        const member = await teamMember(store, "invitee", "member")
        const { token } = await shopperOf(member)

        const res = await context(token)
        expect(res.data.store).toMatchObject({ link: "live", name: store.name, role: "member" })
        const vendor = await vendorView(member)
        expect([vendor.status, vendor.seller?.id, vendor.role, vendor.acting?.memberId]).toEqual([200, store.id, "member", member.memberId])
      })

      it("a removed member: removed, and the vendor gate refuses it", async () => {
        const owner = await plainLogin("rm-owner")
        const { store } = await storeOf(owner, `Removal Farm ${uid()}`)
        const removed = await teamMember(store, "removed")
        const { token } = await shopperOf(removed)
        await deleteMemberWorkflow.run({ container: container(), input: removed.memberId })

        const res = await context(token)
        expect(res.data.store).toEqual({ link: "removed" })
        const vendor = await vendorView(removed)
        expect(vendor.status).toBe(401)
        expect(vendor.acting).toBeNull()
      })

      it("a closed store: closed, and the vendor gate refuses the login", async () => {
        const login = await plainLogin("closed")
        const { store } = await storeOf(login, `Closed Farm ${uid()}`)
        await setLink(login, { seller_id: store.id })
        const { token } = await shopperOf(login)
        await container().resolve(SELLER_MODULE).softDeleteSellers([store.id])

        const res = await context(token)
        expect(res.data.store).toEqual({ link: "closed" })
        const vendor = await vendorView(login)
        expect(vendor.status).toBe(401)
        expect(vendor.acting).toBeNull()
      })

      it("a seller-id link to an open store with no member at the login's address: unmatched, with the support message", async () => {
        const owner = await plainLogin("um-owner")
        const { store } = await storeOf(owner, `Unmatched Farm ${uid()}`)
        const stranger = await plainLogin("stranger")
        await setLink(stranger, { seller_id: store.id })
        const { token } = await shopperOf(stranger)

        const res = await context(token)
        expect(res.data.store).toEqual({ link: "unmatched", message: LINK_NEEDS_SUPPORT })
        const vendor = await vendorView(stranger)
        expect(vendor.status).toBe(401)
        expect(vendor.acting).toBeNull()
      })

      it("a suspended store: still live, with its status, as the vendor gate still lets its reads in", async () => {
        const login = await plainLogin("suspended")
        const { store } = await storeOf(login, `Paused Farm ${uid()}`)
        const { token } = await shopperOf(login)
        await container().resolve(SELLER_MODULE).updateSellers([{ id: store.id, store_status: "SUSPENDED" }])

        const res = await context(token)
        expect(res.data.store).toMatchObject({ link: "live", store_status: "SUSPENDED" })
        const vendor = await vendorView(login)
        expect([vendor.status, vendor.seller?.id]).toEqual([200, store.id])
      })
    })

    describe("the projection", () => {
      it("is exactly the contract's keys, with no id of anything, for a live owner with an application and a build", async () => {
        const login = await plainLogin("allow")
        const { token, customerId } = await shopperOf(login)
        const { store } = await storeOf(login, `Allow Farm ${uid()}`)
        await container().resolve(REQUEST_MODULE).createRequests([
          {
            type: "seller",
            status: "accepted",
            submitter_id: login.authIdentityId,
            data: { auth_identity_id: login.authIdentityId, member: { name: "A", email: login.email }, seller: { name: store.name } },
          },
        ])
        await assignPlaybook(store.id, "stall")

        const res = await context(token)
        expect(Object.keys(res.data).sort()).toEqual(["application", "build", "contract", "login", "store"])
        expect(Object.keys(res.data.store).sort()).toEqual(["feature_keys", "handle", "link", "name", "playbook", "role", "store_status"])
        expect(Object.keys(res.data.application).sort()).toEqual(["status", "submitted_at"])
        expect(Object.keys(res.data.build).sort()).toEqual(["applied_at", "applied_version", "draft_revision"])
        const body = JSON.stringify(res.data)
        expect(body).not.toContain(store.id)
        expect(body).not.toContain(customerId)
        expect(body).not.toContain(login.authIdentityId)
        expect(body).not.toMatch(/\b(sel|mem|cus|authid|req|pbld|pbv)_/)
      })
    })
  },
})
