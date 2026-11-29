import { handleDeliveryWorkflowId } from "../workflows/delivery/workflows/handle-delivery"

/**
 * Restaurant delivery orders are refused (SD-148). There is no switch: the
 * flow can only come back once it is rebuilt on a cart-completion workflow
 * that takes payment, runs the completion guards and writes the cart's
 * `completed_at`.
 *
 * What `handle-delivery-workflow` does, measured on Postgres before this
 * refusal (integration-tests/http/store-deliveries-refused.spec.ts): a
 * signed-in customer posted its own cart (two lines at $5, a $3 shipping
 * method, addresses, an open Stripe session) to `POST /store/deliveries` and
 * got 200 with the run waiting on the restaurant. Once the delivery's
 * restaurant admin accepted (`POST /deliveries/:id/accept`; a driver's claim
 * before that is refused 400, "Cannot set step success when status is
 * idle") and any driver claimed (`POST /deliveries/:id/claim`), its
 * `create-order` step made an order with `orderModuleService.createOrders`:
 * total 13, `payment_status` "not_paid", no payment collection, no seller,
 * no order set, Stripe never called, and no order event dispatched, so no
 * `order.placed` subscriber ran (confirmation email, ledger, order cycle).
 * The admin's order list showed it. The cart kept `completed_at` null, and
 * the same cart then completed at the main checkout (200, an order set, the
 * card authorized), leaving that customer two orders for one cart, one
 * unpaid. Later in the run, the restaurant's `ready` made a fulfillment at
 * location "1" that is not linked to the order, which stayed "not_fulfilled"
 * after the run ended. A customer whose own login also carries a driver id
 * claimed its own delivery; `POST /users`, the route that would make one,
 * answers 401 to every caller, so that takes an admin.
 *
 * No first-party client calls the route (storefront, mobile, both panels,
 * the portals, `packages/*`, `services/*`). Nothing else starts the
 * workflow: no other route, subscriber or job, except Medusa's generic
 * admin runner, `POST /admin/workflows-executions/:workflow_id/run`, which
 * starts any registered workflow by id and is refused for this one in
 * `api/middlewares/refuse-delivery-workflow-run.ts`. The workflow and its
 * steps are kept, and so are the `/deliveries/:id/*` routes, which only
 * resume a run this route started.
 */

/** The 403 body `POST /store/deliveries` answers every caller. */
export const STORE_DELIVERIES_REFUSAL = Object.freeze({
  message: "Restaurant delivery orders are not available. Check out your cart to place your order.",
  type: "not_allowed",
})

/** Workflows the admin runner refuses: each makes an order with no payment. */
export const REFUSED_DELIVERY_WORKFLOW_IDS: readonly string[] = Object.freeze([handleDeliveryWorkflowId])

/** The 403 body the admin runner answers for a refused workflow. */
export const DELIVERY_WORKFLOW_RUN_REFUSAL = Object.freeze({
  message:
    `Workflow ${handleDeliveryWorkflowId} is not available: it turns a cart into an order with no payment ` +
    "and leaves the cart open. It stays off until it is rebuilt on a cart completion that takes payment.",
  type: "not_allowed",
})
