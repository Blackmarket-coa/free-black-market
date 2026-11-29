import { randomUUID } from "node:crypto"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { createSellerWorkflow } from "@mercurjs/b2c-core/workflows"
import { SELLER_MODULE } from "@mercurjs/b2c-core/modules/seller"
import jwt from "jsonwebtoken"
import { assignSellerPlan, safe } from "./seller-auth"

/**
 * The flag-off golden scenario for the cottage-food vendor routes and the
 * store producer disclosure (Plates pilot, Phase 6).
 *
 * `FF_PLATES_V1` off must leave every one of these answers byte for byte what
 * it was at `aaecebf2`, the commit Phase 6 started from. This file is the
 * scenario that was run there to capture `../fixtures/cottage-food-flag-off-goldens.json`
 * and is run again by `../cottage-food-jurisdiction-rules.spec.ts` at HEAD.
 * **Do not edit the requests below**: a changed request is not compared with
 * anything that was captured. Add a new scenario instead.
 *
 * What is compared per answer: the status, the `content-type` header and the
 * raw body text (not the parsed JSON, so key order and escaping count). Before
 * comparing, values that cannot be the same on two runs are replaced, in the
 * raw text, by tokens:
 *
 *  - every Medusa id (a 26-character ULID, with or without a `prefix_`) by
 *    `<id:N>`, numbered in order of first appearance across the scenario, so
 *    the same row keeps the same token everywhere it appears;
 *  - each seller's handle (made from a store name with a unique suffix) by
 *    `<handle:name>`;
 *  - the instants this scenario derives from "today" (`D±n`, UTC midnight of
 *    the UTC date the scenario started on, plus or minus n days) by `<D±n>`;
 *  - every other ISO instant (created_at, the meters' window starts) by
 *    `<instant>`.
 *
 * Days until an expiry are not replaced. The dates sent are UTC midnights a
 * whole number of days from the UTC date the scenario started on, and today's
 * code floors the milliseconds between that midnight and the request, which
 * gives the same count at any time of day (except at 00:00:00.000 UTC itself).
 *
 * Sellers are made without the auth routes (whose limiter allows 20 POSTs a
 * minute per spec run, two per seller): an auth identity from the auth
 * module, the real Mercur seller workflow, and a token signed with the
 * server's JWT secret, as `seller-auth.ts` falls back to.
 */

export type GoldenAnswer = {
  name: string
  method: "GET" | "POST" | "PATCH" | "DELETE"
  path: string
  status: number
  content_type: string | null
  body: string
}

type Api = {
  get: (path: string, config?: Record<string, unknown>) => Promise<unknown>
  post: (path: string, body: unknown, config?: Record<string, unknown>) => Promise<unknown>
  patch: (path: string, body: unknown, config?: Record<string, unknown>) => Promise<unknown>
  delete: (path: string, config?: Record<string, unknown>) => Promise<unknown>
}
type Container = { resolve: <T = any>(key: string) => T }
type RawResponse = { status: number; headers: Record<string, unknown>; data: unknown }

const ULID_ID = /\b(?:[a-z][a-z0-9]*_)?[0-9A-HJKMNP-TV-Z]{26}\b/g
const ISO_INSTANT = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z\b/g

/** The UTC date `offset` days from `start`, as `YYYY-MM-DD`. */
export function dayFrom(start: Date, offset: number): string {
  return new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), start.getUTCDate() + offset))
    .toISOString()
    .slice(0, 10)
}

export const RELATIVE_DAYS = [-3, 10, 60, 400] as const

