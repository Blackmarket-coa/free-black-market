import jwt from "jsonwebtoken"
import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { SELLER_MODULE } from "@mercurjs/b2c-core/modules/seller"
import { createSellerWorkflow } from "@mercurjs/b2c-core/workflows"
import { ENTITLEMENT_MODULE } from "../../src/modules/entitlement"
import { HAWALA_LEDGER_MODULE } from "../../src/modules/hawala-ledger"
import { LISTING_TYPE_MODULE } from "../../src/modules/listing-type"
import { TICKET_BOOKING_MODULE } from "../../src/modules/ticket-booking"
import { linkUnownedInventoryItems } from "../../src/scripts/link-unowned-inventory-items"
import { assignSellerPlan, ensureStoreInfra } from "./helpers/seller-auth"
import { allowManualPaymentCheckout } from "./helpers/manual-payment"
import { newTestPassword } from "./helpers/test-password"
import { trackSubscribers } from "./helpers/drain-subscribers"
import { createPublishableKeyToken, pakHeaders } from "./_publishable-key"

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
 * The same rule's second round, measured before on Postgres: DELETE
 * /vendor/stock-locations/:id deleted another store's location (200);
 * POST /vendor/pos/orders sold another store's variant and took 7 from its
 * level; POST /vendor/ticket-products made items no store owned, which another
 * store then renamed and deleted (200, 200), as it did an item whose seller
 * link was soft-deleted; and POST /vendor/reservations accepted another
 * store's order line item (201), which Medusa's fulfillment of that line item
 * then reads.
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

    describe("a level of the store's item at another store's location", () => {
      it("is refused however the store names it, and stays as it was", async () => {
        const p = await team(`Mixed Level P ${uid()}`)
        const f = await team(`Mixed Level F ${uid()}`)
        const pItem = await itemOf(p.store.id)
        const fLoc = await locationOf(f.store.id)
        // Made before the guard existed, or by the platform: the item is P's, the location F's.
        const mixed = await levelAt(pItem, fLoc, 0)
        const before = await levelRows([pItem], [fLoc])
        const B = "/vendor/inventory-items/location-levels/batch"

        const attacks: Attack[] = [
          ["deleted by its ilev_ id (top-level batch)", () => api.post(B, { delete: [mixed], force: true }, bearer(p.owner))],
          ["deleted by F's sloc_ id under P's item", () => api.post(`/vendor/inventory-items/${pItem}/location-levels/batch`, { delete: [fLoc], force: true }, bearer(p.member))],
          ["updated (top-level batch)", () => api.post(B, { update: [{ inventory_item_id: pItem, location_id: fLoc, stocked_quantity: 9 }] }, bearer(p.owner))],
          ["single DELETE", () => api.delete(`/vendor/inventory-items/${pItem}/location-levels/${fLoc}`, bearer(p.member))],
        ]
        expect(await outcomesOf(attacks)).toEqual(allRefused(attacks))
        expect(await levelRows([pItem], [fLoc])).toEqual(before)
        expect(await liveLevel(pItem, fLoc)).toEqual({ id: mixed, stocked: 0 })
      })
    })

    describe("DELETE /vendor/stock-locations/:id", () => {
      it("another store's location, or one that does not exist, is refused, and the owner keeps its location, link and stock; its own still deletes", async () => {
        const p = await team(`Location P ${uid()}`)
        const f = await team(`Location F ${uid()}`)
        const fLoc = await locationOf(f.store.id)
        const fItem = await itemOf(f.store.id)
        const fLevel = await levelAt(fItem, fLoc, 50)
        const locationRow = async (id: string) =>
          (await pg().raw(`SELECT id, deleted_at IS NOT NULL AS deleted FROM stock_location WHERE id = ?`, [id])).rows[0] ?? null
        const linkOf = async (id: string) =>
          (await query().graph({ entity: "seller_stock_location", fields: ["seller_id"], filters: { stock_location_id: id } })).data.map(
            (r: { seller_id: string }) => r.seller_id
          )

        const attacks: Attack[] = [
          ["F's location", () => api.delete(`/vendor/stock-locations/${fLoc}`, bearer(p.owner))],
          ["a location that does not exist", () => api.delete(`/vendor/stock-locations/sloc_does_not_exist`, bearer(p.member))],
        ]
        expect(await outcomesOf(attacks)).toEqual(allRefused(attacks))
        expect(await locationRow(fLoc)).toEqual({ id: fLoc, deleted: false })
        expect(await linkOf(fLoc)).toEqual([f.store.id])
        expect(await liveLevel(fItem, fLoc)).toEqual({ id: fLevel, stocked: 50 })
        const listed = await call(api.get("/vendor/stock-locations", bearer(f.owner)))
        expect(listed.data.stock_locations.map((l: { id: string }) => l.id)).toEqual([fLoc])
        const stocked = await call(api.post("/vendor/inventory-items/location-levels/batch", { update: [{ inventory_item_id: fItem, location_id: fLoc, stocked_quantity: 51 }] }, bearer(f.owner)))
        expect(stocked.status).toBe(200)

        const pLoc = await locationOf(p.store.id)
        const own = await call(api.delete(`/vendor/stock-locations/${pLoc}`, bearer(p.member)))
        expect({ status: own.status, deleted: own.data?.deleted }).toEqual({ status: 200, deleted: true })
        expect(await locationRow(pLoc)).toEqual({ id: pLoc, deleted: true })
      })
    })

    describe("POST /vendor/pos/orders", () => {
      const previous = process.env.FF_POS_V1
      beforeEach(() => {
        process.env.FF_POS_V1 = "true"
      })
      afterEach(() => {
        if (previous === undefined) delete process.env.FF_POS_V1
        else process.env.FF_POS_V1 = previous
      })

      /** A product of the store with one variant; its inventory item when `item` is given. */
      async function productOf(storeId: string, item?: string) {
        const [product] = await container()
          .resolve(Modules.PRODUCT)
          .createProducts([{ title: `Honey ${uid()}`, options: [{ title: "Size", values: ["Jar"] }], variants: [{ title: "Jar", options: { Size: "Jar" }, manage_inventory: !!item }] }])
        await link().create({ [SELLER_MODULE]: { seller_id: storeId }, [Modules.PRODUCT]: { product_id: product.id } })
        if (item) await link().create({ [Modules.PRODUCT]: { variant_id: product.variants[0].id }, [Modules.INVENTORY]: { inventory_item_id: item } })
        return product.variants[0].id as string
      }
      const orderCount = async () => Number((await pg().raw(`SELECT count(*)::int AS n FROM "order" WHERE deleted_at IS NULL`)).rows[0].n)

      it("another store's variant, a variant of the store's that needs another store's item, and a missing variant are refused before anything is written; the store's own sale moves its own stock", async () => {
        const p = await team(`POS P ${uid()}`)
        const f = await team(`POS F ${uid()}`)
        const fLoc = await locationOf(f.store.id)
        const fItem = await itemOf(f.store.id)
        const fLevel = await levelAt(fItem, fLoc, 50)
        const fVariant = await productOf(f.store.id, fItem)
        const fUntracked = await productOf(f.store.id)
        const pVariantNeedingF = await productOf(p.store.id, fItem)
        const ordersBefore = await orderCount()
        const sale = (variantId: string, token: string) => api.post("/vendor/pos/orders", { items: [{ variant_id: variantId, quantity: 7, unit_price: 1 }] }, bearer(token))

        const attacks: Attack[] = [
          ["F's variant", () => sale(fVariant, p.owner)],
          ["F's variant with no inventory", () => sale(fUntracked, p.member)],
          ["P's variant requiring F's item", () => sale(pVariantNeedingF, p.owner)],
          ["a variant that does not exist", () => sale("variant_does_not_exist", p.owner)],
        ]
        expect(await outcomesOf(attacks)).toEqual(allRefused(attacks))
        expect(await liveLevel(fItem, fLoc)).toEqual({ id: fLevel, stocked: 50 })
        expect(await orderCount()).toBe(ordersBefore)

        const pLoc = await locationOf(p.store.id)
        const pItem = await itemOf(p.store.id)
        await levelAt(pItem, pLoc, 30)
        const pVariant = await productOf(p.store.id, pItem)
        const own = await call(api.post("/vendor/pos/orders", { items: [{ variant_id: pVariant, quantity: 2, unit_price: 4 }, { title: "Coffee", quantity: 1, unit_price: 2 }] }, bearer(p.member)))
        expect({ status: own.status, channel: own.data?.channel }).toEqual({ status: 201, channel: "pos" })
        expect((await liveLevel(pItem, pLoc))?.stocked).toBe(28)
        expect(await liveLevel(fItem, fLoc)).toEqual({ id: fLevel, stocked: 50 })
      })

      it("a line naming another store's product by product_id, on a title line or the store's own variant line, is refused before anything is written; a variant line takes its own variant's product", async () => {
        const p = await team(`POS Product P ${uid()}`)
        const f = await team(`POS Product F ${uid()}`)
        /** A published product of the store, one variant requiring `item` when given. */
        const published = async (storeId: string, item?: string) => {
          const [product] = await container()
            .resolve(Modules.PRODUCT)
            .createProducts([{ title: `Thing ${uid()}`, status: "published", options: [{ title: "Size", values: ["One"] }], variants: [{ title: "One", options: { Size: "One" }, manage_inventory: !!item }] }])
          await link().create({ [SELLER_MODULE]: { seller_id: storeId }, [Modules.PRODUCT]: { product_id: product.id } })
          if (item) await link().create({ [Modules.PRODUCT]: { variant_id: product.variants[0].id }, [Modules.INVENTORY]: { inventory_item_id: item } })
          return { productId: product.id as string, variantId: product.variants[0].id as string }
        }

        // F's one-of-a-kind product, its one unit in stock.
        const fLoc = await locationOf(f.store.id)
        const fItem = await itemOf(f.store.id)
        const fLevel = await levelAt(fItem, fLoc, 1)
        const fUnique = await published(f.store.id, fItem)
        const listingTypes = container().resolve(LISTING_TYPE_MODULE)
        const [existing] = await listingTypes.listListingTypes({ catalog_id: "unique_inventory" })
        const uniqueType = existing ?? (await listingTypes.createListingTypes([{ catalog_id: "unique_inventory", display_name: "One of a kind", description: "One unit", unique_inventory: true }]))[0]
        await link().create({ [Modules.PRODUCT]: { product_id: fUnique.productId }, [LISTING_TYPE_MODULE]: { listing_type_id: uniqueType.id } })
        const { data: typed } = await query().graph({ entity: "product", fields: ["listing_type.catalog_id"], filters: { id: fUnique.productId } })
        expect(typed[0]?.listing_type?.catalog_id).toBe("unique_inventory")
        // F's product that grants an entitlement, and a customer P picks.
        const fGated = await published(f.store.id)
        const entitlements = container().resolve(ENTITLEMENT_MODULE)
        await entitlements.createEntitlementGrantRules([{ seller_id: f.store.id, product_id: fGated.productId, feature_key: `course-${uid()}`, kind: "digital" }])
        const [customer] = await container().resolve(Modules.CUSTOMER).createCustomers([{ email: `friend-${uid()}@example.com` }])
        // P's own stocked variant, and another product of P's.
        const pLoc = await locationOf(p.store.id)
        const pItem = await itemOf(p.store.id)
        await levelAt(pItem, pLoc, 9)
        const pStocked = await published(p.store.id, pItem)
        const pOther = await published(p.store.id)
        const ordersBefore = await orderCount()
        const productRow = async (id: string) => (await pg().raw(`SELECT status, metadata FROM product WHERE id = ?`, [id])).rows[0]
        const before = { unique: await productRow(fUnique.productId) }
        const sale = (body: Record<string, unknown>, token: string) => api.post("/vendor/pos/orders", body, bearer(token))

        const attacks: Attack[] = [
          ["a title line naming F's one-of-a-kind product", () => sale({ items: [{ title: "Gift", product_id: fUnique.productId, quantity: 1, unit_price: 0 }] }, p.owner)],
          // The review's case named a customer too; customer_id is now refused on its own (next test).
          ["a title line naming F's entitlement product, to the customer's address", () => sale({ items: [{ title: "Course", product_id: fGated.productId, quantity: 1, unit_price: 0 }], email: customer.email }, p.member)],
          ["P's own variant line carrying F's product_id", () => sale({ items: [{ variant_id: pStocked.variantId, product_id: fUnique.productId, quantity: 1, unit_price: 3 }] }, p.owner)],
          ["a title line naming a product that does not exist", () => sale({ items: [{ title: "Ghost", product_id: "prod_does_not_exist", quantity: 1, unit_price: 1 }] }, p.owner)],
        ]
        const outcomes = await outcomesOf(attacks)
        // Give order.placed subscribers time to act, had any order been made.
        const end = Date.now() + 3000
        while (Date.now() < end) {
          const changed = (await productRow(fUnique.productId)).status !== "published" || (await entitlements.listEntitlements({ customer_id: customer.id })).length > 0
          if (changed) break
          await new Promise((resolve) => setTimeout(resolve, 250))
        }
        expect(await productRow(fUnique.productId)).toEqual(before.unique)
        expect(await entitlements.listEntitlements({ customer_id: customer.id })).toEqual([])
        expect(await liveLevel(fItem, fLoc)).toEqual({ id: fLevel, stocked: 1 })
        expect(await liveLevel(pItem, pLoc)).toMatchObject({ stocked: 9 })
        expect(await orderCount()).toBe(ordersBefore)
        expect(outcomes).toEqual(allRefused(attacks))

        // The store's own: a variant line takes its variant's product, whatever product_id it carries;
        // a title line keeps the store's own product_id.
        const linesOf = async (orderId: string) =>
          (await query().graph({ entity: "order", fields: ["items.product_id", "items.variant_id"], filters: { id: orderId } })).data[0].items
            .map((i: { product_id: string | null; variant_id: string | null }) => [i.variant_id, i.product_id])
            .sort()
        const own = await call(sale({ items: [{ variant_id: pStocked.variantId, product_id: pOther.productId, quantity: 1, unit_price: 3 }, { title: "Jam", product_id: pOther.productId, quantity: 1, unit_price: 2 }] }, p.member))
        expect(own.status).toBe(201)
        expect(await linesOf(own.data.order.id)).toEqual([[null, pOther.productId], [pStocked.variantId, pStocked.productId]].sort())
        expect(await liveLevel(pItem, pLoc)).toMatchObject({ stocked: 8 })
      })

      it("a counter sale names no customer account: customer_id is refused before anything is written; with only an email the order has no customer, nothing reaches the customer, and nothing settles through the ledger", async () => {
        const p = await team(`POS Customer P ${uid()}`)
        const notifications = container().resolve(Modules.NOTIFICATION)
        const sent: Array<{ to?: string; receiver_id?: string | null; template?: string }> = []
        jest.spyOn(notifications, "createNotifications").mockImplementation(async (arg: unknown) => {
          sent.push(...((Array.isArray(arg) ? arg : [arg]) as typeof sent))
          return [] as never
        })
        const [product] = await container()
          .resolve(Modules.PRODUCT)
          .createProducts([{ title: `Perk ${uid()}`, status: "published", options: [{ title: "Size", values: ["One"] }], variants: [{ title: "One", options: { Size: "One" }, manage_inventory: false }] }])
        await link().create({ [SELLER_MODULE]: { seller_id: p.store.id }, [Modules.PRODUCT]: { product_id: product.id } })
        const entitlements = container().resolve(ENTITLEMENT_MODULE)
        await entitlements.createEntitlementGrantRules([{ seller_id: p.store.id, product_id: product.id, feature_key: `perk-${uid()}`, kind: "digital" }])
        const [stranger] = await container().resolve(Modules.CUSTOMER).createCustomers([{ email: `stranger-${uid()}@example.com` }])
        const receipt = `receipt-${uid()}@example.org`
        const line = { title: "Perk", product_id: product.id, quantity: 1, unit_price: 250000 }
        const ordersBefore = await orderCount()
        const xpOf = async (customerId: string) =>
          Number((await pg().raw(`SELECT count(*)::int AS n FROM xp_event WHERE customer_id = ?`, [customerId])).rows[0].n)

        const attempts: Attack[] = [
          ["a customer P picked, with another address", () => api.post("/vendor/pos/orders", { items: [line], customer_id: stranger.id, email: receipt }, bearer(p.owner))],
          ["a customer id naming nothing", () => api.post("/vendor/pos/orders", { items: [line], customer_id: "cus_does_not_exist" }, bearer(p.member))],
          ["customer_id null", () => api.post("/vendor/pos/orders", { items: [line], customer_id: null }, bearer(p.owner))],
        ]
        const outcomes = await outcomesOf(attempts)
        expect(outcomes.map(({ label, status, body }) => ({ label, status, type: (body as { type?: string })?.type }))).toEqual(
          attempts.map(([label]) => ({ label, status: 400, type: "invalid_request" }))
        )
        expect(await orderCount()).toBe(ordersBefore)

        // The panel's own shape: an email for the receipt, no customer.
        const sale = await call(api.post("/vendor/pos/orders", { items: [line], email: receipt, payment_method: "cash" }, bearer(p.member)))
        expect(sale.status).toBe(201)
        const orderId: string = sale.data.order.id
        const { data: orders } = await query().graph({ entity: "order", fields: ["customer_id", "email", "metadata"], filters: { id: orderId } })
        expect({ customer: orders[0].customer_id, email: orders[0].email, channel: orders[0].metadata?.order_channel }).toEqual({ customer: null, email: receipt, channel: "pos" })
        // Give order.placed subscribers time to act.
        const end = Date.now() + 3000
        while (Date.now() < end && !sent.some((n) => n.to === receipt)) await new Promise((resolve) => setTimeout(resolve, 250))
        expect(await entitlements.listEntitlements({ customer_id: stranger.id })).toEqual([])
        expect(await xpOf(stranger.id)).toBe(0)
        expect(sent.filter((n) => n.receiver_id === stranger.id)).toEqual([])
        expect(await container().resolve(HAWALA_LEDGER_MODULE).listLedgerEntries({ order_id: orderId })).toEqual([])
      })

      it("the hawala subscriber skips a real POS order and still settles an order made from a cart a buyer stamped pos; the public channel route refuses pos", async () => {
        const drain = trackSubscribers(container)
        const logs = (["log", "warn", "error"] as const).map((method) => jest.spyOn(console, method))
        const logged = () => logs.flatMap((spy) => spy.mock.calls.map((args) => args.map(String).join(" ")))
        const waitFor = async (text: string, ms = 15000) => {
          const end = Date.now() + ms
          while (Date.now() < end) {
            if (logged().some((line) => line.includes(text))) return true
            await new Promise((resolve) => setTimeout(resolve, 250))
          }
          return false
        }
        const skipLine = (orderId: string) => `[Hawala] Order ${orderId} is a counter sale (pos)`
        const settleLine = (orderId: string) => `[Hawala] Processing payment for order: ${orderId}`

        // A buyer's cart, paid through Medusa's system provider (as complete-cart-validate-guards.spec.ts makes one).
        const id = uid()
        const [channel] = await container().resolve(Modules.SALES_CHANNEL).createSalesChannels([{ name: `Storefront ${id}` }])
        const [product] = await container()
          .resolve(Modules.PRODUCT)
          .createProducts([{ title: `Greens ${id}`, status: "published", options: [{ title: "Size", values: ["Bunch"] }], variants: [{ title: "Bunch", manage_inventory: false, options: { Size: "Bunch" } }] }])
        await link().create({ [Modules.PRODUCT]: { product_id: product.id }, [Modules.SALES_CHANNEL]: { sales_channel_id: channel.id } })
        const [buyer] = await container().resolve(Modules.CUSTOMER).createCustomers([{ email: `buyer-${id}@example.com` }])
        const [region] = await container().resolve(Modules.REGION).createRegions([{ name: `US ${id}`, currency_code: "usd" }])
        const [cart] = await container()
          .resolve(Modules.CART)
          .createCarts([
            {
              currency_code: "usd",
              region_id: region.id,
              sales_channel_id: channel.id,
              customer_id: buyer.id,
              email: buyer.email,
              items: [{ title: product.title, product_id: product.id, variant_id: product.variants[0].id, quantity: 1, unit_price: 5, requires_shipping: false }],
            },
          ])

        // The public channel route no longer hands out the stamp; another channel still works.
        const pak = pakHeaders(await createPublishableKeyToken(getContainer))
        const refused = await call(api.post(`/store/carts/${cart.id}/channel`, { channel: "pos" }, pak))
        expect({ status: refused.status, message: refused.data?.message }).toEqual({
          status: 400,
          message: "pos is the channel of a counter sale, which is made at the vendor's point of sale, not from a cart",
        })
        const cartMetadata = async () => (await pg().raw(`SELECT metadata FROM cart WHERE id = ?`, [cart.id])).rows[0].metadata
        expect((await cartMetadata())?.order_channel).toBeUndefined()
        const pickup = await call(api.post(`/store/carts/${cart.id}/channel`, { channel: "pickup" }, pak))
        expect(pickup.status).toBe(200)

        // Medusa's store cart create and update still take any metadata
        // (`@medusajs/medusa` store/carts/validators.js), so a buyer can still
        // write the stamp. Written here through the cart module: this test's
        // cart has no price set, which the store update route reprices against.
        await container().resolve(Modules.CART).updateCarts(cart.id, { metadata: { order_channel: "pos" } })
        expect((await cartMetadata())?.order_channel).toBe("pos")
        const payments = container().resolve(Modules.PAYMENT)
        const [collection] = await payments.createPaymentCollections([{ currency_code: "usd", amount: 5 }])
        await link().create({ [Modules.CART]: { cart_id: cart.id }, [Modules.PAYMENT]: { payment_collection_id: collection.id } })
        await payments.createPaymentSession(collection.id, { provider_id: "pp_system_default", amount: 5, currency_code: "usd", data: {} })
        const { completeCartWorkflow } = require("@medusajs/medusa/core-flows")
        // This cart pays on Medusa's manual provider on purpose, which FBM
        // refuses at completion unless the spec says so (SD-165).
        const refuseManualPaymentAgain = allowManualPaymentCheckout()
        let completed: { result?: { id?: string }; errors?: Array<{ error?: { message?: string } }> }
        try {
          completed = await completeCartWorkflow(container()).run({ input: { id: cart.id }, throwOnError: false })
        } finally {
          refuseManualPaymentAgain()
        }
        const onlineOrderId: string | undefined = completed.result?.id
        if (!onlineOrderId) {
          const reasons = (completed.errors ?? []).map((e) => e.error?.message).filter(Boolean)
          throw new Error(
            reasons.length > 0
              ? `The completion made no order: ${reasons.join("; ")}`
              : "The completion handed back no order id and no error (the SD-53 engine stall). Re-run the spec."
          )
        }
        // completeCartWorkflow copied the stamp, and linked the order to its cart.
        const { data: onlineOrder } = await query().graph({ entity: "order", fields: ["metadata"], filters: { id: onlineOrderId } })
        expect(onlineOrder[0].metadata?.order_channel).toBe("pos")
        const { data: cartLinks } = await query().graph({ entity: "order_cart", fields: ["cart_id"], filters: { order_id: onlineOrderId } })
        expect(cartLinks.map((l: { cart_id: string }) => l.cart_id)).toEqual([cart.id])

        // A real counter sale.
        const sale = await call(api.post("/vendor/pos/orders", { items: [{ title: "Coffee", quantity: 1, unit_price: 2 }], email: `receipt-${id}@example.org` }, bearer((await team(`Counter P ${uid()}`)).owner)))
        expect(sale.status).toBe(201)
        const posOrderId: string = sale.data.order.id

        // The online order reaches settlement; the counter sale is skipped.
        expect(await waitFor(settleLine(onlineOrderId))).toBe(true)
        expect(await waitFor(skipLine(posOrderId))).toBe(true)
        await drain()
        expect({
          onlineSkipped: logged().some((line) => line.includes(skipLine(onlineOrderId))),
          onlineFromCart: logged().some((line) => line.includes(`[Hawala] Order ${onlineOrderId} is stamped pos but was made from a cart`)),
          posSettled: logged().some((line) => line.includes(settleLine(posOrderId))),
        }).toEqual({ onlineSkipped: false, onlineFromCart: true, posSettled: false })
      })
    })

    describe("POST and DELETE /vendor/inventory-items/:id, and ticket products' items", () => {
      it("an item with no live seller link, never linked or dismissed, is refused to every store, and its row is unchanged; the store's own item still updates and deletes", async () => {
        const p = await team(`Item P ${uid()}`)
        const f = await team(`Item F ${uid()}`)
        const unlinked = await itemOf(null)
        const dismissed = await itemOf(p.store.id)
        await link().dismiss({ [SELLER_MODULE]: { seller_id: p.store.id }, [Modules.INVENTORY]: { inventory_item_id: dismissed } })
        const itemRow = async (id: string) => (await pg().raw(`SELECT sku, title, deleted_at IS NOT NULL AS deleted FROM inventory_item WHERE id = ?`, [id])).rows[0]
        const before = { unlinked: await itemRow(unlinked), dismissed: await itemRow(dismissed) }

        const attacks: Attack[] = [
          ["F renames the unlinked item", () => api.post(`/vendor/inventory-items/${unlinked}`, { title: "F was here" }, bearer(f.owner))],
          ["F deletes the unlinked item", () => api.delete(`/vendor/inventory-items/${unlinked}`, bearer(f.member))],
          ["F renames the item whose link was dismissed", () => api.post(`/vendor/inventory-items/${dismissed}`, { title: "F again" }, bearer(f.owner))],
          ["F deletes the item whose link was dismissed", () => api.delete(`/vendor/inventory-items/${dismissed}`, bearer(f.member))],
          ["P renames the item whose link it dismissed", () => api.post(`/vendor/inventory-items/${dismissed}`, { title: "P" }, bearer(p.owner))],
        ]
        expect(await outcomesOf(attacks)).toEqual(allRefused(attacks))
        expect({ unlinked: await itemRow(unlinked), dismissed: await itemRow(dismissed) }).toEqual(before)

        const own = await itemOf(p.store.id)
        const renamed = await call(api.post(`/vendor/inventory-items/${own}`, { title: "Jam jar" }, bearer(p.member)))
        expect({ status: renamed.status, title: renamed.data?.inventory_item?.title }).toEqual({ status: 200, title: "Jam jar" })
        const deleted = await call(api.delete(`/vendor/inventory-items/${own}`, bearer(p.owner)))
        expect({ status: deleted.status, deleted: deleted.data?.deleted }).toEqual({ status: 200, deleted: true })
      })

      it("a ticket product's items are linked to the store that made it: it stocks and renames them, another store cannot touch them, and the seats stay at the platform's location", async () => {
        const p = await team(`Ticket P ${uid()}`)
        const f = await team(`Ticket F ${uid()}`)
        await ensureStoreInfra(container())
        const stores = container().resolve(Modules.STORE)
        const [store] = await stores.listStores()
        let platformLocation: string = store.default_location_id
        if (!platformLocation) {
          const [location] = await container().resolve(Modules.STOCK_LOCATION).createStockLocations([{ name: `Platform ${uid()}` }])
          platformLocation = location.id
          await stores.updateStores(store.id, { default_location_id: platformLocation })
        }
        const pLoc = await locationOf(p.store.id)
        const [venue] = await container().resolve(TICKET_BOOKING_MODULE).createVenues([{ name: `Hall ${uid()}` }])
        const created = await call(
          api.post(
            "/vendor/ticket-products",
            { name: `Show ${uid()}`, venue_id: venue.id, dates: ["2027-01-15", "2027-01-16"], variants: [{ row_type: "standard", seat_count: 10, prices: [{ currency_code: "usd", amount: 20 }] }] },
            bearer(p.owner)
          )
        )
        expect(created.status).toBe(201)
        const { data: variants } = await query().graph({ entity: "product_variant", fields: ["inventory_items.inventory_item_id"], filters: { product_id: created.data.ticket_product.product_id } })
        const ticketItems: string[] = variants.flatMap((v: { inventory_items: Array<{ inventory_item_id: string }> }) => v.inventory_items.map((i) => i.inventory_item_id)).sort()
        expect(ticketItems).toHaveLength(2)
        const { data: itemLinks } = await query().graph({ entity: "seller_inventory_item", fields: ["seller_id", "inventory_item_id"], filters: { inventory_item_id: ticketItems } })
        expect(itemLinks.map((l: { seller_id: string; inventory_item_id: string }) => [l.inventory_item_id, l.seller_id]).sort()).toEqual(ticketItems.map((id) => [id, p.store.id]))
        expect(await liveLevel(ticketItems[0], platformLocation)).toMatchObject({ stocked: 10 })

        const refused = await outcomesOf([
          ["F renames a ticket item", () => api.post(`/vendor/inventory-items/${ticketItems[0]}`, { title: "F was here" }, bearer(f.owner))],
          ["F deletes a ticket item", () => api.delete(`/vendor/inventory-items/${ticketItems[1]}`, bearer(f.owner))],
        ])
        expect(refused.map(({ label, status }) => ({ label, status }))).toEqual([
          { label: "F renames a ticket item", status: 403 },
          { label: "F deletes a ticket item", status: 403 },
        ])
        const stocked = await call(api.post("/vendor/inventory-items/location-levels/batch", { create: [{ inventory_item_id: ticketItems[0], location_id: pLoc, stocked_quantity: 4 }] }, bearer(p.member)))
        expect(stocked.status).toBe(200)
        const renamed = await call(api.post(`/vendor/inventory-items/${ticketItems[1]}`, { title: "Saturday seats" }, bearer(p.owner)))
        expect({ status: renamed.status, title: renamed.data?.inventory_item?.title }).toEqual({ status: 200, title: "Saturday seats" })
        expect(await liveLevel(ticketItems[1], platformLocation)).toMatchObject({ stocked: 10 })
      })

      it("the backfill links an unowned item to the one store whose product needs it, writes nothing on a dry run, and lists the rest", async () => {
        const p = await team(`Backfill P ${uid()}`)
        const f = await team(`Backfill F ${uid()}`)
        /** A product of the store whose one variant requires `item`. */
        const requiredBy = async (storeId: string, item: string) => {
          const [product] = await container()
            .resolve(Modules.PRODUCT)
            .createProducts([{ title: `Seats ${uid()}`, options: [{ title: "Row", values: ["A"] }], variants: [{ title: "A", options: { Row: "A" }, manage_inventory: true }] }])
          await link().create({ [SELLER_MODULE]: { seller_id: storeId }, [Modules.PRODUCT]: { product_id: product.id } })
          await link().create({ [Modules.PRODUCT]: { variant_id: product.variants[0].id }, [Modules.INVENTORY]: { inventory_item_id: item } })
          return product.id as string
        }
        const oldTicketItem = await itemOf(null)
        const oldTicketProduct = await requiredBy(p.store.id, oldTicketItem)
        const shared = await itemOf(null)
        await requiredBy(p.store.id, shared)
        await requiredBy(f.store.id, shared)
        const orphan = await itemOf(null)
        const ownersOf = async (ids: string[]) =>
          (await query().graph({ entity: "seller_inventory_item", fields: ["seller_id", "inventory_item_id"], filters: { inventory_item_id: ids } })).data
            .map((l: { seller_id: string; inventory_item_id: string }) => [l.inventory_item_id, l.seller_id])
            .sort()
        const mine = [oldTicketItem, shared, orphan]
        const lines: string[] = []

        const dry = await linkUnownedInventoryItems(container(), { apply: false, log: (line) => lines.push(line) })
        expect(dry.link.filter((l) => mine.includes(l.inventory_item_id))).toEqual([
          { inventory_item_id: oldTicketItem, seller_id: p.store.id, product_ids: [oldTicketProduct] },
        ])
        expect(dry.leftAlone.filter((l) => mine.includes(l.inventory_item_id)).sort((a, b) => a.inventory_item_id.localeCompare(b.inventory_item_id))).toEqual(
          [
            { inventory_item_id: shared, reason: `products of 2 stores require it: ${[p.store.id, f.store.id].sort().join(", ")}` },
            { inventory_item_id: orphan, reason: "no live variant of a store's product requires it" },
          ].sort((a, b) => a.inventory_item_id.localeCompare(b.inventory_item_id))
        )
        expect(await ownersOf(mine)).toEqual([])
        // The requiring products, for the operator to check before `apply`.
        expect(lines).toContain(`would link ${oldTicketItem} -> ${p.store.id} (required by products ${oldTicketProduct})`)

        const applied = await linkUnownedInventoryItems(container(), { apply: true, log: () => undefined })
        expect(applied.linked.filter((l) => mine.includes(l.inventory_item_id))).toEqual([
          { inventory_item_id: oldTicketItem, seller_id: p.store.id, product_ids: [oldTicketProduct] },
        ])
        expect(await ownersOf(mine)).toEqual([[oldTicketItem, p.store.id]])
        const again = await linkUnownedInventoryItems(container(), { apply: false, log: () => undefined })
        expect(again.link.filter((l) => mine.includes(l.inventory_item_id))).toEqual([])

        const ownerRenames = await call(api.post(`/vendor/inventory-items/${oldTicketItem}`, { title: "Row A" }, bearer(p.owner)))
        expect(ownerRenames.status).toBe(200)
        const otherRenames = await call(api.post(`/vendor/inventory-items/${oldTicketItem}`, { title: "F" }, bearer(f.owner)))
        expect(otherRenames.status).toBe(403)
      })
    })

    describe("POST /vendor/reservations", () => {
      it("a reservation naming another store's order line item, or one that does not exist, is refused and none is made; the store's own line item, and none, still work", async () => {
        const p = await team(`Reserve P ${uid()}`)
        const f = await team(`Reserve F ${uid()}`)
        const pLoc = await locationOf(p.store.id)
        const pItem = await itemOf(p.store.id)
        await levelAt(pItem, pLoc, 20)
        const orderOf = async (storeId: string) => {
          const order = await container().resolve(Modules.ORDER).createOrders({ currency_code: "usd", email: "buyer@example.com", items: [{ title: `Jam ${uid()}`, quantity: 2, unit_price: 5 }] })
          await link().create({ [SELLER_MODULE]: { seller_id: storeId }, [Modules.ORDER]: { order_id: order.id } })
          return order.items[0].id as string
        }
        const fLine = await orderOf(f.store.id)
        const pLine = await orderOf(p.store.id)
        const reservationsOf = async (lineItemId: string) =>
          (await query().graph({ entity: "reservation", fields: ["id"], filters: { line_item_id: lineItemId } })).data
        const reserve = (lineItemId: string | null, token: string) =>
          api.post("/vendor/reservations", { ...(lineItemId === null ? {} : { line_item_id: lineItemId }), location_id: pLoc, inventory_item_id: pItem, quantity: 1 }, bearer(token))

        const attacks: Attack[] = [
          ["F's order line item", () => reserve(fLine, p.owner)],
          ["a line item that does not exist", () => reserve("ordli_does_not_exist", p.member)],
        ]
        expect(await outcomesOf(attacks)).toEqual(allRefused(attacks))
        expect(await reservationsOf(fLine)).toEqual([])
        expect(await reservationsOf("ordli_does_not_exist")).toEqual([])

        const own = await call(reserve(pLine, p.member))
        expect(own.status).toBe(201)
        expect((await reservationsOf(pLine)).length).toBe(1)
        const none = await call(reserve(null, p.owner))
        expect(none.status).toBe(201)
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
