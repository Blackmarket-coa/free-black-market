import type { MedusaContainer } from "@medusajs/framework/types"
import { OPERATION_TYPES, MAJOR_ALLERGENS } from "../../../modules/cottage-food"
import { LABEL_IDENTITIES } from "../../../modules/cottage-food/rules"
import { knownTimeZone } from "../../../modules/cottage-food/utils/time"
import { featureFlagState } from "../../../shared/feature-flags"
import { sellerOwnsProduct } from "../../../shared/product-sellers"

/**
 * Field allowlists + coercion for the cottage-food vendor routes.
 *
 * Kept in one place because the profile carries a seller's home address and
 * permit number — fields that should only ever be written through an explicit
 * list, never by spreading a request body onto a model.
 *
 * `jurisdiction_code` is on none of these lists, on purpose (Plates pilot,
 * Phase 4): it is derived from `state_code` by the module service on the
 * write itself (`modules/cottage-food/jurisdiction.ts`), so a request body
 * cannot set it. The service drops a passed-in value as well; this list is
 * the first of the two places it is kept out.
 *
 * Plates pilot, Phase 6: the profile's `registration_id`, `label_identity`
 * and `show_registration_id_publicly`, and a label's `allergen_details`, are
 * read from a body only with FF_PLATES_V1 on; with it off they are dropped as
 * any unknown field is, so every answer is what it was. A label's snapshot
 * columns are never read from a body.
 */

const TEXT_FIELDS = [
  "jurisdiction_label",
  "state_code",
  "permit_number",
  "permit_type_label",
  "permit_issuer",
  "food_handler_cert_number",
  "timezone",
  "label_disclosure_text",
  "label_business_name",
  "label_address",
] as const

const DATE_FIELDS = [
  "permit_issued_at",
  "permit_expires_at",
  "food_handler_expires_at",
] as const

const BOOLEAN_FIELDS = [
  "allows_pickup",
  "allows_delivery",
  "allows_shipping",
  "allows_out_of_state",
  "allows_wholesale",
  "show_address_publicly",
  "public_disclosure_opt_in",
] as const

/** Profile text read only with FF_PLATES_V1 on (Plates pilot, Phase 6). */
const PLATES_TEXT_FIELDS = ["registration_id"] as const

/** Profile booleans read only with FF_PLATES_V1 on. Null clears, like false. */
const PLATES_BOOLEAN_FIELDS = ["show_registration_id_publicly"] as const

/**
 * Limits. Explicit null is meaningful and must survive: it's how a seller
 * clears a cap they no longer want tracked, which has to be distinguishable
 * from "field absent from this PATCH".
 */
const NULLABLE_NUMBER_FIELDS = [
  "annual_sales_cap_cents",
  "daily_meal_cap",
  "weekly_meal_cap",
] as const

function cleanText(value: unknown): string | null | undefined {
  if (value === null) return null
  if (typeof value !== "string") return undefined
  const trimmed = value.trim()
  return trimmed.length ? trimmed.slice(0, 2000) : null
}

function cleanDate(value: unknown): Date | null | undefined {
  if (value === null) return null
  if (typeof value !== "string" && !(value instanceof Date)) return undefined
  const date = new Date(value as string)
  return Number.isNaN(date.getTime()) ? undefined : date
}

function cleanNonNegativeNumber(value: unknown): number | null | undefined {
  if (value === null) return null
  const n = typeof value === "number" ? value : Number(value)
  if (!Number.isFinite(n) || n < 0) return undefined
  return Math.trunc(n)
}

/**
 * Build the persistable patch from a request body.
 *
 * Anything unrecognized, malformed, or out of range is dropped rather than
 * rejected — a seller shouldn't lose a whole profile edit because one date was
 * mistyped. The response echoes the saved profile so they can see what landed.
 *
 * The timezone (Plates pilot, Phase 6): a blank one, or null, is dropped
 * whatever the flag says. The column is NOT NULL, so sending it used to fail
 * the whole save with a 500 (`docs/PLATES_SC_PILOT_PLAN.md` §1.9, measured at
 * aaecebf2); now the rest of the edit saves and the timezone stays as it was.
 * With FF_PLATES_V1 on (`plates`), a timezone `Intl` cannot read ("Eastern",
 * "Mars/Olympus") is dropped too; with it off it is stored as typed, as it
 * always was, and the meters read it as UTC.
 */
