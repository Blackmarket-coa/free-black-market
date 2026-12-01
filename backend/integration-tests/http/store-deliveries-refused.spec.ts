import jwt from "jsonwebtoken"
import { medusaIntegrationTestRunner } from "@medusajs/test-utils"
import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import { SELLER_MODULE } from "@mercurjs/b2c-core/modules/seller"
import { DELIVERY_MODULE } from "../../src/modules/delivery"
import { RESTAURANT_MODULE } from "../../src/modules/restaurant"
import { DELIVERY_WORKFLOW_RUN_REFUSAL, STORE_DELIVERIES_REFUSAL } from "../../src/shared/store-deliveries"
import { awaitDriverClaimStepId } from "../../src/workflows/delivery/steps/await-driver-claim"
import { DELIVERY_ORDER_REFUSAL } from "../../src/workflows/delivery/steps/create-order"
import { notifyRestaurantStepId } from "../../src/workflows/delivery/steps/notify-restaurant"
import { claimDeliveryWorkflow } from "../../src/workflows/delivery/workflows/claim-delivery"
import { createDeliveryWorkflow, createDeliveryWorkflowId } from "../../src/workflows/delivery/workflows/create-delivery"
import { handleDeliveryWorkflow, handleDeliveryWorkflowId } from "../../src/workflows/delivery/workflows/handle-delivery"
import { updateDeliveryWorkflow } from "../../src/workflows/delivery/workflows/update-delivery"
import { cardOrderFixtures } from "./helpers/card-orders"
import { trackSubscribers } from "./helpers/drain-subscribers"
import { clearStalledWorkflows } from "./helpers/stalled-workflows"
import { newTestPassword } from "./helpers/test-password"
import { createPublishableKeyToken } from "./_publishable-key"

jest.setTimeout(240 * 1000)

/**
 * SD-148: restaurant delivery orders are refused, on a real migrated
 * database, with the real route, middlewares and workflows; only Stripe is
 * stubbed. `POST /store/deliveries` answers 403 to a signed-in customer (401
 * to anyone the community write gate turns away), Medusa's admin runner
 * refuses `handle-delivery-workflow`, and `create-order-step` refuses for a
 * run already in flight.
 *
 * Measured here before the refusal, with the same fixture (a signed-in
 * customer's own cart: two lines at $5, a $3 shipping method, shipping and
 * billing addresses, a Stripe session for $13): the route answered 200 and
 * started `handle-delivery-workflow`; once the restaurant's admin accepted
 * and a driver claimed, its `create-order` step made an order for the
 * customer, total 13, `payment_status` "not_paid", no payment collection, no
 * seller, no order set, Stripe never called; the cart kept `completed_at`
 * null and then completed at the main checkout too, so that customer had two
 * orders for one cart, one of them unpaid. Each test below drives the same
 * sequence (start, the restaurant's accept, a driver's claim, on whatever
 * delivery the cart has) and then looks at what the cart became, so with the
 * refusal taken out each fails on that unpaid order. The last two start the
 * run in process, as the old route did, which is the run a deploy would find
 * in flight, and then finish it the ways the SD-148 review did: over HTTP as
 * the restaurant and a driver, and as an admin alone.
 *
 * The restaurant's admin and the driver are made through their modules and
 * carry tokens signed as Medusa signs them: `POST /users`, the only route
 * that makes either, answers 401 to every caller, so outside a test only an
 * admin makes them.
 */
