import http from "http"
import path from "path"
import type { AddressInfo } from "net"
import express from "express"
import type { NextFunction, Request, Response } from "express"
import jwt from "jsonwebtoken"
import { authenticate } from "@medusajs/framework/http"
import { ContainerRegistrationKeys } from "@medusajs/framework/utils"
import { COMMUNITY_WRITE_GATE_EXEMPT_READS } from "../middlewares/community-write-gate"

/**
 * The community-write gate (`api/middlewares.ts`, SEC-2/3) requires a
 * customer, seller or driver login on every write verb under its prefixes,
 * and the storefront's delivery step called one read under them: `POST
 * /store/delivery-zones/check`, from a guest's browser, which got 401 (seen on
 * Postgres). The read is exempt now, by method and whole path; every write
 * beside it is gated as before.
 *
 * What is real here, as in store-delivery-proof-rate-limit.unit.spec.ts:
 * Medusa's MiddlewareFileLoader scanning `src/api`, its RoutesSorter, entries
 * registered on express the way ApiLoader does it, and the framework's
 * optional /store customer authenticate in front. The route handlers are
 * sentinels that say which route was reached;
 * `integration-tests/http/storefront-checkout.spec.ts` posts to the real
 * check route.
 */

// The limiter store is chosen when the first limiter is created. Pin the
// in-memory store before anything imports shared/rate-limiter.
const ORIGINAL_REDIS_URL = process.env.REDIS_URL
delete process.env.REDIS_URL

const httpDir = path.dirname(require.resolve("@medusajs/framework/http"))
const { MiddlewareFileLoader } = require(path.join(httpDir, "middleware-file-loader")) as {
  MiddlewareFileLoader: new () => {
    scanDir(dir: string): Promise<void>
    getMiddlewares(): LoadedMiddleware[]
  }
}
const { RoutesSorter } = require(path.join(httpDir, "routes-sorter")) as {
  RoutesSorter: new (routes: SortableEntry[]) => { sort(): SortableEntry[] }
}
const { wrapHandler } = require(path.join(httpDir, "utils", "wrap-handler")) as {
  wrapHandler: (fn: Handler) => Handler
}

type Handler = (req: Request, res: Response, next: NextFunction) => unknown
type LoadedMiddleware = { handler: Handler; matcher: string; methods?: string[] }
type SentinelRoute = { isRoute: true; matcher: string; method: string; handler: Handler }
type SortableEntry = LoadedMiddleware | SentinelRoute
type Verb = "GET" | "POST" | "PUT" | "DELETE"

const API_DIR = path.resolve(__dirname, "..")
const JWT_SECRET = "community-write-gate-spec-secret"

// The route files under src/api/store/delivery-zones, by method.
const ROUTES: [string, Verb][] = [
  ["/store/delivery-zones", "GET"],
  ["/store/delivery-zones", "POST"],
  ["/store/delivery-zones/check", "POST"],
  ["/store/delivery-zones/:id", "GET"],
  ["/store/delivery-zones/:id", "PUT"],
  ["/store/delivery-zones/:id", "DELETE"],
  ["/store/delivery-zones/:id", "POST"],
]

function token(actorId: string, actorType = "customer"): string {
  return jwt.sign(
    { actor_id: actorId, actor_type: actorType, auth_identity_id: `authid_${actorId}`, app_metadata: {}, user_metadata: {} },
    JWT_SECRET
  )
}

function scopeFor() {
  return {
    resolve(key: string) {
      if (key === ContainerRegistrationKeys.CONFIG_MODULE) {
        return { projectConfig: { http: { jwtSecret: JWT_SECRET } } }
      }
      throw new Error(`unexpected container key in spec: ${key}`)
    },
  }
}

let server: http.Server
let baseUrl = ""

