import { model } from "@medusajs/framework/utils"
import { CostCategory, CostSource } from "./production-cost-entry"

/**
 * The units a recipe line's quantity can be given in. The four weights (g, kg,
 * oz, lb) are the only ones an ingredient list can be ordered by: a volume or
 * a count has no weight without a density, and none is assumed.
 */
export const RECIPE_LINE_UNITS = [
  "g",
  "kg",
  "oz",
  "lb",
  "ml",
  "l",
  "tsp",
  "tbsp",
  "cup",
  "each",
  "hour",
  "minute",
  "other",
] as const

export type RecipeLineUnit = (typeof RECIPE_LINE_UNITS)[number]

/**
 * Production Recipe Line: one input of a recipe (an ingredient, labour,
 * packaging, a share of overhead), with what it costs.
 *
 * `amount_cents` is the line's cost in integer cents and the only figure the
 * costing reads. It is null while the seller has given no price: such a line
 * is not free, and a recipe holding one has no known cost. `quantity` and
 * `unit` say how much goes in, which is what an ingredient list is ordered
 * by; `unit_amount_cents` is the price of one `unit`, kept so the line can be
 * re-priced when the quantity changes.
 *
 * `seller_id` repeats the recipe's, so a line can never be read across stores
 * by a query that forgets the recipe.
 */
const ProductionRecipeLine = model
  .define("production_recipe_line", {
    id: model.id({ prefix: "precl" }).primaryKey(),

    seller_id: model.text(),
    recipe_id: model.text(),

    /** Order the seller entered the lines in, from 0. */
    position: model.number().default(0),

    category: model.enum(Object.values(CostCategory)),
    source: model.enum(Object.values(CostSource)).default(CostSource.PURCHASED),

    label: model.text(),

    /** How much goes into one run of the recipe, in `unit`. Null: not given. */
    quantity: model.bigNumber().nullable(),
    unit: model.enum([...RECIPE_LINE_UNITS]).default("each"),

    /** Price of one `unit`, in cents. Null: not given. */
    unit_amount_cents: model.bigNumber().nullable(),

    /** The line's cost in cents. Null: no price given, so the cost is unknown. */
    amount_cents: model.bigNumber().nullable(),

    /** False for donated, foraged, own and swapped inputs unless stated. */
    is_cash_outlay: model.boolean().default(true),

    /** Where the price came from ("Costco receipt 2026-11-02, 25 lb bag"). */
    price_note: model.text().nullable(),

    /** Whether the line is an ingredient that goes on the label. */
    on_label: model.boolean().default(false),

    /** Allergens the seller declares for this line, as a list of strings. */
    allergens: model.json().nullable(),
  })
  .indexes([
    { on: ["recipe_id"], name: "IDX_production_recipe_line_recipe" },
    { on: ["seller_id"], name: "IDX_production_recipe_line_seller" },
  ])
  .checks([
    { name: "production_recipe_line_quantity_check", expression: `quantity IS NULL OR quantity > 0` },
    {
      name: "production_recipe_line_unit_amount_cents_check",
      expression: `unit_amount_cents IS NULL OR unit_amount_cents >= 0`,
    },
    {
      name: "production_recipe_line_amount_cents_check",
      expression: `amount_cents IS NULL OR amount_cents >= 0`,
    },
  ])

export default ProductionRecipeLine
