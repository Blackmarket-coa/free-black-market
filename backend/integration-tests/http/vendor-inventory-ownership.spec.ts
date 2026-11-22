import jwt from "jsonwebtoken"
import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { SELLER_MODULE } from "@mercurjs/b2c-core/modules/seller"
import { createSellerWorkflow } from "@mercurjs/b2c-core/workflows"
import { assignSellerPlan, ensureStoreInfra } from "./helpers/seller-auth"
import { newTestPassword } from "./helpers/test-password"

jest.setTimeout(300 * 1000)

/**
 * Mercur's vendor inventory-level writes act on the caller's store's records
 * only, on the real server and a migrated database
 * (src/api/vendor/inventory-items/_ownership.ts).
 *
 * Measured on Postgres before the guard, store P against store F: through
 * POST /vendor/inventory-items/location-levels/batch P created a level for
 * F's item at P's location (200), created P's item at F's location (200), set
 * F's level to 999 (200), and deleted F's stocked level with `force: true`
 * (200; without force the stock check alone refused it). Through
 * POST /vendor/inventory-items/:id/location-levels/batch the same four, plus
 * F's level deleted by its id under P's own item, and by F's location id
 * under F's item. POST /vendor/inventory-items/:id/location-levels created
 * P's item at F's location (201), and DELETE
 * /vendor/inventory-items/:id/location-levels/:location_id deleted F's
 * unstocked level (200).
 *
 * Stores are made the way approval makes one, with a second member linked to
 * its own member row; tokens carry the claims Medusa mints at sign-in.
 */

const FORBIDDEN = { message: "You do not have access to this record.", type: "not_allowed" }

