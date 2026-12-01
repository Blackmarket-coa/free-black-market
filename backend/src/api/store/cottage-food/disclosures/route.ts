import type { MedusaRequest, MedusaResponse } from "@medusajs/framework/http"
import { ALLERGEN_LABELS, COTTAGE_FOOD_MODULE } from "../../../../modules/cottage-food"
import type { MajorAllergen } from "../../../../modules/cottage-food"
import {
  allergenDetailsOf,
  allergenKeys,
  salesAreaForBuyers,
  statementForBuyers,
  type LabelFields,
} from "../../../../modules/cottage-food/rules"
import type CottageFoodModuleService from "../../../../modules/cottage-food/service"
import { PHASE0_FEATURE_FLAGS } from "../../../../shared/feature-flags"
import { productSellerIds } from "../../../../shared/product-sellers"
import { visibleProductIds } from "../../../middlewares/store-public-fields"
import { platesOn } from "../../../vendor/cottage-food/_helpers"
import { buyerRuleViews } from "../../../vendor/cottage-food/_rules"

/** The most product ids one request may ask for. More than 50 is a 400. */
export const MAX_DISCLOSURE_PRODUCT_IDS = 50

/**
 * The product ids a request asks for: `?product_ids=a,b`, repeated
 * `?product_ids=a&product_ids=b`, or `?product_ids[]=a`, trimmed and
 * de-duplicated. Null when the parameter is absent or holds no id.
 */
export function requestedProductIds(query: Record<string, unknown> | undefined): string[] | null {
  const raw = query?.product_ids
  const parts = (Array.isArray(raw) ? raw : [raw])
    .filter((part): part is string => typeof part === "string")
    .flatMap((part) => part.split(","))
    .map((part) => part.trim())
    .filter(Boolean)
  return parts.length ? [...new Set(parts)] : null
}

type Profile = {
  seller_id: string
  operation_type: string
  label_business_name: string | null
  label_address: string | null
  show_address_publicly: boolean
  registration_id?: string | null
  show_registration_id_publicly?: boolean | null
  label_disclosure_text: string | null
  allows_pickup: boolean
  allows_delivery: boolean
  allows_shipping: boolean
  public_disclosure_opt_in: boolean
}

/**
 * GET /store/cottage-food/disclosures?product_ids=prod_1,prod_2
 *
 * Home-kitchen disclosures for the products a buyer is looking at (a product
 * page, a cart), in one request: per product, the seller and the allergens
 * their labels declare for it; per seller, what they chose to publish and
 * what FBM's reviewed rules for their state say a buyer should see. Plates
 * pilot, Phase 6. Information only: nothing here is a reason to refuse a
 * sale, and nothing reads it at checkout.
 *
 * Request: up to 50 product ids (more than 50 is 400; none is 400).
 *
 * Response, a stable shape (every key present, null where there is nothing):
 *
 *   { products: { [product_id]: { seller_id, label_on_file, allergens: [{ key, label, detail }] } },
 *     sellers:  { [seller_id]: { operation_type, business_name, address, registration_id,
 *                                jurisdiction: { code, name, coverage },
 *                                statement: { text, source: { title, document_id, document_date, url }, reviewed_at } | null,
 *                                seller_wording, sales_area: { within, text, source, reviewed_at } | null,
 *                                channels: { pickup, delivery, shipping } } } }
 *
 * What it never sends:
 *  - a product that is not published in one of the publishable key's sales
 *    channels (`visibleProductIds`, the rule `GET /store/products` follows),
 *    a product no seller owns, a product whose seller has no cottage-food
 *    profile or has not opted in (`public_disclosure_opt_in`), or an id that
 *    is not a product: each is left out, and they all look alike, so the
 *    route says nothing about an id that `GET /store/products` would not;
 *  - a seller's address unless they opted in (`show_address_publicly`), or
 *    their ID unless they opted in (`show_registration_id_publicly`);
 *  - a draft rule's text: buyers' views hold reviewed rules only
 *    (`buyerRuleViews`), and the statement and sales area read reviewed
 *    rules only again (`statementForBuyers`, `salesAreaForBuyers`);
 *  - a reviewer's name (the owner's answer 4: the source and review date);
 *  - meters, caps, sales, the ledger, permit numbers or expiry dates;
 *  - allergens from a label of another seller: a label counts for a product
 *    only when its seller owns the product (the seller–product link), so a
 *    label pointed at someone else's product before Phase 6 checked the link
 *    is ignored.
 *
 * Abuse: it is a public read that takes ids, so it is limited per IP by
 * `publicCatalogRateLimiter` (120 a minute, as `/store/vendors` and
 * `/store/fee-schedule`), behind the publishable key every store route
 * needs, and capped at 50 ids a request. Product ids are already public on
 * every listing; this adds only what the seller published.
 *
 * Behind FF_PLATES_V1: 404 with it off, from the `/store/cottage-food/disclosures`
 * matcher in `api/middlewares.ts` and again here, so a matcher typo cannot
 * open it.
 */
