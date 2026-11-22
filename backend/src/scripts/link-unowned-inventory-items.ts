import type { ExecArgs, MedusaContainer } from "@medusajs/framework/types"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { SELLER_MODULE } from "@mercurjs/b2c-core/modules/seller"
import { SELLER_INVENTORY_ITEM_ENTRY_POINT, SELLER_PRODUCT_ENTRY_POINT } from "../api/vendor/inventory-items/_ownership"
import { APPLY_OR_DRY_RUN, parseScriptArgs } from "../shared/exec-args"

/**
 * Link each live inventory item that no store owns to the one store whose
 * product needs it.
 *
 *     npx medusa exec ./src/scripts/link-unowned-inventory-items.ts
 *     npx medusa exec ./src/scripts/link-unowned-inventory-items.ts apply
 *
 * The first is a dry run: it reads, writes nothing, and reports the items it
 * would link and the ones it leaves alone. Writing needs the bare word `apply`
 * (`medusa exec` refuses `--apply` before the script loads; see
 * shared/exec-args.ts). Any other word is refused before anything is read.
 *
 * An inventory item is a store's when Mercur's seller-inventory-item link ties
 * it to that store, and the vendor inventory guard
 * (src/api/vendor/inventory-items/_ownership.ts) lets no store write an item
 * without one. `POST /vendor/ticket-products` created its items with no such
 * link until the same change, so a ticket vendor could not stock its own seats
 * and any other store could rename or delete them (measured). This links them.
 *
 * An item with no live seller link is linked to a store when every live
 * variant that requires it (product_variant_inventory_item) belongs to a
 * product of that one store (seller_product). Left alone, and listed: an item
 * no live variant of a store's product requires (an orphan, or one only a
 * product with no store requires), and an item the products of two or more
 * stores require (a person decides). An item whose link was soft-deleted
 * counts as unlinked. Nothing else is changed: the items' levels stay where
 * they are (ticket seats at the platform's default location, an open owner
 * question).
 *
 * A requirement is not proof of ownership. Until `fix/p0-onboarding-backend`
 * is deployed, `POST /vendor/seller-products` and `/vendor/products` let a
 * store name any unlinked item in a variant (measured in review: the item is
 * then linked to that store), so a store could have made its product require
 * someone else's item. The dry run therefore prints, for each planned link,
 * the products whose variants require the item, for the operator to check.
 * Run `apply` only once that fix and this one are both deployed.
 *
 * `apply` checks each item again just before linking it, links one item per
 * call, and reports every link made and every one that failed. Items are read
 * a page at a time in id order; an item deleted during the read can shift a
 * page and be skipped, and a second run picks up anything skipped. A run that
 * finds nothing left to link has nothing more to do.
 */

type Row = Record<string, unknown>
type QueryGraph = {
  graph: (args: {
    entity: string
    fields: string[]
    filters?: Record<string, unknown>
    pagination?: { skip: number; take: number; order?: Record<string, "ASC" | "DESC"> }
  }) => Promise<{ data: Row[] }>
}
type LinkService = { create: (link: Record<string, Record<string, string>>) => Promise<unknown> }
type Log = (line: string) => void

const PAGE = 500

export type Requirement = { inventory_item_id: string; variant_id: string }

export type PlannedLink = {
  inventory_item_id: string
  seller_id: string
  /** The products whose live variants require the item, for the operator to check. */
  product_ids: string[]
}

export type OwnershipPlan = {
  link: PlannedLink[]
  leftAlone: Array<{ inventory_item_id: string; reason: string }>
}

/**
 * Decide each unlinked item's store from the variants that require it, their
 * products, and those products' stores. Pure, so the rule is tested alone.
 */
export function planInventoryItemOwners(
  unlinkedItemIds: string[],
  requirements: Requirement[],
  productOfVariant: ReadonlyMap<string, string>,
  storesOfProduct: ReadonlyMap<string, readonly string[]>
): OwnershipPlan {
  const plan: OwnershipPlan = { link: [], leftAlone: [] }
  for (const itemId of [...new Set(unlinkedItemIds)].sort()) {
    const stores = new Set<string>()
    const products = new Set<string>()
    for (const r of requirements) {
      if (r.inventory_item_id !== itemId) continue
      const productId = productOfVariant.get(r.variant_id)
      if (!productId) continue
      const owners = storesOfProduct.get(productId) ?? []
      if (owners.length) products.add(productId)
      for (const store of owners) stores.add(store)
    }
    if (stores.size === 1) {
      plan.link.push({ inventory_item_id: itemId, seller_id: [...stores][0], product_ids: [...products].sort() })
    } else if (stores.size === 0) {
      plan.leftAlone.push({ inventory_item_id: itemId, reason: "no live variant of a store's product requires it" })
    } else {
      plan.leftAlone.push({ inventory_item_id: itemId, reason: `products of ${stores.size} stores require it: ${[...stores].sort().join(", ")}` })
    }
  }
  return plan
}

const stringsOf = (rows: Row[], field: string): string[] =>
  rows.map((row) => row[field]).filter((v): v is string => typeof v === "string" && v.length > 0)

function chunks<T>(list: T[], size = PAGE): T[][] {
  const out: T[][] = []
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size))
  return out
}

/** Every row of `entity` whose `field` is one of `ids`, read in chunks. */
async function rowsWhere(query: QueryGraph, entity: string, fields: string[], field: string, ids: string[]): Promise<Row[]> {
  const rows: Row[] = []
  for (const part of chunks([...new Set(ids)])) {
    const { data } = await query.graph({ entity, fields, filters: { [field]: part } })
    rows.push(...(data ?? []))
  }
  return rows
}

