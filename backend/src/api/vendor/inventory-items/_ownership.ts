import type { MedusaNextFunction, MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { z } from "zod"
import { forbidden } from "../../../shared/community-read-access"
import { getSellerId } from "../quests/_helpers"

/**
 * Which store may write which inventory level, on Mercur's vendor inventory
 * routes (`@mercurjs/b2c-core` `api/vendor/inventory-items`).
 *
 * Mercur's two batch routes check ownership with `validateOwnership`
 * (`inventory-items/utils.js`), which collects the ids with
 * `inventory_item_ids.concat(...)` and discards what `concat` returns, so it
 * compares two empty lists and passes everything. Measured on Postgres: a
 * store wrote another store's records through
 * `POST /vendor/inventory-items/location-levels/batch` (a level for the other
 * store's item at its own location, its own item at the other store's
 * location, the other store's level set to 999, and the other store's stocked
 * level deleted with `force: true`, which the vendor panel always sends), and
 * through `POST /vendor/inventory-items/:id/location-levels/batch` the same,
 * plus deleting another store's level by its `ilev_` id under the caller's own
 * item. `POST /vendor/inventory-items/:id/location-levels` checked the item
 * and not the body's `location_id`, so it created the caller's item at another
 * store's location; `DELETE /vendor/inventory-items/:id/location-levels/:location_id`
 * checked nothing, and deleted another store's unstocked level.
 *
 * The rule here, for every one of those writes: each inventory item it names,
 * and each item of each inventory level it names, is linked to the caller's
 * store by Mercur's seller-inventory-item link; each stock location it names,
 * and each location of each level it names, by Mercur's seller-stock-location
 * link. Everything is checked before Mercur's handler runs, and one record
 * that is not the store's refuses the whole request, so nothing is written.
 * A record that does not exist and a record of another store get the same
 * answer, `forbidden()`: 403, never 404.
 *
 * These are FBM middlewares on Mercur's own matchers rather than a change to
 * Mercur's compiled `validateOwnership` (scripts/patch-mercurjs.js): Express
 * matches them exactly as it matches Mercur's routes, they are typed and
 * tested here, and a patch that stops matching after a Mercur upgrade is
 * logged and skipped by that script, which would reopen the hole silently.
 * On each of these routes Mercur's own body validator runs first (plugin
 * middlewares are registered before the project's on the same matcher) and
 * does not change the id fields, so the ids read here from `req.body` are the
 * ids Mercur's handler writes; they are parsed here again regardless, so this
 * guard does not depend on Mercur's validator.
 *
 * The same rule guards two more writes. `POST` and `DELETE
 * /vendor/inventory-items/:id`: Mercur's `checkResourceOwnershipByResourceId`
 * is patched to let an item with no seller link through
 * (scripts/patch-mercurjs.js, "tolerate missing seller_inventory_item links"),
 * and Query leaves out a soft-deleted link row, so another store renamed and
 * deleted vendor ticket items (created unlinked until this change) and items
 * whose link was dismissed (measured). `DELETE /vendor/stock-locations/:id`:
 * Mercur gates GET and POST on the location and not DELETE, and another store
 * deleted a location, its seller link and the store's access to its stock
 * (measured). An item or location with no live seller link is nobody's here,
 * the store it may belong to included; scripts/link-unowned-inventory-items.ts
 * links the items whose owner is unambiguous. For items this holds only once
 * `fix/p0-onboarding-backend` is deployed too: until then a store that names a
 * never-linked item, or one whose link was dismissed, in a variant of
 * `POST /vendor/seller-products` gets it linked to itself (measured in review).
 */

/**
 * Mercur's link entry points: `links/seller-inventory-item` and
 * `links/seller-stock-location` in b2c-core define `seller` to
 * `inventoryItem` and `seller` to `stockLocation`, and Medusa names a link's
 * entry point `<alias A>_<alias B>`. The link object's own `entryPoint` is ""
 * until Medusa registers the link, and is filled only on the module instance
 * Medusa loaded, so it is not read here. A wrong name fails closed: the
 * store's own writes are refused (the integration spec's own-store cases),
 * nothing is let through.
 */
export const SELLER_INVENTORY_ITEM_ENTRY_POINT = "seller_inventory_item"
export const SELLER_STOCK_LOCATION_ENTRY_POINT = "seller_stock_location"
/** Mercur's `links/seller-product`, named the same way. */
export const SELLER_PRODUCT_ENTRY_POINT = "seller_product"

export type QueryGraph = {
  graph: (args: {
    entity: string
    fields: string[]
    filters: Record<string, unknown>
  }) => Promise<{ data: Array<Record<string, unknown>> }>
}

/** What a request would write: the inventory items, stock locations and inventory levels it names. */
export type NamedRecords = {
  inventoryItemIds: string[]
  locationIds: string[]
  levelIds: string[]
}

/**
 * One record id: a non-empty string. The ownership lookups are query.graph
 * filters, and a filter given an array reads it as IN; an array or an object
 * where one id belongs is refused with 400 before any lookup.
 */
const oneId = z.string().min(1).max(200)

const levelEntry = z.object({ inventory_item_id: oneId, location_id: oneId })

/** `POST /vendor/inventory-items/location-levels/batch`: only the ids; Mercur validates the rest. */
const BatchLevelsBody = z.object({
  create: z.array(levelEntry).optional(),
  update: z.array(levelEntry).optional(),
  delete: z.array(oneId).optional(),
})

/** `POST /vendor/inventory-items/:id/location-levels/batch`: creates name only a location. */
const ItemBatchLevelsBody = z.object({
  create: z.array(z.object({ location_id: oneId })).optional(),
  update: z.array(levelEntry).optional(),
  delete: z.array(oneId).optional(),
})

const ItemParams = z.object({ id: oneId })
const LevelParams = z.object({ id: oneId, location_id: oneId })
const CreateLevelBody = z.object({ location_id: oneId })

/**
 * The records the top-level batch names: Mercur writes its create and update
 * entries as given and deletes its `delete` entries as inventory level ids.
 * Null when an id is not one string.
 */
export function namedByBatch(body: unknown): NamedRecords | null {
  const parsed = BatchLevelsBody.safeParse(body)
  if (!parsed.success) return null
  const entries = [...(parsed.data.create ?? []), ...(parsed.data.update ?? [])]
  return {
    inventoryItemIds: entries.map((e) => e.inventory_item_id),
    locationIds: entries.map((e) => e.location_id),
    levelIds: parsed.data.delete ?? [],
  }
}

/**
 * The records the per-item batch names. Mercur writes every create and update
 * for the path's item (overriding an update's own `inventory_item_id`, which
 * is checked too: every id the request names must be the store's), and reads
 * a `delete` entry starting `sloc_` as a location whose level of the path's
 * item is deleted, and any other as an inventory level id
 * (`prepareBatchInventoryLevelDeletePayload`, which passes `ilev_` ids through
 * whatever item they belong to). An entry that is neither is looked up as a
 * level, is not found, and refuses the request.
 */
export function namedByItemBatch(params: unknown, body: unknown): NamedRecords | null {
  const path = ItemParams.safeParse(params)
  const parsed = ItemBatchLevelsBody.safeParse(body)
  if (!path.success || !parsed.success) return null
  const deletes = parsed.data.delete ?? []
  const updates = parsed.data.update ?? []
  return {
    inventoryItemIds: [path.data.id, ...updates.map((u) => u.inventory_item_id)],
    locationIds: [
      ...(parsed.data.create ?? []).map((c) => c.location_id),
      ...updates.map((u) => u.location_id),
      ...deletes.filter((id) => id.startsWith("sloc_")),
    ],
    levelIds: deletes.filter((id) => !id.startsWith("sloc_")),
  }
}

/** `POST /vendor/inventory-items/:id/location-levels`: the path's item at the body's location. */
export function namedByLevelCreate(params: unknown, body: unknown): NamedRecords | null {
  const path = ItemParams.safeParse(params)
  const parsed = CreateLevelBody.safeParse(body)
  if (!path.success || !parsed.success) return null
  return { inventoryItemIds: [path.data.id], locationIds: [parsed.data.location_id], levelIds: [] }
}

/** `POST` and `DELETE /vendor/inventory-items/:id/location-levels/:location_id`: the path's item and location. */
export function namedByLevel(params: unknown): NamedRecords | null {
  const path = LevelParams.safeParse(params)
  if (!path.success) return null
  return { inventoryItemIds: [path.data.id], locationIds: [path.data.location_id], levelIds: [] }
}

/** `POST` and `DELETE /vendor/inventory-items/:id`: the path's item. */
export function namedByItem(params: unknown): NamedRecords | null {
  const path = ItemParams.safeParse(params)
  if (!path.success) return null
  return { inventoryItemIds: [path.data.id], locationIds: [], levelIds: [] }
}

/** `DELETE /vendor/stock-locations/:id`: the path's location. */
export function namedByLocation(params: unknown): NamedRecords | null {
  const path = ItemParams.safeParse(params)
  if (!path.success) return null
  return { inventoryItemIds: [], locationIds: [path.data.id], levelIds: [] }
}

const stringOf = (value: unknown): string | null => (typeof value === "string" && value.length > 0 ? value : null)

/**
 * The ids among `ids` that the link at `entryPoint` ties to the store. Query
 * leaves out soft-deleted link rows, so a dismissed link ties nothing.
 */
export async function linkedToStore(
  query: QueryGraph,
  entryPoint: string,
  idField: string,
  sellerId: string,
  ids: string[]
): Promise<Set<string>> {
  if (!ids.length) return new Set()
  const { data } = await query.graph({
    entity: entryPoint,
    fields: [idField],
    filters: { seller_id: sellerId, [idField]: ids },
  })
  return new Set((data ?? []).map((row) => stringOf(row[idField])).filter((id): id is string => id !== null))
}

/**
 * True when every record named is the store's: each level exists, and each
 * item and location named, directly or as a level's, is linked to the store.
 * Lookup failures are not caught: they reach Medusa's error handler as a 500,
 * and nothing is written.
 */
export async function storeOwnsAll(req: MedusaRequest, sellerId: string, named: NamedRecords): Promise<boolean> {
  const query = req.scope.resolve<QueryGraph>(ContainerRegistrationKeys.QUERY)
  const itemIds = new Set(named.inventoryItemIds)
  const locationIds = new Set(named.locationIds)
  const levelIds = [...new Set(named.levelIds)]

  if (levelIds.length) {
    const { data } = await query.graph({
      entity: "inventory_level",
      fields: ["id", "inventory_item_id", "location_id"],
      filters: { id: levelIds },
    })
    const levels = new Map<string, { item: string | null; location: string | null }>()
    for (const row of data ?? []) {
      const id = stringOf(row.id)
      if (id) levels.set(id, { item: stringOf(row.inventory_item_id), location: stringOf(row.location_id) })
    }
    for (const id of levelIds) {
      const level = levels.get(id)
      if (!level?.item || !level.location) return false
      itemIds.add(level.item)
      locationIds.add(level.location)
    }
  }

  const items = [...itemIds]
  const ownedItems = await linkedToStore(query, SELLER_INVENTORY_ITEM_ENTRY_POINT, "inventory_item_id", sellerId, items)
  if (!items.every((id) => ownedItems.has(id))) return false

  const locations = [...locationIds]
  const ownedLocations = await linkedToStore(query, SELLER_STOCK_LOCATION_ENTRY_POINT, "stock_location_id", sellerId, locations)
  return locations.every((id) => ownedLocations.has(id))
}

type Guard = (req: MedusaRequest, res: MedusaResponse, next: MedusaNextFunction) => Promise<void>

function refuseForeign(named: (req: MedusaRequest) => NamedRecords | null): Guard {
  return async (req, res, next) => {
    const records = named(req)
    if (!records) {
      res.status(400).json({
        message: "Each inventory item, stock location and inventory level must be given as one id",
        type: "invalid_data",
      })
      return
    }
    const sellerId = await getSellerId(req)
    if (!sellerId) {
      res.status(401).json({ message: "Unauthorized", type: "unauthorized" })
      return
    }
    if (!(await storeOwnsAll(req, sellerId, records))) {
      forbidden(res)
      return
    }
    next()
  }
}

export const refuseForeignBatchLevels = refuseForeign((req) => namedByBatch(req.body))
export const refuseForeignItemBatchLevels = refuseForeign((req) => namedByItemBatch(req.params, req.body))
export const refuseForeignLevelCreate = refuseForeign((req) => namedByLevelCreate(req.params, req.body))
export const refuseForeignLevel = refuseForeign((req) => namedByLevel(req.params))
export const refuseForeignItem = refuseForeign((req) => namedByItem(req.params))
export const refuseForeignLocation = refuseForeign((req) => namedByLocation(req.params))
