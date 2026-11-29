import type { Configuration } from "@mikro-orm/core"
import type { AbstractSqlDriver } from "@mikro-orm/knex"
import * as migrationFile from "../migrations/Migration20261129CreateProductionRecipes"
import { Migration20261129CreateProductionRecipes } from "../migrations/Migration20261129CreateProductionRecipes"
import { ProductionRecipe, ProductionRecipeLine, RECIPE_LINE_UNITS } from "../models"
import { CostCategory, CostSource } from "../models/production-cost-entry"

/**
 * DB-less shape check on the hand-kept recipes migration (PL-5).
 *
 * The module test runner builds its schema from the models, so nothing there
 * reads this file, and the HTTP runner reads nothing else. This is what
 * catches, without a database: a model column the migration forgot, a
 * `bigNumber` with no `raw_` twin (SD-63: every insert then fails on a
 * migrated database and passes everywhere else), a vocabulary that drifts
 * between the model and the SQL, and a statement that reaches outside the two
 * new tables. The statements themselves run on Postgres in
 * `integration-tests/http/production-recipes-costing.spec.ts` and
 * `module-schema-drift.spec.ts`.
 */
function queriesOf(run: (m: Migration20261129CreateProductionRecipes) => Promise<void> | void): string[] {
  const migration = new Migration20261129CreateProductionRecipes(
    undefined as unknown as AbstractSqlDriver,
    undefined as unknown as Configuration
  )
  void run(migration)
  return migration.getQueries().map((q) => String(q))
}

type Parsed = { dataType?: { name?: string }; nullable?: boolean; defaultValue?: unknown }
const TABLES = {
  production_recipe: ProductionRecipe,
  production_recipe_line: ProductionRecipeLine,
} as const

const parsedColumns = (model: (typeof TABLES)[keyof typeof TABLES]) =>
  Object.entries(model.schema as unknown as Record<string, { parse: (name: string) => Parsed }>).map(
    ([column, property]) => ({ column, parsed: property.parse(column) })
  )

