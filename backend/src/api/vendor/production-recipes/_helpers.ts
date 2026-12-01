import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { z } from "zod"
import { PRODUCTION_COSTING_MODULE } from "../../../modules/production-costing"
import type ProductionCostingModuleService from "../../../modules/production-costing/service"
import { isRecipeBusy } from "../../../modules/production-costing/service"
import {
  MAX_PRICING_ORDER_CENTS,
  MAX_RECIPE_LINE_CENTS,
  MAX_UNITS_PER_ORDER,
  exactDecimal,
  recipeLineAmountCents,
} from "../../../modules/production-costing/costing"
import {
  CostCategory,
  CostSource,
} from "../../../modules/production-costing/models/production-cost-entry"
import {
  BIGNUMBER_ZERO_AT_OR_BELOW,
  RECIPE_DECIMAL_PLACES,
} from "../../../modules/production-costing/models/production-recipe"
import { RECIPE_LINE_UNITS } from "../../../modules/production-costing/models/production-recipe-line"
import { sellerFeeContextOrNull, type SellerFeeContext } from "../../../shared/platform-fee"
import { sellerOwnsProduct } from "../../../shared/product-sellers"
import { getSellerId } from "../quests/_helpers"

/**
 * Shared pieces for `/vendor/production-recipes/*` (not a route file).
 *
 * The rules every handler here follows (Plates Phase 5, PL-5):
 *
 * - **The store comes from the caller.** `storeOf` reads it with
 *   `getSellerId` (the store of the signed-in member, SD-145), and it is the
 *   only store id any handler uses. No schema below has a `seller_id`, the
 *   bodies and the costing query are strict, so a request that sends one is
 *   refused (400), and the list and the read ignore their query string.
 * - **A recipe that is not the caller's store's is 404**, on every verb, and
 *   reads the same as one that does not exist. Recipes are private: they
 *   hold a seller's costs, and one seller's costs are never shown to another
 *   (the plan's independent-pricing rule).
 * - **A product is linked only if the store owns it** (`sellerOwnsProduct`,
 *   Mercur's seller-product link). A product of another store and one that
 *   does not exist both answer 403 with the same body.
 * - **Unknown stays unknown.** No schema fills a quantity, a yield or a
 *   price that was not sent.
 * - **Only what the store gives back is taken.** A quantity, yield, spoilage
 *   or margin has at most 4 decimal places, counted on the decimal it is
 *   written as, and is 0 or larger than `BIGNUMBER_ZERO_AT_OR_BELOW` (0.0001):
 *   a smaller one is stored as 0 (measured on Postgres). Anything else is a
 *   400, never a 500 and never a value changed on the way in.
 */

/** The costing service, by its imported registration key. */
export function costingService(req: MedusaRequest): ProductionCostingModuleService {
  return req.scope.resolve<ProductionCostingModuleService>(PRODUCTION_COSTING_MODULE)
}

/**
 * The caller's store id, or null after answering 401. Never read from the
 * body, the query or the path.
 */
export async function storeOf(req: MedusaRequest, res: MedusaResponse): Promise<string | null> {
  const sellerId = await getSellerId(req)
  if (!sellerId) {
    res.status(401).json({ message: "Unauthorized" })
    return null
  }
  return sellerId
}

/** The one answer for a recipe that is not the caller's, whatever the reason. */
export function recipeNotFound(res: MedusaResponse): void {
  res.status(404).json({ type: "not_found", message: "Production recipe not found" })
}

/**
 * The answer for a write that waited `RECIPE_LOCK_TIMEOUT_MS` for another
 * write of the same recipe and gave up, having changed nothing.
 */
export function recipeBusy(res: MedusaResponse): void {
  res.status(409).json({
    type: "conflict",
    message: "Production recipe is being changed by another request. Nothing was saved; try again.",
  })
}

/**
 * `write()`'s result, or `BUSY` after answering 409 when it gave up waiting
 * for another write of the recipe. Any other error is thrown on.
 */
export const BUSY = Symbol("production recipe busy")
export async function unlessBusy<T>(res: MedusaResponse, write: () => Promise<T>): Promise<T | typeof BUSY> {
  try {
    return await write()
  } catch (error) {
    if (isRecipeBusy(error)) {
      recipeBusy(res)
      return BUSY
    }
    throw error
  }
}

