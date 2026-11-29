import { ContainerRegistrationKeys, Modules } from "@medusajs/framework/utils"
import hawalaOrderPaymentSubscriber, { isCounterSale } from "../hawala-order-payment"
import { HAWALA_LEDGER_MODULE } from "../../modules/hawala-ledger"
import { POS_ORDER_CHANNEL, buildPosOrderMetadata } from "../../workflows/pos/pos-helpers"

/**
 * A counter sale settles nothing through FBM's ledger, on either path, and
 * the stamp alone does not make an order one: a buyer can write it onto a
 * cart, which `completeCartWorkflow` copies onto the order and links to it
 * (`order_cart`). The POS step makes its order with no cart.
 *
 * Today the wallet path throws on every order (SD-39); this pins the skip
 * that must hold once SD-39 is fixed. The Postgres proof is in
 * integration-tests/http/vendor-inventory-ownership.spec.ts. The skip runs
 * before the card-ledger flag is read, so it holds with the flag on and off.
 */

type Order = { metadata: Record<string, unknown> | null } | "throws"
type CartLinks = Array<{ order_id: string; cart_id: string }> | "throws"

function container(order: Order, cartLinks: CartLinks = []) {
  const graphCalls: Array<Record<string, unknown>> = []
  const resolve = jest.fn((key: string) => {
    if (key === Modules.ORDER) {
      return {
        retrieveOrder: async (id: string) => {
          if (order === "throws") throw new Error("order read failed for the test")
          return { id, metadata: order.metadata, customer_id: null, items: [] }
        },
      }
    }
    if (key === ContainerRegistrationKeys.QUERY) {
      return {
        graph: async (args: Record<string, unknown>) => {
          graphCalls.push(args)
          if (args.entity !== "order_cart") throw new Error(`unexpected graph entity ${String(args.entity)}`)
          if (cartLinks === "throws") throw new Error("link read failed for the test")
          return { data: cartLinks }
        },
      }
    }
    // Anything past the skip: the ledger, payouts. Refused, so the test sees
    // whether the subscriber went on.
    throw new Error(`resolved ${key}`)
  })
  return { resolve, graphCalls, container: { resolve } as never }
}

const POS = { metadata: buildPosOrderMetadata({ seller_id: "sel_1", payment_method: "cash" }) }
const FROM_CART = [{ order_id: "order_1", cart_id: "cart_1" }]

const run = (c: ReturnType<typeof container>) =>
  hawalaOrderPaymentSubscriber({ event: { data: { id: "order_1" } }, container: c.container } as never)

describe("hawala order payment and counter sales", () => {
  const previous = process.env.FF_CARD_ORDER_LEDGER_V1
  afterEach(() => {
    if (previous === undefined) delete process.env.FF_CARD_ORDER_LEDGER_V1
    else process.env.FF_CARD_ORDER_LEDGER_V1 = previous
  })

  it("is a counter sale only with the POS stamp and no cart behind the order", async () => {
    expect(POS.metadata.order_channel).toBe(POS_ORDER_CHANNEL)
    expect(await isCounterSale(container(POS).container, "order_1")).toBe(true)
    // The stamp a buyer can write onto a cart, which completeCartWorkflow copies and links.
    expect(await isCounterSale(container(POS, FROM_CART).container, "order_1")).toBe(false)
    expect(await isCounterSale(container({ metadata: { order_channel: "online" } }).container, "order_1")).toBe(false)
    expect(await isCounterSale(container({ metadata: {} }).container, "order_1")).toBe(false)
    expect(await isCounterSale(container({ metadata: null }).container, "order_1")).toBe(false)
    expect(await isCounterSale(container("throws").container, "order_1")).toBe(false)
    expect(await isCounterSale(container(POS, "throws").container, "order_1")).toBe(false)
  })

  it("asks for the cart link with soft-deleted rows included, and only for a stamped order", async () => {
    const stamped = container(POS)
    await isCounterSale(stamped.container, "order_1")
    expect(stamped.graphCalls).toEqual([{ entity: "order_cart", fields: ["order_id", "cart_id"], filters: { order_id: "order_1" }, withDeleted: true }])
    const plain = container({ metadata: {} })
    await isCounterSale(plain.container, "order_1")
    expect(plain.graphCalls).toEqual([])
  })

  it.each([["off", "false"], ["on", "true"]])("skips a POS order with the card ledger flag %s: nothing past the two reads is resolved", async (_label, flag) => {
    process.env.FF_CARD_ORDER_LEDGER_V1 = flag
    const c = container(POS)
    await run(c)
    expect(c.resolve.mock.calls.map(([key]) => key)).toEqual([Modules.ORDER, ContainerRegistrationKeys.QUERY])
  })

  it.each([
    ["an order stamped pos that was made from a cart", POS, FROM_CART],
    ["an online order", { metadata: { order_channel: "web" } }, []],
    ["an order with no stamp", { metadata: {} }, []],
    ["an order whose stamp cannot be read", "throws", []],
    ["a stamped order whose cart link cannot be read", POS, "throws"],
  ] as const)("goes on to settle %s", async (_label, order, links) => {
    process.env.FF_CARD_ORDER_LEDGER_V1 = "false"
    const c = container(order as Order, links as CartLinks)
    // The refused ledger resolve throws out of the subscriber; what matters is that it was reached.
    await run(c).catch(() => undefined)
    expect(c.resolve.mock.calls.map(([key]) => key)).toContain(HAWALA_LEDGER_MODULE)
  })
})
