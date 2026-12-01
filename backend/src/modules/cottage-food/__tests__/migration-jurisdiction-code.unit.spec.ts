import type { Configuration } from "@mikro-orm/core"
import type { AbstractSqlDriver } from "@mikro-orm/knex"
import { readdirSync } from "fs"
import { join } from "path"
import * as migrationFile from "../migrations/Migration20261129AddCottageFoodProfileJurisdictionCode"
import { Migration20261129AddCottageFoodProfileJurisdictionCode } from "../migrations/Migration20261129AddCottageFoodProfileJurisdictionCode"
import { CottageFoodProfile } from "../models"

/**
 * DB-less shape check on the hand-kept migration that adds
 * `cottage_food_profile.jurisdiction_code` (Plates pilot, Phase 4).
 *
 * The statements run on Postgres in
 * `integration-tests/http/cottage-food-seller-jurisdiction.spec.ts` and
 * `module-schema-drift.spec.ts`. This is what fails first when the model and
 * the SQL drift, when the migration starts writing rows, or when `down()`
 * stops reversing `up()`.
 */
function queriesOf(run: (m: Migration20261129AddCottageFoodProfileJurisdictionCode) => Promise<void> | void): string[] {
  const migration = new Migration20261129AddCottageFoodProfileJurisdictionCode(
    undefined as unknown as AbstractSqlDriver,
    undefined as unknown as Configuration
  )
  void run(migration)
  return migration.getQueries().map((q) => String(q))
}

type ParsedColumn = { dataType?: { name?: string }; nullable?: boolean; defaultValue?: unknown }

describe("Migration20261129AddCottageFoodProfileJurisdictionCode", () => {
  const up = queriesOf((m) => m.up())
  const down = queriesOf((m) => m.down())

  it("adds the column the model declares: nullable text, no default", () => {
    const schema = CottageFoodProfile.schema as unknown as Record<string, { parse: (name: string) => ParsedColumn }>
    const parsed = schema.jurisdiction_code.parse("jurisdiction_code")
    expect(parsed.dataType?.name).toBe("text")
    expect(parsed.nullable).toBe(true)
    expect(parsed.defaultValue).toBeUndefined()
    // state_code, which it is read from, is still what it was.
    expect(schema.state_code.parse("state_code")).toEqual(expect.objectContaining({ nullable: true }))

    expect(up[0]).toBe(`ALTER TABLE "cottage_food_profile" ADD COLUMN IF NOT EXISTS "jurisdiction_code" text NULL;`)
  })

  it("adds the model's index, partial on live rows like the table's others", () => {
    // What Medusa's DML makes of the model's index entry: not unique, and
    // partial on live rows. The SQL below is that, spelled out.
    const { indexes } = CottageFoodProfile.parse() as unknown as { indexes: Array<Record<string, unknown>> }
    expect(indexes.filter((index) => index.name === "IDX_cottage_food_profile_jurisdiction_code")).toEqual([
      { name: "IDX_cottage_food_profile_jurisdiction_code", on: ["jurisdiction_code"], unique: false, where: "deleted_at IS NULL" },
    ])
    expect(up[1]).toBe(
      `CREATE INDEX IF NOT EXISTS "IDX_cottage_food_profile_jurisdiction_code" ON "cottage_food_profile" ("jurisdiction_code") WHERE deleted_at IS NULL;`
    )
  })

  it("is two idempotent schema statements and writes no row: the backfill is the operator's script", () => {
    expect(up).toHaveLength(2)
    for (const statement of up) {
      expect(statement).toMatch(/IF NOT EXISTS/)
      expect(statement).not.toMatch(/\b(UPDATE|INSERT|DELETE|TRUNCATE)\b/i)
      // Nothing that rewrites the table or refuses an existing row.
      expect(statement).not.toMatch(/NOT NULL|DEFAULT|CHECK|USING/i)
    }
    expect(up.join("\n")).not.toMatch(/state_code/)
  })

  it("down takes the index and the column out and leaves state_code alone", () => {
    expect(down).toEqual([
      `DROP INDEX IF EXISTS "IDX_cottage_food_profile_jurisdiction_code";`,
      `ALTER TABLE "cottage_food_profile" DROP COLUMN IF EXISTS "jurisdiction_code";`,
    ])
  })

  it("exports the migration class only, and sorts after the migration that creates the table", () => {
    // MikroORM's migrator takes the first exported function of a migration file as its class.
    expect(Object.keys(migrationFile)).toEqual(["Migration20261129AddCottageFoodProfileJurisdictionCode"])
    const files = readdirSync(join(__dirname, "../migrations"))
      .filter((name) => /^Migration.*\.ts$/.test(name))
      .sort()
    expect(files.indexOf("Migration20260807000000CreateCottageFood.ts")).toBe(0)
    expect(files.indexOf("Migration20261129AddCottageFoodProfileJurisdictionCode.ts")).toBeGreaterThan(0)
  })
})
