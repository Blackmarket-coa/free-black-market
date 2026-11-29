import { MedusaRequest, MedusaResponse } from "@medusajs/framework";
import { STORE_DELIVERIES_REFUSAL } from "../../../shared/store-deliveries";

/**
 * POST /store/deliveries
 *
 * Refused with 403 for every signed-in customer, seller or driver (SD-148).
 * This route started `handle-delivery-workflow` for the caller's own cart, and
 * that workflow turns the cart into an order with no payment, none of the
 * cart-completion guards and no seller, and leaves the cart open to be checked
 * out and paid again. Nothing calls it. It stays off until the flow is rebuilt
 * on a cart completion that takes payment; what was measured, and what else
 * could start or finish the workflow, is in shared/store-deliveries.ts.
 *
 * Nobody else reaches this handler: the community write gate in middlewares.ts
 * answers 401 to a signed-out caller and to a restaurant-admin or admin token,
 * and Medusa answers 400 without a publishable key. GET /store/deliveries/:id
 * is not affected.
 */
export async function POST(_req: MedusaRequest, res: MedusaResponse) {
  return res.status(403).json(STORE_DELIVERIES_REFUSAL);
}