beforeAll(async () => {
  const loader = new MiddlewareFileLoader()
  await loader.scanDir(API_DIR)
  const loaded = loader.getMiddlewares().filter((m) => String(m.matcher).startsWith("/store/delivery-zones"))

  const sentinels: SentinelRoute[] = ROUTES.map(([matcher, method]) => ({
    isRoute: true as const,
    matcher,
    method,
    handler: (req: Request, res: Response) => {
      const ctx = (req as Request & { auth_context?: { actor_id?: string } }).auth_context
      res.status(200).json({ reached: `${method} ${matcher}`, actor: ctx?.actor_id ?? null, id: req.params.id ?? null })
    },
  }))

  const sorted = new RoutesSorter([...loaded, ...sentinels]).sort()

  const app = express()
  app.use((req, _res, next) => {
    ;(req as unknown as { scope: unknown }).scope = scopeFor()
    next()
  })
  // router.js: `applyAuthMiddleware(routesFinder, "/store", "customer", ["bearer", "session"], { allowUnauthenticated: true })`
  app.use("/store", authenticate("customer", ["bearer", "session"], { allowUnauthenticated: true }) as unknown as Handler)

  const verbs = app as unknown as Record<string, (p: string, h: Handler) => void>
  for (const entry of sorted) {
    if ("isRoute" in entry) {
      verbs[entry.method.toLowerCase()](entry.matcher, wrapHandler(entry.handler))
    } else if (!entry.methods) {
      app.use(entry.matcher, wrapHandler(entry.handler))
    } else {
      for (const m of entry.methods) verbs[m.toLowerCase()](entry.matcher, wrapHandler(entry.handler))
    }
  }
  app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
    res.status(500).json({ message: err.message })
  })

  server = http.createServer(app)
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}, 60_000)

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()))
  if (ORIGINAL_REDIS_URL === undefined) delete process.env.REDIS_URL
  else process.env.REDIS_URL = ORIGINAL_REDIS_URL
})

async function call(method: Verb, url: string, bearer?: string) {
  const res = await fetch(`${baseUrl}${url}`, {
    method,
    headers: {
      "content-type": "application/json",
      ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
    },
    body: method === "GET" ? undefined : JSON.stringify({ latitude: 33.75, longitude: -84.39 }),
  })
  const text = await res.text()
  let body: Record<string, unknown> = {}
  try {
    body = text ? JSON.parse(text) : {}
  } catch {
    body = { raw: text }
  }
  return { status: res.status, body }
}

describe("the community-write gate on /store/delivery-zones", () => {
  it("exempts exactly one read: POST /store/delivery-zones/check", () => {
    expect(COMMUNITY_WRITE_GATE_EXEMPT_READS.map((r) => `${r.method} ${r.path.source}`)).toEqual([
      "POST ^\\/store\\/delivery-zones\\/check\\/?$",
    ])
  })

  it("the delivery step's check reaches its route with no login, as Express routes it (any case, with or without a trailing slash)", async () => {
    for (const url of ["/store/delivery-zones/check", "/store/delivery-zones/check/", "/STORE/Delivery-Zones/CHECK"]) {
      const res = await call("POST", url)
      expect({ url, ...res }).toEqual({ url, status: 200, body: { reached: "POST /store/delivery-zones/check", actor: null, id: null } })
    }
  })

  it("a signed-in buyer's check carries the login the framework's optional /store auth found", async () => {
    const res = await call("POST", "/store/delivery-zones/check", token("cus_buyer"))
    expect(res).toEqual({ status: 200, body: { reached: "POST /store/delivery-zones/check", actor: "cus_buyer", id: null } })
  })

  it.each([
    ["POST", "/store/delivery-zones", "creating a zone"],
    ["PUT", "/store/delivery-zones/zone_1", "updating one"],
    ["DELETE", "/store/delivery-zones/zone_1", "deactivating one"],
    ["POST", "/store/delivery-zones/zone_1", "the per-zone coverage check, not exempt"],
    ["POST", "/store/delivery-zones/check/more", "a path under the check"],
    ["POST", "/store/delivery-zones/%63heck", "the check's path percent-encoded, which Express routes to /:id"],
  ] as const)("%s %s (%s) still needs a login: 401 with none", async (method, url, _why) => {
    expect((await call(method, url)).status).toBe(401)
  })

  it("and with a login those writes pass the gate, as before (the handlers do their own checks)", async () => {
    const seller = token("sel_owner", "seller")
    expect((await call("POST", "/store/delivery-zones", seller)).body).toMatchObject({ reached: "POST /store/delivery-zones", actor: "sel_owner" })
    expect((await call("PUT", "/store/delivery-zones/zone_1", seller)).body).toMatchObject({ reached: "PUT /store/delivery-zones/:id", id: "zone_1" })
  })

  it("reads by GET were never gated", async () => {
    expect((await call("GET", "/store/delivery-zones")).body).toMatchObject({ reached: "GET /store/delivery-zones" })
    expect((await call("GET", "/store/delivery-zones/zone_1")).body).toMatchObject({ reached: "GET /store/delivery-zones/:id" })
  })
})
