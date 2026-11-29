import { model } from "@medusajs/framework/utils"

/**
 * Production Recipe: what a seller plans to make, and the inputs its floor
 * price is worked out from (Plates Phase 5, PL-5).
 *
 * A recipe is a plan; a production batch is what was actually made. They are
 * separate tables on purpose: a recipe kept as a batch would count towards
 * production totals (`production-ledger` `getProductionSummary`) and mix
 * planned costs with recorded ones in `GET /vendor/production-costs`.
 *
 * It belongs to one store (`seller_id`, the store's id, never a member's) and
 * is private to it: no route answers one store's recipe, or anything worked
 * out from it, to another.
 *
 * Quantities and percentages are `bigNumber` (NUMERIC with a `raw_` twin), so
 * 2.5 and 12.5 are stored exactly and read back as numbers. Money is integer
 * cents.
 */
const ProductionRecipe = model
  .define("production_recipe", {
    id: model.id({ prefix: "prec" }).primaryKey(),

    /** The store that owns the recipe. */
    seller_id: model.text(),

    name: model.text(),

    /**
     * The store's product this recipe prices, if any. Checked against the
     * seller-product link when it is set (`shared/product-sellers.ts`).
     */
    product_id: model.text().nullable(),

    /** ISO 3166-2 code of the rules the seller is working under (`US-SC`). */
    jurisdiction_code: model.text().nullable(),

    /** The Plates suggestion this recipe was started from, if any. */
    suggestion_key: model.text().nullable(),

    /**
     * Units one run of the recipe makes. Null means not known yet, and then
     * there is no unit cost and no price: never a guess.
     */
    yield_qty: model.bigNumber().nullable(),
    /** What one unit is called ("cookie", "loaf", "8 oz jar"). */
    yield_unit_label: model.text().nullable(),

    /**
     * Share of the units made that are never sold (spoiled, sampled, given
     * away), 0 up to but not including 100. Their cost is carried by the
     * units that are sold.
     */
    spoilage_percent: model.bigNumber().default(0),

    /** What it costs the seller to get one sold unit to its buyer, in cents. */
    fulfilment_cents_per_unit: model.bigNumber().default(0),

    /**
     * Units in a typical order. The fixed part of card processing is charged
     * once per order, so it is spread over this many units.
     */
    units_per_order: model.number().default(1),

    /** The margin on price the seller is aiming for, 0 up to 100. */
    target_margin_percent: model.bigNumber().nullable(),

    currency_code: model.text().default("usd"),
    notes: model.text().nullable(),
  })
  .indexes([
    { on: ["seller_id"], name: "IDX_production_recipe_seller" },
    { on: ["product_id"], name: "IDX_production_recipe_product" },
  ])
  // What the routes' schemas already refuse, held in the table too, so no
  // write path can store an input the costing would have to explain away.
  .checks([
    { name: "production_recipe_yield_qty_check", expression: `yield_qty IS NULL OR yield_qty > 0` },
    {
      name: "production_recipe_spoilage_percent_check",
      expression: `spoilage_percent >= 0 AND spoilage_percent < 100`,
    },
    {
      name: "production_recipe_fulfilment_cents_per_unit_check",
      expression: `fulfilment_cents_per_unit >= 0`,
    },
    { name: "production_recipe_units_per_order_check", expression: `units_per_order >= 1` },
    {
      name: "production_recipe_target_margin_percent_check",
      expression: `target_margin_percent IS NULL OR (target_margin_percent >= 0 AND target_margin_percent < 100)`,
    },
  ])

export default ProductionRecipe