export const GET = async (req: MedusaRequest, res: MedusaResponse) => {
  if (!platesOn()) {
    return res.status(404).json({
      type: "feature_disabled",
      message: `Feature flag ${PHASE0_FEATURE_FLAGS.PLATES_V1} is disabled`,
    })
  }

  const ids = requestedProductIds(req.query as Record<string, unknown>)
  if (!ids) return res.status(400).json({ message: "Send the products to look up as product_ids." })
  if (ids.length > MAX_DISCLOSURE_PRODUCT_IDS) {
    return res.status(400).json({ message: `Ask for at most ${MAX_DISCLOSURE_PRODUCT_IDS} product ids at a time.` })
  }

  const visible = await visibleProductIds(req, ids)
  const owners = await productSellerIds(req.scope, [...visible])

  const service = req.scope.resolve<CottageFoodModuleService>(COTTAGE_FOOD_MODULE)
  const sellerIds = [...new Set(owners.values())]
  const profiles = sellerIds.length
    ? ((await service.listCottageFoodProfiles({ seller_id: sellerIds })) as unknown as Profile[])
    : []
  const published = new Map(profiles.filter((p) => p.public_disclosure_opt_in).map((p) => [p.seller_id, p]))

  // Requested order, then only what is visible, owned and published.
  const productIds = ids.filter((id) => visible.has(id) && published.has(owners.get(id) ?? ""))
  const labels = productIds.length
    ? ((await service.listCottageFoodLabels({ product_id: productIds })) as unknown as Array<LabelFields & { seller_id: string; product_id: string }>)
    : []
  const views = await buyerRuleViews(req.scope, [...published.values()].filter((p) => productIds.some((id) => owners.get(id) === p.seller_id)))

  const products: Record<string, unknown> = {}
  for (const id of productIds) {
    const owner = owners.get(id)!
    const own = labels.filter((label) => label.product_id === id && label.seller_id === owner)
    const details = new Map<MajorAllergen, Set<string>>()
    for (const label of own) {
      const perLabel = allergenDetailsOf(label)
      for (const key of allergenKeys(label)) {
        const set = details.get(key) ?? new Set<string>()
        for (const item of perLabel[key] ?? []) set.add(item)
        details.set(key, set)
      }
    }
    products[id] = {
      seller_id: owner,
      label_on_file: own.length > 0,
      allergens: [...details].map(([key, set]) => ({
        key,
        label: ALLERGEN_LABELS[key],
        detail: set.size ? [...set].join(", ") : null,
      })),
    }
  }

  const sellers: Record<string, unknown> = {}
  for (const [sellerId, profile] of published) {
    const view = views.get(profile)
    if (!view) continue
    sellers[sellerId] = {
      operation_type: profile.operation_type,
      business_name: profile.label_business_name ?? null,
      // Usually a home address: shown only when the seller published it.
      address: profile.show_address_publicly ? profile.label_address ?? null : null,
      registration_id: profile.show_registration_id_publicly ? profile.registration_id ?? null : null,
      jurisdiction: { code: view.jurisdiction.code, name: view.jurisdiction.name, coverage: view.jurisdiction.coverage },
      statement: statementForBuyers(view),
      // The seller's own words, as they typed them (the storefront labels it "In the maker's words").
      seller_wording: profile.label_disclosure_text ?? null,
      sales_area: salesAreaForBuyers(view),
      channels: {
        pickup: profile.allows_pickup,
        delivery: profile.allows_delivery,
        shipping: profile.allows_shipping,
      },
    }
  }

  res.json({ products, sellers })
}
