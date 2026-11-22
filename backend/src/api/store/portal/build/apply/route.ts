import type { MedusaResponse } from "@medusajs/framework/http"
import { PORTAL_BUILD_MODULE } from "../../../../../modules/portal-build"
import type PortalBuildModuleService from "../../../../../modules/portal-build/service"
import { LOGIN_UNLINKED, type PortalRequest } from "../../_middlewares"
import { portalBuildBody } from "../../_build-body"
import { parseApplyBody, readIdempotencyKey } from "../../validators"
import { REVISION_CONFLICT_MESSAGE } from "../route"

/**
 * POST /store/portal/build/apply (docs/contracts/unified-portal-v1.md §10)
 *
 * Saves the previewed draft as the caller's next build version. Requires an
 * `Idempotency-Key`; body `{ revision, preview_digest }`. 201 for a new
 * version, 200 for a replay of the same request under the same key.
 *
 * Every refusal is the service's result (`applyDraft`), answered here with
 * its own body: 409 `revision_conflict`, `idempotency_key_reused` or
 * `preview_changed`, and 422 `draft_incomplete`. None is thrown, because
 * Medusa's error handler would rewrite a CONFLICT's message and code.
 *
 * Writes one `portal_build_version` row and `portal_build.applied_version`,
 * nothing else: no store, entitlement, playbook or request.
 */
export const POST = async (req: PortalRequest, res: MedusaResponse) => {
  const customerId = req.portal_login ? req.auth_context?.actor_id : undefined
  if (!customerId) return res.status(401).json(LOGIN_UNLINKED)

  const key = readIdempotencyKey(req.headers as Record<string, unknown>)
  if (!key.ok) return res.status(400).json({ type: "invalid_data", message: key.message })
  const body = parseApplyBody(req.body)
  if (!body.ok) return res.status(400).json({ type: "invalid_data", message: body.message })

  const service = req.scope.resolve<PortalBuildModuleService>(PORTAL_BUILD_MODULE)
  const result = await service.applyDraft(customerId, { ...body.value, idempotency_key: key.value })

  if (!result.ok) {
    switch (result.reason) {
      case "revision_conflict":
        return res.status(409).json({
          type: "revision_conflict",
          message: REVISION_CONFLICT_MESSAGE,
          current_revision: result.current_revision,
        })
      case "idempotency_key_reused":
        return res.status(409).json({
          type: "idempotency_key_reused",
          message: "This Idempotency-Key was already used for a different request. Use a new key for a new action.",
        })
      case "preview_changed":
        return res.status(409).json({
          type: "preview_changed",
          message: "The preview you accepted is no longer what your answers give. Load your build again.",
          preview_digest: result.preview_digest,
        })
      case "draft_incomplete":
        return res.status(422).json({
          type: "draft_incomplete",
          message: "Your build needs a main goal before it can be applied.",
          missing: result.missing,
        })
    }
  }

  const { build, applied } = await service.retrieveForCustomer(customerId)
  return res.status(result.replayed ? 200 : 201).json({
    build: portalBuildBody(build, applied),
    applied: { version: result.version.version, replayed: result.replayed },
  })
}
