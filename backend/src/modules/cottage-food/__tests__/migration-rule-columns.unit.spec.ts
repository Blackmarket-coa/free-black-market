import type { Configuration } from "@mikro-orm/core"
import type { AbstractSqlDriver } from "@mikro-orm/knex"
import { readdirSync } from "fs"
import { join } from "path"
import * as migrationFile from "../migrations/Migration20261130AddCottageFoodRuleColumns"
import { Migration20261130AddCottageFoodRuleColumns } from "../migrations/Migration20261130AddCottageFoodRuleColumns"
import { CottageFoodLabel, CottageFoodProfile } from "../models"

/**
 * DB-less shape check on the hand-kept migration that adds Plates phase 6's
 * cottage-food columns. On Postgres the statements run in
 * `integration-tests/http/cottage-food-jurisdiction-rules.spec.ts` (again, on
 * tables with rows) and `module-schema-drift.spec.ts`.
 */
function queriesOf(run: (m: Migration20261130AddCottageFoodRuleColumns) => Promise<void> | void): string[] {
  const migration = new Migration20261130AddCottageFoodRuleColumns(
    undefined as unknown as AbstractSqlDriver,
    undefined as unknown as Configuration
  )
  void run(migration)
  return migration.getQueries().map((q) => String(q))
}

type ParsedColumn = { dataType?: { name?: string }; nullable?: boolean; defaultValue?: unknown }
const columnOf = (model: { schema: unknown }, name: string): ParsedColumn =>
  (model.schema as Record<string, { parse: (name: string) => ParsedColumn }>)[name].parse(name)

const PROFILE_COLUMNS = { registration_id: "text", label_identity: "text", show_registration_id_publicly: "boolean" }
const LABEL_COLUMNS = { allergen_details: "json", registration_id_snapshot: "text", jurisdiction_code_snapshot: "text", rule_snapshot: "json" }
const SQL_TYPE: Record<string, string> = { text: "text", boolean: "boolean", json: "jsonb" }

describe("Migration20261130AddCottageFoodRuleColumns", () => {
  const up = queriesOf((m) => m.up())
  const down = queriesOf((m) => m.down())

  it("adds exactly the columns the models declare, each nullable with no default", () => {
    for (const [model, table, columns] of [
      [CottageFoodProfile, "cottage_food_profile", PROFILE_COLUMNS],
      [CottageFoodLabel, "cottage_food_label", LABEL_COLUMNS],
    ] as const) {
      const statement = up.find((sql) => sql.startsWith(`ALTER TABLE "${table}" `))!
      expect(statement).toBeDefined()
      const added = [...statement.matchAll(/ADD COLUMN IF NOT EXISTS "(\w+)" (\w+) NULL/g)].map((m) => [m[1], m[2]])
      expect(added).toEqual(Object.entries(columns).map(([name, type]) => [name, SQL_TYPE[type]]))
      for (const [name, type] of Object.entries(columns)) {
        const parsed = columnOf(model, name)
        expect(parsed.dataType?.name).toBe(type)
        expect(parsed.nullable).toBe(true)
        expect(parsed.defaultValue).toBeUndefined()
      }
    }
  })

  it("is two idempotent catalog-only statements and writes no row", () => {
    expect(up).toHaveLength(2)
    for (const statement of up) {
      // Every clause is guarded, so a schema built from the models or a second run changes nothing.
      expect(statement.match(/ADD COLUMN/g)!.length).toBe(statement.match(/ADD COLUMN IF NOT EXISTS/g)!.length)
      expect(statement).not.toMatch(/\b(UPDATE|INSERT|DELETE|TRUNCATE)\b/i)
      // Nothing that rewrites the table, scans it, or refuses an existing row.
      expect(statement).not.toMatch(/NOT NULL|DEFAULT|CHECK|USING|INDEX|UNIQUE|REFERENCES/i)
    }
  })

  it("down takes the same columns out, and nothing else", () => {
    const dropped = down.flatMap((sql) => [...sql.matchAll(/DROP COLUMN IF EXISTS "(\w+)"/g)].map((m) => m[1])).sort()
    expect(dropped).toEqual([...Object.keys(PROFILE_COLUMNS), ...Object.keys(LABEL_COLUMNS)].sort())
    expect(down.join("\n")).not.toMatch(/jurisdiction_code"|state_code|DROP TABLE/)
  })

  it("exports the migration class only, and sorts after Phase 4's", () => {
    expect(Object.keys(migrationFile)).toEqual(["Migration20261130AddCottageFoodRuleColumns"])
    const files = readdirSync(join(__dirname, "../migrations"))
      .filter((name) => /^Migration.*\.ts$/.test(name))
      .sort()
    expect(files).toEqual([
      "Migration20260807000000CreateCottageFood.ts",
      "Migration20261129AddCottageFoodProfileJurisdictionCode.ts",
      "Migration20261130AddCottageFoodRuleColumns.ts",
    ])
  })
})
