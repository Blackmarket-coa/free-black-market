import { Migration } from "@medusajs/framework/mikro-orm/migrations"

/**
 * production_recipe and production_recipe_line: recipe costing for Plates
 * (docs/PLATES_SC_PILOT_PLAN.md, Phase 5; PL-5).
 *
 * Two new tables and their indexes, and nothing else: no statement here names
 * `production_cost_entry` or any other existing table, so rows already in the
 * costing tables are not read, rewritten or locked.
 *
 * The statements are the ones MikroORM derives from the two models
 * (generated 2026-11-29 and copied here, with `if not exists` added to the
 * two CREATE TABLEs), so a database built from this migration and a schema
 * built from the models have the same shape. That matters twice: the HTTP
 * integration runner builds from migrations and the module runner from
 * models, and `integration-tests/http/module-schema-drift.spec.ts` fails on
 * a model column no migration created. In particular every `bigNumber` field
 * has its `raw_<field>` JSONB twin here (SD-63): without it every insert
 * fails on a migrated database and passes everywhere else.
 * `__tests__/recipe-migration.unit.spec.ts` pins the column list, the twins
 * and the vocabularies against the models.
 *
 * Vocabularies are TEXT + CHECK, which is what MikroORM renders for
 * `model.enum`. The 2026-09-03 migration made native enum types for
 * `production_cost_entry`; they are left as they are and not reused, so
 * adding a unit or a category later is a DROP / ADD CONSTRAINT here and
 * never an `ALTER TYPE` shared with another table.
 *
 * Safe to run twice: every statement is `if not exists`. Running it against
 * a database that already has the tables in another shape changes nothing
 * and reports nothing, as with every `if not exists` migration; the schema
 * drift spec is what would show such a database.
 */
export class Migration20261129CreateProductionRecipes extends Migration {
  override async up(): Promise<void> {
    this.addSql(
      `create table if not exists "production_recipe" ("id" text not null, "seller_id" text not null, "name" text not null, "product_id" text null, "jurisdiction_code" text null, "suggestion_key" text null, "yield_qty" numeric null, "yield_unit_label" text null, "spoilage_percent" numeric not null default 0, "fulfilment_cents_per_unit" numeric not null default 0, "units_per_order" integer not null default 1, "target_margin_percent" numeric null, "currency_code" text not null default 'usd', "notes" text null, "raw_yield_qty" jsonb null, "raw_spoilage_percent" jsonb not null default '{"value":"0","precision":20}', "raw_fulfilment_cents_per_unit" jsonb not null default '{"value":"0","precision":20}', "raw_target_margin_percent" jsonb null, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now(), "deleted_at" timestamptz null, constraint "production_recipe_pkey" primary key ("id"), constraint production_recipe_yield_qty_check check (yield_qty IS NULL OR yield_qty > 0), constraint production_recipe_spoilage_percent_check check (spoilage_percent >= 0 AND spoilage_percent < 100), constraint production_recipe_fulfilment_cents_per_unit_check check (fulfilment_cents_per_unit >= 0), constraint production_recipe_units_per_order_check check (units_per_order >= 1), constraint production_recipe_target_margin_percent_check check (target_margin_percent IS NULL OR (target_margin_percent >= 0 AND target_margin_percent < 100)));`
    )
    this.addSql(
      `CREATE INDEX IF NOT EXISTS "IDX_production_recipe_deleted_at" ON "production_recipe" ("deleted_at") WHERE deleted_at IS NULL;`
    )
    this.addSql(
      `CREATE INDEX IF NOT EXISTS "IDX_production_recipe_seller" ON "production_recipe" ("seller_id") WHERE deleted_at IS NULL;`
    )
    this.addSql(
      `CREATE INDEX IF NOT EXISTS "IDX_production_recipe_product" ON "production_recipe" ("product_id") WHERE deleted_at IS NULL;`
    )

    this.addSql(
      `create table if not exists "production_recipe_line" ("id" text not null, "seller_id" text not null, "recipe_id" text not null, "position" integer not null default 0, "category" text check ("category" in ('material', 'labor', 'packaging', 'freight_in', 'overhead')) not null, "source" text check ("source" in ('purchased', 'donated', 'foraged', 'own', 'swap')) not null default 'purchased', "label" text not null, "quantity" numeric null, "unit" text check ("unit" in ('g', 'kg', 'oz', 'lb', 'ml', 'l', 'tsp', 'tbsp', 'cup', 'each', 'hour', 'minute', 'other')) not null default 'each', "unit_amount_cents" numeric null, "amount_cents" numeric null, "is_cash_outlay" boolean not null default true, "price_note" text null, "on_label" boolean not null default false, "allergens" jsonb null, "raw_quantity" jsonb null, "raw_unit_amount_cents" jsonb null, "raw_amount_cents" jsonb null, "created_at" timestamptz not null default now(), "updated_at" timestamptz not null default now(), "deleted_at" timestamptz null, constraint "production_recipe_line_pkey" primary key ("id"), constraint production_recipe_line_quantity_check check (quantity IS NULL OR quantity > 0), constraint production_recipe_line_unit_amount_cents_check check (unit_amount_cents IS NULL OR unit_amount_cents >= 0), constraint production_recipe_line_amount_cents_check check (amount_cents IS NULL OR amount_cents >= 0));`
    )
    this.addSql(
      `CREATE INDEX IF NOT EXISTS "IDX_production_recipe_line_deleted_at" ON "production_recipe_line" ("deleted_at") WHERE deleted_at IS NULL;`
    )
    this.addSql(
      `CREATE INDEX IF NOT EXISTS "IDX_production_recipe_line_recipe" ON "production_recipe_line" ("recipe_id") WHERE deleted_at IS NULL;`
    )
    this.addSql(
      `CREATE INDEX IF NOT EXISTS "IDX_production_recipe_line_seller" ON "production_recipe_line" ("seller_id") WHERE deleted_at IS NULL;`
    )
  }

  /**
   * Drops the two tables this migration made, lines first. It destroys every
   * recipe; it is for a rollback of this migration and nothing else.
   */
  override async down(): Promise<void> {
    this.addSql(`drop table if exists "production_recipe_line";`)
    this.addSql(`drop table if exists "production_recipe";`)
  }
}