medusaIntegrationTestRunner({
  inApp: true,
  testSuite: ({ api, getContainer }) => {
    /* eslint-disable @typescript-eslint/no-explicit-any */
    const container = () => getContainer() as any
    const call = <T = any>(p: Promise<T>) => p.catch((e: any) => e.response)
    let n = 0
    const uid = () => `${Date.now().toString(36)}${(++n).toString(36)}`
    const bearer = (token: string) => ({ headers: { authorization: `Bearer ${token}` } })
    const pg = () => container().resolve(ContainerRegistrationKeys.PG_CONNECTION)
    const query = () => container().resolve(ContainerRegistrationKeys.QUERY)
    const link = () => container().resolve(ContainerRegistrationKeys.LINK)

    type Login = { email: string; authIdentityId: string }
    type Team = { store: { id: string }; owner: string; member: string }

    async function plainLogin(prefix: string): Promise<Login> {
      const email = `${prefix}-${uid()}@example.com`
      const auth = container().resolve(Modules.AUTH)
      await auth.register("emailpass", { body: { email, password: newTestPassword(prefix) } } as any)
      const [provider] = await auth.listProviderIdentities({ entity_id: email, provider: "emailpass" })
      return { email, authIdentityId: provider.auth_identity_id as string }
    }

    /** The claims Medusa mints at sign-in: the login's linked member as the actor. */
    const tokenFor = (who: Login, memberId: string) =>
      jwt.sign(
        { actor_id: memberId, actor_type: "seller", auth_identity_id: who.authIdentityId, auth_provider: "emailpass", app_metadata: { seller_id: memberId }, user_metadata: {} },
        process.env.JWT_SECRET as string,
        { expiresIn: "1h" }
      )

    /** A store made the way approval makes one; its owner's token and a second member's. */
    async function team(name: string): Promise<Team> {
      const ownerLogin = await plainLogin("owner")
      const { result: store } = await createSellerWorkflow.run({
        container: container(),
        input: { auth_identity_id: ownerLogin.authIdentityId, member: { name: "Owner", email: ownerLogin.email }, seller: { name } } as any,
      })
      const [ownerMember] = await container().resolve(SELLER_MODULE).listMembers({ seller_id: store.id })
      await assignSellerPlan(container(), store.id, "internal")
      const memberLogin = await plainLogin("member")
      const [member] = await container()
        .resolve(SELLER_MODULE)
        .createMembers([{ seller_id: store.id, name: "Member", email: memberLogin.email, role: "member" }])
      await container().resolve(Modules.AUTH).updateAuthIdentities([{ id: memberLogin.authIdentityId, app_metadata: { seller_id: member.id } }])
      return { store, owner: tokenFor(ownerLogin, ownerMember.id), member: tokenFor(memberLogin, member.id) }
    }

    /** An inventory item, linked to the store the way Mercur links one (or to none). */
    async function itemOf(storeId: string | null): Promise<string> {
      const [item] = await container().resolve(Modules.INVENTORY).createInventoryItems([{ sku: `sku-${uid()}` }])
      if (storeId) {
        await link().create({ [SELLER_MODULE]: { seller_id: storeId }, [Modules.INVENTORY]: { inventory_item_id: item.id } })
      }
      return item.id as string
    }

    /** A stock location of the store. */
    async function locationOf(storeId: string): Promise<string> {
      const [location] = await container().resolve(Modules.STOCK_LOCATION).createStockLocations([{ name: `Barn ${uid()}` }])
      await link().create({ [SELLER_MODULE]: { seller_id: storeId }, [Modules.STOCK_LOCATION]: { stock_location_id: location.id } })
      return location.id as string
    }

    async function levelAt(itemId: string, locationId: string, stocked: number): Promise<string> {
      const [level] = await container()
        .resolve(Modules.INVENTORY)
        .createInventoryLevels([{ inventory_item_id: itemId, location_id: locationId, stocked_quantity: stocked }])
      return level.id as string
    }

    type Row = { id: string; item: string; location: string; stocked: number; deleted: boolean }

    /** Every inventory level row, deleted ones included, of these items or at these locations. */
    async function levelRows(itemIds: string[], locationIds: string[]): Promise<Row[]> {
      const marks = (ids: string[]) => ids.map(() => "?").join(", ")
      const { rows } = await pg().raw(
        `SELECT id, inventory_item_id AS item, location_id AS location, stocked_quantity::int AS stocked, deleted_at IS NOT NULL AS deleted
           FROM inventory_level
          WHERE inventory_item_id IN (${marks(itemIds)}) OR location_id IN (${marks(locationIds)})
          ORDER BY id`,
        [...itemIds, ...locationIds]
      )
      return rows as Row[]
    }

    /** The live level of an item at a location, or null. */
    async function liveLevel(itemId: string, locationId: string): Promise<{ id: string; stocked: number } | null> {
      const { rows } = await pg().raw(
        `SELECT id, stocked_quantity::int AS stocked FROM inventory_level WHERE inventory_item_id = ? AND location_id = ? AND deleted_at IS NULL`,
        [itemId, locationId]
      )
      return rows[0] ?? null
    }

    type Attack = [label: string, send: () => Promise<any>]

    /** Each attack, one at a time; what each answered. */
    async function outcomesOf(attacks: Attack[]) {
      const outcomes: Array<{ label: string; status: number; body: unknown }> = []
      for (const [label, send] of attacks) {
        const res = await call(send())
        outcomes.push({ label, status: res?.status, body: res?.data })
      }
      return outcomes
    }
    const allRefused = (attacks: Attack[]) => attacks.map(([label]) => ({ label, status: 403, body: FORBIDDEN }))

    afterEach(() => {
      jest.restoreAllMocks()
    })

    describe("POST /vendor/inventory-items/location-levels/batch", () => {
      it("each measured attack, and a missing level or location, is refused with 403 and nothing is written", async () => {
        const p = await team(`Batch P ${uid()}`)
        const f = await team(`Batch F ${uid()}`)
        const pItem = await itemOf(p.store.id)
        const pLoc = await locationOf(p.store.id)
        const fItem = await itemOf(f.store.id)
        const fLoc = await locationOf(f.store.id)
        const fLevel = await levelAt(fItem, fLoc, 50)
        const before = await levelRows([pItem, fItem], [pLoc, fLoc])
        const B = "/vendor/inventory-items/location-levels/batch"

        const attacks: Attack[] = [
          ["F's item at P's location", () => api.post(B, { create: [{ inventory_item_id: fItem, location_id: pLoc, stocked_quantity: 7 }] }, bearer(p.owner))],
          ["P's item at F's location", () => api.post(B, { create: [{ inventory_item_id: pItem, location_id: fLoc, stocked_quantity: 7 }] }, bearer(p.member))],
          ["F's level set to 999", () => api.post(B, { update: [{ inventory_item_id: fItem, location_id: fLoc, stocked_quantity: 999 }] }, bearer(p.owner))],
          ["F's stocked level deleted with force", () => api.post(B, { delete: [fLevel], force: true }, bearer(p.member))],
          ["a level that does not exist", () => api.post(B, { delete: ["ilev_does_not_exist"], force: true }, bearer(p.owner))],
          ["a location id given as a level", () => api.post(B, { delete: [fLoc], force: true }, bearer(p.owner))],
          ["a location that does not exist", () => api.post(B, { create: [{ inventory_item_id: pItem, location_id: "sloc_does_not_exist" }] }, bearer(p.owner))],
        ]
        expect(await outcomesOf(attacks)).toEqual(allRefused(attacks))
        expect(await levelRows([pItem, fItem], [pLoc, fLoc])).toEqual(before)
        expect(await liveLevel(fItem, fLoc)).toEqual({ id: fLevel, stocked: 50 })
      })

      it("a batch with one entry of the store's own and one of another store's is refused whole, and nothing of it is written", async () => {
        const p = await team(`Mixed P ${uid()}`)
        const f = await team(`Mixed F ${uid()}`)
        const pItem = await itemOf(p.store.id)
        const pLoc = await locationOf(p.store.id)
        const pItem2 = await itemOf(p.store.id)
        const pLevel = await levelAt(pItem2, pLoc, 4)
        const fItem = await itemOf(f.store.id)
        const fLoc = await locationOf(f.store.id)
        const fLevel = await levelAt(fItem, fLoc, 50)
        const before = await levelRows([pItem, pItem2, fItem], [pLoc, fLoc])
        const B = "/vendor/inventory-items/location-levels/batch"

        const attacks: Attack[] = [
          // The own entry first, so a check of the first entry alone would pass it.
          [
            "own create, then a create for F's item",
            () =>
              api.post(
                B,
                { create: [{ inventory_item_id: pItem, location_id: pLoc, stocked_quantity: 3 }, { inventory_item_id: fItem, location_id: pLoc, stocked_quantity: 3 }] },
                bearer(p.owner)
              ),
          ],
          [
            "own update, and F's level deleted, as the panel sends it",
            () =>
              api.post(
                B,
                { create: [], update: [{ inventory_item_id: pItem2, location_id: pLoc, stocked_quantity: 9 }], delete: [fLevel], force: true },
                bearer(p.member)
              ),
          ],
        ]
        expect(await outcomesOf(attacks)).toEqual(allRefused(attacks))
        expect(await levelRows([pItem, pItem2, fItem], [pLoc, fLoc])).toEqual(before)
        expect(await liveLevel(pItem, pLoc)).toBeNull()
        expect(await liveLevel(pItem2, pLoc)).toEqual({ id: pLevel, stocked: 4 })
        expect(await liveLevel(fItem, fLoc)).toEqual({ id: fLevel, stocked: 50 })
      })
    })

    describe("POST /vendor/inventory-items/:id/location-levels/batch", () => {
      it("another store's item, location or level, named by path or body, is refused with 403 and nothing is written", async () => {
        const p = await team(`Item Batch P ${uid()}`)
        const f = await team(`Item Batch F ${uid()}`)
        const pItem = await itemOf(p.store.id)
        const pLoc = await locationOf(p.store.id)
        const fItem = await itemOf(f.store.id)
        const fLoc = await locationOf(f.store.id)
        const fLevel = await levelAt(fItem, fLoc, 50)
        const before = await levelRows([pItem, fItem], [pLoc, fLoc])
        const B = (id: string) => `/vendor/inventory-items/${id}/location-levels/batch`

        const attacks: Attack[] = [
          ["F's item (path) at P's location", () => api.post(B(fItem), { create: [{ location_id: pLoc, stocked_quantity: 7 }] }, bearer(p.owner))],
          ["P's item at F's location", () => api.post(B(pItem), { create: [{ location_id: fLoc, stocked_quantity: 7 }] }, bearer(p.member))],
          ["F's level set to 999 under F's item", () => api.post(B(fItem), { update: [{ inventory_item_id: fItem, location_id: fLoc, stocked_quantity: 999 }] }, bearer(p.owner))],
          ["F's level by its id, under P's own item", () => api.post(B(pItem), { delete: [fLevel], force: true }, bearer(p.member))],
          ["F's location id, under F's item", () => api.post(B(fItem), { delete: [fLoc], force: true }, bearer(p.owner))],
          ["F's location id, under P's own item", () => api.post(B(pItem), { delete: [fLoc], force: true }, bearer(p.owner))],
          ["own create with F's level deleted", () => api.post(B(pItem), { create: [{ location_id: pLoc, stocked_quantity: 2 }], delete: [fLevel], force: true }, bearer(p.owner))],
        ]
        expect(await outcomesOf(attacks)).toEqual(allRefused(attacks))
        expect(await levelRows([pItem, fItem], [pLoc, fLoc])).toEqual(before)
        expect(await liveLevel(fItem, fLoc)).toEqual({ id: fLevel, stocked: 50 })
        expect(await liveLevel(pItem, pLoc)).toBeNull()
      })
    })

    describe("the single-level routes", () => {
      it("a level at another store's location, or of another store's item, is neither created nor deleted", async () => {
        const p = await team(`Single P ${uid()}`)
        const f = await team(`Single F ${uid()}`)
        const pItem = await itemOf(p.store.id)
        const fItem = await itemOf(f.store.id)
        const fLoc = await locationOf(f.store.id)
        const fEmptyLevel = await levelAt(fItem, fLoc, 0)
        const before = await levelRows([pItem, fItem], [fLoc])

        const attacks: Attack[] = [
          ["POST :P item/location-levels at F's location", () => api.post(`/vendor/inventory-items/${pItem}/location-levels`, { location_id: fLoc, stocked_quantity: 3 }, bearer(p.owner))],
          ["DELETE F's unstocked level", () => api.delete(`/vendor/inventory-items/${fItem}/location-levels/${fLoc}`, bearer(p.member))],
        ]
        expect(await outcomesOf(attacks)).toEqual(allRefused(attacks))
        expect(await levelRows([pItem, fItem], [fLoc])).toEqual(before)
        expect(await liveLevel(fItem, fLoc)).toEqual({ id: fEmptyLevel, stocked: 0 })
      })

      it("an inventory item linked to no store is nobody's: its levels are not written through these routes (Mercur's patched check let it through)", async () => {
        const p = await team(`Unlinked P ${uid()}`)
        const pLoc = await locationOf(p.store.id)
        const pLoc2 = await locationOf(p.store.id)
        const unlinked = await itemOf(null)
        const level = await levelAt(unlinked, pLoc, 6)
        const before = await levelRows([unlinked], [pLoc, pLoc2])

        const attacks: Attack[] = [
          ["POST :unlinked/location-levels", () => api.post(`/vendor/inventory-items/${unlinked}/location-levels`, { location_id: pLoc2 }, bearer(p.owner))],
          ["POST :unlinked/location-levels/:location_id", () => api.post(`/vendor/inventory-items/${unlinked}/location-levels/${pLoc}`, { stocked_quantity: 1 }, bearer(p.owner))],
          ["DELETE :unlinked/location-levels/:location_id", () => api.delete(`/vendor/inventory-items/${unlinked}/location-levels/${pLoc}`, bearer(p.owner))],
          ["batch update", () => api.post("/vendor/inventory-items/location-levels/batch", { update: [{ inventory_item_id: unlinked, location_id: pLoc, stocked_quantity: 1 }] }, bearer(p.owner))],
        ]
        expect(await outcomesOf(attacks)).toEqual(allRefused(attacks))
        expect(await levelRows([unlinked], [pLoc, pLoc2])).toEqual(before)
        expect(await liveLevel(unlinked, pLoc)).toEqual({ id: level, stocked: 6 })
      })
    })

    it("ids are one string each: an array or an object where one id belongs is refused with 400, and nothing is written", async () => {
      const p = await team(`Array P ${uid()}`)
      const f = await team(`Array F ${uid()}`)
      const pItem = await itemOf(p.store.id)
      const pLoc = await locationOf(p.store.id)
      const fItem = await itemOf(f.store.id)
      const fLoc = await locationOf(f.store.id)
      const fLevel = await levelAt(fItem, fLoc, 50)
      const before = await levelRows([pItem, fItem], [pLoc, fLoc])
      const B = "/vendor/inventory-items/location-levels/batch"

      const sends: Attack[] = [
        ["batch create inventory_item_id", () => api.post(B, { create: [{ inventory_item_id: [pItem, fItem], location_id: pLoc }] }, bearer(p.owner))],
        ["batch update location_id", () => api.post(B, { update: [{ inventory_item_id: pItem, location_id: { $ne: null }, stocked_quantity: 1 }] }, bearer(p.owner))],
        ["batch delete entry", () => api.post(B, { delete: [[fLevel]], force: true }, bearer(p.owner))],
        ["item batch create location_id", () => api.post(`/vendor/inventory-items/${pItem}/location-levels/batch`, { create: [{ location_id: [pLoc, fLoc] }] }, bearer(p.owner))],
        ["item batch delete entry", () => api.post(`/vendor/inventory-items/${pItem}/location-levels/batch`, { delete: [{ id: fLevel }], force: true }, bearer(p.owner))],
        ["single create location_id", () => api.post(`/vendor/inventory-items/${pItem}/location-levels`, { location_id: [pLoc, fLoc] }, bearer(p.owner))],
      ]
      const outcomes = await outcomesOf(sends)
      expect(outcomes.map(({ label, status, body }) => ({ label, status, type: (body as { type?: string })?.type }))).toEqual(
        sends.map(([label]) => ({ label, status: 400, type: "invalid_data" }))
      )
      expect(await levelRows([pItem, fItem], [pLoc, fLoc])).toEqual(before)
    })

    it("the store's own item at its own location still creates, updates and deletes, for both members and through every route", async () => {
      const p = await team(`Own P ${uid()}`)
      const pItem = await itemOf(p.store.id)
      const pLoc = await locationOf(p.store.id)
      const pLoc2 = await locationOf(p.store.id)
      const pLoc3 = await locationOf(p.store.id)
      const B = "/vendor/inventory-items/location-levels/batch"
      const IB = `/vendor/inventory-items/${pItem}/location-levels/batch`

      // Top-level batch, in the panel's shape (empty lists and force: true).
      const created = await call(api.post(B, { create: [{ inventory_item_id: pItem, location_id: pLoc, stocked_quantity: 5 }], update: [], delete: [], force: true }, bearer(p.member)))
      expect({ status: created.status, created: created.data?.created?.length }).toEqual({ status: 200, created: 1 })
      const level = await liveLevel(pItem, pLoc)
      expect(level?.stocked).toBe(5)
      const updated = await call(api.post(B, { create: [], update: [{ inventory_item_id: pItem, location_id: pLoc, stocked_quantity: 8 }], delete: [], force: true }, bearer(p.owner)))
      expect({ status: updated.status, updated: updated.data?.updated?.length }).toEqual({ status: 200, updated: 1 })
      expect(await liveLevel(pItem, pLoc)).toEqual({ id: level?.id, stocked: 8 })
      const deleted = await call(api.post(B, { create: [], update: [], delete: [level?.id], force: true }, bearer(p.member)))
      expect({ status: deleted.status, deleted: deleted.data?.deleted }).toEqual({ status: 200, deleted: [level?.id] })
      expect(await liveLevel(pItem, pLoc)).toBeNull()

      // Per-item batch, as the panel's manage-locations form sends it (a delete by location id).
      const itemCreated = await call(api.post(IB, { create: [{ location_id: pLoc2, stocked_quantity: 2 }] }, bearer(p.owner)))
      expect(itemCreated.status).toBe(200)
      expect((await liveLevel(pItem, pLoc2))?.stocked).toBe(2)
      const itemUpdated = await call(api.post(IB, { update: [{ inventory_item_id: pItem, location_id: pLoc2, stocked_quantity: 6 }] }, bearer(p.member)))
      expect(itemUpdated.status).toBe(200)
      expect((await liveLevel(pItem, pLoc2))?.stocked).toBe(6)
      const itemDeleted = await call(api.post(IB, { delete: [pLoc2], force: true }, bearer(p.owner)))
      expect(itemDeleted.status).toBe(200)
      expect(await liveLevel(pItem, pLoc2)).toBeNull()

      // The single-level routes.
      const single = await call(api.post(`/vendor/inventory-items/${pItem}/location-levels`, { location_id: pLoc3, stocked_quantity: 4 }, bearer(p.member)))
      expect(single.status).toBe(201)
      expect((await liveLevel(pItem, pLoc3))?.stocked).toBe(4)
      const singleUpdated = await call(api.post(`/vendor/inventory-items/${pItem}/location-levels/${pLoc3}`, { stocked_quantity: 0 }, bearer(p.owner)))
      expect(singleUpdated.status).toBe(200)
      expect((await liveLevel(pItem, pLoc3))?.stocked).toBe(0)
      const singleDeleted = await call(api.delete(`/vendor/inventory-items/${pItem}/location-levels/${pLoc3}`, bearer(p.member)))
      expect({ status: singleDeleted.status, deleted: singleDeleted.data?.deleted }).toEqual({ status: 200, deleted: true })
      expect(await liveLevel(pItem, pLoc3)).toBeNull()

      // A dismissed location link grants nothing.
      await link().dismiss({ [SELLER_MODULE]: { seller_id: p.store.id }, [Modules.STOCK_LOCATION]: { stock_location_id: pLoc } })
      const unlinkedLocation = await call(api.post(B, { create: [{ inventory_item_id: pItem, location_id: pLoc, stocked_quantity: 1 }] }, bearer(p.owner)))
      expect({ status: unlinkedLocation.status, body: unlinkedLocation.data }).toEqual({ status: 403, body: FORBIDDEN })
      expect(await liveLevel(pItem, pLoc)).toBeNull()
    })

    it("a product the panel creates (POST /vendor/seller-products) gets its stock through the batch route", async () => {
      const p = await team(`Panel P ${uid()}`)
      const infra = await ensureStoreInfra(container())
      const pLoc = await locationOf(p.store.id)
      const created = await call(
        api.post(
          "/vendor/seller-products",
          {
            title: `Jam ${uid()}`,
            status: "draft",
            shipping_profile_id: infra.shippingProfileId,
            sales_channels: [{ id: infra.salesChannelId }],
            options: [{ title: "Size", values: ["Jar"] }],
            variants: [{ title: "Jar", options: { Size: "Jar" }, manage_inventory: true, prices: [{ amount: 8, currency_code: "usd" }] }],
          },
          bearer(p.member)
        )
      )
      expect({ status: created.status, message: created.data?.message }).toEqual({ status: 200, message: undefined })
      const productId: string = created.data.product.id
      const { data: variants } = await query().graph({ entity: "product_variant", fields: ["inventory_items.inventory_item_id"], filters: { product_id: productId } })
      const itemIds: string[] = variants.flatMap((v: { inventory_items: Array<{ inventory_item_id: string }> }) => v.inventory_items.map((i) => i.inventory_item_id))
      expect(itemIds).toHaveLength(1)

      const stocked = await call(
        api.post(
          "/vendor/inventory-items/location-levels/batch",
          { create: [{ inventory_item_id: itemIds[0], location_id: pLoc, stocked_quantity: 12 }], update: [], delete: [], force: true },
          bearer(p.member)
        )
      )
      expect(stocked.status).toBe(200)
      expect((await liveLevel(itemIds[0], pLoc))?.stocked).toBe(12)
    })
  },
})