function invalid(res: MedusaResponse, error: z.ZodError): void {
  const issue = error.issues[0]
  const path = issue?.path?.length ? `${issue.path.join(".")}: ` : ""
  res.status(400).json({
    type: "invalid_data",
    message: `${path}${issue?.message ?? "Invalid request"}`,
    issues: error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
  })
}

/**
 * At most `places` decimal places, counted on the decimal the number is
 * written as (`exactDecimal`): 0.99999999995 has 11 and is refused, where a
 * test on the float (`x * 10^4` within 1e-6 of a whole number) let it in.
 */
const decimals = (places: number) => (value: number) => {
  const decimal = exactDecimal(value)
  return decimal !== null && decimal.scale <= places
}
const DECIMALS_MESSAGE = `at most ${RECIPE_DECIMAL_PLACES} decimal places`

/** 0, or larger than the size the store hands back as 0. */
const storable = (value: number) => value === 0 || Math.abs(value) > BIGNUMBER_ZERO_AT_OR_BELOW
const STORABLE_MESSAGE = `0, or more than ${BIGNUMBER_ZERO_AT_OR_BELOW}: a smaller value is stored as 0`
const POSITIVE_STORABLE_MESSAGE = `more than ${BIGNUMBER_ZERO_AT_OR_BELOW}: a smaller value is stored as 0`

/** A stored quantity or yield: positive, up to `max`, held exactly. */
const storedPositive = (max: number) =>
  z
    .number()
    .positive()
    .max(max)
    .refine(decimals(RECIPE_DECIMAL_PLACES), DECIMALS_MESSAGE)
    .refine(storable, POSITIVE_STORABLE_MESSAGE)

const percentBelow100 = z
  .number()
  .min(0)
  .lt(100)
  .refine(decimals(RECIPE_DECIMAL_PLACES), DECIMALS_MESSAGE)
  .refine(storable, STORABLE_MESSAGE)

const wholeCents = (max: number) => z.number().int().min(0).max(max)

/**
 * Text Postgres can store. A NUL character is refused by a text column and
 * by JSONB alike; a name or label with one was a 500 (the transaction
 * rolled back), and is a 400 now (PL-5 review, finding 9).
 */
const NUL = String.fromCharCode(0)
const text = () => z.string().refine((value) => !value.includes(NUL), "must not contain a NUL character")

const recipeFields = {
  name: text().trim().min(1).max(200),
  product_id: text().min(1).max(200).nullable(),
  jurisdiction_code: z
    .string()
    .regex(/^[A-Z]{2}-[A-Z0-9]{1,3}$/, "an ISO 3166-2 code such as US-SC")
    .nullable(),
  suggestion_key: text().trim().min(1).max(200).nullable(),
  /** Units one run makes. Null (or left out on create) means not known yet. */
  yield_qty: storedPositive(1_000_000_000).nullable(),
  yield_unit_label: text().trim().min(1).max(60).nullable(),
  spoilage_percent: percentBelow100,
  fulfilment_cents_per_unit: wholeCents(100_000_000),
  units_per_order: z.number().int().min(1).max(MAX_UNITS_PER_ORDER),
  target_margin_percent: percentBelow100.nullable(),
  /**
   * USD only. The fixed part of card processing is an amount in US cents,
   * so a recipe in another currency would be priced with a fee that does
   * not apply to it.
   */
  currency_code: z.literal("usd"),
  notes: text().max(5000).nullable(),
}

const { name: recipeName, ...optionalRecipeFields } = recipeFields

/** POST /vendor/production-recipes */
export const CreateRecipeBody = z
  .object({ name: recipeName, ...optionalRecipeFields })
  .partial()
  .required({ name: true })
  .strict()

/** POST /vendor/production-recipes/:id: any of the fields, and at least one. */
export const UpdateRecipeBody = z
  .object(recipeFields)
  .partial()
  .strict()
  .refine((body) => Object.keys(body).length > 0, "send at least one field to change")