/** Replaces what differs between runs in a raw body, keeping one id map across the scenario. */
export function makeNormaliser(start: Date) {
  const ids = new Map<string, string>()
  const days = new Map<string, string>()
  const handles = new Map<string, string>()
  for (const offset of RELATIVE_DAYS) {
    days.set(`${dayFrom(start, offset)}T00:00:00.000Z`, `<D${offset < 0 ? "" : "+"}${offset}>`)
  }
  const normalise = (raw: string): string =>
    [...handles].reduce((text, [handle, token]) => text.split(handle).join(token), raw)
      .replace(ULID_ID, (id) => {
        if (!ids.has(id)) ids.set(id, `<id:${ids.size + 1}>`)
        return ids.get(id)!
      })
      .replace(ISO_INSTANT, (instant) => days.get(instant) ?? "<instant>")
  return Object.assign(normalise, {
    handle: (handle: string, name: string) => {
      handles.set(handle, `<handle:${name}>`)
    },
  })
}

/** A seller with an active store and a seller token, made without the rate-limited auth routes. */
export async function goldenSeller(container: Container, storeName: string) {
  const auth = container.resolve(Modules.AUTH)
  const unique = `${Date.now().toString(36)}${randomUUID().slice(0, 8)}`
  const email = `cottage-golden+${unique}@example.com`
  const [identity] = await auth.createAuthIdentities([
    { provider_identities: [{ provider: "emailpass", entity_id: email }] },
  ])
  const { result } = await createSellerWorkflow.run({
    container: container as never,
    input: {
      auth_identity_id: identity.id,
      member: { name: "Golden Vendor", email },
      seller: { name: `${storeName} ${unique}` },
    } as never,
  })
  const seller = result as unknown as { id: string; handle: string }
  const [linked] = await auth.listAuthIdentities({ id: [identity.id] })
  const actorId = String((linked?.app_metadata as Record<string, unknown> | undefined)?.seller_id ?? "")
  if (!actorId) throw new Error("goldenSeller: the seller workflow linked no actor")
  const secret = process.env.JWT_SECRET
  if (!secret) throw new Error("goldenSeller: JWT_SECRET is not set in the test env")
  const bearer = jwt.sign(
    { actor_id: actorId, actor_type: "seller", auth_identity_id: identity.id, app_metadata: { seller_id: actorId } },
    secret,
    { expiresIn: "1h" }
  )
  await assignSellerPlan(container, seller.id, "internal")
  return { id: seller.id, handle: seller.handle, headers: { authorization: `Bearer ${bearer}` } }
}

/** A published product linked to `sellerId` through Mercur's seller–product link, in `salesChannelId`. */
export async function goldenProduct(container: Container, sellerId: string, title: string, salesChannelId: string) {
  const products = container.resolve(Modules.PRODUCT)
  const [product] = await products.createProducts([
    {
      title,
      status: "published",
      options: [{ title: "Size", values: ["One"] }],
      variants: [{ title: "One", options: { Size: "One" }, manage_inventory: false }],
    },
  ])
  const link = container.resolve(ContainerRegistrationKeys.LINK)
  await link.create({ [SELLER_MODULE]: { seller_id: sellerId }, [Modules.PRODUCT]: { product_id: product.id } })
  await link.create({
    [Modules.PRODUCT]: { product_id: product.id },
    [Modules.SALES_CHANNEL]: { sales_channel_id: salesChannelId },
  })
  return product as { id: string }
}

/** A publishable key on a fresh sales channel. */
export async function goldenStorefront(container: Container) {
  const channel = await container.resolve(Modules.SALES_CHANNEL).createSalesChannels({ name: `golden-${Date.now()}` })
  const [key] = await container
    .resolve(Modules.API_KEY)
    .createApiKeys([{ title: "golden", type: "publishable", created_by: "test" }])
  await container.resolve(ContainerRegistrationKeys.LINK).create({
    [Modules.API_KEY]: { publishable_key_id: key.id },
    [Modules.SALES_CHANNEL]: { sales_channel_id: channel.id },
  })
  return { channelId: channel.id as string, headers: { "x-publishable-api-key": key.token as string } }
}

