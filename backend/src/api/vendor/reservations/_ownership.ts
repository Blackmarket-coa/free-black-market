import type { MedusaNextFunction, MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { z } from "zod"
import { forbidden } from "../../../shared/community-read-access"
import { linkedToStore, type QueryGraph } from "../inventory-items/_ownership"
import { getSellerId } from "../quests/_helpers"

/**
 * A reservation a store makes names only its own order's line item.
 *
 * Mercur's `POST /vendor/reservations` checks that the item and the location
 * are the caller's (`canCreateReservation`), and stores `line_item_id` as
 * given. Medusa's order fulfillment reads every reservation with the line
 * item's id (`createOrderFulfillmentWorkflow`, "get-reservations"), builds a
 * fulfillment item for each, refuses the fulfillment when one holds less than
 * the quantity fulfilled, and adjusts and deletes them. Measured on Postgres:
 * a store reserved its own item at its own location against another store's
 * order line item (201), and that reservation was among the ones Medusa's
 * fulfillment of the other store's line item reads; a line item id that names
 * nothing was accepted too. Fulfillment itself was not run (by reading, the
 * other store's fulfillment would carry this store's item, or be refused).
 *
 * The rule: a `line_item_id`, when given, is an item of an order linked to the
 * caller's store (Mercur's `links/seller-order`, entry point `seller_order`,
 * named like the inventory links in `inventory-items/_ownership.ts`), found
 * through the order module's `order_item` rows. A line item that does not exist and
 * one of another store's order both get `forbidden()`. A reservation with no
 * line item (`null` or left out) is unchanged. Mercur's validator runs first
 * on this route; the id is parsed here again as one string regardless.
 */

export const SELLER_ORDER_ENTRY_POINT = "seller_order"

const ReservationBody = z.object({
  line_item_id: z.string().min(1).max(200).nullish(),
})

/** The line item a reservation names, null for none; undefined when it is not one id. */
export function lineItemNamed(body: unknown): string | null | undefined {
  const parsed = ReservationBody.safeParse(body)
  if (!parsed.success) return undefined
  return parsed.data.line_item_id ?? null
}

/** True when the line item belongs to an order of the store, and to no other store's. */
export async function storeOwnsLineItem(req: MedusaRequest, sellerId: string, lineItemId: string): Promise<boolean> {
  const query = req.scope.resolve<QueryGraph>(ContainerRegistrationKeys.QUERY)
  const { data } = await query.graph({
    entity: "order_item",
    fields: ["order_id"],
    filters: { item_id: lineItemId },
  })
  const orderIds = [...new Set((data ?? []).map((row) => row.order_id).filter((id): id is string => typeof id === "string" && id.length > 0))]
  if (!orderIds.length) return false
  const owned = await linkedToStore(query, SELLER_ORDER_ENTRY_POINT, "order_id", sellerId, orderIds)
  return orderIds.every((id) => owned.has(id))
}

export async function refuseForeignReservationLineItem(
  req: MedusaRequest,
  res: MedusaResponse,
  next: MedusaNextFunction
): Promise<void> {
  const lineItemId = lineItemNamed(req.body)
  if (lineItemId === undefined) {
    res.status(400).json({ message: "line_item_id must be one id", type: "invalid_data" })
    return
  }
  if (lineItemId === null) {
    next()
    return
  }
  const sellerId = await getSellerId(req)
  if (!sellerId) {
    res.status(401).json({ message: "Unauthorized", type: "unauthorized" })
    return
  }
  if (!(await storeOwnsLineItem(req, sellerId, lineItemId))) {
    forbidden(res)
    return
  }
  next()
}