const LineInput = z
  .object({
    category: z.enum(Object.values(CostCategory) as [CostCategory, ...CostCategory[]]),
    source: z.enum(Object.values(CostSource) as [CostSource, ...CostSource[]]).optional(),
    label: text().trim().min(1).max(200),
    quantity: storedPositive(1_000_000).nullish(),
    unit: z.enum(RECIPE_LINE_UNITS).optional(),
    /** Price of one `unit`, whole cents. */
    unit_amount_cents: wholeCents(100_000_000).nullish(),
    /** The line's cost, whole cents. Wins over quantity x unit price. */
    amount_cents: wholeCents(MAX_RECIPE_LINE_CENTS).nullish(),
    is_cash_outlay: z.boolean().optional(),
    price_note: text().max(500).nullish(),
    on_label: z.boolean().optional(),
    allergens: z.array(text().trim().min(1).max(60)).max(30).nullish(),
  })
  .strict()
  .refine(
    (line) =>
      line.unit_amount_cents === undefined ||
      line.unit_amount_cents === null ||
      (line.quantity !== undefined && line.quantity !== null),
    // A unit price with no quantity is not a line cost, and no quantity is
    // assumed for it. Send the quantity, or the line's amount_cents.
    { message: "quantity is required when unit_amount_cents is given", path: ["quantity"] }
  )
  .refine(
    (line) =>
      (line.amount_cents !== undefined && line.amount_cents !== null) ||
      line.quantity === undefined ||
      line.quantity === null ||
      line.unit_amount_cents === undefined ||
      line.unit_amount_cents === null ||
      recipeLineAmountCents(line.quantity, line.unit_amount_cents) !== null,
    // The same limit as amount_cents: a line worked out from quantity x unit
    // price may not cost more than one given as an amount, so no total can
    // pass what is stated exactly (200 lines of 10^14 cents did).
    {
      message: `quantity x unit_amount_cents is more than ${MAX_RECIPE_LINE_CENTS} cents, the most a line may cost`,
      path: ["unit_amount_cents"],
    }
  )

/** POST /vendor/production-recipes/:id/lines: the whole list, replacing what was there. */
export const ReplaceLinesBody = z.object({ lines: z.array(LineInput).max(200) }).strict()

const decimalString = z.string().regex(/^\d{1,10}(\.\d{1,4})?$/, "a non-negative decimal number")
const integerString = z.string().regex(/^\d{1,10}$/, "a whole number")

/**
 * GET /vendor/production-recipes/:id/costing: what may be tried for one
 * answer without saving it. Strict, so a misspelt name is refused and not
 * silently ignored (an ignored `spoilage_precent` would quote a floor that is
 * too low).
 */
export const CostingQuery = z
  .object({
    // Not stored, but held to the rule a saved value is, so a figure tried
    // here can be saved as it is.
    target_margin_percent: decimalString.transform(Number).pipe(z.number().min(0).lt(100).refine(storable, STORABLE_MESSAGE)),
    spoilage_percent: decimalString.transform(Number).pipe(z.number().min(0).lt(100).refine(storable, STORABLE_MESSAGE)),
    fulfilment_cents_per_unit: integerString.transform(Number).pipe(wholeCents(100_000_000)),
    units_per_order: integerString.transform(Number).pipe(z.number().int().min(1).max(MAX_UNITS_PER_ORDER)),
    price_cents: integerString.transform(Number).pipe(z.number().int().min(1).max(MAX_PRICING_ORDER_CENTS)),
  })
  .partial()
  .strict()

/** The parsed value, or undefined after answering 400. */
export function parsed<S extends z.ZodTypeAny>(
  schema: S,
  value: unknown,
  res: MedusaResponse
): z.output<S> | undefined {
  const result = schema.safeParse(value ?? {})
  if (!result.success) {
    invalid(res, result.error)
    return undefined
  }
  return result.data
}

/**
 * Whether the store may link `productId` to a recipe; answers 403 and returns
 * false when it may not. `null` unlinks and is always allowed; `undefined`
 * (the field was not sent) changes nothing.
 *
 * Product ids are public, so "not yours" and "no such product" get the same
 * answer and this is no oracle.
 */
export async function productLinkAllowed(
  req: MedusaRequest,
  res: MedusaResponse,
  sellerId: string,
  productId: string | null | undefined
): Promise<boolean> {
  if (productId === undefined || productId === null) return true
  if (await sellerOwnsProduct(req.scope, sellerId, productId)) return true
  res.status(403).json({
    type: "not_allowed",
    message: "product_id is not a product of your store",
  })
  return false
}

/**
 * The fees this store's sales are settled with, or null when they cannot be
 * read. Null is passed on as "unavailable": the costing then states the costs
 * and quotes no price. No rate is put in its place.
 */
export function feeContextOrNull(req: MedusaRequest, sellerId: string): Promise<SellerFeeContext | null> {
  return sellerFeeContextOrNull(req.scope, sellerId)
}