export function sanitizeProfileInput(
  body: Record<string, unknown>,
  options: { plates?: boolean } = {}
): Record<string, unknown> {
  const patch: Record<string, unknown> = {}

  if (
    typeof body.operation_type === "string" &&
    (OPERATION_TYPES as readonly string[]).includes(body.operation_type)
  ) {
    patch.operation_type = body.operation_type
  }

  for (const field of TEXT_FIELDS) {
    if (!(field in body)) continue
    const value = cleanText(body[field])
    if (value !== undefined) patch[field] = value
  }

  for (const field of DATE_FIELDS) {
    if (!(field in body)) continue
    const value = cleanDate(body[field])
    if (value !== undefined) patch[field] = value
  }

  for (const field of BOOLEAN_FIELDS) {
    if (!(field in body)) continue
    if (typeof body[field] === "boolean") patch[field] = body[field]
  }

  for (const field of NULLABLE_NUMBER_FIELDS) {
    if (!(field in body)) continue
    const value = cleanNonNegativeNumber(body[field])
    if (value !== undefined) patch[field] = value
  }

  if ("cap_period_start_month" in body) {
    const month = cleanNonNegativeNumber(body.cap_period_start_month)
    if (month !== null && month !== undefined && month >= 1 && month <= 12) {
      patch.cap_period_start_month = month
    }
  }

  if ("timezone" in patch) {
    if (patch.timezone === null) delete patch.timezone
    else if (options.plates && !knownTimeZone(patch.timezone)) delete patch.timezone
  }

  if (options.plates) {
    for (const field of PLATES_TEXT_FIELDS) {
      if (!(field in body)) continue
      const value = cleanText(body[field])
      if (value !== undefined) patch[field] = value === null ? null : value.slice(0, 100)
    }
    for (const field of PLATES_BOOLEAN_FIELDS) {
      if (!(field in body)) continue
      if (typeof body[field] === "boolean" || body[field] === null) patch[field] = body[field]
    }
    if ("label_identity" in body) {
      const value = body.label_identity
      if (value === null) patch.label_identity = null
      else if (typeof value === "string" && (LABEL_IDENTITIES as readonly string[]).includes(value)) {
        patch.label_identity = value
      }
    }
  }

  return patch
}

/** Whether the vendor cottage-food routes read the Plates fields and rules: FF_PLATES_V1. */
export function platesOn(): boolean {
  return featureFlagState.isEnabled("PLATES_V1")
}

/** The profile columns Plates added (Phase 4's derived code, Phase 6's ID fields). Never sent with the flag off. */
const PLATES_PROFILE_KEYS = ["jurisdiction_code", "registration_id", "label_identity", "show_registration_id_publicly"] as const

/** The label columns Phase 6 added. Never sent with the flag off. */
const PLATES_LABEL_KEYS = ["allergen_details", "registration_id_snapshot", "jurisdiction_code_snapshot", "rule_snapshot"] as const

function without<T extends object>(row: T, keys: readonly string[]): T {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(row)) if (!keys.includes(key)) out[key] = value
  return out as T
}

/**
 * A profile row as a vendor response carries it.
 *
 * With `FF_PLATES_V1` off the columns Plates added (the derived
 * `jurisdiction_code`, and Phase 6's `registration_id`, `label_identity` and
 * `show_registration_id_publicly`) are left out, so the profile, onboarding
 * and compliance responses are what they were before those columns existed,
 * key for key and in the same order (docs/PLATES_SC_PILOT_PLAN.md, section 2).
 * With it on the row is sent as stored. The flag decides what is shown,
 * nothing else: no status depends on it.
 */
export function profileForResponse<T extends object>(profile: T | null | undefined): T | null {
  if (!profile) return null
  return platesOn() ? profile : without(profile, PLATES_PROFILE_KEYS)
}

