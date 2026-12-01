import { Migration } from "@mikro-orm/migrations"

/**
 * Give Mercur's `order_set.display_id` its sequence value when an insert
 * names NULL, so that FBM's main checkout (`POST /store/carts/:id/complete`,
 * Mercur's `split-and-complete-cart`) can create an order set at all.
 *
 * Why it is needed. `@mercurjs/b2c-core` 1.5.0 creates the column as a
 * `serial` (`Migration20241207151814`: NOT NULL, default
 * `nextval('order_set_display_id_seq')`), while its model declares
 * `display_id: model.number().nullable()`. Medusa's DML writes `null` into an
 * unset nullable property before create, so the INSERT names
 * `display_id = NULL`, the column default never applies, and Postgres refuses
 * the row. On a database built by `medusa db:migrate` every main checkout
 * therefore authorized the buyer's card, failed with 400 "Cannot set field
 * 'display_id' of Order set to null", had Mercur's compensation cancel the
 * intent, and placed no order (measured on Postgres 16 through the
 * storefront's own calls). Until this migration the integration specs that
 * complete a Mercur checkout each installed a trigger of this kind on their
 * own test database; production had none.
 *
 * What it does. A BEFORE INSERT row trigger fills a NULL `display_id` from
 * the column's own sequence (`pg_get_serial_sequence` on the table the
 * trigger fires for, so the schema the row is written to is the one read),
 * which is exactly what the column default would have given. A value the
 * insert names is left alone. BEFORE row triggers run before the NOT NULL
 * check, so the row is accepted.
 *
 * Safe on any state of the table:
 *  - the column NOT NULL (as Mercur's migration makes it) or nullable (a
 *    database built some other way): either way a NULL becomes the next
 *    sequence value, and a column with no owned sequence is left as it was
 *    (`nextval` is never called with NULL);
 *  - the trigger already there (an earlier run, or one installed by hand
 *    under this name): the function is replaced and the trigger dropped and
 *    created again, so running it twice changes nothing;
 *  - an insert that names its own `display_id` (Mercur's own code never
 *    does; a spec that writes order sets directly may) is untouched.
 *
 * Why this module. Mercur's tables are not FBM's to migrate from inside
 * Mercur, so the repair lives in an FBM module whose migrations run in
 * production: `seller-extension`, the first entry of medusa-config's
 * always-loaded `coreModules` and the FBM module that already extends
 * Mercur's seller. `medusa db:migrate` (what `scripts/railway-start.js` runs)
 * migrates plugin modules first: `mergePluginModules` puts Mercur's modules
 * ahead of the project's own in the module map, and the runner walks that
 * map in order, one module at a time unless `--concurrency` says otherwise
 * (no FBM caller passes it). So on a fresh database `order_set` exists by the
 * time this runs. If it does not (a concurrent run that reached this first),
 * the migration fails loudly instead of being recorded as done, and the next
 * `db:migrate` runs it again.
 *
 * Operator check, one line (expect `trigger_exists = t`, `trigger_enabled =
 * O`; `display_id_not_null` is `t` on a database Mercur's migration built):
 *
 *   SELECT a.attnotnull AS display_id_not_null, t.tgname IS NOT NULL AS trigger_exists, t.tgenabled AS trigger_enabled FROM pg_attribute a LEFT JOIN pg_trigger t ON t.tgrelid = a.attrelid AND t.tgname = 'fbm_order_set_display_id_default' WHERE a.attrelid = 'order_set'::regclass AND a.attname = 'display_id';
 *
 * Remove it when Mercur's model and migration agree (a Mercur release whose
 * model leaves `display_id` to the database, or whose migration makes it
 * nullable with no default); `down` drops the trigger and the function.
 *
 * The file exports the migration class only: MikroORM's migrator takes the
 * first exported function of each migration file as its class.
 */
const ORDER_SET_DISPLAY_ID_TRIGGER = "fbm_order_set_display_id_default"

export class Migration20261117OrderSetDisplayIdDefault extends Migration {
  async up(): Promise<void> {
    this.addSql(`
      DO $$
      DECLARE
        rel regclass := to_regclass('order_set');
      BEGIN
        IF rel IS NULL THEN
          RAISE EXCEPTION 'order_set does not exist yet: Mercur''s marketplace migrations must run before this one; run medusa db:migrate again';
        END IF;
        IF NOT EXISTS (
          SELECT 1 FROM pg_attribute WHERE attrelid = rel AND attname = 'display_id' AND NOT attisdropped
        ) THEN
          RAISE EXCEPTION 'order_set has no display_id column; this migration is for Mercur 1.5.0''s order_set and must be revisited';
        END IF;
      END
      $$;
    `)

    this.addSql(`
      CREATE OR REPLACE FUNCTION "${ORDER_SET_DISPLAY_ID_TRIGGER}"()
      RETURNS trigger AS $$
      DECLARE
        seq text;
      BEGIN
        IF NEW.display_id IS NULL THEN
          seq := pg_get_serial_sequence(format('%I.%I', TG_TABLE_SCHEMA, TG_TABLE_NAME), 'display_id');
          IF seq IS NOT NULL THEN
            NEW.display_id := nextval(seq);
          END IF;
        END IF;
        RETURN NEW;
      END;
      $$ LANGUAGE plpgsql;
    `)

    this.addSql(`DROP TRIGGER IF EXISTS "${ORDER_SET_DISPLAY_ID_TRIGGER}" ON "order_set";`)

    this.addSql(`
      CREATE TRIGGER "${ORDER_SET_DISPLAY_ID_TRIGGER}"
        BEFORE INSERT ON "order_set"
        FOR EACH ROW
        EXECUTE FUNCTION "${ORDER_SET_DISPLAY_ID_TRIGGER}"();
    `)
  }

  async down(): Promise<void> {
    this.addSql(`
      DO $$
      BEGIN
        IF to_regclass('order_set') IS NOT NULL THEN
          DROP TRIGGER IF EXISTS "${ORDER_SET_DISPLAY_ID_TRIGGER}" ON "order_set";
        END IF;
      END
      $$;
    `)
    this.addSql(`DROP FUNCTION IF EXISTS "${ORDER_SET_DISPLAY_ID_TRIGGER}"();`)
  }
}
