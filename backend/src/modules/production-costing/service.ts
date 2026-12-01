import type { Context } from "@medusajs/framework/types"
import { InjectTransactionManager, MedusaContext, MedusaService } from "@medusajs/framework/utils"
import { ProductionCostEntry, ProductionRecipe, ProductionRecipeLine } from "./models"
import { CostCategory, CostSource } from "./models/production-cost-entry"
import type { RecipeLineUnit } from "./models/production-recipe-line"
import {
  lineAmountCents,
  marginPercentAtPrice,
  priceAtMarginCents,
  recipeLineAmountCents,
  resolveIsCashOutlay,
  rollupCosts,
  unitCostCents,
  unitCostUpCents,
  type CostRollup,
  type MarginUnreachableReason,
} from "./costing"
import {
  DEFAULT_TARGET_MARGINS,
  buildRecipeCosting,
  suggestedPricesFor,
  type PricingFeeContext,
  type RecipeCosting,
  type RecipeCostingOverrides,
  type RecipeDTO,
  type RecipeLineDTO,
} from "./recipe-costing"

export { DEFAULT_TARGET_MARGINS }

export interface RecordCostInput {
  seller_id: string
  production_batch_id: string
  category: CostCategory
  label: string
  source?: CostSource
  quantity?: number
  unit_amount_cents?: number
  /** Wins over quantity x unit_amount_cents when supplied. */
  amount_cents?: number
  currency_code?: string
  is_cash_outlay?: boolean
  incurred_at?: Date | string | null
  reference_type?: string | null
  reference_id?: string | null
  notes?: string | null
  metadata?: Record<string, unknown> | null
}

/** The three numeric fields of a stored cost entry, as a read can return them. */
type CostEntryNumerics = {
  quantity: unknown
  unit_amount_cents: unknown
  amount_cents: unknown
}

/** A cost entry as the API answers it: its three numeric fields are numbers. */
export type CostEntryDTO<T extends CostEntryNumerics> = Omit<
  T,
  keyof CostEntryNumerics
> & {
  quantity: number
  unit_amount_cents: number
  amount_cents: number
}

/**
 * A stored cost entry as a route should answer it.
 *
 * `quantity` is `model.number()` over a NUMERIC column
 * (`Migration20260903CreateProductionCosting`). On a database built from the
 * migrations a read hands that column back as a string, and nothing between
 * the read and the response converts a `model.number()` field. Measured on
 * Postgres before this function existed (PL-1): `GET /vendor/production-costs`
 * answered `"quantity": "2.5"`, while the `POST` that made the same entry had
 * answered the number 2.5, because a create returns the values it was given.
 * A database the module test runner builds from the model has an integer
 * column there and never showed it.
 *
 * The column stays NUMERIC, because a quantity can be fractional (2.5 kg);
 * the coercion happens here. The two amounts are `model.bigNumber()` and came
 * back as numbers in the same measurement; they go through `Number()` too, so
 * the answer's types do not depend on which read produced the row.
 *
 * Every other field is passed through as stored.
 */
export function toCostEntryDTO<T extends CostEntryNumerics>(
  entry: T
): CostEntryDTO<T> {
  return {
    ...entry,
    quantity: Number(entry.quantity),
    unit_amount_cents: Number(entry.unit_amount_cents),
    amount_cents: Number(entry.amount_cents),
  }
}

/** The transaction's SQL manager, as far as the recipe row lock uses it. */
type SqlManager = {
  execute(sql: string, params: unknown[], method: "all" | "run"): Promise<Record<string, unknown>[]>
}

