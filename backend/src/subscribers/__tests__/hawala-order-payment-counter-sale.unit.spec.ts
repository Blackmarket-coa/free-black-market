import { Modules } from "@medusajs/framework/utils"
import hawalaOrderPaymentSubscriber, { isCounterSale } from "../hawala-order-payment"
import { HAWALA_LEDGER_MODULE } from "../../modules/hawala-ledger"
import { POS_ORDER_CHANNEL, buildPosOrderMetadata } from "../../workflows/pos/pos-helpers"

/**
 * A counter sale settles nothing through FBM's ledger, on either path.
 *
 * Today the wallet path throws on every order (SD-39), so on a real database
 * a POS order already moves nothing; this pins the skip that must hold once
 * SD-39 is fixed. The skip runs before the card-ledger flag is read, so it
 * holds with the flag on and off.
 */

function container(metadata: Record<string, unknown> | null | "throws") {
  const resolve = jest.fn((key: string) => {
    if (key === Modules.ORDER) {
      return {
        retrieveOrder: async (id: string) => {
          if (metadata === "throws") throw new Error("order read failed for the test")
          return { id, metadata, customer_id: "cus_1", items: [] }
        },
      }
    }
    // Anything past the skip: the ledger, payouts, query. Refused, so the
    // test sees whether the subscriber went on.
    throw new Error(`resolved ${key}`)
  })
  return { resolve, container: { resolve } as never }
}

const run = (c: ReturnType<typeof container>) =>
  hawalaOrderPaymentSubscriber({ event: { data: { id: "order_1" } }, container: c.container } as never)

describe("hawala order payment and counter sales", () => {
  const previous = process.env.FF_CARD_ORDER_LEDGER_V1
  afterEach(() => {
    if (previous === undefined) delete process.env.FF_CARD_ORDER_LEDGER_V1
    else process.env.FF_CARD_ORDER_LEDGER_V1 = previous
  })

  it("reads the stamp the POS workflow writes", async () => {
    const stamped = buildPosOrderMetadata({ seller_id: "sel_1", payment_method: "cash" })
    expect(stamped.order_channel).toBe(POS_ORDER_CHANNEL)
    expect(await isCounterSale(container(stamped).container, "order_1")).toBe(true)
    expect(await isCounterSale(container({}).container, "order_1")).toBe(false)
    expect(await isCounterSale(container(null).container, "order_1")).toBe(false)
    expect(await isCounterSale(container("throws").container, "order_1")).toBe(false)
  })

  it.each([["off", "false"], ["on", "true"]])("skips a POS order with the card ledger flag %s: nothing past the order read is resolved", async (_label, flag) => {
    process.env.FF_CARD_ORDER_LEDGER_V1 = flag
    const c = container(buildPosOrderMetadata({ seller_id: "sel_1" }))
    await run(c)
    expect(c.resolve.mock.calls.map(([key]) => key)).toEqual([Modules.ORDER])
  })

  it("goes on for any other order, and when the stamp cannot be read", async () => {
    process.env.FF_CARD_ORDER_LEDGER_V1 = "false"
    for (const metadata of [{ order_channel: "web" }, {}, "throws"] as const) {
      const c = container(metadata)
      // The refused ledger resolve throws out of the subscriber; what matters is that it was reached.
      await run(c).catch(() => undefined)
      expect(c.resolve.mock.calls.map(([key]) => key)).toContain(HAWALA_LEDGER_MODULE)
    }
  })
})
