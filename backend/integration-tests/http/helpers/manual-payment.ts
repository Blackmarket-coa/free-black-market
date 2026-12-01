import { MANUAL_PAYMENT_CHECKOUT_ENV } from "../../../src/lib/manual-payment-provider"

/**
 * For a spec that pays on Medusa's manual payment provider (`pp_system_default`)
 * on purpose.
 *
 * FBM refuses to complete a cart on that provider, which authorizes anything
 * and charges nobody, unless `FBM_ALLOW_MANUAL_PAYMENT_CHECKOUT=1`
 * (`src/lib/manual-payment-provider.ts`). Nothing sets it for the test run as
 * a whole: a spec that wants a manual order says so here, in its own
 * `beforeAll`, and puts the environment back in `afterAll` with the function
 * this returns. The switch is read on every completion, so a test can also
 * take it away for one case and see the refusal.
 */
export function allowManualPaymentCheckout(): () => void {
  const before = process.env[MANUAL_PAYMENT_CHECKOUT_ENV]
  process.env[MANUAL_PAYMENT_CHECKOUT_ENV] = "1"
  return () => {
    if (before === undefined) delete process.env[MANUAL_PAYMENT_CHECKOUT_ENV]
    else process.env[MANUAL_PAYMENT_CHECKOUT_ENV] = before
  }
}

/** Run `fn` as production does, with the switch unset, whatever the spec set; the switch is put back afterwards. */
export async function withManualPaymentCheckoutRefused<T>(fn: () => Promise<T>): Promise<T> {
  const before = process.env[MANUAL_PAYMENT_CHECKOUT_ENV]
  delete process.env[MANUAL_PAYMENT_CHECKOUT_ENV]
  try {
    return await fn()
  } finally {
    if (before !== undefined) process.env[MANUAL_PAYMENT_CHECKOUT_ENV] = before
  }
}
