import { Migration } from "@medusajs/framework/mikro-orm/migrations"

/**
 * Plates pilot, Phase 6 (docs/PLATES_SC_PILOT_PLAN.md): the cottage-food
 * columns a state's reviewed rules are read into.
 *
 *  - `cottage_food_profile`: `registration_id` (an ID the seller's state
 *    issued, as typed), `label_identity` (`name_address` or
 *    `registration_id`), `show_registration_id_publicly`.
 *  - `cottage_food_label`: `allergen_details` (`{ tree_nuts: ["pecans"] }`),
 *    `registration_id_snapshot`, `jurisdiction_code_snapshot` and
 *    `rule_snapshot` (what the label was made under).
 *
 * The columns are the ones MikroORM derives from the models
 * (`models/profile.ts`, `models/label.ts`), with `IF NOT EXISTS`, so a
 * database built from the migrations and a schema built from the models have
 * the same shape (`integration-tests/http/module-schema-drift.spec.ts`).
 *
 * Safe on tables with rows, and on any state of them:
 *  - every column is nullable with no default and no CHECK, so `ADD COLUMN`
 *    changes the catalog only: no row is rewritten or scanned, and every
 *    existing row reads NULL, which is what each column means for a profile
 *    or label saved before this phase (no ID, no choice made, not published;
 *    no detail, nothing snapshotted);
 *  - one statement per table, so each table's ACCESS EXCLUSIVE lock is taken
 *    once. The migration's transaction holds both until it commits, and
 *    while it does, reads and writes of both tables wait. With no rewrite and
 *    no index that is the time to change the catalog; the lock has to be
 *    granted first, so a long-running transaction on either table delays it,
 *    and the queries queued behind it wait as well;
 *  - a schema that already has a column (built from the models, or this run
 *    twice) keeps it as it is.
 *
 * It writes no row: there is nothing to backfill. A profile gets the new
 * fields when its seller saves them (with FF_PLATES_V1 on), and a label gets
 * its snapshot when it is made or refreshed (with the flag on). With the flag
 * off nothing writes them and no response carries them.
 *
 * It has to have run before code that declares the columns serves a
 * cottage-food read or write: the ORM selects and inserts every column the
 * model declares, so without them profile, label and compliance reads and
 * writes fail. `scripts/railway-start.js` starts the server even when
 * `db:migrate` fails, so check after a deploy:
 *
 *   SELECT table_name, column_name FROM information_schema.columns
 *    WHERE (table_name, column_name) IN (('cottage_food_profile', 'registration_id'), ('cottage_food_profile', 'label_identity'),
 *      ('cottage_food_profile', 'show_registration_id_publicly'), ('cottage_food_label', 'allergen_details'),
 *      ('cottage_food_label', 'registration_id_snapshot'), ('cottage_food_label', 'jurisdiction_code_snapshot'),
 *      ('cottage_food_label', 'rule_snapshot'));   -- seven rows
 */
export class Migration20261130AddCottageFoodRuleColumns extends Migration {
  override async up(): Promise<void> {
    this.addSql(
      `ALTER TABLE "cottage_food_profile" ADD COLUMN IF NOT EXISTS "registration_id" text NULL, ADD COLUMN IF NOT EXISTS "label_identity" text NULL, ADD COLUMN IF NOT EXISTS "show_registration_id_publicly" boolean NULL;`
    )
    this.addSql(
      `ALTER TABLE "cottage_food_label" ADD COLUMN IF NOT EXISTS "allergen_details" jsonb NULL, ADD COLUMN IF NOT EXISTS "registration_id_snapshot" text NULL, ADD COLUMN IF NOT EXISTS "jurisdiction_code_snapshot" text NULL, ADD COLUMN IF NOT EXISTS "rule_snapshot" jsonb NULL;`
    )
  }

  /**
   * Takes the columns out again, and with them what sellers saved in them
   * (an ID, a choice, allergen details, label snapshots): unlike Phase 4's
   * derived code, none of it can be rebuilt. Roll the code back with it: the
   * models that declare the columns select and write them.
   */
  override async down(): Promise<void> {
    this.addSql(
      `ALTER TABLE "cottage_food_label" DROP COLUMN IF EXISTS "rule_snapshot", DROP COLUMN IF EXISTS "jurisdiction_code_snapshot", DROP COLUMN IF EXISTS "registration_id_snapshot", DROP COLUMN IF EXISTS "allergen_details";`
    )
    this.addSql(
      `ALTER TABLE "cottage_food_profile" DROP COLUMN IF EXISTS "show_registration_id_publicly", DROP COLUMN IF EXISTS "label_identity", DROP COLUMN IF EXISTS "registration_id";`
    )
  }
}