/**
 * Runs the scenario and returns every answer, normalised. `compared` are the
 * answers that must be identical with the flag off; `todayOnly` are requests
 * whose answer Phase 6 changes on purpose whatever the flag says (each is
 * listed with the reason in the spec), recorded so the change is measured
 * against what they did before.
 */
export async function runFlagOffScenario(api: Api, container: Container) {
  const start = new Date()
  const normalise = makeNormaliser(start)
  const D = (offset: number) => dayFrom(start, offset)
  const compared: GoldenAnswer[] = []
  const todayOnly: GoldenAnswer[] = []

  const raw = { transformResponse: [(data: unknown) => data], responseType: "text" }
  const call = async (
    into: GoldenAnswer[],
    name: string,
    method: GoldenAnswer["method"],
    path: string,
    headers: Record<string, string>,
    body?: unknown
  ): Promise<RawResponse> => {
    const config = { ...raw, headers }
    const res = (await safe(
      method === "GET"
        ? api.get(path, config)
        : method === "DELETE"
          ? api.delete(path, config)
          : method === "POST"
            ? api.post(path, body, config)
            : api.patch(path, body, config)
    )) as RawResponse
    const text = typeof res.data === "string" ? res.data : JSON.stringify(res.data)
    into.push({
      name,
      method,
      path: normalise(path),
      status: res.status,
      content_type: (res.headers?.["content-type"] as string | undefined) ?? null,
      body: normalise(text),
    })
    return { ...res, data: text }
  }
  const json = (res: RawResponse) => JSON.parse(String(res.data)) as Record<string, any>

  const store = await goldenStorefront(container)
  const PROFILE = "/vendor/cottage-food/profile"
  const ONBOARDING = "/vendor/cottage-food/onboarding"
  const COMPLIANCE = "/vendor/cottage-food/compliance"
  const LABELS = "/vendor/cottage-food/labels"
  const disclosure = (handle: string) => `/store/cottage-food/producers/${handle}/disclosure`

  // ---- A seller with no profile yet; then the same seller with no state. ----
  const none = await goldenSeller(container, "Golden No State")
  normalise.handle(none.handle, "none")
  await call(compared, "none:profile before setup", "GET", PROFILE, none.headers)
  await call(compared, "none:onboarding before setup", "GET", ONBOARDING, none.headers)
  await call(compared, "none:compliance before setup", "GET", COMPLIANCE, none.headers)
  await call(compared, "none:labels before setup", "GET", LABELS, none.headers)
  await call(compared, "none:disclosure before setup", "GET", disclosure(none.handle), store.headers)
  await call(compared, "none:onboarding first save, empty body", "POST", ONBOARDING, none.headers, {})
  await call(compared, "none:onboarding after empty save", "GET", ONBOARDING, none.headers)
  await call(compared, "none:profile save", "POST", PROFILE, none.headers, {
    label_business_name: "Nobody's Bakery",
    label_disclosure_text: "Made in a home kitchen.",
    permit_number: "HK-1",
  })
  await call(compared, "none:compliance", "GET", COMPLIANCE, none.headers)
  const noneLabel = json(
    await call(compared, "none:label create, bare", "POST", LABELS, none.headers, { product_name: "Plain Loaf" })
  )
  await call(compared, "none:label detail", "GET", `${LABELS}/${noneLabel.label.id}`, none.headers)
  await call(compared, "none:disclosure", "GET", disclosure(none.handle), store.headers)

  // ---- South Carolina, typed as a name. ----
  const sc = await goldenSeller(container, "Golden Carolina")
  normalise.handle(sc.handle, "sc")
  await call(compared, "sc:onboarding first save", "POST", ONBOARDING, sc.headers, {
    operation_type: "BOTH",
    jurisdiction_label: "Charleston County, SC",
    state_code: "South Carolina",
    permit_number: "SC-HB-0042",
    permit_type_label: "Home-based food",
    label_disclosure_text: "Made in my home kitchen in Charleston.",
    label_business_name: "Lowcountry Pantry",
    label_address: "12 King St, Charleston SC",
    permit_expires_at: D(10),
    food_handler_cert_number: "FH-9",
    food_handler_expires_at: D(-3),
    annual_sales_cap_cents: 2_500_000,
    daily_meal_cap: 20,
    weekly_meal_cap: 60,
    allows_out_of_state: true,
    allows_shipping: true,
  })
  await call(compared, "sc:onboarding", "GET", ONBOARDING, sc.headers)
  await call(compared, "sc:profile update", "PATCH", PROFILE, sc.headers, {
    cap_period_start_month: 7,
    label_address: "14 King St, Charleston SC",
  })
  await call(compared, "sc:profile", "GET", PROFILE, sc.headers)
  await api.post("/vendor/cottage-food/sales", { amount_cents: 2_400_000, meal_count: 18 }, { headers: sc.headers })
  await call(compared, "sc:compliance", "GET", COMPLIANCE, sc.headers)
  const scLabel = json(
    await call(compared, "sc:label create", "POST", LABELS, sc.headers, {
      product_name: "Pecan Pralines",
      net_weight_text: "8 oz",
      ingredients: [{ name: "Sugar" }, { name: "Pecans", note: "toasted" }, "Butter", { name: "Cream" }],
      allergens: ["tree_nuts", "milk", "fish", "unicorn"],
      allergen_cross_contact_note: "Made in a kitchen that also handles peanuts.",
      allergen_details: { tree_nuts: ["pecans"] },
      registration_id_snapshot: "HBF-1",
    })
  )
  const own = await goldenProduct(container, sc.id, "Golden Pralines", store.channelId)
  const scOwned = json(
    await call(compared, "sc:label create, own product", "POST", LABELS, sc.headers, {
      product_name: "Benne Wafers",
      product_id: own.id,
      ingredients: ["Flour", "Sesame seeds"],
      allergens: ["wheat", "sesame"],
    })
  )
  await call(compared, "sc:labels", "GET", LABELS, sc.headers)
  await call(compared, "sc:label detail", "GET", `${LABELS}/${scLabel.label.id}`, sc.headers)
  await call(compared, "sc:label detail, own product", "GET", `${LABELS}/${scOwned.label.id}`, sc.headers)
  await call(compared, "sc:label review and refresh", "PATCH", `${LABELS}/${scLabel.label.id}`, sc.headers, {
    reviewed: true,
    net_weight_text: "  9 oz ",
    allergens: ["tree_nuts", "milk"],
    allergen_details: { tree_nuts: ["walnuts"] },
    refresh_profile_snapshot: true,
  })
  await call(compared, "sc:disclosure", "GET", disclosure(sc.handle), store.headers)
  await call(compared, "sc:profile, a timezone no zone reads as", "POST", PROFILE, sc.headers, { timezone: "Mars/Olympus" })
  await call(compared, "sc:compliance, a timezone no zone reads as", "GET", COMPLIANCE, sc.headers)

  // ---- Another state, opted out of the public disclosure. ----
  const ga = await goldenSeller(container, "Golden Georgia")
  normalise.handle(ga.handle, "ga")
  await call(compared, "ga:profile first save", "POST", PROFILE, ga.headers, {
    operation_type: "SHELF_STABLE",
    state_code: "GA",
    jurisdiction_label: "Fulton County",
    permit_number: "GA-77",
    permit_expires_at: D(60),
    label_business_name: "Peach Jar",
    label_disclosure_text: "This product was made in a home kitchen not inspected by the Georgia Department of Agriculture.",
    public_disclosure_opt_in: false,
    timezone: "America/New_York",
    registration_id: "GA-REG-1",
    label_identity: "registration_id",
    show_registration_id_publicly: true,
  })
  await call(compared, "ga:onboarding", "GET", ONBOARDING, ga.headers)
  await call(compared, "ga:compliance", "GET", COMPLIANCE, ga.headers)
  const gaLabel = json(
    await call(compared, "ga:label create", "POST", LABELS, ga.headers, {
      product_name: "Peach Preserves",
      net_weight_text: "12 oz",
      ingredients: [{ name: "Peaches" }, { name: "Sugar" }, { name: "Lemon juice" }],
      allergens: [],
    })
  )
  await call(compared, "ga:label detail", "GET", `${LABELS}/${gaLabel.label.id}`, ga.headers)
  await call(compared, "ga:disclosure, opted out", "GET", disclosure(ga.handle), store.headers)
  const gaProduct = await goldenProduct(container, ga.id, "Golden Peach Preserves", store.channelId)

  // ---- A state typed as text that does not read as one. ----
  const unparsed = await goldenSeller(container, "Golden Unparsed")
  normalise.handle(unparsed.handle, "unparsed")
  await call(compared, "unparsed:onboarding first save", "POST", ONBOARDING, unparsed.headers, {
    operation_type: "HOME_KITCHEN",
    state_code: "Lowcountry",
    jurisdiction_label: "Lowcountry",
    label_business_name: "Supper Club",
    label_address: "1 Marsh Rd",
    show_address_publicly: true,
    daily_meal_cap: 10,
    timezone: "America/Los_Angeles",
    food_handler_expires_at: D(400),
  })
  await call(compared, "unparsed:onboarding", "GET", ONBOARDING, unparsed.headers)
  await call(compared, "unparsed:compliance", "GET", COMPLIANCE, unparsed.headers)
  const unparsedLabel = json(
    await call(compared, "unparsed:label create", "POST", LABELS, unparsed.headers, {
      product_name: "Gumbo",
      ingredients: [{ name: "Okra" }, { name: "Shrimp" }],
      allergens: ["crustacean_shellfish", "wheat"],
    })
  )
  await call(compared, "unparsed:label clear fields", "PATCH", `${LABELS}/${unparsedLabel.label.id}`, unparsed.headers, {
    net_weight_text: null,
    allergen_cross_contact_note: "",
    product_name: "Seafood Gumbo",
    product_id: gaProduct.id,
  })
  await call(compared, "unparsed:disclosure", "GET", disclosure(unparsed.handle), store.headers)
  await call(compared, "unparsed:label delete", "DELETE", `${LABELS}/${unparsedLabel.label.id}`, unparsed.headers)
  await call(compared, "unparsed:labels after delete", "GET", LABELS, unparsed.headers)

  // ---- Requests Phase 6 answers differently whatever the flag says. Last, so nothing compared follows them. ----
  await call(todayOnly, "sc:profile, blank timezone", "POST", PROFILE, sc.headers, { timezone: "" })
  await call(todayOnly, "sc:profile after blank timezone", "GET", PROFILE, sc.headers)
  await call(todayOnly, "sc:label create, another store's product", "POST", LABELS, sc.headers, {
    product_name: "Borrowed Preserves",
    product_id: gaProduct.id,
  })
  await call(todayOnly, "sc:label create, no such product", "POST", LABELS, sc.headers, {
    product_name: "Ghost Jam",
    product_id: "prod_01JZZZZZZZZZZZZZZZZZZZZZZZ",
  })
  await call(todayOnly, "sc:label create, blank product id", "POST", LABELS, sc.headers, {
    product_name: "Blank Jam",
    product_id: "",
  })
  await call(todayOnly, "sc:label create, numeric product id", "POST", LABELS, sc.headers, {
    product_name: "Number Jam",
    product_id: 42,
  })
  await call(todayOnly, "sc:labels after the product cases", "GET", LABELS, sc.headers)
  await call(todayOnly, "store:disclosures route before it existed", "GET", `/store/cottage-food/disclosures?product_ids=${own.id}`, store.headers)

  return { compared, todayOnly, sellers: { none, sc, ga, unparsed }, products: { own, gaProduct }, store }
}
