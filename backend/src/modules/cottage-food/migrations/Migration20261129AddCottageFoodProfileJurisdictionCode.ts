import { Migration } from "@medusajs/framework/mikro-orm/migrations"

/**
 * cottage_food_profile.jurisdiction_code: the seller's state as an ISO 3166-2
 * code (Plates pilot, Phase 4; docs/PLATES_SC_PILOT_PLAN.md).
 *
 * The column and its index are the statements MikroORM derives from the model
 * (`models/profile.ts`), with `IF NOT EXISTS` added, so a database built from
 * the migrations and a schema built from the models have the same shape;
 * `integration-tests/http/module-schema-drift.spec.ts` fails on a model column
 * no migration created.
 *
 * Safe on a table with rows, and on any state of the table:
 *  - `ADD COLUMN ... text NULL` with no default changes the catalog only. No
 *    row is rewritten, and every existing row reads NULL, which is what the
 *    column means for a state that has not been read yet;
 *  - the index is built in the migration's transaction (`CREATE INDEX
 *    CONCURRENTLY` cannot run in one). That transaction holds the ACCESS
 *    EXCLUSIVE lock the `ADD COLUMN` took until it commits, so from the
 *    `ADD COLUMN` through the index build READS of this table wait as well as
 *    writes. The table holds one row per seller who set a cottage-food profile
 *    up, so the wait is short (the phase's review measured 0.7 ms for the
 *    column and 53 ms for the index on 200,000 rows), and the index is partial
 *    on live rows like the table's other indexes;
 *  - a schema that already has the column or the index (built from the
 *    models, or this migration run twice) keeps them as they are.
 *
 * It writes no row. Existing profiles get their code from the operator's
 * script, `src/scripts/backfill-cottage-food-jurisdiction.ts`, a dry run
 * unless given `apply`, or from the seller's own next save that names the
 * state, whichever comes first; until then they read NULL, which nothing
 * treats as an error. New and edited profiles get theirs from the module
 * service on the write itself.
 *
 * It has to have run before the code that declares the column serves a
 * profile save. With that code and no column (measured): reads still answer
 * 200, but a first save, and any later save that names `state_code`, is
 * answered 400 (`column "jurisdiction_code" of relation
 * "cottage_food_profile" does not exist`) and writes nothing. The vendor
 * panel's profile page names `state_code` on every save, so every
 * profile-page save and every first save of a cottage-food profile fails
 * until the column is there (the launch wizard's later save names no state
 * and still answers 201, measured in review). That is the one way
 * this phase can block a profile save. `scripts/railway-start.js` starts the
 * server even when `db:migrate` fails, so check after a deploy:
 *
 *   SELECT 1 FROM information_schema.columns WHERE table_name = 'cottage_food_profile' AND column_name = 'jurisdiction_code';
 */
export class Migration20261129AddCottageFoodProfileJurisdictionCode extends Migration {
  override async up(): Promise<void> {
    this.addSql(`ALTER TABLE "cottage_food_profile" ADD COLUMN IF NOT EXISTS "jurisdiction_code" text NULL;`)
    this.addSql(
      `CREATE INDEX IF NOT EXISTS "IDX_cottage_food_profile_jurisdiction_code" ON "cottage_food_profile" ("jurisdiction_code") WHERE deleted_at IS NULL;`
    )
  }

  /**
   * Takes the index and the column out again. Nothing is lost that cannot be
   * rebuilt: the column is derived from `state_code`, which this never
   * touches, and the backfill script fills it again after a later `up`. Roll
   * the code back with it: the model that declares the column writes it on
   * every insert.
   */
  override async down(): Promise<void> {
    this.addSql(`DROP INDEX IF EXISTS "IDX_cottage_food_profile_jurisdiction_code";`)
    this.addSql(`ALTER TABLE "cottage_food_profile" DROP COLUMN IF EXISTS "jurisdiction_code";`)
  }
}