describe("Migration20261129CreateProductionRecipes", () => {
  const upQueries = queriesOf((m) => m.up())
  const up = upQueries.join("\n")
  const downQueries = queriesOf((m) => m.down())
  const createOf = (table: string) => {
    const statement = upQueries.find((q) => q.startsWith(`create table if not exists "${table}" `))
    if (!statement) throw new Error(`no create statement for ${table}`)
    return statement
  }

  it("exports nothing but the migration class: MikroORM takes the first export as the migration", () => {
    expect(Object.keys(migrationFile)).toEqual(["Migration20261129CreateProductionRecipes"])
  })

  it("creates each table idempotently, with every column its model declares and the soft-delete columns", () => {
    for (const [table, model] of Object.entries(TABLES)) {
      const create = createOf(table)
      const columns = parsedColumns(model)
      expect(columns.length).toBeGreaterThan(10)
      for (const { column } of columns) {
        expect({ table, column, present: create.includes(`"${column}" `) }).toEqual({ table, column, present: true })
      }
      for (const column of ["created_at", "updated_at"]) {
        expect(create).toContain(`"${column}" timestamptz not null default now()`)
      }
      expect(create).toContain(`"deleted_at" timestamptz null`)
      expect(create).toContain(`constraint "${table}_pkey" primary key ("id")`)
    }
  })

  it("gives every bigNumber its NUMERIC column and its raw_ JSONB twin, nullable exactly where the model is", () => {
    const seen: string[] = []
    for (const [table, model] of Object.entries(TABLES)) {
      const create = createOf(table)
      for (const { column, parsed } of parsedColumns(model)) {
        if (parsed.dataType?.name !== "bigNumber") continue
        seen.push(`${table}.${column}`)
        if (parsed.nullable) {
          expect(create).toContain(`"${column}" numeric null`)
          expect(create).toContain(`"raw_${column}" jsonb null`)
        } else {
          expect(parsed.defaultValue).toBe(0)
          expect(create).toContain(`"${column}" numeric not null default 0`)
          expect(create).toContain(`"raw_${column}" jsonb not null default '{"value":"0","precision":20}'`)
        }
      }
    }
    // The list itself, so a field quietly changed to another type shows here.
    expect(seen).toEqual([
      "production_recipe.yield_qty",
      "production_recipe.spoilage_percent",
      "production_recipe.fulfilment_cents_per_unit",
      "production_recipe.target_margin_percent",
      "production_recipe_line.quantity",
      "production_recipe_line.unit_amount_cents",
      "production_recipe_line.amount_cents",
    ])
  })

  it("nullable columns are nullable and required ones are not, as the models say", () => {
    for (const [table, model] of Object.entries(TABLES)) {
      const create = createOf(table)
      for (const { column, parsed } of parsedColumns(model)) {
        if (column === "id") continue
        const declaration = create.match(new RegExp(`"${column}" [^,]*`))?.[0] ?? ""
        expect({ table, column, nullable: / null$/.test(declaration) && !/not null/.test(declaration) }).toEqual({
          table,
          column,
          nullable: parsed.nullable === true,
        })
      }
    }
  })

  it("CHECK vocabularies are the models' own", () => {
    const values = (column: string) => {
      const match = createOf("production_recipe_line").match(new RegExp(`check \\("${column}" in \\(([^)]*)\\)\\)`))
      expect(match).not.toBeNull()
      return match![1].split(",").map((v) => v.trim().replace(/^'|'$/g, ""))
    }
    expect(values("category")).toEqual(Object.values(CostCategory))
    expect(values("source")).toEqual(Object.values(CostSource))
    expect(values("unit")).toEqual([...RECIPE_LINE_UNITS])
    expect(createOf("production_recipe_line")).toContain(`not null default 'purchased'`)
    expect(createOf("production_recipe_line")).toContain(`not null default 'each'`)
  })

  it("holds in the table what the routes refuse: a yield, spoilage, margin, order size or amount out of range", () => {
    const recipe = createOf("production_recipe")
    expect(recipe).toContain("constraint production_recipe_yield_qty_check check (yield_qty IS NULL OR yield_qty > 0)")
    expect(recipe).toContain(
      "constraint production_recipe_spoilage_percent_check check (spoilage_percent >= 0 AND spoilage_percent < 100)"
    )
    expect(recipe).toContain(
      "constraint production_recipe_fulfilment_cents_per_unit_check check (fulfilment_cents_per_unit >= 0)"
    )
    expect(recipe).toContain("constraint production_recipe_units_per_order_check check (units_per_order >= 1)")
    expect(recipe).toContain(
      "constraint production_recipe_target_margin_percent_check check (target_margin_percent IS NULL OR (target_margin_percent >= 0 AND target_margin_percent < 100))"
    )
    const line = createOf("production_recipe_line")
    expect(line).toContain("constraint production_recipe_line_quantity_check check (quantity IS NULL OR quantity > 0)")
    expect(line).toContain(
      "constraint production_recipe_line_unit_amount_cents_check check (unit_amount_cents IS NULL OR unit_amount_cents >= 0)"
    )
    expect(line).toContain(
      "constraint production_recipe_line_amount_cents_check check (amount_cents IS NULL OR amount_cents >= 0)"
    )
    // Every CHECK a model declares is in the SQL, by name.
    for (const [table, model] of Object.entries(TABLES)) {
      const checks = (model.parse() as unknown as { checks?: Array<{ name?: string }> }).checks ?? []
      expect(checks.length).toBeGreaterThan(0)
      for (const check of checks) {
        expect(createOf(table)).toContain(`constraint ${check.name} check (`)
      }
    }
  })

  it("creates every index the models name, each only if absent", () => {
    for (const model of Object.values(TABLES)) {
      const indexes = model.parse().indexes ?? []
      expect(indexes.length).toBeGreaterThan(0)
      for (const index of indexes) {
        expect(index.name).toBeDefined()
        expect(up).toContain(`CREATE INDEX IF NOT EXISTS "${index.name}" ON `)
      }
    }
    for (const table of Object.keys(TABLES)) {
      expect(up).toContain(`CREATE INDEX IF NOT EXISTS "IDX_${table}_deleted_at" ON "${table}" ("deleted_at") WHERE deleted_at IS NULL;`)
    }
  })

  it("touches the two new tables and nothing else, and can be run twice", () => {
    expect(upQueries).toHaveLength(8)
    for (const query of upQueries) {
      // Only CREATE ... IF NOT EXISTS: nothing is altered, dropped, updated or
      // inserted, so rows already in the costing tables are not read or locked.
      expect(query).toMatch(/^(create table if not exists|CREATE INDEX IF NOT EXISTS) /)
      expect(query).not.toMatch(/\b(alter|drop|update|insert|delete|truncate)\b/i)
      const tables = [...query.matchAll(/(?:table if not exists|ON) "([a-z_]+)"/g)].map((m) => m[1])
      expect(tables).toHaveLength(1)
      expect(Object.keys(TABLES)).toContain(tables[0])
      expect(query).not.toContain("production_cost_entry")
    }
  })

  it("down drops the two tables it made, lines first, and nothing else", () => {
    expect(downQueries).toEqual([
      `drop table if exists "production_recipe_line";`,
      `drop table if exists "production_recipe";`,
    ])
  })
})
