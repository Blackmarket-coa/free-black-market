import { model } from "@medusajs/framework/utils"

/**
 * PortalBuild: one member's portal build, one row per customer.
 *
 * Holds the survey's private draft (`draft_answers`, the shape `answers.ts`
 * defines, saved at every survey step) under a revision counter, and points at
 * the build version the member last applied. Nothing else reads or writes it:
 * the store, entitlements and the playbook tables are untouched by a build
 * (docs/contracts/unified-portal-v1.md).
 *
 * - `customer_id`: the signed-in customer (the token's `actor_id`); unique
 *   among live rows (`IDX_portal_build_customer_id_unique`).
 * - `draft_revision`: 0 before the first save, then +1 on every save. A save
 *   names the revision it was made from and is refused when the row has moved
 *   on (`service.ts` `saveDraft`, compare-and-set in one UPDATE).
 * - `applied_version`: the `portal_build_version.version` last applied, or
 *   null. Applying never changes the draft.
 *
 * Erased with the customer (`lib/customer-data-registry.ts`, `delete`).
 */
const PortalBuild = model
  .define("portal_build", {
    id: model.id({ prefix: "pbld" }).primaryKey(),
    customer_id: model.text(),
    schema_version: model.number().default(1),
    draft_revision: model.number().default(0),
    draft_answers: model.json(),
    applied_version: model.number().nullable(),
  })
  .indexes([
    {
      on: ["customer_id"],
      unique: true,
      name: "IDX_portal_build_customer_id_unique",
    },
  ])

export default PortalBuild