/** Live inventory items with no live seller link. */
async function unlinkedItems(query: QueryGraph): Promise<string[]> {
  const items: string[] = []
  for (let skip = 0; ; skip += PAGE) {
    const { data } = await query.graph({ entity: "inventory_item", fields: ["id"], pagination: { skip, take: PAGE, order: { id: "ASC" } } })
    items.push(...stringsOf(data ?? [], "id"))
    if ((data ?? []).length < PAGE) break
  }
  const linked = new Set(stringsOf(await rowsWhere(query, SELLER_INVENTORY_ITEM_ENTRY_POINT, ["inventory_item_id"], "inventory_item_id", items), "inventory_item_id"))
  return items.filter((id) => !linked.has(id))
}

/** The plan for these items, from the live database. */
async function planFor(query: QueryGraph, itemIds: string[]): Promise<OwnershipPlan> {
  const requirementRows = await rowsWhere(query, "product_variant_inventory_item", ["inventory_item_id", "variant_id"], "inventory_item_id", itemIds)
  const requirements: Requirement[] = requirementRows
    .filter((r) => typeof r.inventory_item_id === "string" && typeof r.variant_id === "string")
    .map((r) => ({ inventory_item_id: r.inventory_item_id as string, variant_id: r.variant_id as string }))
  const variantRows = await rowsWhere(query, "product_variant", ["id", "product_id"], "id", requirements.map((r) => r.variant_id))
  const productOfVariant = new Map<string, string>()
  for (const v of variantRows) {
    if (typeof v.id === "string" && typeof v.product_id === "string") productOfVariant.set(v.id, v.product_id)
  }
  const storeRows = await rowsWhere(query, SELLER_PRODUCT_ENTRY_POINT, ["product_id", "seller_id"], "product_id", [...productOfVariant.values()])
  const storesOfProduct = new Map<string, string[]>()
  for (const s of storeRows) {
    if (typeof s.product_id !== "string" || typeof s.seller_id !== "string") continue
    storesOfProduct.set(s.product_id, [...(storesOfProduct.get(s.product_id) ?? []), s.seller_id])
  }
  return planInventoryItemOwners(itemIds, requirements, productOfVariant, storesOfProduct)
}

export type LinkSummary = OwnershipPlan & {
  apply: boolean
  linked: PlannedLink[]
  failed: Array<PlannedLink & { error: string }>
}

/** Plan, or with `apply` make, the links. Prints as it goes. */
export async function linkUnownedInventoryItems(
  container: MedusaContainer,
  options: { apply: boolean; log: Log }
): Promise<LinkSummary> {
  const query = container.resolve<QueryGraph>(ContainerRegistrationKeys.QUERY)
  const log = options.log
  const unlinked = await unlinkedItems(query)
  const plan = await planFor(query, unlinked)
  log(`${unlinked.length} live inventory items have no live seller link`)
  for (const l of plan.link) {
    log(`${options.apply ? "link" : "would link"} ${l.inventory_item_id} -> ${l.seller_id} (required by products ${l.product_ids.join(", ")})`)
  }
  for (const a of plan.leftAlone) log(`left alone ${a.inventory_item_id}: ${a.reason}`)

  const summary: LinkSummary = { ...plan, apply: options.apply, linked: [], failed: [] }
  if (!options.apply) return summary

  const link = container.resolve<LinkService>(ContainerRegistrationKeys.LINK)
  for (const planned of plan.link) {
    // Again, just before writing: linked meanwhile, or no longer this store's.
    const linkedNow = await rowsWhere(query, SELLER_INVENTORY_ITEM_ENTRY_POINT, ["inventory_item_id"], "inventory_item_id", [planned.inventory_item_id])
    const again = linkedNow.length ? { link: [], leftAlone: [] } : await planFor(query, [planned.inventory_item_id])
    const still = again.link.find((l) => l.inventory_item_id === planned.inventory_item_id)
    if (!still || still.seller_id !== planned.seller_id) {
      summary.failed.push({ ...planned, error: "changed since the plan; not linked" })
      log(`skipped ${planned.inventory_item_id}: changed since the plan`)
      continue
    }
    try {
      await link.create({
        [SELLER_MODULE]: { seller_id: planned.seller_id },
        [Modules.INVENTORY]: { inventory_item_id: planned.inventory_item_id },
      })
      summary.linked.push(planned)
      log(`linked ${planned.inventory_item_id} -> ${planned.seller_id}`)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      summary.failed.push({ ...planned, error: message })
      log(`FAILED ${planned.inventory_item_id} -> ${planned.seller_id}: ${message}`)
    }
  }
  return summary
}

export default async function run({ container, args }: ExecArgs) {
  const logger = container.resolve(ContainerRegistrationKeys.LOGGER)
  const tag = "[link-unowned-inventory-items]"
  const parsed = parseScriptArgs(args, APPLY_OR_DRY_RUN)
  if (!parsed.ok) {
    // Thrown, so `medusa exec` exits non-zero: nothing was read.
    logger.error(`${tag} refused: ${parsed.message}`)
    throw new Error(`link-unowned-inventory-items refused: ${parsed.message}`)
  }
  const apply = parsed.flags.has("apply")
  logger.info(`${tag} ${apply ? "apply: linking" : "dry run: nothing is written; add `apply` to write"}`)
  const summary = await linkUnownedInventoryItems(container, { apply, log: (line) => logger.info(`${tag} ${line}`) })
  logger.info(
    `${tag} ${apply ? `linked ${summary.linked.length}` : `would link ${summary.link.length}`}; left alone ${summary.leftAlone.length}` +
      (summary.failed.length ? `; FAILED or skipped ${summary.failed.length}` : "")
  )
  if (summary.failed.length) {
    throw new Error(`link-unowned-inventory-items: ${summary.failed.length} items not linked`)
  }
}
