import { Migration } from "@mikro-orm/migrations"

/**
 * Migration: create `portal_build` and `portal_build_version`
 * (the unified member portal's builds; docs/contracts/unified-portal-v1.md).
 *
 * Written by hand to match the models exactly, as the project's other module
 * migrations are: every model column, the DML's `created_at` / `updated_at` /
 * `deleted_at`, and each model index with the `deleted_at IS NULL` scope the
 * DML gives every index (`@medusajs/utils` dml/helpers/entity-builder/
 * build-indexes.ts). No bigNumber columns, so no `raw_*` companions
 * (`integration-tests/http/module-schema-drift.spec.ts`).
 *
 * The CHECK constraints are the database's half of invariants the service
 * keeps: a revision is never negative, and versions start at 1.
 *
 * No foreign key between the two tables: both are keyed by customer, and the
 * customer erasure deletes each table by `customer_id` in registry order, so a
 * key between them would make that order matter.
 */
export class Migration20261122000100CreatePortalBuild extends Migration {
  async up(): Promise<void> {
    this.addSql(`
      CREATE TABLE IF NOT EXISTS "portal_build" (
        "id" TEXT NOT NULL,
        "customer_id" TEXT NOT NULL,
        "schema_version" INTEGER NOT NULL DEFAULT 1,
        "draft_revision" INTEGER NOT NULL DEFAULT 0,
        "draft_answers" JSONB NOT NULL,
        "applied_version" INTEGER NULL,
        "created_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
        "updated_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
        "deleted_at" TIMESTAMPTZ NULL,
        CONSTRAINT "portal_build_pkey" PRIMARY KEY ("id"),
        CONSTRAINT "portal_build_draft_revision_check" CHECK ("draft_revision" >= 0),
        CONSTRAINT "portal_build_applied_version_check" CHECK ("applied_version" IS NULL OR "applied_version" >= 1)
      );
    `)
    this.addSql(
      `CREATE UNIQUE INDEX IF NOT EXISTS "IDX_portal_build_customer_id_unique" ON "portal_build" ("customer_id") WHERE "deleted_at" IS NULL;`
    )
    this.addSql(
      `CREATE INDEX IF NOT EXISTS "IDX_portal_build_deleted_at" ON "portal_build" ("deleted_at") WHERE "deleted_at" IS NULL;`
    )

    this.addSql(`
      CREATE TABLE IF NOT EXISTS "portal_build_version" (
        "id" TEXT NOT NULL,
        "customer_id" TEXT NOT NULL,
        "version" INTEGER NOT NULL,
        "idempotency_key" TEXT NOT NULL,
        "request_fingerprint" TEXT NOT NULL,
        "draft_revision" INTEGER NOT NULL,
        "schema_version" INTEGER NOT NULL DEFAULT 1,
        "answers" JSONB NOT NULL,
        "decision" JSONB NOT NULL,
        "created_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
        "updated_at" TIMESTAMPTZ NOT NULL DEFAULT now(),
        "deleted_at" TIMESTAMPTZ NULL,
        CONSTRAINT "portal_build_version_pkey" PRIMARY KEY ("id"),
        CONSTRAINT "portal_build_version_version_check" CHECK ("version" >= 1),
        CONSTRAINT "portal_build_version_draft_revision_check" CHECK ("draft_revision" >= 1)
      );
    `)
    this.addSql(
      `CREATE UNIQUE INDEX IF NOT EXISTS "IDX_portal_build_version_customer_version_unique" ON "portal_build_version" ("customer_id", "version") WHERE "deleted_at" IS NULL;`
    )
    this.addSql(
      `CREATE UNIQUE INDEX IF NOT EXISTS "IDX_portal_build_version_customer_idempotency_key_unique" ON "portal_build_version" ("customer_id", "idempotency_key") WHERE "deleted_at" IS NULL;`
    )
    this.addSql(
      `CREATE INDEX IF NOT EXISTS "IDX_portal_build_version_deleted_at" ON "portal_build_version" ("deleted_at") WHERE "deleted_at" IS NULL;`
    )
  }

  async down(): Promise<void> {
    this.addSql(`DROP TABLE IF EXISTS "portal_build_version";`)
    this.addSql(`DROP TABLE IF EXISTS "portal_build";`)
  }
}
