import HawalaLedgerModuleService from "../service"

/**
 * A ledger account number is `<prefix>-<time, base 36>-<four random base-36
 * characters>`. The random tail used `Math.random()`, which CodeQL flags
 * (js/insecure-randomness) and which could return fewer than four characters.
 * It now comes from `crypto.randomInt`. The number is a label and nothing
 * authorises by it; these cases pin its shape, that the tail is always four
 * characters, and that `Math.random()` is no longer what makes it.
 *
 * The service is built without its constructor (which needs Medusa's
 * container) and only `createLedgerAccounts` is stubbed, as in
 * atomic-by-default.unit.spec.ts.
 */

type Created = { account_number: string; account_type: string }

function buildService() {
  const createLedgerAccounts = jest.fn(async (data: Created) => ({ id: "acct_1", ...data }))
  const svc: HawalaLedgerModuleService = Object.create(HawalaLedgerModuleService.prototype)
  // Assigned, not declared: the generated method's own parameter type has
  // every column optional, which a stub taking the two fields read here
  // does not satisfy.
  Object.assign(svc, { createLedgerAccounts })
  return { svc, createLedgerAccounts }
}

async function numberFor(accountType: string, built = buildService()): Promise<string> {
  const made = (await built.svc.createAccount({ account_type: accountType })) as unknown as Created
  return made.account_number
}

const PREFIXES: Record<string, string> = {
  USER_WALLET: "USR",
  PRODUCER_POOL: "PRD",
  SELLER_EARNINGS: "SLR",
  PLATFORM_FEE: "PLT",
  SETTLEMENT: "STL",
  RESERVE: "RSV",
  ESCROW: "ESC",
  CREATOR_EARNINGS: "CRE",
  CREATOR_REWARD_POOL: "CRP",
  CARD_CLEARING: "CCL",
  VENDOR_RECEIVABLE: "VRC",
}

describe("ledger account numbers", () => {
  afterEach(() => {
    jest.restoreAllMocks()
  })

  it.each(Object.entries(PREFIXES))("%s gets the prefix %s, the time and a four-character tail", async (accountType, prefix) => {
    jest.spyOn(Date, "now").mockReturnValue(1_800_000_000_000)
    const number = await numberFor(accountType)
    expect(number).toMatch(new RegExp(`^${prefix}-${(1_800_000_000_000).toString(36).toUpperCase()}-[0-9A-Z]{4}$`))
  })

  it("an account type with no prefix of its own gets GEN", async () => {
    expect(await numberFor("SOMETHING_NEW")).toMatch(/^GEN-[0-9A-Z]+-[0-9A-Z]{4}$/)
  })

  it("the number reaches createLedgerAccounts unchanged, with the type and the USD default", async () => {
    const built = buildService()
    const number = await numberFor("ESCROW", built)
    expect(built.createLedgerAccounts).toHaveBeenCalledTimes(1)
    expect(built.createLedgerAccounts.mock.calls[0][0]).toMatchObject({
      account_number: number,
      account_type: "ESCROW",
      currency_code: "USD",
    })
  })

  it("does not draw from Math.random()", async () => {
    // With the old generator this spy decided the tail: a constant here made
    // every number in one millisecond identical.
    const mathRandom = jest.spyOn(Math, "random").mockReturnValue(0.5)
    jest.spyOn(Date, "now").mockReturnValue(1_800_000_000_000)
    const built = buildService()
    const numbers = new Set<string>()
    for (let i = 0; i < 50; i++) numbers.add(await numberFor("USER_WALLET", built))
    expect(mathRandom).not.toHaveBeenCalled()
    // 50 draws from 36^4 = 1,679,616 tails: all the same only if the tail is
    // not random at all.
    expect(numbers.size).toBeGreaterThan(1)
  })

  it("the tail is always four characters and spreads over the space, in one millisecond", async () => {
    jest.spyOn(Date, "now").mockReturnValue(1_800_000_000_000)
    const built = buildService()
    const tails = new Set<string>()
    const DRAWS = 2000
    for (let i = 0; i < DRAWS; i++) {
      const number = await numberFor("SELLER_EARNINGS", built)
      const tail = number.split("-")[2]
      expect(tail).toMatch(/^[0-9A-Z]{4}$/)
      tails.add(tail)
    }
    // About 1.2 repeats are expected in 2,000 draws from 1,679,616 tails, and
    // twelve or more about five times in a billion runs. A space 36 times
    // smaller repeats about 43 times (the review's mutant passed a looser
    // bound of fifty in two runs of three).
    expect(tails.size).toBeGreaterThan(DRAWS - 12)
    // Every position draws from the whole alphabet: the first and the last
    // character each take more than thirty of the 36 values, so the draw is
    // not confined to digits, to a short range, or to multiples of 36.
    const firsts = new Set([...tails].map((t) => t[0]))
    const lasts = new Set([...tails].map((t) => t[3]))
    expect(firsts.size).toBeGreaterThan(30)
    expect(lasts.size).toBeGreaterThan(30)
  })
})
