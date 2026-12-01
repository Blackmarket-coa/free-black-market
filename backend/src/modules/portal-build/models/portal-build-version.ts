import { model } from "@medusajs/framework/utils"

/**
 * PortalBuildVersion: an applied build, immutable once written.
 *
 * Apply snapshots the draft's answers at one revision and the decision
 * `decide.ts` computed from them, numbered 1, 2, 3… per customer. A rebuild
 * writes the next number; nothing earlier is changed or lost. The service
 * refuses every generated update, soft delete, restore and delete of these
 * rows; only `applyDraft` writes one, and only the customer erasure removes
 * them (by SQL, `lib/customer-erasure.ts`).
 *
 * - (`customer_id`, `version`) is unique among live rows, so two applies can
 *   never both become version N.
 * - (`customer_id`, `idempotency_key`) is unique among live rows: the key is
 *   the client's `Idempotency-Key` for one apply, and `request_fingerprint`
 *   (SHA-256 of the request's revision and preview digest, `decide.ts`
 *   `applyFingerprint`) tells a replay of that apply from a different request
 *   reusing the key (ADR-0002).
 * - `draft_revision`: the draft revision this version was applied from.
 *
 * Erased with the customer (`lib/customer-data-registry.ts`, `delete`).
 */
const PortalBuildVersion = model
  .define("portal_build_version", {
    id: model.id({ prefix: "pbv" }).primaryKey(),
    customer_id: model.text(),
    version: model.number(),
    idempotency_key: model.text(),
    request_fingerprint: model.text(),
    draft_revision: model.number(),
    schema_version: model.number().default(1),
    answers: model.json(),
    decision: model.json(),
  })
  .indexes([
    {
      on: ["customer_id", "version"],
      unique: true,
      name: "IDX_portal_build_version_customer_version_unique",
    },
    {
      on: ["customer_id", "idempotency_key"],
      unique: true,
      name: "IDX_portal_build_version_customer_idempotency_key_unique",
    },
  ])

export default PortalBuildVersion