/**
 * How long a write waits for another write of the same recipe to finish
 * before it gives up: 1 second (PL-5 review, finding 8).
 *
 * A write of a recipe (replace its lines, change it, delete it) holds the
 * recipe's row lock, and a pooled database connection, until it commits.
 * Measured on Postgres, a save of 200 lines takes 150 to 180 ms over HTTP,
 * so a second save in flight from the same form waits about that long and
 * goes through, and a few more queued behind it do too. Past the bound the
 * write throws `RecipeBusyError`, its transaction rolls back having changed
 * nothing, it gives its connection back, and the route answers 409.
 *
 * What it does not do: stop a burst from one store holding up another
 * store. Measured with 40 saves of one recipe at once: at 1 s, 39 saved
 * and 1 was refused, and another store's costing still waited 4.9 s (5.5 s
 * before the bound); at 250 ms, 24 of the 40 were refused and the wait was
 * still 3.0 s. In both the pool was full (10 of 10 connections in use, 21 to
 * 31 requests waiting to acquire one) while the event loop's delay peaked
 * under 100 ms: the wait is the connection pool, not the lock and not the
 * event loop. A shorter bound refuses honest second saves without fixing
 * that, so it stays at 1 s. (The ledger's locks wait 5 and 10 seconds; those
 * guard money, and their callers retry by themselves.)
 */
export const RECIPE_LOCK_TIMEOUT_MS = 1000

/** A write of a recipe that waited `RECIPE_LOCK_TIMEOUT_MS` for another and gave up. */
export class RecipeBusyError extends Error {
  readonly code = "production_recipe_busy"
  constructor(recipeId: string) {
    super(`Production recipe ${recipeId} is being changed by another request`)
    this.name = "RecipeBusyError"
  }
}

/** Whether `error` is a `RecipeBusyError` (by its code, so a second copy of this module still matches). */
export function isRecipeBusy(error: unknown): error is RecipeBusyError {
  return (error as { code?: unknown } | null)?.code === "production_recipe_busy"
}

/** Postgres' lock_not_available, however the driver hands it on. */
function isLockTimeout(error: unknown): boolean {
  const e = error as { code?: unknown; sqlState?: unknown; message?: unknown } | null
  return (
    e?.code === "55P03" ||
    e?.sqlState === "55P03" ||
    (typeof e?.message === "string" && /canceling statement due to lock timeout/.test(e.message))
  )
}

/** What a seller may say about a recipe. `seller_id` is never among it. */
export interface RecipeInput {
  name: string
  product_id?: string | null
  jurisdiction_code?: string | null
  suggestion_key?: string | null
  yield_qty?: number | null
  yield_unit_label?: string | null
  spoilage_percent?: number
  fulfilment_cents_per_unit?: number
  units_per_order?: number
  target_margin_percent?: number | null
  currency_code?: string
  notes?: string | null
}

/** One input of a recipe, as a seller gives it. */
export interface RecipeLineInput {
  category: CostCategory
  source?: CostSource
  label: string
  quantity?: number | null
  unit?: RecipeLineUnit
  unit_amount_cents?: number | null
  /** Wins over quantity x unit_amount_cents when given. */
  amount_cents?: number | null
  is_cash_outlay?: boolean
  price_note?: string | null
  /** Defaults to true for a material, false for anything else. */
  on_label?: boolean
  allergens?: string[] | null
}

export type RecipeWithLinesDTO = RecipeDTO & { lines: RecipeLineDTO[] }

/** A store or recipe id that can name a row: a non-empty string with no NUL in it. */
function usableId(id: unknown): id is string {
  return typeof id === "string" && id.length > 0 && !id.includes("\u0000")
}

