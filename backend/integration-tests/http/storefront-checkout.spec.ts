import { randomUUID } from "crypto"
import fs from "fs"
import path from "path"
import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { createRegionsWorkflow, createShippingOptionsWorkflow } from "@medusajs/medusa/core-flows"
import { SELLER_MODULE } from "@mercurjs/b2c-core/modules/seller"
import {
  CART_NOTHING_TO_PAY,
  CART_NOTHING_TO_PAY_MESSAGE,
  CART_SELLER_INACTIVE,
  cartSellerInactiveMessage,
} from "../../src/api/middlewares/cart-completion-guards"
import {
  MANUAL_PAYMENT_CHECKOUT_ENV,
  MANUAL_PAYMENT_NOT_ALLOWED,
  MANUAL_PAYMENT_NOT_ALLOWED_MESSAGE,
  MANUAL_PAYMENT_SESSION_NOT_ALLOWED_MESSAGE,
} from "../../src/lib/manual-payment-provider"
import { FOOD_DISTRIBUTION_MODULE } from "../../src/modules/food-distribution"
import { trackSubscribers } from "./helpers/drain-subscribers"
import { allowManualPaymentCheckout } from "./helpers/manual-payment"
import { clearStalledWorkflows } from "./helpers/stalled-workflows"
import { createPublishableKeyToken } from "./_publishable-key"

jest.setTimeout(300 * 1000)

/**
 * The storefront's own checkout calls, in its order, through the real routes
 * on a database `medusa db:migrate`'s path built (Postgres; only Stripe's API
 * is stubbed, on the registered provider's client). Each case is one of the
 * blockers an MVP walk of that path found:
 *
 *  1. Every main checkout failed on a migrated database: Mercur 1.5.0's model
 *     writes NULL into its own `serial` `order_set.display_id`, so the card
 *     was authorized and then refused with 400 "Cannot set field 'display_id'
 *     of Order set to null". FBM's migration (`seller-extension`'s
 *     `Migration20261117OrderSetDisplayIdDefault`) installs the trigger that
 *     fills it; nothing here installs one, so every checkout below fails
 *     without the migration, and the first case reads the operator's check.
 *  2. Medusa's payment webhook refunded Mercur's orders: a
 *     `payment_intent.succeeded` (or `amount_capturable_updated`) after a
 *     two-seller checkout refunded the whole 32.00. The events are signed
 *     with the provider's webhook secret and posted to the real route.
 *  3. A cart with nothing to pay could never complete (Mercur's 500).
 *  4. Shipping tax was lost for every seller but the one picked last.
 *  5. The delivery step's eligibility check was refused to a guest.
 *  6. Any store client could place a paid, captured order for free on
 *     Medusa's manual payment provider, whatever the region lists; and with
 *     only the completion guard in the way, by opening the manual session
 *     between that guard's read and Mercur's (the race the review measured,
 *     replayed here deterministically). This spec does not set
 *     `FBM_ALLOW_MANUAL_PAYMENT_CHECKOUT`, so it runs as production does; the
 *     cases that need a manual session set the switch for themselves.
 *  7. A cart holding a line from a seller that is not active was answered
 *     500 by Mercur after the buyer's card hold, which nothing released.
 *
 * The storefront's field lists and its pay-button check are read out of its
 * source, so a change there is tested here.
 */

const CARD = "pp_stripe_stripe"
const MANUAL = "pp_system_default"
const DISPLAY_ID_TRIGGER = "fbm_order_set_display_id_default"
const OPERATOR_CHECK = `SELECT a.attnotnull AS display_id_not_null, t.tgname IS NOT NULL AS trigger_exists, t.tgenabled AS trigger_enabled FROM pg_attribute a LEFT JOIN pg_trigger t ON t.tgrelid = a.attrelid AND t.tgname = '${DISPLAY_ID_TRIGGER}' WHERE a.attrelid = 'order_set'::regclass AND a.attname = 'display_id'`

// What the storefront sends, read out of its source. In CI the whole repo is
// there and a missing file must fail, never pass by skipping.
const SF = path.resolve(__dirname, "../../../storefront/src/lib")
function storefrontFile(rel: string): string | null {
  const file = path.join(SF, rel)
  if (fs.existsSync(file)) return file
  if (process.env.CI) throw new Error(`storefront source not found at ${file}`)
  return null
}
const cartQueryFile = storefrontFile("data/cart-query.ts")
const cardChargeFile = storefrontFile("helpers/card-charge.ts")
const fulfillmentFile = storefrontFile("data/fulfillment.ts")
const CART_FIELDS: string | null = cartQueryFile ? jest.requireActual(cartQueryFile).CART_FIELDS : null
const cardChargeMatchesCartTotal: ((session: unknown, cart: unknown) => boolean) | null = cardChargeFile
  ? jest.requireActual(cardChargeFile).cardChargeMatchesCartTotal
  : null
const SHIPPING_FIELDS = fulfillmentFile
  ? /listCartShippingMethods[\s\S]*?fields:\s*"([^"]+)"/.exec(fs.readFileSync(fulfillmentFile, "utf8"))?.[1] ?? null
  : null
const withStorefront = CART_FIELDS && cardChargeMatchesCartTotal && SHIPPING_FIELDS ? it : it.skip

const ADDRESS = {
  first_name: "Ada",
  last_name: "Buyer",
  address_1: "1 Main St",
  address_2: "",
  company: "",
  postal_code: "30301",
  city: "Atlanta",
  country_code: "us",
  province: "",
  phone: "",
}