/** A label row as a vendor response carries it: Phase 6's columns only with FF_PLATES_V1 on. */
export function labelForResponse<T extends object>(label: T): T {
  return platesOn() ? label : without(label, PLATES_LABEL_KEYS)
}

/** A rendered label as a vendor response carries it: its `label` row through `labelForResponse`, every other key as rendered. */
export function renderedForResponse<T extends { label: object }>(rendered: T): T {
  return { ...rendered, label: labelForResponse(rendered.label) }
}

/**
 * A `product_id` from a label request, checked against the calling seller
 * through Mercur's seller–product link (`sellerOwnsProduct`). Null, a blank
 * string or an absent field is no product. Anything else must be a product
 * linked to this seller; another store's product, a product that does not
 * exist and a non-string all answer `{ ok: false }`, which the routes send as
 * 404 "Product not found": one answer for all three, so the check tells a
 * prober nothing about which ids exist. (Wellness answers the same check 403,
 * `vendor/wellness/_helpers.ts`; no cottage-food route answers 403, see
 * `modules/cottage-food/__tests__/non-blocking-contract.unit.spec.ts`, and a
 * 404 is what `labels/[id]` already answers for another seller's label.)
 *
 * Product ids are public. Before Phase 6 a label stored whatever id it was
 * sent (`docs/PLATES_SC_PILOT_PLAN.md` §1.7), and the buyer disclosures read
 * labels by product, so a seller could have put allergens on another store's
 * product. The store id comes from the caller's session, never the body.
 */
export async function ownedProductId(
  scope: MedusaContainer,
  sellerId: string,
  value: unknown
): Promise<{ ok: true; value: string | null } | { ok: false }> {
  if (value === undefined || value === null) return { ok: true, value: null }
  if (typeof value === "string" && !value.trim()) return { ok: true, value: null }
  if (typeof value !== "string") return { ok: false }
  return (await sellerOwnsProduct(scope, sellerId, value.trim())) ? { ok: true, value: value.trim() } : { ok: false }
}

/**
 * The seller's allergen details (`{ tree_nuts: ["pecans"] }`): known allergen
 * keys only, each a list of up to 20 short text items. Null clears them;
 * anything else unreadable is dropped (undefined), like every other field.
 */
export function sanitizeAllergenDetails(value: unknown): Record<string, string[]> | null | undefined {
  if (value === null) return null
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined
  const allowed = new Set<string>(MAJOR_ALLERGENS as readonly string[])
  const out: Record<string, string[]> = {}
  for (const [key, list] of Object.entries(value as Record<string, unknown>)) {
    if (!allowed.has(key) || !Array.isArray(list)) continue
    const items = [
      ...new Set(
        list
          .filter((item): item is string => typeof item === "string")
          .map((item) => item.trim().slice(0, 60))
          .filter(Boolean)
      ),
    ].slice(0, 20)
    if (items.length) out[key] = items
  }
  return Object.keys(out).length ? out : null
}

/** Normalize the ingredient list, preserving the seller's ordering. */
export function sanitizeIngredients(
  value: unknown
): Array<{ name: string; note?: string }> | undefined {
  if (!Array.isArray(value)) return undefined
  return value
    .map((item) => {
      if (typeof item === "string") return { name: item.trim() }
      if (item && typeof item === "object") {
        const name = String((item as { name?: unknown }).name ?? "").trim()
        const note = (item as { note?: unknown }).note
        return name
          ? { name, ...(typeof note === "string" && note.trim() ? { note: note.trim() } : {}) }
          : null
      }
      return null
    })
    .filter((i): i is { name: string; note?: string } => Boolean(i?.name))
    .slice(0, 200)
}

/** Keep only recognized Big-9 allergen keys, de-duplicated. */
export function sanitizeAllergens(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const allowed = new Set<string>(MAJOR_ALLERGENS as readonly string[])
  return [...new Set(value.filter((a): a is string => typeof a === "string" && allowed.has(a)))]
}
