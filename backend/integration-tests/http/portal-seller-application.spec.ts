import jwt from "jsonwebtoken"
import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { Modules } from "@medusajs/framework/utils"
import { REQUEST_MODULE } from "../../src/modules/request"
import { unionFeatureKeys } from "../../src/modules/playbook/features"
import { UI_FEATURE_KEYS } from "../../src/shared/extension-keys"
import seedPlaybooks from "../../src/scripts/seed-playbooks"
import { parsePortalAnswers, type PortalAnswersInput } from "../../src/modules/portal-build/answers"
import { decide, decisionDigest } from "../../src/modules/portal-build/decide"
import { createPublishableKeyToken } from "./_publishable-key"
import { newTestPassword } from "./helpers/test-password"

jest.setTimeout(300 * 1000)

/**
 * The portal's real task, "Open your stall" (docs/UNIFIED_MEMBER_PORTAL_R1_PLAN.md
 * §6; docs/contracts/unified-portal-v1.md §10), through the real routes on a
 * migrated database:
 *
 * a shopper signs up, saves and applies a build, files a seller application
 * with their own password and the build's filing fields, keeps shopping (their
 * profile and a cart) while it is pending, an admin approves it, and then:
 * the login holds BOTH `customer_id` and `seller_id` (approval's write merges,
 * which nothing pinned before), the customer and the seller sign-ins both
 * still work, and the portal context shows the store live with its playbook
 * and the tools it actually has.
 *
 * Budget: every POST under /auth and POST /store/customers spends the auth
 * limiter's 20 a minute per address. Each journey spends 7 (register,
 * profile, customer sign-in, seller sign-in, filing, and one customer and one
 * seller sign-in after approval): 14 for the file. The admin token is minted.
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
    const claims = (token: string) => jwt.decode(token) as Record<string, any>
    const sign = (c: Record<string, unknown>) => jwt.sign(c, process.env.JWT_SECRET as string, { expiresIn: "1h" })

    let pak = ""
    let regionId = ""
    beforeEach(async () => {
      pak = await createPublishableKeyToken(getContainer)
      const [region] = await container()
        .resolve(Modules.REGION)
        .createRegions([{ name: `portal-${uid()}`, currency_code: "usd", countries: ["us"] }])
      regionId = region.id
      // The runner empties the database after every test, the boot-seeded
      // playbook registry included; approval assigns from it.
      await seedPlaybooks({ container: container(), args: [] } as any)
    })

    const headers = (token?: string, extra: Record<string, string> = {}) => ({
      headers: { "x-publishable-api-key": pak, ...(token ? { authorization: `Bearer ${token}` } : {}), ...extra },
    })
    const bearer = (token: string) => ({ headers: { authorization: `Bearer ${token}` } })
    const appMetadataOf = async (authIdentityId: string) =>
      ((await container().resolve(Modules.AUTH).listAuthIdentities({ id: [authIdentityId] }))[0]?.app_metadata ?? {}) as Record<string, unknown>

    async function adminToken() {
      const email = `admin-${uid()}@example.com`
      const authModule = container().resolve(Modules.AUTH)
      await authModule.register("emailpass", { body: { email, password: newTestPassword("admin") } } as any)
      const [provider] = await authModule.listProviderIdentities({ entity_id: email, provider: "emailpass" })
      const [user] = await container().resolve(Modules.USER).createUsers([{ email }])
      await authModule.updateAuthIdentities([{ id: provider.auth_identity_id, app_metadata: { user_id: user.id } }])
      return sign({ actor_id: user.id, actor_type: "user", auth_identity_id: provider.auth_identity_id, app_metadata: { user_id: user.id } })
    }

    /** Sign-up as the storefront does it: login, profile, then a sign-in that names the customer. Spends 3. */
    async function signUp(prefix: string) {
      const email = `${prefix}-${uid()}@example.com`
      const password = newTestPassword(prefix)
      const registered = await api.post("/auth/customer/emailpass/register", { email, password })
      const created = await api.post("/store/customers", { email, first_name: "Ada", last_name: "Okafor" }, headers(registered.data.token))
      const login = await api.post("/auth/customer/emailpass", { email, password })
      const token = login.data.token as string
      expect(claims(token).actor_id).toBe(created.data.customer.id)
      return { email, password, customerId: created.data.customer.id as string, authIdentityId: claims(token).auth_identity_id as string, token }
    }

    /** Save and apply a build through the portal routes; returns the applied build. */
    async function saveAndApply(token: string, answers: PortalAnswersInput) {
      const saved = await api.put("/store/portal/build", { base_revision: 0, answers }, headers(token))
      expect(saved.data.build.preview.digest).toBe(decisionDigest(decide(parsePortalAnswers(answers))))
      const applied = await api.post(
        "/store/portal/build/apply",
        { revision: 1, preview_digest: saved.data.build.preview.digest },
        headers(token, { "idempotency-key": `apply-${uid()}-${uid()}`.padEnd(16, "x") })
      )
      expect(applied.status).toBe(201)
      return applied.data.build.applied as { decision: { stall: { filing: Record<string, unknown>; feature_keys: string[] } } }
    }

    /**
     * "Open your stall" as S4 is to file it: a seller sign-in with the member's
     * own password (a login with no seller link gets a token with no actor),
     * then register-request with the build's filing fields and no vendor_type.
     * Spends 2.
     */
    async function fileApplication(who: { email: string; password: string }, storeName: string, filing: Record<string, unknown>) {
      const signedIn = await api.post("/auth/seller/emailpass", { email: who.email, password: who.password })
      expect(claims(signedIn.data.token)).toMatchObject({ actor_type: "seller", actor_id: "" })
      return call(
        api.post(
          "/auth/seller/register-request",
          { name: storeName, member: { name: "Ada Okafor", email: who.email }, ...filing },
          bearer(signedIn.data.token)
        )
      )
    }

    async function journey(prefix: string, answers: PortalAnswersInput) {
      jest.spyOn(container().resolve(Modules.NOTIFICATION), "createNotifications").mockResolvedValue([] as any)
      const shopper = await signUp(prefix)

      const before = await api.get("/store/portal/context", headers(shopper.token))
      expect(before.data).toMatchObject({ login: { email: shopper.email }, store: { link: "none" }, application: null })

      const applied = await saveAndApply(shopper.token, answers)
      const storeName = `Okafor Gardens ${uid()}`
      const filed = await fileApplication(shopper, storeName, applied.decision.stall.filing)
      expect(filed.status).toBe(201)
      expect(filed.data.request.status).toBe("pending")
      const [request] = await container().resolve(REQUEST_MODULE).listRequests({ id: filed.data.request.id })
      expect(request).toMatchObject({ status: "pending", submitter_id: shopper.authIdentityId })
      // Exactly the build's filing fields reached the application.
      expect(request.data).toMatchObject(applied.decision.stall.filing)
      expect(request.data.vendor_type).toBe("general")

      // Pending: the portal says so, and buying still works.
      const pending = await api.get("/store/portal/context", headers(shopper.token))
      expect(pending.data.store).toEqual({ link: "none" })
      expect(pending.data.application).toEqual({ status: "pending", submitted_at: new Date(request.created_at).toISOString() })
      const me = await api.get("/store/customers/me", headers(shopper.token))
      expect(me.data.customer.id).toBe(shopper.customerId)
      const cart = await api.post("/store/carts", { region_id: regionId }, headers(shopper.token))
      expect(cart.data.cart.customer_id).toBe(shopper.customerId)

      const approved = await call(api.post(`/admin/requests/${request.id}/approve`, {}, bearer(await adminToken())))
      expect(approved.status).toBe(200)

      // The merge: approval wrote the seller link and kept the customer link.
      const link = await appMetadataOf(shopper.authIdentityId)
      expect(link.customer_id).toBe(shopper.customerId)
      expect(typeof link.seller_id).toBe("string")
      expect(String(link.seller_id)).toMatch(/^(sel|mem)_/)

      // Both sign-ins still work, each as its own actor.
      const customerAgain = await api.post("/auth/customer/emailpass", { email: shopper.email, password: shopper.password })
      expect(claims(customerAgain.data.token)).toMatchObject({ actor_type: "customer", actor_id: shopper.customerId })
      const sellerAgain = await api.post("/auth/seller/emailpass", { email: shopper.email, password: shopper.password })
      expect(claims(sellerAgain.data.token)).toMatchObject({ actor_type: "seller", actor_id: link.seller_id })
      const vendorMe = await api.get("/vendor/sellers/me", bearer(sellerAgain.data.token))
      expect(vendorMe.data.seller.name).toBe(storeName)

      // The portal now shows the store, from the new token and from the one
      // minted before approval (the context reads the login live).
      const after = await api.get("/store/portal/context", headers(customerAgain.data.token))
      const stale = await api.get("/store/portal/context", headers(shopper.token))
      expect(stale.data.store).toEqual(after.data.store)
      return { after: after.data, storeName, applied, vendorSeller: vendorMe.data.seller as { name: string; handle: string } }
    }

    it("a shopper files with their own password, keeps shopping while pending, and after approval is shopper and seller on one login", async () => {
      const answers: PortalAnswersInput = {
        goals: { main: "grow_or_make" },
        resources: { selected: ["land", "time"] },
        stall: { playbook: "harvest", roles: ["cycle"] },
      }
      const { after, storeName, applied, vendorSeller } = await journey("both", answers)
      // Several roles: approval writes their union, and the panel shows it.
      const union = new Set(unionFeatureKeys(["harvest", "cycle"]))
      expect(after.store).toEqual({
        link: "live",
        name: storeName,
        handle: vendorSeller.handle,
        store_status: "ACTIVE",
        role: "owner",
        playbook: "harvest",
        feature_keys: UI_FEATURE_KEYS.filter((k) => union.has(k)),
      })
      expect(after.store.feature_keys).toEqual(applied.decision.stall.feature_keys)
      expect(after.application).toMatchObject({ status: expect.stringMatching(/^(accepted|completed)$/) })
    })

    it("a single-role filing gets its playbook's tools, which are the tools the build's preview promised", async () => {
      // Approval writes enabled_extensions null for one role; the vendor
      // panel then resolves the assignment's defaults (SD-151 (4)), and so
      // does the context. Not vendor_type general's (Stall's).
      const answers: PortalAnswersInput = { goals: { main: "grow_or_make" }, resources: { selected: ["land", "time"] }, stall: { playbook: "harvest" } }
      const { after, applied } = await journey("single", answers)
      expect(after.store).toMatchObject({ link: "live", playbook: "harvest" })
      expect(after.store.feature_keys).toEqual(applied.decision.stall.feature_keys)
      expect(after.store.feature_keys).toEqual(expect.arrayContaining(["hasHarvests", "hasPlots", "hasFarm"]))
    })
  },
})