medusaIntegrationTestRunner({
  inApp: true,
  testSuite: ({ api, getContainer }) => {
    const container = () => getContainer() as any
    let n = 0
    const uid = () => `${Date.now().toString(36)}${(++n).toString(36)}`
    const num = (v: unknown) => Number(v)

    type Intent = Record<string, any>
    let intents: Intent[] = []
    let byId = new Map<string, Intent>()
    let stripe: Record<string, jest.SpyInstance> = {}
    let drainSubscribers: () => Promise<void> = async () => {}

    const provider = () => container().resolve(Modules.PAYMENT).paymentProviderService_.retrieveProvider(CARD)

    beforeEach(() => {
      drainSubscribers = trackSubscribers(container)
      const client = provider().stripe_
      const pis = client.paymentIntents
      intents = []
      byId = new Map()
      stripe = {
        create: jest.spyOn(pis, "create").mockImplementation(async (params: any) => {
          const id = `pi_test_${intents.length + 1}_${uid()}`
          const intent = { ...params, id, object: "payment_intent", status: "requires_payment_method", client_secret: `${id}_secret_x` }
          intents.push(intent)
          byId.set(id, intent)
          return intent
        }),
        update: jest.spyOn(pis, "update").mockImplementation(async (id: any, params: any) => {
          const next = { ...(byId.get(id) ?? {}), ...params, id }
          byId.set(id, next)
          return next
        }),
        retrieve: jest
          .spyOn(pis, "retrieve")
          .mockImplementation(async (id: any) => ({ ...(byId.get(id) ?? { id, status: "requires_payment_method" }) })),
        cancel: jest.spyOn(pis, "cancel").mockImplementation(async (id: any) => {
          const next = { ...(byId.get(id) ?? {}), id, status: "canceled" }
          byId.set(id, next)
          return next
        }),
        capture: jest.spyOn(pis, "capture").mockImplementation(async (id: any, params: any) => {
          const cur = byId.get(id) ?? {}
          const next = { ...cur, id, status: "succeeded", amount_received: params?.amount_to_capture ?? cur.amount }
          byId.set(id, next)
          return next
        }),
        customer: jest
          .spyOn(client.customers, "create")
          .mockImplementation(async (params: any) => ({ id: `cus_stripe_${uid()}`, object: "customer", ...params })),
        refund: jest
          .spyOn(client.refunds, "create")
          .mockImplementation(async (params: any) => ({ id: `re_test_${uid()}`, object: "refund", status: "succeeded", ...params })),
      }
      jest.spyOn(container().resolve(Modules.NOTIFICATION), "createNotifications").mockResolvedValue([] as never)
    })

    /** Before the runner's teardown: subscribers finished, no execution left unfinished (registered inside each describe). */
    async function settle() {
      await drainSubscribers()
      const stalled = await clearStalledWorkflows(container)
      jest.restoreAllMocks()
      if (stalled.length) throw new Error(`Workflow executions left unfinished: ${stalled.map((w: any) => `${w.workflow_id} (${w.state})`).join(", ")}`)
    }

    /** The buyer's browser: stripe.confirmCardPayment succeeded on a manual-capture intent. */
    const confirmCard = (intentId: string) => {
      byId.set(intentId, { ...(byId.get(intentId) ?? {}), id: intentId, status: "requires_capture" })
    }

    type Opts = { taxRate?: number; priceA?: number; priceB?: number; shipA?: number; shipB?: number; providers?: string[] }
    /**
     * Two sellers in one US region, each with a $10.00 crate (unless given)
     * and a flat shipping option (5.00 and 7.00). The region lists the card
     * and the manual provider unless `providers` says otherwise.
     */
    async function world(opts: Opts = {}) {
      const link = container().resolve(ContainerRegistrationKeys.LINK)
      const query = container().resolve(ContainerRegistrationKeys.QUERY)
      const fulfillment = container().resolve(Modules.FULFILLMENT)
      const { result: regions } = await createRegionsWorkflow(container()).run({
        input: { regions: [{ name: `United States ${uid()}`, currency_code: "usd", countries: ["us"], payment_providers: opts.providers ?? [CARD, MANUAL] }] },
      })
      const region = regions[0]
      if (opts.taxRate) {
        await container().resolve(Modules.TAX).createTaxRegions([
          { country_code: "us", provider_id: "tp_system", default_tax_rate: { rate: opts.taxRate, name: "Sales tax", code: "US-SALES" } },
        ])
      }
      const token = await createPublishableKeyToken(getContainer)
      const { data: keys } = await query.graph({ entity: "api_key", fields: ["id", "sales_channels.id"], filters: { token } })
      const salesChannelId: string = keys[0].sales_channels[0].id
      const [location] = await container().resolve(Modules.STOCK_LOCATION).createStockLocations([{ name: `Farm ${uid()}` }])
      await link.create({ [Modules.SALES_CHANNEL]: { sales_channel_id: salesChannelId }, [Modules.STOCK_LOCATION]: { stock_location_id: location.id } })
      await link.create({ [Modules.STOCK_LOCATION]: { stock_location_id: location.id }, [Modules.FULFILLMENT]: { fulfillment_provider_id: "manual_manual" } })
      const set = await fulfillment.createFulfillmentSets({
        name: `Ship ${uid()}`,
        type: "shipping",
        service_zones: [{ name: `US ${uid()}`, geo_zones: [{ type: "country", country_code: "us" }] }],
      })
      await link.create({ [Modules.STOCK_LOCATION]: { stock_location_id: location.id }, [Modules.FULFILLMENT]: { fulfillment_set_id: set.id } })
      const profile = await fulfillment.createShippingProfiles({ name: `Default ${uid()}`, type: "default" })

      const makeSeller = async () => {
        const id = uid()
        const created = await container().resolve(SELLER_MODULE).createSellers({ name: `Grower ${id}`, handle: `grower-${id}` })
        return (Array.isArray(created) ? created[0] : created) as { id: string }
      }
      const makeOption = async (sellerId: string, amount: number, name: string) => {
        const id = uid()
        const { result } = await createShippingOptionsWorkflow(container()).run({
          input: [
            {
              name: `${name} ${id}`,
              service_zone_id: set.service_zones[0].id,
              shipping_profile_id: profile.id,
              provider_id: "manual_manual",
              price_type: "flat",
              type: { label: "Standard", description: "Standard", code: `std-${id}` },
              prices: [{ currency_code: "usd", amount }],
              rules: [],
            } as any,
          ],
        })
        await link.create({ [SELLER_MODULE]: { seller_id: sellerId }, [Modules.FULFILLMENT]: { shipping_option_id: result[0].id } })
        return result[0] as { id: string }
      }
      const makeProduct = async (sellerId: string, price: number) => {
        const id = uid()
        const [product] = await container().resolve(Modules.PRODUCT).createProducts([
          {
            title: `Tomatoes ${id}`,
            handle: `tomatoes-${id}`,
            status: "published",
            options: [{ title: "Size", values: ["Crate"] }],
            variants: [{ title: "Crate", manage_inventory: false, options: { Size: "Crate" } }],
          },
        ])
        await link.create({ [SELLER_MODULE]: { seller_id: sellerId }, [Modules.PRODUCT]: { product_id: product.id } })
        await link.create({ [Modules.PRODUCT]: { product_id: product.id }, [Modules.SALES_CHANNEL]: { sales_channel_id: salesChannelId } })
        await link.create({ [Modules.PRODUCT]: { product_id: product.id }, [Modules.FULFILLMENT]: { shipping_profile_id: profile.id } })
        const [priceSet] = await container().resolve(Modules.PRICING).createPriceSets([{ prices: [{ amount: price, currency_code: "usd" }] }])
        await link.create({ [Modules.PRODUCT]: { variant_id: product.variants[0].id }, [Modules.PRICING]: { price_set_id: priceSet.id } })
        return product as { id: string; variants: Array<{ id: string }> }
      }
      const sellerA = await makeSeller()
      const sellerB = await makeSeller()
      const productA = await makeProduct(sellerA.id, opts.priceA ?? 10)
      const productB = await makeProduct(sellerB.id, opts.priceB ?? 10)
      const optionA = await makeOption(sellerA.id, opts.shipA ?? 5, "A ship")
      const optionB = await makeOption(sellerB.id, opts.shipB ?? 7, "B ship")
      return { token, region, sellerA, sellerB, productA, productB, optionA, optionB }
    }
    type World = Awaited<ReturnType<typeof world>>

    const answer = (p: Promise<any>) =>
      p
        .then((r: any) => ({ status: r.status as number | string, data: r.data }))
        .catch((e: any) => (e.response ? { status: e.response.status as number, data: e.response.data } : { status: `no response: ${e?.message}`, data: null }))
    const keyed = (w: World) => ({ headers: { "x-publishable-api-key": w.token } })
    async function ok(label: string, p: Promise<any>) {
      const r = await answer(p)
      if (r.status !== 200) throw new Error(`${label}: expected 200, got ${r.status}: ${JSON.stringify(r.data)}`)
      return r.data
    }

    /**
     * The storefront's own calls (storefront/src/lib/data/cart.ts,
     * fulfillment.ts, payment.ts) up to the "Place order" click, in its order.
     */
    async function shop(w: World, opts: { lines: Array<"A" | "B">; ship: Array<"A" | "B">; provider?: string }) {
      const h = keyed(w)
      const cartId = (await ok("POST /store/carts", api.post(`/store/carts`, { region_id: w.region.id }, h))).cart.id as string
      const read = async () =>
        (await ok("GET cart (storefront fields)", api.get(`/store/carts/${cartId}?fields=${encodeURIComponent(CART_FIELDS as string)}`, h))).cart
      for (const l of opts.lines) {
        const p = l === "A" ? w.productA : w.productB
        await ok(`POST line-items ${l}`, api.post(`/store/carts/${cartId}/line-items`, { variant_id: p.variants[0].id, quantity: 1 }, h))
      }
      await ok(
        "POST /store/carts/:id (addresses)",
        api.post(`/store/carts/${cartId}`, { shipping_address: ADDRESS, billing_address: ADDRESS, email: "buyer@example.com" }, h)
      )
      await ok(
        "GET /store/shipping-options",
        api.get(`/store/shipping-options?cart_id=${cartId}&fields=${encodeURIComponent(SHIPPING_FIELDS as string)}`, h)
      )
      const picks: any[] = []
      for (const s of opts.ship) {
        const option = s === "A" ? w.optionA : w.optionB
        picks.push(await ok(`POST shipping-methods ${s}`, api.post(`/store/carts/${cartId}/shipping-methods`, { option_id: option.id }, h)))
      }
      const provider = opts.provider ?? CARD
      if (provider !== "none") {
        let collectionId = (await read()).payment_collection?.id
        if (!collectionId) {
          collectionId = (await ok("POST /store/payment-collections", api.post(`/store/payment-collections`, { cart_id: cartId }, h))).payment_collection.id
        }
        await ok("POST payment-sessions", api.post(`/store/payment-collections/${collectionId}/payment-sessions`, { provider_id: provider }, h))
      }
      const cart = await read()
      const session = cart.payment_collection?.payment_sessions?.find((s: any) => s.status === "pending")
      return { cartId, cart, session, picks, h }
    }

    const placeOrder = (cartId: string, h: ReturnType<typeof keyed>) => answer(api.post(`/store/carts/${cartId}/complete`, {}, h))

    async function ordersOfSet(orderSetId: string) {
      const query = container().resolve(ContainerRegistrationKeys.QUERY)
      const { data } = await query.graph({
        entity: "order_set",
        fields: ["id", "display_id", "payment_collection_id", "orders.id"],
        filters: { id: orderSetId },
      })
      const ids = (data[0]?.orders ?? []).map((o: any) => o.id)
      const { data: orders } = await query.graph({
        entity: "order",
        fields: ["id", "total", "item_total", "shipping_total", "tax_total", "shipping_tax_total", "seller.id"],
        filters: { id: ids },
      })
      return { set: data[0], orders }
    }

    async function paymentsOfCollection(collectionId: string) {
      const rows = await container().resolve(Modules.PAYMENT).listPayments({ payment_collection_id: collectionId }, { relations: ["captures", "refunds"] })
      const sum = (r: Array<{ amount: unknown }> = []) => r.reduce((t, x) => t + Number(x.amount), 0)
      return rows.map((p: any) => ({ amount: num(p.amount), captured: sum(p.captures), refunded: sum(p.refunds), canceled: !!p.canceled_at }))
    }

    async function orderSetsOfCart(cartId: string) {
      const { data } = await container().resolve(ContainerRegistrationKeys.QUERY).graph({ entity: "order_set", fields: ["id"], filters: { cart_id: cartId } })
      return data
    }

    describe("1. the database the migrations built: FBM's order_set.display_id trigger, and no fixture", () => {
      afterEach(settle)

      it("order_set.display_id is Mercur's NOT NULL serial, FBM's migration ran, and its trigger is the only one on the table (the operator's check)", async () => {
        const pg = container().resolve(ContainerRegistrationKeys.PG_CONNECTION)
        const { rows } = await pg.raw(OPERATOR_CHECK)
        expect(rows).toEqual([{ display_id_not_null: true, trigger_exists: true, trigger_enabled: "O" }])
        const { rows: ran } = await pg.raw(`SELECT name FROM mikro_orm_migrations WHERE name LIKE ?`, ["%OrderSetDisplayIdDefault"])
        expect(ran.map((r: any) => r.name)).toEqual(["Migration20261117OrderSetDisplayIdDefault"])
        const { rows: triggers } = await pg.raw(`SELECT tgname FROM pg_trigger WHERE tgrelid = 'order_set'::regclass AND NOT tgisinternal ORDER BY tgname`)
        expect(triggers.map((t: any) => t.tgname)).toEqual([DISPLAY_ID_TRIGGER])
      })

      it("the trigger fills a NULL from the column's own sequence and leaves a named value alone", async () => {
        const pg = container().resolve(ContainerRegistrationKeys.PG_CONNECTION)
        const insert = (displayId: number | null) =>
          pg.raw(
            `INSERT INTO order_set (id, display_id, cart_id, payment_collection_id, sales_channel_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, now(), now()) RETURNING display_id`,
            [`ordset_test_${uid()}`, displayId, `cart_test_${uid()}`, `pay_col_test_${uid()}`, `sc_test_${uid()}`]
          )
        const first = (await insert(null)).rows[0].display_id
        const second = (await insert(null)).rows[0].display_id
        expect(typeof first).toBe("number")
        expect(second).toBe(first + 1)
        expect((await insert(900001)).rows[0].display_id).toBe(900001)
      })
    })

    describe("4. tax on every seller's shipping, and the card charged what is shown", () => {
      afterEach(settle)

      withStorefront("two sellers at 10%: both shipping methods taxed, the cart, the card session, the orders and the capture all 35.20", async () => {
        const w = await world({ taxRate: 10 })
        const { cartId, cart, session, picks, h } = await shop(w, { lines: ["A", "B"], ship: ["A", "B"] })

        // Items 20.00, shipping 5.00 + 7.00, tax 2.00 + 0.50 + 0.70.
        expect({ item_subtotal: num(cart.item_subtotal), shipping_subtotal: num(cart.shipping_subtotal), tax_total: num(cart.tax_total), total: num(cart.total) }).toEqual({
          item_subtotal: 20,
          shipping_subtotal: 12,
          tax_total: 3.2,
          total: 35.2,
        })
        const { data: taxed } = await container().resolve(ContainerRegistrationKeys.QUERY).graph({
          entity: "cart",
          fields: ["shipping_methods.amount", "shipping_methods.tax_lines.rate"],
          filters: { id: cartId },
        })
        expect(
          taxed[0].shipping_methods.map((m: any) => ({ amount: num(m.amount), rates: (m.tax_lines ?? []).map((t: any) => num(t.rate)) })).sort((a: any, b: any) => a.amount - b.amount)
        ).toEqual([
          { amount: 5, rates: [10] },
          { amount: 7, rates: [10] },
        ])
        // The answer to the second pick already says so: read again after the tax.
        expect(num(picks[1].cart.total)).toBe(35.2)

        // The card session and its intent are for what the page shows, and the storefront's own pay-button check agrees.
        expect(num(session.amount)).toBe(35.2)
        expect(intents.map((i) => i.amount)).toEqual([3520])
        expect((cardChargeMatchesCartTotal as (s: unknown, c: unknown) => boolean)(session, cart)).toBe(true)

        confirmCard(session.data.id)
        const res = await placeOrder(cartId, h)
        await drainSubscribers()
        expect(res.status).toBe(200)

        const { set, orders } = await ordersOfSet(res.data.order_set.id)
        expect(typeof set.display_id).toBe("number")
        const bySeller = Object.fromEntries(
          orders.map((o: any) => [o.seller?.id === w.sellerA.id ? "A" : "B", { total: num(o.total), shipping_total: num(o.shipping_total), tax_total: num(o.tax_total) }])
        )
        expect(bySeller).toEqual({
          A: { total: 16.5, shipping_total: 5.5, tax_total: 1.5 },
          B: { total: 18.7, shipping_total: 7.7, tax_total: 1.7 },
        })
        expect(await paymentsOfCollection(set.payment_collection_id)).toEqual([{ amount: 35.2, captured: 35.2, refunded: 0, canceled: false }])
        expect(stripe.capture).toHaveBeenCalledTimes(1)
      })
    })

    describe("2. Medusa's payment webhook after the storefront's checkout", () => {
      let webhookSecret = ""
      let savedOptions: unknown
      let busEmit: jest.SpyInstance
      let handlerReads: jest.SpyInstance

      beforeEach(() => {
        // The provider verifies each event against its own webhook secret; give it one for this test.
        webhookSecret = `whsec_${randomUUID().replace(/-/g, "")}`
        savedOptions = provider().options_
        provider().options_ = { ...(provider().options_ ?? {}), webhookSecret }
        busEmit = jest.spyOn(container().resolve(Modules.EVENT_BUS), "emit")
        // The first thing Medusa's payment-webhook-handler does with an event.
        handlerReads = jest.spyOn(container().resolve(Modules.PAYMENT), "getWebhookActionAndData")
      })
      afterEach(async () => {
        provider().options_ = savedOptions
        await settle()
      })

      /** Every `payment.webhook_received` Medusa's route emitted. */
      const webhookEmits = (): any[] =>
        busEmit.mock.calls.flatMap(([events]) => (Array.isArray(events) ? events : [events])).filter((e: any) => e?.name === "payment.webhook_received")

      /** A Stripe event for the session's intent, as Stripe would send it. */
      function stripeEvent(type: string, session: any) {
        const amount = Math.round(num(session.amount) * 100)
        const status: Record<string, string> = {
          "payment_intent.created": "requires_payment_method",
          "payment_intent.processing": "processing",
          "payment_intent.amount_capturable_updated": "requires_capture",
          "payment_intent.succeeded": "succeeded",
          "payment_intent.payment_failed": "requires_payment_method",
        }
        return JSON.stringify({
          id: `evt_${uid()}`,
          object: "event",
          api_version: "2024-06-20",
          created: Math.floor(Date.now() / 1000),
          livemode: false,
          type,
          data: {
            object: {
              id: session.data.id,
              object: "payment_intent",
              currency: "usd",
              amount,
              amount_capturable: type === "payment_intent.amount_capturable_updated" ? amount : 0,
              amount_received: type === "payment_intent.succeeded" ? amount : 0,
              status: status[type],
              metadata: { session_id: session.id },
            },
          },
        })
      }

      /** Posted to Medusa's route as Stripe posts it: the exact bytes, signed with the provider's secret. */
      async function postToWebhook(payload: string) {
        const signature = provider().stripe_.webhooks.generateTestHeaderString({ payload, secret: webhookSecret })
        const res = await answer(
          api.post(`/hooks/payment/stripe_stripe`, payload, {
            headers: { "content-type": "application/json", "stripe-signature": signature },
            transformRequest: [(data: unknown) => data],
          })
        )
        return { ...res, signature }
      }

      /**
       * Medusa delays each webhook event by 5 seconds before its handler
       * runs. When the route emitted one, wait for the handler to have read
       * it and for every subscriber it set off to finish; when it emitted
       * none, nothing can be pending.
       */
      async function settleWebhook() {
        const emitted = webhookEmits().length
        if (!emitted) return
        const deadline = Date.now() + 60_000
        while (handlerReads.mock.calls.length < emitted) {
          if (Date.now() > deadline) throw new Error("Medusa's webhook handler never read the event")
          await new Promise((r) => setTimeout(r, 200))
        }
        await drainSubscribers()
      }

      /** The storefront's two-seller card checkout at 32.00, captured by Mercur. */
      async function checkout() {
        const w = await world()
        const { cartId, session, h } = await shop(w, { lines: ["A", "B"], ship: ["A", "B"] })
        confirmCard(session.data.id)
        const res = await placeOrder(cartId, h)
        await drainSubscribers()
        expect(res.status).toBe(200)
        const collectionId = (await ordersOfSet(res.data.order_set.id)).set.payment_collection_id as string
        expect(await paymentsOfCollection(collectionId)).toEqual([{ amount: 32, captured: 32, refunded: 0, canceled: false }])
        return { session, collectionId, orderSetId: res.data.order_set.id as string }
      }

      // Written out, not read from the filter's own list: a type dropped from
      // that list must fail its case here (the refund), not take the case
      // away with it.
      withStorefront.each([
        ["payment_intent.created"],
        ["payment_intent.processing"],
        ["payment_intent.amount_capturable_updated"],
        ["payment_intent.succeeded"],
      ])(
        "%s, signed, is acknowledged with 200 and never handled: the payment stays captured and unrefunded, one order set, no other order",
        async (type: string) => {
          const { session, collectionId, orderSetId } = await checkout()
          const res = await postToWebhook(stripeEvent(type, session))
          expect(res.status).toBe(200)
          await settleWebhook()

          // What the handler did to Mercur's orders before: the whole 32.00 refunded.
          expect(await paymentsOfCollection(collectionId)).toEqual([{ amount: 32, captured: 32, refunded: 0, canceled: false }])
          expect(stripe.refund).not.toHaveBeenCalled()
          const { data: orders } = await container().resolve(ContainerRegistrationKeys.QUERY).graph({ entity: "order", fields: ["id", "order_set.id"] })
          expect(orders.map((o: any) => o.order_set?.id)).toEqual([orderSetId, orderSetId])
          // And why: Medusa's route never emitted it, so its handler never saw it.
          expect(webhookEmits()).toEqual([])
          expect(handlerReads).not.toHaveBeenCalled()
        }
      )

      withStorefront("payment_intent.payment_failed still reaches Medusa's handler, with the raw bytes its signature verifies against", async () => {
        const { session, collectionId } = await checkout()
        const payload = stripeEvent("payment_intent.payment_failed", session)
        const res = await postToWebhook(payload)
        expect(res.status).toBe(200)

        const emitted = webhookEmits()
        expect(emitted).toHaveLength(1)
        expect(emitted[0].data.provider).toBe("stripe_stripe")
        expect(Buffer.isBuffer(emitted[0].data.payload.rawData)).toBe(true)
        expect((emitted[0].data.payload.rawData as Buffer).equals(Buffer.from(payload))).toBe(true)
        expect(emitted[0].data.payload.headers["stripe-signature"]).toBe(res.signature)

        await settleWebhook()
        expect(handlerReads).toHaveBeenCalledTimes(1)
        // The provider verified the signature over those bytes and read the event.
        await expect(handlerReads.mock.results[0].value).resolves.toEqual({
          action: "failed",
          data: { session_id: session.id, amount: 32 },
        })
        // Medusa skips a failed payment, as it always has.
        expect(await paymentsOfCollection(collectionId)).toEqual([{ amount: 32, captured: 32, refunded: 0, canceled: false }])
        expect(stripe.refund).not.toHaveBeenCalled()
      })
    })

    describe("3. a cart with nothing to pay", () => {
      afterEach(settle)

      withStorefront.each([
        ["the manual provider's session", MANUAL],
        ["a card session", CARD],
        ["no payment session at all", "none"],
      ])("%s: refused 409 cart_nothing_to_pay before Mercur runs, and nothing is written", async (_label: string, provider: string) => {
        const w = await world({ priceA: 0, shipA: 0 })
        // A manual session opens only while the switch is on (section 6); the
        // completion below runs with it off, as production does.
        const refuseAgain = provider === MANUAL ? allowManualPaymentCheckout() : () => {}
        let shopped: Awaited<ReturnType<typeof shop>>
        try {
          shopped = await shop(w, { lines: ["A"], ship: ["A"], provider })
        } finally {
          refuseAgain()
        }
        const { cartId, cart, session, h } = shopped
        expect(num(cart.total)).toBe(0)
        expect(session?.provider_id ?? "none").toBe(provider)
        if (provider === CARD) confirmCard(session.data.id)
        const authorizeCalls = stripe.retrieve.mock.calls.length

        const res = await placeOrder(cartId, h)
        await drainSubscribers()
        expect(res).toEqual({ status: 409, data: { code: CART_NOTHING_TO_PAY, type: CART_NOTHING_TO_PAY, message: CART_NOTHING_TO_PAY_MESSAGE } })
        expect(await orderSetsOfCart(cartId)).toEqual([])
        expect((await container().resolve(Modules.CART).retrieveCart(cartId)).completed_at ?? null).toBeNull()
        // Nothing was authorized: Stripe was not asked about the intent again.
        expect(stripe.retrieve.mock.calls.length).toBe(authorizeCalls)
      })
    })

    describe("5. the delivery step's eligibility check", () => {
      afterEach(settle)

      it("answers 200 with the publishable key and no login, and writes nothing; the zone writes beside it still need a login", async () => {
        const token = await createPublishableKeyToken(getContainer)
        const h = { headers: { "x-publishable-api-key": token } }
        const zones = container().resolve(FOOD_DISTRIBUTION_MODULE)
        const zone = await zones.createDeliveryZones({
          name: `Atlanta ${uid()}`,
          code: `atl-${uid()}`,
          boundary: { type: "Polygon", coordinates: [[[-85, 33], [-84, 33], [-84, 34.5], [-85, 34.5], [-85, 33]]] },
          center_latitude: 33.75,
          center_longitude: -84.39,
          active: true,
        })
        const before = await zones.retrieveDeliveryZone(zone.id)
        const body = { latitude: 33.75, longitude: -84.39 }

        // What the browser sends once the storefront adds the key.
        const check = await answer(api.post(`/store/delivery-zones/check`, body, h))
        expect(check.status).toBe(200)
        expect(check.data).toMatchObject({ available: true, zone: { id: zone.id } })

        // Medusa's own gate on /store stays: no key, no answer.
        expect((await answer(api.post(`/store/delivery-zones/check`, body))).status).toBe(400)
        // The writes under the same prefix are still the community-write gate's.
        expect((await answer(api.post(`/store/delivery-zones`, { name: "Elsewhere", code: `x-${uid()}` }, h))).status).toBe(401)
        expect((await answer(api.put(`/store/delivery-zones/${zone.id}`, { base_delivery_fee: 0 }, h))).status).toBe(401)
        expect((await answer(api.delete(`/store/delivery-zones/${zone.id}`, h))).status).toBe(401)

        expect(await zones.retrieveDeliveryZone(zone.id)).toEqual(before)
        expect(await zones.listDeliveryZones({})).toHaveLength(1)
      })
    })

    describe("6. Medusa's manual payment provider at the main checkout", () => {
      afterEach(settle)

      const sessionsOf = async (collectionId: string) =>
        (await container().resolve(Modules.PAYMENT).listPaymentSessions({ payment_collection_id: collectionId })).map((s: any) => [s.provider_id, s.status])

      /** What a refused cart is left with: no order set, not completed, these sessions, no payment. */
      async function expectNothingPlaced(cartId: string, collectionId: string, sessions: Array<[string, string]>) {
        expect(await orderSetsOfCart(cartId)).toEqual([])
        expect((await container().resolve(Modules.CART).retrieveCart(cartId)).completed_at ?? null).toBeNull()
        expect(await sessionsOf(collectionId)).toEqual(sessions)
        expect(await paymentsOfCollection(collectionId)).toEqual([])
      }

      /** Open the manual session as a client can only while the switch is on: a session from before the session check, or a dev stack's. */
      async function shopOnManualWhileAllowed(w: World) {
        const refuseAgain = allowManualPaymentCheckout()
        try {
          return await shop(w, { lines: ["A"], ship: ["A"], provider: MANUAL })
        } finally {
          refuseAgain()
        }
      }

      withStorefront("a store client cannot open a session on it: 400 manual_payment_not_allowed and nothing opened, though a region that lists only the card did not stop it", async () => {
        expect(process.env[MANUAL_PAYMENT_CHECKOUT_ENV]).toBeUndefined()
        const w = await world({ providers: [CARD] })
        const h = keyed(w)
        const offered = (await ok("GET /store/payment-providers", api.get(`/store/payment-providers?region_id=${w.region.id}`, h))).payment_providers
        expect(offered.map((p: any) => p.id)).toEqual([CARD])
        const { cartId, cart } = await shop(w, { lines: ["A"], ship: ["A"], provider: CARD })
        const collectionId = cart.payment_collection.id as string
        expect(await sessionsOf(collectionId)).toEqual([[CARD, "pending"]])

        // What a script sends: the storefront's own call, with the manual provider.
        const res = await answer(api.post(`/store/payment-collections/${collectionId}/payment-sessions`, { provider_id: MANUAL }, h))
        expect(res).toEqual({ status: 400, data: { code: MANUAL_PAYMENT_NOT_ALLOWED, type: "not_allowed", message: MANUAL_PAYMENT_SESSION_NOT_ALLOWED_MESSAGE } })
        // Refused before Medusa's route ran: the card session is still the only one (opening another would have deleted it).
        expect(await sessionsOf(collectionId)).toEqual([[CARD, "pending"]])
        await expectNothingPlaced(cartId, collectionId, [[CARD, "pending"]])

        // The region's list is not what stops it: with the switch on, the same call opens a manual session in this card-only region.
        const refuseAgain = allowManualPaymentCheckout()
        try {
          await ok("POST payment-sessions (manual, switch on)", api.post(`/store/payment-collections/${collectionId}/payment-sessions`, { provider_id: MANUAL }, h))
        } finally {
          refuseAgain()
        }
        expect(await sessionsOf(collectionId)).toEqual([[MANUAL, "pending"]])
      })

      withStorefront("the race the review measured, replayed: a manual session asked for between the guard's read and Mercur's own cart read is refused, so no order is placed on a session nobody paid", async () => {
        const w = await world()
        const { cartId, cart, session, h } = await shop(w, { lines: ["A"], ship: ["A"], provider: CARD })
        expect(session.provider_id).toBe(CARD)
        const collectionId = cart.payment_collection.id as string
        // The buyer never confirms the card. The swap is sent from inside Mercur's first cart read (its
        // completeCartFields, the only read that asks for raw_original_shipping_total), when every FBM
        // middleware on the route has read the cart already: the window the review hit 13 times in 40.
        type Tracer = (fn: () => Promise<unknown>, opts: any) => Promise<unknown>
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { Query } = require("@medusajs/framework/modules-sdk") as { Query: { traceRemoteQuery?: Tracer; traceGraphQuery?: Tracer } }
        const savedRemote = Query.traceRemoteQuery
        const savedGraph = Query.traceGraphQuery
        const seen: string[] = []
        let swap: Awaited<ReturnType<typeof answer>> | null = null
        Query.traceGraphQuery = async (fn, opts) => {
          if (opts?.entity === "cart" && Array.isArray(opts?.fields) && opts.fields.includes("payment_collection.payment_sessions.provider_id")) seen.push("guard read")
          return fn()
        }
        Query.traceRemoteQuery = async (fn, opts) => {
          if (!swap && opts?.entryPoint === "cart" && Array.isArray(opts?.fields) && opts.fields.includes("raw_original_shipping_total")) {
            seen.push("mercur cart read")
            swap = await answer(api.post(`/store/payment-collections/${collectionId}/payment-sessions`, { provider_id: MANUAL }, h))
          }
          return fn()
        }
        let res: Awaited<ReturnType<typeof answer>>
        try {
          res = await placeOrder(cartId, h)
          await drainSubscribers()
        } finally {
          Query.traceRemoteQuery = savedRemote
          Query.traceGraphQuery = savedGraph
        }

        // The swap really landed in the window: after the guard's read, inside Mercur's.
        expect(seen.slice(0, 2)).toEqual(["guard read", "mercur cart read"])
        // The outcome first, so that whatever lets a swap through fails here on what the review measured
        // (200, 15.00 captured on pp_system_default): no order, no payment on the manual provider, nothing captured.
        const payments = await container().resolve(Modules.PAYMENT).listPayments({ payment_collection_id: collectionId }, { relations: ["captures"] })
        expect(payments.map((p: any) => [p.provider_id, num(p.amount), (p.captures ?? []).length]).filter(([provider]: any) => provider === MANUAL)).toEqual([])
        expect(res!.status).not.toBe(200)
        expect(await orderSetsOfCart(cartId)).toEqual([])
        expect(payments.flatMap((p: any) => p.captures ?? [])).toEqual([])
        expect((await sessionsOf(collectionId)).filter(([provider]) => provider === MANUAL)).toEqual([])
        expect(stripe.capture).not.toHaveBeenCalled()
        // And why: the session was refused when it was asked for, so Mercur authorized the card session the
        // guard saw, which the buyer never confirmed.
        expect(swap).toEqual({ status: 400, data: { code: MANUAL_PAYMENT_NOT_ALLOWED, type: "not_allowed", message: MANUAL_PAYMENT_SESSION_NOT_ALLOWED_MESSAGE } })
      })

      withStorefront("a manual session opened while the switch was on is still refused at completion (the backstop): 400 before Mercur authorizes anything, and the card then completes", async () => {
        const w = await world()
        const { cartId, cart, session, h } = await shopOnManualWhileAllowed(w)
        expect(process.env[MANUAL_PAYMENT_CHECKOUT_ENV]).toBeUndefined()
        expect(num(cart.total)).toBe(15)
        expect({ provider: session.provider_id, amount: num(session.amount), status: session.status }).toEqual({ provider: MANUAL, amount: 15, status: "pending" })

        const res = await placeOrder(cartId, h)
        await drainSubscribers()
        expect(res).toEqual({ status: 400, data: { code: MANUAL_PAYMENT_NOT_ALLOWED, type: "not_allowed", message: MANUAL_PAYMENT_NOT_ALLOWED_MESSAGE } })
        await expectNothingPlaced(cartId, cart.payment_collection.id, [[MANUAL, "pending"]])

        // The buyer's next step works: choosing the card replaces the session, and that cart completes.
        await ok("POST payment-sessions (card)", api.post(`/store/payment-collections/${cart.payment_collection.id}/payment-sessions`, { provider_id: CARD }, h))
        const paying = (await ok("GET cart", api.get(`/store/carts/${cartId}?fields=${encodeURIComponent(CART_FIELDS as string)}`, h))).cart
        const cardSession = paying.payment_collection.payment_sessions.find((s: any) => s.status === "pending")
        expect(cardSession.provider_id).toBe(CARD)
        confirmCard(cardSession.data.id)
        const placed = await placeOrder(cartId, h)
        await drainSubscribers()
        expect(placed.status).toBe(200)
        expect(await paymentsOfCollection(cart.payment_collection.id)).toEqual([{ amount: 15, captured: 15, refunded: 0, canceled: false }])
        expect(stripe.capture).toHaveBeenCalledTimes(1)
      })

      withStorefront("what the refusal stops: with FBM_ALLOW_MANUAL_PAYMENT_CHECKOUT=1 the same calls place an order recorded as paid and captured, and no card is ever asked", async () => {
        const refuseAgain = allowManualPaymentCheckout()
        try {
          const w = await world()
          const { cartId, cart, h } = await shop(w, { lines: ["A"], ship: ["A"], provider: MANUAL })
          const res = await placeOrder(cartId, h)
          await drainSubscribers()
          expect(res.status).toBe(200)
          expect(await paymentsOfCollection(cart.payment_collection.id)).toEqual([{ amount: 15, captured: 15, refunded: 0, canceled: false }])
          for (const call of Object.values(stripe)) expect(call).not.toHaveBeenCalled()
        } finally {
          refuseAgain()
        }
      })
    })

    describe("7. a cart holding a line from a seller that is not active (SD-149 (6))", () => {
      afterEach(settle)

      withStorefront("refused 409 cart_seller_inactive after the card hold, which is released (Stripe's cancel, the session gone); a retry is refused the same way; without the line the next attempt places the order", async () => {
        const w = await world()
        const { cartId, cart, session, h } = await shop(w, { lines: ["A", "B"], ship: ["A", "B"] })
        const collectionId = cart.payment_collection.id as string
        expect(num(cart.total)).toBe(32)
        // The buyer's card is confirmed (the hold), then seller A stops trading before "Place order" lands.
        confirmCard(session.data.id)
        await container().resolve(SELLER_MODULE).updateSellers({ id: w.sellerA.id, store_status: "INACTIVE" })
        const lineA = (await container().resolve(Modules.CART).retrieveCart(cartId, { relations: ["items"] })).items.find(
          (item: any) => item.product_id === w.productA.id
        )

        const res = await placeOrder(cartId, h)
        await drainSubscribers()
        expect(res).toEqual({
          status: 409,
          data: {
            code: CART_SELLER_INACTIVE,
            type: CART_SELLER_INACTIVE,
            message: cartSellerInactiveMessage([{ id: lineA.id, title: lineA.product_title }]),
            line_item_ids: [lineA.id],
          },
        })
        expect(res.data.message).toContain(`"${lineA.product_title}"`)
        // The hold is released: the intent cancelled at Stripe, and its session gone from the cart.
        expect(stripe.cancel.mock.calls.map(([id]) => id)).toEqual([session.data.id])
        expect(byId.get(session.data.id)?.status).toBe("canceled")
        expect(await container().resolve(Modules.PAYMENT).listPaymentSessions({ payment_collection_id: collectionId })).toEqual([])
        expect(await orderSetsOfCart(cartId)).toEqual([])
        expect((await container().resolve(Modules.CART).retrieveCart(cartId)).completed_at ?? null).toBeNull()
        expect(await paymentsOfCollection(collectionId)).toEqual([])

        // A retry gets the same answer and has nothing more to cancel.
        const again = await placeOrder(cartId, h)
        await drainSubscribers()
        expect(again.status).toBe(409)
        expect(again.data.code).toBe(CART_SELLER_INACTIVE)
        expect(stripe.cancel).toHaveBeenCalledTimes(1)

        // What the message asks: the line removed (Mercur's route, which takes A's delivery with it), a new card session, the order placed.
        await ok("DELETE line-item A", api.delete(`/store/carts/${cartId}/line-items/${lineA.id}`, h))
        await ok("POST payment-sessions (card)", api.post(`/store/payment-collections/${collectionId}/payment-sessions`, { provider_id: CARD }, h))
        const paying = (await ok("GET cart", api.get(`/store/carts/${cartId}?fields=${encodeURIComponent(CART_FIELDS as string)}`, h))).cart
        expect(num(paying.total)).toBe(17)
        const cardSession = paying.payment_collection.payment_sessions.find((s: any) => s.status === "pending")
        confirmCard(cardSession.data.id)
        const placed = await placeOrder(cartId, h)
        await drainSubscribers()
        expect(placed.status).toBe(200)
        expect(await paymentsOfCollection(collectionId)).toEqual([{ amount: 17, captured: 17, refunded: 0, canceled: false }])
      })
    })
  },
})
