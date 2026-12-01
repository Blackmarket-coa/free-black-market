import type { MedusaNextFunction, MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import {
  DELIVERY_WORKFLOW_RUN_REFUSAL,
  REFUSED_DELIVERY_WORKFLOW_IDS,
} from "../../shared/store-deliveries"

/**
 * `POST /admin/workflows-executions/:workflow_id/run` for
 * `handle-delivery-workflow` (SD-148). Medusa's generic runner starts any
 * registered workflow by id with whatever `input` it is sent (@medusajs/medusa
 * 2.14.2, api/admin/workflows-executions/[workflow_id]/run/route.js), so with
 * `POST /store/deliveries` refused it was the one way left to start the
 * workflow that turns a cart into an order with no payment. Refused with 403
 * and the reason; every other workflow id passes. Runs after Medusa's admin
 * authentication, beside `refuseSharedPaymentWorkflowRun` (SD-36 (8)).
 *
 * Express decodes the param before this reads it, and the runner reads the
 * same `req.params.workflow_id`, so a percent-encoded id is refused here as
 * well.
 */
export function refuseDeliveryWorkflowRun(
  req: MedusaRequest,
  res: MedusaResponse,
  next: MedusaNextFunction
): void {
  const workflowId = String(req.params?.workflow_id ?? "")
  if (!REFUSED_DELIVERY_WORKFLOW_IDS.includes(workflowId)) {
    next()
    return
  }
  res.status(403).json(DELIVERY_WORKFLOW_RUN_REFUSAL)
}
