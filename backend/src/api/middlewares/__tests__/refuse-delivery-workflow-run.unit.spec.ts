import { completeCartWorkflowId } from "@medusajs/medusa/core-flows"
import { refuseDeliveryWorkflowRun } from "../refuse-delivery-workflow-run"
import {
  DELIVERY_WORKFLOW_RUN_REFUSAL,
  REFUSED_DELIVERY_WORKFLOW_IDS,
} from "../../../shared/store-deliveries"
import { handleDeliveryWorkflowId } from "../../../workflows/delivery/workflows/handle-delivery"
import { claimDeliveryWorkflow } from "../../../workflows/delivery/workflows/claim-delivery"
import { createDeliveryWorkflowId } from "../../../workflows/delivery/workflows/create-delivery"

/**
 * SD-148: the admin runner refuses the workflow that turns a cart into an
 * order with no payment, and passes every other id. The registration on
 * `POST /admin/workflows-executions/:workflow_id/run` is pinned on Postgres
 * in integration-tests/http/store-deliveries-refused.spec.ts.
 */
describe("refuseDeliveryWorkflowRun (POST /admin/workflows-executions/:workflow_id/run)", () => {
  function run(workflowId: string | undefined) {
    const res = {
      statusCode: 200,
      body: undefined as unknown,
      status(code: number) {
        res.statusCode = code
        return res
      },
      json(payload: unknown) {
        res.body = payload
        return res
      },
    }
    const next = jest.fn()
    refuseDeliveryWorkflowRun(
      { params: workflowId === undefined ? {} : { workflow_id: workflowId } } as never,
      res as never,
      next
    )
    return { res, next }
  }

  it("refuses handle-delivery-workflow with 403 and the reason, and does not pass it on", () => {
    expect(handleDeliveryWorkflowId).toBe("handle-delivery-workflow")
    const { res, next } = run(handleDeliveryWorkflowId)
    expect(next).not.toHaveBeenCalled()
    expect(res.statusCode).toBe(403)
    expect(res.body).toEqual(DELIVERY_WORKFLOW_RUN_REFUSAL)
    expect(DELIVERY_WORKFLOW_RUN_REFUSAL.message).toContain("no payment")
  })

  it("refuses exactly the workflow that makes the order", () => {
    expect(REFUSED_DELIVERY_WORKFLOW_IDS).toEqual([handleDeliveryWorkflowId])
  })

  it.each([
    ["Medusa's cart completion", completeCartWorkflowId],
    ["create-delivery-workflow (a delivery row and its links, no order)", createDeliveryWorkflowId],
    ["claim-delivery-workflow (resumes a run; none can start)", claimDeliveryWorkflow.getName()],
    ["a near miss", "handle-delivery-workflow-2"],
    ["another case", "Handle-Delivery-Workflow"],
    ["no id at all", undefined],
  ])("passes %s on to the runner", (_label, workflowId) => {
    const { res, next } = run(workflowId)
    expect(next).toHaveBeenCalledTimes(1)
    expect(res.statusCode).toBe(200)
    expect(res.body).toBeUndefined()
  })
})