/** A stored number that may be null: null stays null, never 0. */
function numberOrNull(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

/**
 * A stored recipe as the API answers it.
 *
 * Only the fields named here leave the module: the `raw_*` twins and anything
 * a later column adds do not. Every numeric column goes through `Number()`
 * (`numberOrNull` for the nullable ones), so the answer's types do not depend
 * on which read produced the row: a NUMERIC column can come back as a string
 * (PL-1 measured that for `production_cost_entry.quantity`), and the costing
 * must never add a string to a number.
 */
export function toRecipeDTO(row: Record<string, unknown>): RecipeDTO {
  return {
    id: String(row.id),
    seller_id: String(row.seller_id),
    name: String(row.name),
    product_id: (row.product_id as string | null) ?? null,
    jurisdiction_code: (row.jurisdiction_code as string | null) ?? null,
    suggestion_key: (row.suggestion_key as string | null) ?? null,
    yield_qty: numberOrNull(row.yield_qty),
    yield_unit_label: (row.yield_unit_label as string | null) ?? null,
    spoilage_percent: Number(row.spoilage_percent ?? 0),
    fulfilment_cents_per_unit: Number(row.fulfilment_cents_per_unit ?? 0),
    units_per_order: Number(row.units_per_order ?? 1),
    target_margin_percent: numberOrNull(row.target_margin_percent),
    currency_code: String(row.currency_code ?? "usd"),
    notes: (row.notes as string | null) ?? null,
    created_at: (row.created_at as string | Date | null) ?? null,
    updated_at: (row.updated_at as string | Date | null) ?? null,
  }
}

/** A stored recipe line as the API answers it. See `toRecipeDTO`. */
export function toRecipeLineDTO(row: Record<string, unknown>): RecipeLineDTO {
  return {
    id: String(row.id),
    recipe_id: String(row.recipe_id),
    position: Number(row.position ?? 0),
    category: String(row.category),
    source: String(row.source),
    label: String(row.label),
    quantity: numberOrNull(row.quantity),
    unit: String(row.unit),
    unit_amount_cents: numberOrNull(row.unit_amount_cents),
    amount_cents: numberOrNull(row.amount_cents),
    is_cash_outlay: row.is_cash_outlay !== false,
    price_note: (row.price_note as string | null) ?? null,
    on_label: row.on_label === true,
    allergens: Array.isArray(row.allergens) ? (row.allergens as string[]) : null,
  }
}

export interface BatchCosting<F extends PricingFeeContext = PricingFeeContext> extends CostRollup {
  production_batch_id: string
  currency_code: string
  yield_qty: number | null
  /** Full economic cost per sellable unit, to the nearest cent; null until yield is reported. */
  unit_cost_cents: number | null
  /** Cash-only cost per unit, what the seller must recover to break even. */
  unit_cash_cost_cents: number | null
  /**
   * The least each unit can sell for and keep the margin AFTER FBM's fees, as
   * the settlement takes them, at `DEFAULT_TARGET_MARGINS` (PL-5). One unit
   * to an order; the cost is the batch's total over its yield, rounded up.
   *
   * Until PL-5 this field held `cost / (1 - margin)` with no fee in it; those
   * numbers are now `suggested_prices_before_fees`. A margin the fees put
   * out of reach has `price_cents` null and the reason. Empty when the yield
   * is unknown or the fees could not be read
   * (`suggested_prices_unavailable_reason` says which).
   */
  suggested_prices: Array<{
    margin_percent: number
    price_cents: number | null
    unreachable_reason: MarginUnreachableReason | null
  }>
  suggested_prices_unavailable_reason: "yield_unknown" | "fee_context_unavailable" | null
  /**
   * `cost / (1 - margin)` on the rounded unit cost, rounded up: what
   * `suggested_prices` held before PL-5. No card processing and no platform
   * fee is in it, so a seller who charges it keeps less than the margin.
   */
  suggested_prices_before_fees: Array<{ margin_percent: number; price_cents: number }>
  /** The fees `suggested_prices` was worked out with; null when they could not be read. */
  fee_context: F | null
}

/**
 * Production Costing service.
 *
 * Owns COGS for production batches — the figure a producer needs to price
 * sustainably, which the production ledger deliberately leaves out. It never
 * resolves the production-ledger service itself: `yield_qty` is passed in by the
 * caller, so the two modules stay independently adoptable and a vendor can run
 * the ledger with no costing (or costing against yields sourced elsewhere).
 */
class ProductionCostingModuleService extends MedusaService({
  ProductionCostEntry,
  ProductionRecipe,
  ProductionRecipeLine,
}) {
  /** Records one costed line, deriving the amount and cash flag when omitted. */
  async recordCost(input: RecordCostInput) {
    const source = input.source ?? CostSource.PURCHASED
    const amount_cents =
      input.amount_cents !== undefined
        ? Math.round(input.amount_cents)
        : lineAmountCents(input.quantity ?? 1, input.unit_amount_cents ?? 0)

    return this.createProductionCostEntries({
      seller_id: input.seller_id,
      production_batch_id: input.production_batch_id,
      category: input.category,
      source,
      label: input.label,
      quantity: input.quantity ?? 1,
      unit_amount_cents: Math.round(input.unit_amount_cents ?? 0),
      amount_cents,
      currency_code: input.currency_code ?? "usd",
      is_cash_outlay: resolveIsCashOutlay(source, input.is_cash_outlay),
      incurred_at: input.incurred_at ? new Date(input.incurred_at) : null,
      reference_type: input.reference_type ?? null,
      reference_id: input.reference_id ?? null,
      notes: input.notes ?? null,
      metadata: input.metadata ?? null,
    })
  }

  async listForBatch(sellerId: string, productionBatchId: string) {
    return this.listProductionCostEntries({
      seller_id: sellerId,
      production_batch_id: productionBatchId,
    })
  }

  async listForSeller(sellerId: string) {
    return this.listProductionCostEntries({ seller_id: sellerId })
  }

  /**
   * Full costing for one batch. `yieldQty` comes from the caller (normally the
   * production ledger's `yield_qty`); pass null when it is not yet known and the
   * per-unit figures come back null rather than guessed.
   *
   * `feeContext` is resolved by the caller too (`shared/platform-fee.ts`
   * `sellerFeeContextOrNull`): the module reads no other module. It is not
   * optional. `suggested_prices` means "after fees", so a caller with no fees
   * to give passes null and gets no suggested price, never the before-fees
   * numbers under the after-fees name.
   */
  async getBatchCosting<F extends PricingFeeContext>(
    sellerId: string,
    productionBatchId: string,
    yieldQty: number | null,
    feeContext: F | null
  ): Promise<BatchCosting<F>> {
    const entries = await this.listForBatch(sellerId, productionBatchId)
    const rollup = rollupCosts(entries)
    const currency_code = entries[0]?.currency_code ?? "usd"

    const unit_cost_cents = unitCostCents(rollup.total_cents, yieldQty)
    const unit_cash_cost_cents = unitCostCents(rollup.cash_outlay_cents, yieldQty)

    const suggested_prices_before_fees =
      unit_cost_cents === null
        ? []
        : DEFAULT_TARGET_MARGINS.flatMap((margin_percent) => {
            const price_cents = priceAtMarginCents(unit_cost_cents, margin_percent)
            return price_cents === null ? [] : [{ margin_percent, price_cents }]
          })

    // The floor is built on the cost rounded UP (`unitCostUpCents`), not on
    // the display figure above, which rounds to the nearest cent and can sit
    // half a cent under the true cost.
    const costUp = unitCostUpCents(rollup.total_cents, yieldQty)
    const suggested_prices =
      costUp === null || !feeContext
        ? []
        : suggestedPricesFor(costUp, 1, feeContext, currency_code).map((s) => ({
            margin_percent: s.margin_percent,
            price_cents: s.price_cents,
            unreachable_reason: s.unreachable_reason,
          }))

    return {
      ...rollup,
      production_batch_id: productionBatchId,
      currency_code,
      yield_qty: yieldQty,
      unit_cost_cents,
      unit_cash_cost_cents,
      suggested_prices,
      suggested_prices_unavailable_reason:
        costUp === null ? "yield_unknown" : !feeContext ? "fee_context_unavailable" : null,
      suggested_prices_before_fees,
      fee_context: feeContext,
    }
  }

  /**
   * Margin a given sale price would realize against a batch's unit cost,
   * BEFORE fees. Null when the batch has no yield reported or the price is
   * not positive.
   */
  async getMarginAtPrice(
    sellerId: string,
    productionBatchId: string,
    yieldQty: number | null,
    priceCents: number
  ): Promise<number | null> {
    const costing = await this.getBatchCosting(sellerId, productionBatchId, yieldQty, null)
    if (costing.unit_cost_cents === null) return null
    return marginPercentAtPrice(costing.unit_cost_cents, priceCents)
  }

  /* ------------------------------ recipes (PL-5) ----------------------------- */

  /**
   * Where a recipe is looked up for a seller: by id AND store, in a single
   * query. Null when there is no such recipe or it is another store's;
   * callers answer both 404, so nothing confirms that another store's recipe
   * exists. Every recipe method below goes through it or, inside a
   * transaction that writes, through `lockOwnedRecipe_`, which asks the same
   * question and locks the row. None takes a store id from anywhere but its
   * `sellerId` argument.
   */
  protected async ownedRecipeRow_(
    sellerId: string,
    recipeId: string,
    sharedContext?: Context
  ): Promise<Record<string, unknown> | null> {
    // An empty id would drop out of the filter and match the store's first
    // recipe; an empty store would match every store's. An id with a NUL in
    // it is no recipe's, and Postgres refuses the text (a 500, not a 404).
    if (!usableId(sellerId) || !usableId(recipeId)) return null
    const rows = await this.listProductionRecipes(
      { id: recipeId, seller_id: sellerId },
      { take: 1 },
      sharedContext
    )
    const row = rows[0] as Record<string, unknown> | undefined
    // Checked again on the row itself, so a filter that was dropped or
    // ignored cannot hand back another store's recipe.
    if (!row || row.id !== recipeId || row.seller_id !== sellerId) return null
    return row
  }

  /**
   * The store's recipe row, locked until the transaction ends: true when the
   * recipe is the store's, false when there is no such recipe or it is
   * another store's. One statement both checks the store and takes the lock.
   *
   * Replacing a recipe's lines is "delete what is there, insert the new
   * list". Two of those at once (a form that saves as you type has two saves
   * in flight) each delete the lines they found and each insert their own,
   * and the recipe ends up with both lists and twice the cost: measured on
   * Postgres before this lock, 8 rounds, both lists on the first. With the
   * row locked the second waits for the first to commit and then deletes the
   * first's lines. A delete of the recipe takes the same lock, so a replace
   * cannot leave lines behind for a recipe that has just gone.
   *
   * The wait is bounded (`RECIPE_LOCK_TIMEOUT_MS`, `SET LOCAL`, so it ends
   * with the transaction and never reaches the pooled connection's next
   * user): past it this throws `RecipeBusyError`, the transaction rolls back
   * having changed nothing, and the route answers 409.
   */
  protected async lockOwnedRecipe_(
    sellerId: string,
    recipeId: string,
    sharedContext: Context
  ): Promise<boolean> {
    if (!usableId(sellerId) || !usableId(recipeId)) return false
    const manager = sharedContext.transactionManager as unknown as SqlManager
    await manager.execute(`SET LOCAL lock_timeout = '${RECIPE_LOCK_TIMEOUT_MS}ms'`, [], "run")
    let rows: Record<string, unknown>[]
    try {
      rows = await manager.execute(
        `SELECT "id", "seller_id" FROM "production_recipe"
          WHERE "id" = ? AND "seller_id" = ? AND "deleted_at" IS NULL
            FOR UPDATE`,
        [recipeId, sellerId],
        "all"
      )
    } catch (error) {
      if (isLockTimeout(error)) throw new RecipeBusyError(recipeId)
      throw error
    }
    return rows.length === 1 && rows[0].id === recipeId && rows[0].seller_id === sellerId
  }

  protected async recipeLineRows_(
    sellerId: string,
    recipeId: string,
    sharedContext?: Context
  ): Promise<RecipeLineDTO[]> {
    const rows = await this.listProductionRecipeLines(
      { recipe_id: recipeId, seller_id: sellerId },
      { order: { position: "ASC" } },
      sharedContext
    )
    return (rows as Record<string, unknown>[])
      .map((row) => toRecipeLineDTO(row))
      .sort((a, b) => a.position - b.position)
  }

  async createRecipe(sellerId: string, input: RecipeInput): Promise<RecipeWithLinesDTO> {
    if (typeof sellerId !== "string" || !sellerId) {
      throw new Error("createRecipe: a store id is required")
    }
    const created = await this.createProductionRecipes({
      seller_id: sellerId,
      name: input.name,
      product_id: input.product_id ?? null,
      jurisdiction_code: input.jurisdiction_code ?? null,
      suggestion_key: input.suggestion_key ?? null,
      yield_qty: input.yield_qty ?? null,
      yield_unit_label: input.yield_unit_label ?? null,
      spoilage_percent: input.spoilage_percent ?? 0,
      fulfilment_cents_per_unit: input.fulfilment_cents_per_unit ?? 0,
      units_per_order: input.units_per_order ?? 1,
      target_margin_percent: input.target_margin_percent ?? null,
      currency_code: input.currency_code ?? "usd",
      notes: input.notes ?? null,
    })
    return { ...toRecipeDTO(created as Record<string, unknown>), lines: [] }
  }

  /** The store's recipes, newest first, without their lines. */
  async listRecipesForSeller(sellerId: string): Promise<RecipeDTO[]> {
    if (typeof sellerId !== "string" || !sellerId) return []
    const rows = await this.listProductionRecipes(
      { seller_id: sellerId },
      { order: { created_at: "DESC" } }
    )
    return (rows as Record<string, unknown>[])
      .filter((row) => row.seller_id === sellerId)
      .map((row) => toRecipeDTO(row))
  }

  /** One of the store's recipes with its lines, or null. */
  async retrieveRecipeForSeller(
    sellerId: string,
    recipeId: string
  ): Promise<RecipeWithLinesDTO | null> {
    const row = await this.ownedRecipeRow_(sellerId, recipeId)
    if (!row) return null
    return { ...toRecipeDTO(row), lines: await this.recipeLineRows_(sellerId, recipeId) }
  }

  /**
   * Change the fields given, and only those, on one of the store's recipes.
   * Null when it is not the store's, or is gone by the time the change is
   * made. The store itself cannot be changed.
   *
   * In one transaction holding the recipe's row lock (`lockOwnedRecipe_`),
   * as a delete does. Without it, a delete that committed between the
   * ownership check and the write made Medusa's update throw its own
   * `ProductionRecipe with id "…" not found`, which the route answered in
   * place of the contract's 404 (4 of 12 races, measured on Postgres in the
   * PL-5 review). Now one waits for the other: an update after a delete
   * finds no row (null, 404), a delete after an update removes it.
   */
  async updateRecipeForSeller(
    sellerId: string,
    recipeId: string,
    patch: Partial<RecipeInput>
  ): Promise<RecipeWithLinesDTO | null> {
    const updated = await this.updateRecipeInTransaction_(sellerId, recipeId, patch)
    return updated ? this.retrieveRecipeForSeller(sellerId, recipeId) : null
  }

  @InjectTransactionManager()
  protected async updateRecipeInTransaction_(
    sellerId: string,
    recipeId: string,
    patch: Partial<RecipeInput>,
    @MedusaContext() sharedContext: Context = {}
  ): Promise<boolean> {
    if (!(await this.lockOwnedRecipe_(sellerId, recipeId, sharedContext))) return false
    const fields = [
      "name",
      "product_id",
      "jurisdiction_code",
      "suggestion_key",
      "yield_qty",
      "yield_unit_label",
      "spoilage_percent",
      "fulfilment_cents_per_unit",
      "units_per_order",
      "target_margin_percent",
      "currency_code",
      "notes",
    ] as const
    const update: Record<string, unknown> = { id: recipeId }
    for (const field of fields) {
      if (patch[field] !== undefined) update[field] = patch[field]
    }
    await this.updateProductionRecipes(update as { id: string }, sharedContext)
    return true
  }

  /** Remove one of the store's recipes and its lines. False when it is not the store's. */
  async deleteRecipeForSeller(sellerId: string, recipeId: string): Promise<boolean> {
    return this.deleteRecipeInTransaction_(sellerId, recipeId)
  }

  @InjectTransactionManager()
  protected async deleteRecipeInTransaction_(
    sellerId: string,
    recipeId: string,
    @MedusaContext() sharedContext: Context = {}
  ): Promise<boolean> {
    if (!(await this.lockOwnedRecipe_(sellerId, recipeId, sharedContext))) return false
    const lines = await this.recipeLineRows_(sellerId, recipeId, sharedContext)
    if (lines.length > 0) {
      await this.deleteProductionRecipeLines(
        lines.map((line) => line.id),
        sharedContext
      )
    }
    await this.deleteProductionRecipes(recipeId, sharedContext)
    return true
  }

  /**
   * Replace every line of one of the store's recipes, in one transaction: a
   * failure part-way leaves the lines as they were, and two replacements at
   * once leave one list, never both (`lockOwnedRecipe_`). Null when the
   * recipe is not the store's.
   *
   * A line's cost is `amount_cents` when given; otherwise quantity x unit
   * price, rounded up (`recipeLineAmountCents`); otherwise null. Null is "no
   * price yet", and is stored as null: a recipe with such a line has no
   * known cost.
   */
  async replaceRecipeLinesForSeller(
    sellerId: string,
    recipeId: string,
    lines: readonly RecipeLineInput[]
  ): Promise<RecipeWithLinesDTO | null> {
    const replaced = await this.replaceRecipeLinesInTransaction_(sellerId, recipeId, lines)
    return replaced ? this.retrieveRecipeForSeller(sellerId, recipeId) : null
  }

  @InjectTransactionManager()
  protected async replaceRecipeLinesInTransaction_(
    sellerId: string,
    recipeId: string,
    lines: readonly RecipeLineInput[],
    @MedusaContext() sharedContext: Context = {}
  ): Promise<boolean> {
    if (!(await this.lockOwnedRecipe_(sellerId, recipeId, sharedContext))) return false

    const existing = await this.recipeLineRows_(sellerId, recipeId, sharedContext)
    if (existing.length > 0) {
      await this.deleteProductionRecipeLines(
        existing.map((line) => line.id),
        sharedContext
      )
    }
    if (lines.length > 0) {
      await this.createProductionRecipeLines(
        lines.map((line, position) => {
          const source = line.source ?? CostSource.PURCHASED
          const quantity = line.quantity ?? null
          const unitAmount = line.unit_amount_cents ?? null
          const amount =
            line.amount_cents !== undefined && line.amount_cents !== null
              ? line.amount_cents
              : recipeLineAmountCents(quantity, unitAmount)
          return {
            // The store and the recipe come from the recipe that was just
            // looked up for this store, never from the line.
            seller_id: sellerId,
            recipe_id: recipeId,
            position,
            category: line.category,
            source,
            label: line.label,
            quantity,
            unit: line.unit ?? "each",
            unit_amount_cents: unitAmount,
            amount_cents: amount,
            is_cash_outlay: resolveIsCashOutlay(source, line.is_cash_outlay),
            price_note: line.price_note ?? null,
            on_label: line.on_label ?? line.category === CostCategory.MATERIAL,
            // A list, in a JSONB column the DML types as an object.
            allergens: (line.allergens ?? null) as unknown as Record<string, unknown> | null,
          }
        }),
        sharedContext
      )
    }
    return true
  }

  /**
   * The costing of one of the store's recipes, or null when it is not the
   * store's. `feeContext` is resolved by the caller (the module reads no
   * other module); null means the fees could not be read, and then the costs
   * are stated and no price is.
   */
  async getRecipeCosting<F extends PricingFeeContext>(
    sellerId: string,
    recipeId: string,
    feeContext: F | null,
    overrides: RecipeCostingOverrides = {}
  ): Promise<RecipeCosting<F> | null> {
    const recipe = await this.retrieveRecipeForSeller(sellerId, recipeId)
    if (!recipe) return null
    const { lines, ...row } = recipe
    return buildRecipeCosting(row, lines, feeContext, overrides)
  }
}

export default ProductionCostingModuleService