medusaIntegrationTestRunner({
  inApp: true,
  testSuite: ({ api, getContainer }) => {
    const { container, uid, makeSeller } = cardOrderFixtures(getContainer)

    type Spy = jest.SpyInstance
    let stripe: { initiatePayment: Spy; authorizePayment: Spy; capturePayment: Spy; cancelPayment: Spy }
    let drainSubscribers: () => Promise<void> = async () => {}

    /** Stripe's API, stubbed on the provider instance the payment module uses. */
    function armStripe() {
      const provider = container().resolve(Modules.PAYMENT).paymentProviderService_.retrieveProvider("pp_stripe_stripe")
      let n = 0
      stripe = {
        initiatePayment: jest.spyOn(provider, "initiatePayment").mockImplementation(async () => {
          const id = `pi_test_${uid()}${++n}`
          return { id, data: { id, status: "requires_payment_method" } }
        }),
        authorizePayment: jest.spyOn(provider, "authorizePayment").mockImplementation(async (input: { data?: object }) => ({
          status: "authorized",
          data: { ...(input?.data ?? {}), status: "requires_capture" },
        })),
        capturePayment: jest.spyOn(provider, "capturePayment").mockImplementation(async (input: { data?: object }) => ({
          data: { ...(input?.data ?? {}), status: "succeeded" },
        })),
        cancelPayment: jest.spyOn(provider, "cancelPayment").mockImplementation(async (input: { data?: object }) => ({
          data: { ...(input?.data ?? {}), status: "canceled" },
        })),
      }
    }

    beforeEach(() => {
      drainSubscribers = trackSubscribers(container)
      armStripe()
    })
    afterEach(() => {
      jest.restoreAllMocks()
    })

    // Mercur 1.5.0's model writes NULL into its own serial column (see
    // cart-completion-refuses.spec.ts): give the row the sequence's next
    // value instead, as the column's default would. A test-database fixture,
    // for the main checkout's completion of the same cart.
    beforeAll(async () => {
      const pg = container().resolve(ContainerRegistrationKeys.PG_CONNECTION)
      await pg.raw(`
        CREATE OR REPLACE FUNCTION fbm_test_order_set_display_id() RETURNS trigger AS $$
        BEGIN
          IF NEW.display_id IS NULL THEN
            NEW.display_id := nextval(pg_get_serial_sequence('order_set', 'display_id'));
          END IF;
          RETURN NEW;
        END
        $$ LANGUAGE plpgsql;
        DROP TRIGGER IF EXISTS fbm_test_order_set_display_id ON order_set;
        CREATE TRIGGER fbm_test_order_set_display_id BEFORE INSERT ON order_set
          FOR EACH ROW EXECUTE FUNCTION fbm_test_order_set_display_id();
      `)
    })

    /** Before the runner's teardown: subscribers drained, no execution left unfinished (helpers/stalled-workflows.ts). */
    async function settleBeforeTeardown() {
      await drainSubscribers()
      const stalled = await clearStalledWorkflows(container, 1_000)
      if (stalled.length) {
        throw new Error(`Workflow executions left unfinished: ${stalled.map((w) => `${w.workflow_id} (${w.state})`).join(", ")}`)
      }
    }

    type Response = { status: number; data: Record<string, unknown> & { [key: string]: unknown } }
    const call = (p: Promise<Response>): Promise<Response> => p.catch((e: { response: Response }) => e.response)

    /** A bearer token for `actor_type`, signed as Medusa signs one. */
    function bearer(actorType: "user" | "restaurant" | "driver", actorId: string) {
      const secret = process.env.JWT_SECRET
      if (!secret) throw new Error("JWT_SECRET is not set in the test env")
      const token = jwt.sign(
        { actor_id: actorId, actor_type: actorType, auth_identity_id: "", app_metadata: { [`${actorType}_id`]: actorId } },
        secret,
        { expiresIn: "1h" }
      )
      return { headers: { authorization: `Bearer ${token}` } }
    }

    async function asAdmin() {
      const [user] = await container().resolve(Modules.USER).createUsers([{ email: `admin+${uid()}@example.com` }])
      return bearer("user", user.id)
    }

    /** A customer signed in through the store's own routes (three of the auth limiter's 20 a minute). */
    async function signedInCustomer(pak: string) {
      const email = `delivery-${uid()}@example.com`
      const password = newTestPassword("delivery")
      const registered = await api.post("/auth/customer/emailpass/register", { email, password })
      const created = await api.post(
        "/store/customers",
        { email },
        { headers: { authorization: `Bearer ${registered.data.token}`, "x-publishable-api-key": pak } }
      )
      const login = await api.post("/auth/customer/emailpass", { email, password })
      return {
        id: created.data.customer.id as string,
        email,
        headers: { headers: { authorization: `Bearer ${login.data.token}`, "x-publishable-api-key": pak } },
      }
    }

    /**
     * The customer's own cart, ready for the main checkout: two of one
     * seller's product at $5, that seller's $3 shipping method, shipping and
     * billing addresses, and a Stripe session for the $13 total.
     */
    async function makeCart(customer: { id: string; email: string }) {
      const id = uid()
      const link = container().resolve(ContainerRegistrationKeys.LINK)
      const fulfillment = container().resolve(Modules.FULFILLMENT)
      const [channel] = await container().resolve(Modules.SALES_CHANNEL).createSalesChannels([{ name: `Storefront ${id}` }])
      const seller = await makeSeller()
      const [product] = await container().resolve(Modules.PRODUCT).createProducts([
        {
          title: `Tomatoes ${id}`,
          handle: `tomatoes-${id}`,
          status: "published",
          options: [{ title: "Size", values: ["Crate"] }],
          variants: [{ title: "Crate", manage_inventory: false, options: { Size: "Crate" } }],
        },
      ])
      await link.create({ [SELLER_MODULE]: { seller_id: seller.id }, [Modules.PRODUCT]: { product_id: product.id } })
      await link.create({ [Modules.PRODUCT]: { product_id: product.id }, [Modules.SALES_CHANNEL]: { sales_channel_id: channel.id } })

      // Mercur completes a cart only with a shipping method per seller.
      const [location] = await container().resolve(Modules.STOCK_LOCATION).createStockLocations([{ name: `Farm ${id}` }])
      const set = await fulfillment.createFulfillmentSets({
        name: `Pickup ${id}`,
        type: "shipping",
        service_zones: [{ name: `US ${id}`, geo_zones: [{ type: "country", country_code: "us" }] }],
      })
      await link.create({ [Modules.STOCK_LOCATION]: { stock_location_id: location.id }, [Modules.FULFILLMENT]: { fulfillment_set_id: set.id } })
      const profile = await fulfillment.createShippingProfiles({ name: `Default ${id}`, type: "default" })
      const option = await fulfillment.createShippingOptions({
        name: `Pickup ${id}`,
        service_zone_id: set.service_zones[0].id,
        shipping_profile_id: profile.id,
        provider_id: "manual_manual",
        price_type: "flat",
        type: { label: "Pickup", description: "Farm pickup", code: `pickup-${id}` },
        rules: [],
      })
      await link.create({ [SELLER_MODULE]: { seller_id: seller.id }, [Modules.FULFILLMENT]: { shipping_option_id: option.id } })

      const [region] = await container().resolve(Modules.REGION).createRegions([{ name: `US ${id}`, currency_code: "usd" }])
      const address = {
        first_name: "Ada",
        last_name: "Buyer",
        address_1: "1 Main St",
        city: "Oakland",
        province: "CA",
        postal_code: "94607",
        country_code: "us",
        phone: "5550100",
      }
      const carts = container().resolve(Modules.CART)
      const [cart] = await carts.createCarts([
        {
          currency_code: "usd",
          region_id: region.id,
          sales_channel_id: channel.id,
          customer_id: customer.id,
          email: customer.email,
          shipping_address: address,
          billing_address: address,
          items: [
            {
              title: product.title,
              product_id: product.id,
              variant_id: product.variants[0].id,
              quantity: 2,
              unit_price: 5,
              requires_shipping: true,
            },
          ],
        },
      ])
      await carts.addShippingMethods({ cart_id: cart.id, name: option.name, amount: 3, shipping_option_id: option.id })
      const payments = container().resolve(Modules.PAYMENT)
      const [collection] = await payments.createPaymentCollections([{ currency_code: "usd", amount: 13 }])
      await link.create({ [Modules.CART]: { cart_id: cart.id }, [Modules.PAYMENT]: { payment_collection_id: collection.id } })
      await payments.createPaymentSession(collection.id, { provider_id: "pp_stripe_stripe", amount: 13, currency_code: "usd", data: {} })
      return { cart: cart as { id: string }, seller: seller as { id: string } }
    }

    /** A restaurant with an admin, and a driver: everyone the delivery workflow waits on. */
    async function makeRestaurantAndDriver() {
      const id = uid()
      const restaurants = container().resolve(RESTAURANT_MODULE)
      const restaurant = await restaurants.createRestaurants({
        handle: `kitchen-${id}`,
        name: `Kitchen ${id}`,
        phone: "5550101",
        email: `kitchen-${id}@example.com`,
        address: "2 Main St",
        is_open: true,
      })
      const admin = await restaurants.createRestaurantAdmins({
        restaurant_id: restaurant.id,
        email: `chef-${id}@example.com`,
        first_name: "Chef",
        last_name: id,
      })
      const driver = await container().resolve(DELIVERY_MODULE).createDrivers({
        email: `driver-${id}@example.com`,
        first_name: "Dee",
        last_name: id,
        phone: "5550102",
      })
      return {
        restaurantId: restaurant.id as string,
        driverId: driver.id as string,
        asRestaurant: bearer("restaurant", admin.id),
        asDriver: bearer("driver", driver.id),
      }
    }

    /** A customer made through its module: for the cases where the customer itself calls nothing. */
    async function moduleCustomer() {
      const [customer] = await container().resolve(Modules.CUSTOMER).createCustomers([{ email: `delivery-${uid()}@example.com` }])
      return customer as { id: string; email: string }
    }

    /** The cart as a write would change it: its row's `updated_at`, its email and metadata, and its lines. */
    async function cartSnapshot(cartId: string) {
      const cart = await container().resolve(Modules.CART).retrieveCart(cartId, { relations: ["items"] })
      return {
        updated_at: new Date(cart.updated_at).toISOString(),
        email: cart.email ?? null,
        metadata: cart.metadata ?? null,
        completed_at: cart.completed_at ?? null,
        items: (cart.items ?? []).map((i: { id: string; variant_id?: string | null; quantity: unknown; unit_price: unknown; metadata?: unknown; updated_at: unknown }) => ({
          id: i.id,
          variant_id: i.variant_id ?? null,
          quantity: Number(i.quantity),
          unit_price: Number(i.unit_price),
          metadata: i.metadata ?? null,
          updated_at: new Date(i.updated_at as string).toISOString(),
        })),
      }
    }

    /** What the pre-SD-148 route did after its ownership check, in process: the run a deploy would find in flight. */
    async function startRunAsTheOldRouteDid(cartId: string, restaurantId: string) {
      const { result: delivery } = await createDeliveryWorkflow(container()).run({ input: { cart_id: cartId, restaurant_id: restaurantId } })
      const { transaction } = await handleDeliveryWorkflow(container()).run({ input: { delivery_id: delivery.id } })
      return { deliveryId: delivery.id as string, transactionId: transaction.transactionId as string }
    }

    async function runStates(transactionId: string): Promise<string[]> {
      const { rows } = await container()
        .resolve(ContainerRegistrationKeys.PG_CONNECTION)
        .raw(`SELECT state FROM workflow_execution WHERE deleted_at IS NULL AND workflow_id = ? AND transaction_id = ?`, [
          handleDeliveryWorkflowId,
          transactionId,
        ])
      return rows.map((r: { state: string }) => r.state)
    }

    /** The delivery row and what it is linked to. */
    async function deliveryState(deliveryId: string) {
      const {
        data: [row],
      } = await container()
        .resolve(ContainerRegistrationKeys.QUERY)
        .graph({ entity: "delivery", fields: ["id", "delivery_status", "driver_id", "transaction_id", "cart.id", "order.id", "restaurant.id"], filters: { id: deliveryId } })
      const d = row as {
        delivery_status: string
        driver_id?: string | null
        transaction_id?: string | null
        cart?: { id: string } | null
        order?: { id: string } | null
        restaurant?: { id: string } | null
      }
      return {
        delivery_status: d.delivery_status,
        driver_id: d.driver_id ?? null,
        transaction_id: d.transaction_id ?? null,
        cart: d.cart?.id ?? null,
        order: d.order?.id ?? null,
        restaurant: d.restaurant?.id ?? null,
      }
    }

    /**
     * What a run in flight left once its resuming call was refused: no order,
     * the run reverted, the cart exactly as it was, and the delivery's own row
     * and links (made by create-delivery-workflow in a run of its own) with no
     * order linked.
     */
    async function whatTheRunLeft(
      made: Awaited<ReturnType<typeof makeCart>>,
      customerId: string,
      run: { deliveryId: string; transactionId: string }
    ) {
      return {
        orders: await ordersOf(customerId),
        card_authorized: stripe.authorizePayment.mock.calls.length,
        run: await runStates(run.transactionId),
        cart: await cartSnapshot(made.cart.id),
        delivery: await deliveryState(run.deliveryId),
      }
    }
    const REFUSED_BY_THE_STEP = [400, { type: "not_allowed", message: DELIVERY_ORDER_REFUSAL }]

    async function deliveriesOf(cartId: string): Promise<Array<{ id: string; delivery_status: string }>> {
      const { data } = await container()
        .resolve(ContainerRegistrationKeys.QUERY)
        .graph({ entity: "delivery", fields: ["id", "delivery_status", "cart.id"] })
      return (data as Array<{ id: string; delivery_status: string; cart?: { id: string } | null }>)
        .filter((d) => d.cart?.id === cartId)
        .map(({ id, delivery_status }) => ({ id, delivery_status }))
    }

    async function deliveryRuns(): Promise<string[]> {
      const { rows } = await container()
        .resolve(ContainerRegistrationKeys.PG_CONNECTION)
        .raw(`SELECT state FROM workflow_execution WHERE deleted_at IS NULL AND workflow_id = ?`, [handleDeliveryWorkflowId])
      return rows.map((r: { state: string }) => r.state)
    }

    /** What step 1 did after the route answered: the restaurant accepts and a driver claims, on each delivery the cart has. */
    async function acceptAndClaim(cartId: string, staff: Awaited<ReturnType<typeof makeRestaurantAndDriver>>) {
      for (const delivery of await deliveriesOf(cartId)) {
        await call(api.post(`/deliveries/${delivery.id}/accept`, {}, staff.asRestaurant))
        await call(api.post(`/deliveries/${delivery.id}/claim`, {}, staff.asDriver))
      }
    }

    /** The customer's orders as the admin sees them, with what the order is linked to. */
    async function ordersOf(customerId: string) {
      const orders = (await container().resolve(Modules.ORDER).listOrders({ customer_id: customerId })) as Array<{ id: string }>
      const admin = await asAdmin()
      const seen: Array<{ id: string; payment_status: string | undefined; payment_collections: number; seller: string | null }> = []
      for (const { id } of orders) {
        const read = await call(api.get(`/admin/orders/${id}?fields=id,payment_status`, admin))
        const {
          data: [linked],
        } = await container()
          .resolve(ContainerRegistrationKeys.QUERY)
          .graph({ entity: "order", fields: ["id", "seller.id", "payment_collections.id"], filters: { id } })
        const order = linked as { seller?: { id: string } | null; payment_collections?: Array<{ id: string }> }
        seen.push({
          id,
          payment_status: (read.data.order as { payment_status?: string } | undefined)?.payment_status,
          payment_collections: (order.payment_collections ?? []).length,
          seller: order.seller?.id ?? null,
        })
      }
      return seen
    }

    const completedAt = async (cartId: string) => (await container().resolve(Modules.CART).retrieveCart(cartId)).completed_at ?? null

    /** What the cart became: nothing, while the refusal holds. */
    async function whatTheCartBecame(cartId: string, customerId: string) {
      return {
        deliveries: await deliveriesOf(cartId),
        delivery_runs: await deliveryRuns(),
        orders: await ordersOf(customerId),
        completed_at: await completedAt(cartId),
        card_authorized: stripe.authorizePayment.mock.calls.length,
      }
    }
    const NOTHING = { deliveries: [], delivery_runs: [], orders: [], completed_at: null, card_authorized: 0 }

    /**
     * The cart is still an ordinary open cart: the main checkout completes it
     * into one order, the seller's, paid (Mercur captures as it completes).
     */
    async function expectCompletesAtMainCheckout(made: Awaited<ReturnType<typeof makeCart>>, customerId: string, pak: string) {
      const response = await call(api.post(`/store/carts/${made.cart.id}/complete`, {}, { headers: { "x-publishable-api-key": pak } }))
      if (response.status !== 200) {
        throw new Error(`the main checkout answered ${response.status}: ${JSON.stringify(response.data)}`)
      }
      expect((response.data.order_set as { id?: string } | undefined)?.id).toBeTruthy()
      await drainSubscribers()
      expect(await ordersOf(customerId)).toEqual([
        { id: expect.any(String), payment_status: "captured", payment_collections: 1, seller: made.seller.id },
      ])
      expect(await completedAt(made.cart.id)).toBeTruthy()
      expect(stripe.authorizePayment).toHaveBeenCalledTimes(1)
    }

    describe("POST /store/deliveries is refused (SD-148)", () => {
      afterEach(settleBeforeTeardown)

      it("the signed-in customer's own cart is refused 403 with the reason: no delivery, no run, no order after a restaurant accepts and a driver claims, and the cart still completes at the main checkout into one paid order", async () => {
        const pak = await createPublishableKeyToken(getContainer)
        const customer = await signedInCustomer(pak)
        const made = await makeCart(customer)
        const staff = await makeRestaurantAndDriver()
        const before = await cartSnapshot(made.cart.id)
        const body = { cart_id: made.cart.id, restaurant_id: staff.restaurantId }

        const response = await call(api.post("/store/deliveries", body, customer.headers))
        // Nobody else reaches the handler: the community write gate answers a
        // signed-out caller, and a restaurant-admin token, with 401.
        const turnedAway = [
          await call(api.post("/store/deliveries", body, { headers: { "x-publishable-api-key": pak } })),
          await call(
            api.post("/store/deliveries", body, {
              headers: { ...staff.asRestaurant.headers, "x-publishable-api-key": pak },
            })
          ),
        ]
        await acceptAndClaim(made.cart.id, staff)

        expect({ status: response.status, ...(await whatTheCartBecame(made.cart.id, customer.id)) }).toEqual({ status: 403, ...NOTHING })
        expect(response.data).toEqual(STORE_DELIVERIES_REFUSAL)
        expect(turnedAway.map((r) => r.status)).toEqual([401, 401])
        // The refusal wrote nothing to the cart: not its row, its email, its metadata or its lines.
        expect(await cartSnapshot(made.cart.id)).toEqual(before)
        await expectCompletesAtMainCheckout(made, customer.id, pak)
      })

      it("Medusa's admin workflow runner refuses handle-delivery-workflow, spelled plainly or percent-encoded, while it still runs create-delivery-workflow: no run, no order after the accept and the claim, the cart open", async () => {
        const pak = await createPublishableKeyToken(getContainer)
        const customer = await signedInCustomer(pak)
        const made = await makeCart(customer)
        const staff = await makeRestaurantAndDriver()
        const admin = await asAdmin()
        const runner = (workflowId: string, input: Record<string, unknown>) =>
          call(api.post(`/admin/workflows-executions/${workflowId}/run`, { input }, admin))

        // The runner itself works: it makes the cart a delivery, as the store route did first.
        const created = await runner(createDeliveryWorkflowId, { cart_id: made.cart.id, restaurant_id: staff.restaurantId })
        expect(created.status).toBe(200)
        const [delivery] = await deliveriesOf(made.cart.id)
        expect(delivery).toEqual({ id: expect.any(String), delivery_status: "pending" })

        const refused = await runner(handleDeliveryWorkflowId, { delivery_id: delivery.id })
        const encoded = await runner(handleDeliveryWorkflowId.replace(/-/g, "%2D"), { delivery_id: delivery.id })
        await acceptAndClaim(made.cart.id, staff)

        // The delivery the runner made stays; nothing else does.
        const became = await whatTheCartBecame(made.cart.id, customer.id)
        expect({
          refused: [refused.status, refused.data],
          encoded: [encoded.status, encoded.data],
          ...became,
          deliveries: became.deliveries.map((d) => d.id),
        }).toEqual({
          refused: [403, DELIVERY_WORKFLOW_RUN_REFUSAL],
          encoded: [403, DELIVERY_WORKFLOW_RUN_REFUSAL],
          ...NOTHING,
          deliveries: [delivery.id],
        })
        await expectCompletesAtMainCheckout(made, customer.id, pak)
      })

      it("a run already in flight (started in process, as the old route did) is not finished into an order: the restaurant's accept answers 200, the driver's claim 400 with the step's refusal; no order, the run reverted, the cart untouched, and the cart completes at the main checkout into one paid order", async () => {
        const pak = await createPublishableKeyToken(getContainer)
        const customer = await moduleCustomer()
        const made = await makeCart(customer)
        const staff = await makeRestaurantAndDriver()
        const before = await cartSnapshot(made.cart.id)
        const run = await startRunAsTheOldRouteDid(made.cart.id, staff.restaurantId)
        expect(await runStates(run.transactionId)).toEqual(["invoking"])

        const accepted = await call(api.post(`/deliveries/${run.deliveryId}/accept`, {}, staff.asRestaurant))
        const claimed = await call(api.post(`/deliveries/${run.deliveryId}/claim`, {}, staff.asDriver))
        const left = await whatTheRunLeft(made, customer.id, run)

        // Measured on this run, and kept as it is: the claim workflow's own
        // compensation restores the row it read, so the delivery reads
        // "restaurant_accepted", with no driver and the reverted run's id.
        expect({ accepted: accepted.status, claimed: claimed.status, ...left }).toEqual({
          accepted: 200,
          claimed: 400,
          orders: [],
          card_authorized: 0,
          run: ["reverted"],
          cart: before,
          delivery: {
            delivery_status: "restaurant_accepted",
            driver_id: null,
            transaction_id: run.transactionId,
            cart: made.cart.id,
            order: null,
            restaurant: staff.restaurantId,
          },
        })

        expect(claimed.data).toEqual(REFUSED_BY_THE_STEP[1])

        // Nothing is left to resume: a second claim makes nothing either.
        const again = await call(api.post(`/deliveries/${run.deliveryId}/claim`, {}, staff.asDriver))
        expect(again.status).not.toBe(200)
        expect(await ordersOf(customer.id)).toEqual([])
        expect(await runStates(run.transactionId)).toEqual(["reverted"])

        await expectCompletesAtMainCheckout(made, customer.id, pak)
      })

      it("a run already in flight is not finished into an order by an admin alone either: Medusa's steps/success, or the runner with update-delivery-workflow and claim-delivery-workflow, are each refused at the order step", async () => {
        const admin = await asAdmin()
        const workflows = "/admin/workflows-executions"

        // Medusa's steps/success, on each waiting step in turn.
        const viaSteps = { customer: await moduleCustomer(), staff: await makeRestaurantAndDriver() }
        const stepsCart = await makeCart(viaSteps.customer)
        const stepsBefore = await cartSnapshot(stepsCart.cart.id)
        const stepsRun = await startRunAsTheOldRouteDid(stepsCart.cart.id, viaSteps.staff.restaurantId)
        const success = (stepId: string) =>
          call(api.post(`${workflows}/${handleDeliveryWorkflowId}/steps/success`, { transaction_id: stepsRun.transactionId, step_id: stepId }, admin))
        const restaurantStep = await success(notifyRestaurantStepId)
        const claimStep = await success(awaitDriverClaimStepId)

        // The runner, as the accept and claim routes run their workflows.
        const viaRunner = { customer: await moduleCustomer(), staff: await makeRestaurantAndDriver() }
        const runnerCart = await makeCart(viaRunner.customer)
        const runnerBefore = await cartSnapshot(runnerCart.cart.id)
        const runnerRun = await startRunAsTheOldRouteDid(runnerCart.cart.id, viaRunner.staff.restaurantId)
        const update = await call(
          api.post(
            `${workflows}/${updateDeliveryWorkflow.getName()}/run`,
            { input: { data: { id: runnerRun.deliveryId, delivery_status: "restaurant_accepted" }, stepIdToSucceed: notifyRestaurantStepId } },
            admin
          )
        )
        const claim = await call(
          api.post(
            `${workflows}/${claimDeliveryWorkflow.getName()}/run`,
            { input: { delivery_id: runnerRun.deliveryId, driver_id: viaRunner.staff.driverId } },
            admin
          )
        )

        const viaStepsLeft = await whatTheRunLeft(stepsCart, viaSteps.customer.id, stepsRun)
        const viaRunnerLeft = await whatTheRunLeft(runnerCart, viaRunner.customer.id, runnerRun)
        expect({
          steps: [restaurantStep.status, claimStep.status, claimStep.data],
          runner: [update.status, claim.status, claim.data],
          steps_left: { orders: viaStepsLeft.orders, run: viaStepsLeft.run, cart: viaStepsLeft.cart, order: viaStepsLeft.delivery.order },
          runner_left: { orders: viaRunnerLeft.orders, run: viaRunnerLeft.run, cart: viaRunnerLeft.cart, order: viaRunnerLeft.delivery.order },
          card_authorized: stripe.authorizePayment.mock.calls.length,
        }).toEqual({
          steps: [200, ...REFUSED_BY_THE_STEP],
          runner: [200, ...REFUSED_BY_THE_STEP],
          steps_left: { orders: [], run: ["reverted"], cart: stepsBefore, order: null },
          runner_left: { orders: [], run: ["reverted"], cart: runnerBefore, order: null },
          card_authorized: 0,
        })
      })
    })
  },
})
