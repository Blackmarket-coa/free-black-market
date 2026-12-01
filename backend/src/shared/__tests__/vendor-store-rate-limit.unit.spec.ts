import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { vendorProductionRecipesRateLimiter, vendorStoreRateLimitKey } from "../rate-limiter"

/**
 * The recipe-costing limiter (PL-5 review, finding 3) keys a request by the
 * store it acts for, found the way the vendor routes find it (a member id
 * resolved to its live store, SD-145), and never by IP. Runs against the
 * in-memory store (no REDIS_URL in unit tests).
 */

let run = 0
/** Members and their stores, unique per test so budgets never carry over. */
function world() {
  const tag = `${Date.now().toString(36)}_${++run}`
  const members: Record<string, string> = {
    [`mem_a1_${tag}`]: `sel_a_${tag}`,
    [`mem_a2_${tag}`]: `sel_a_${tag}`,
    [`mem_b1_${tag}`]: `sel_b_${tag}`,
  }
  const pg = {
    raw: jest.fn(async (_sql: string, [memberId]: string[]) => ({
      rows: members[memberId] ? [{ seller_id: members[memberId] }] : [],
    })),
  }
  const scope = {
    resolve: (key: string) => {
      if (key === ContainerRegistrationKeys.PG_CONNECTION) return pg
      throw new Error(`unexpected resolve: ${key}`)
    },
  }
  const request = (memberId: string, ip = "203.0.113.7") =>
    ({ scope, ip, auth_context: { actor_id: memberId, auth_identity_id: `authid_${memberId}` } }) as never
  return { tag, request, pg }
}

async function send(req: never) {
  const res = {
    statusCode: 200,
    headers: {} as Record<string, string>,
    body: undefined as unknown,
    set(name: string, value: string) {
      this.headers[name] = value
      return this
    },
    status(code: number) {
      this.statusCode = code
      return this
    },
    json(body: unknown) {
      this.body = body
      return this
    },
  }
  const next = jest.fn()
  await vendorProductionRecipesRateLimiter(req, res as never, next)
  return { status: next.mock.calls.length ? "next" : res.statusCode, res }
}

describe("vendorStoreRateLimitKey", () => {
  it("is the store of the member, so two members of one store share it", async () => {
    const { tag, request } = world()
    expect(await vendorStoreRateLimitKey(request(`mem_a1_${tag}`))).toBe(`store:sel_a_${tag}`)
    expect(await vendorStoreRateLimitKey(request(`mem_a2_${tag}`, "198.51.100.1"))).toBe(`store:sel_a_${tag}`)
    expect(await vendorStoreRateLimitKey(request(`mem_b1_${tag}`))).toBe(`store:sel_b_${tag}`)
  })

  it("falls back to the actor when no store is found, never to a shared bucket", async () => {
    const { request } = world()
    expect(await vendorStoreRateLimitKey(request("mem_nobody"))).toBe("actor:mem_nobody")
  })
})

describe("vendorProductionRecipesRateLimiter", () => {
  it("allows 60 a minute per store, then 429 with when to retry", async () => {
    const { tag, request } = world()
    const statuses: Array<number | string> = []
    for (let i = 0; i < 61; i++) statuses.push((await send(request(`mem_a1_${tag}`))).status)
    expect(statuses.slice(0, 60).every((s) => s === "next")).toBe(true)
    const last = await send(request(`mem_a1_${tag}`))
    expect(last.status).toBe(429)
    expect(last.res.body).toMatchObject({ type: "rate_limit_exceeded" })
    expect(Number(last.res.headers["Retry-After"])).toBeGreaterThan(0)
    expect(last.res.headers["X-RateLimit-Limit"]).toBe("60")
  })

  it("is spent by every member of the store, whatever address they call from", async () => {
    const { tag, request } = world()
    for (let i = 0; i < 30; i++) expect((await send(request(`mem_a1_${tag}`, "203.0.113.7"))).status).toBe("next")
    for (let i = 0; i < 30; i++) expect((await send(request(`mem_a2_${tag}`, "198.51.100.1"))).status).toBe("next")
    expect((await send(request(`mem_a2_${tag}`, "192.0.2.99"))).status).toBe(429)
  })

  it("another store behind the same address keeps its own budget", async () => {
    const { tag, request } = world()
    for (let i = 0; i < 61; i++) await send(request(`mem_a1_${tag}`, "203.0.113.7"))
    expect((await send(request(`mem_a1_${tag}`, "203.0.113.7"))).status).toBe(429)
    expect((await send(request(`mem_b1_${tag}`, "203.0.113.7"))).status).toBe("next")
  })
})
